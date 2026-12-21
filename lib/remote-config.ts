import { type AdminConfig, type InstanceCode, normalizeConfig } from './admin-config'
import { type CustomServer } from './servers'
import { secureBridge } from './secure-bridge'

/**
 * Sincronización remota de la configuración de administración (admins, baneos,
 * códigos de instancia, cuentas, perfiles e instancias compartidas).
 *
 * Modelo de seguridad:
 *
 * - **Lectura (todos los launchers):** JSON público del Gist por su URL raw.
 *   No necesita credenciales, así que ningún token viaja dentro del .exe o del
 *   APK y las instancias siguen llegando en tiempo real a todos.
 * - **Escritura (solo administradores):** requiere un token de GitHub con
 *   scope `gist`, que el admin introduce una vez en el Panel de administración
 *   y se guarda cifrado con el llavero del sistema (DPAPI en Windows) a través
 *   del puente seguro. Nunca se escribe en localStorage, ni en claro ni
 *   cifrado con una clave que viaje en la app.
 * - Sin llavero disponible (p. ej. Android), el token vive solo en
 *   `sessionStorage`: se pierde al cerrar la app y hay que volver a pegarlo.
 */
export type RemoteSettings = {
  /** URL raw del JSON público que todos los launchers consultan. */
  url: string
  /** ID del Gist donde el admin publica. */
  gistId: string
}

export type RemoteTokenInfo = {
  /** Hay un token cargado en memoria. */
  present: boolean
  /** El token está guardado en el llavero del sistema (sobrevive al cierre). */
  persisted: boolean
  /** GitHub rechazó el token (401/403) en la última operación. */
  rejected: boolean
}

const SETTINGS_KEY = 'kafer.admin.remote.v1'
const TOKEN_SECRET_NAME = 'admin.github.token'
const TOKEN_SESSION_KEY = 'kafer.admin.remote.token.session'
export const CONFIG_FILENAME = 'kafer-admin-config.json'

/**
 * Nube única de KaferProjects. Estos valores son públicos (la URL raw del Gist
 * y su ID) y van como respaldo en el código para que TODAS las compilaciones
 * apunten al mismo documento: PC, Android, CI y cualquier build sin
 * `.env.local`. Si un build antiguo se hizo sin configuración, antes se quedaba
 * aislado "como otro servidor" y no veía cuentas ni instancias.
 *
 * Se pueden sobrescribir con NEXT_PUBLIC_KAFER_CONFIG_URL / _GIST_ID.
 */
const FALLBACK_CONFIG_URL =
  'https://gist.githubusercontent.com/AnnedHexx/7607a14e034e559b830afef0baba6cb0/raw/kafer-admin-config.json'
const FALLBACK_GIST_ID = '7607a14e034e559b830afef0baba6cb0'

export const DEFAULT_CONFIG_URL = process.env.NEXT_PUBLIC_KAFER_CONFIG_URL || FALLBACK_CONFIG_URL
const DEFAULT_GIST_ID = process.env.NEXT_PUBLIC_KAFER_CONFIG_GIST_ID || FALLBACK_GIST_ID

// Relay (misma regla que `lib/relay.ts`). Se lee aquí sin importarlo para no
// crear un ciclo relay <-> remote-config. El relay lee el Gist por la API de
// GitHub (sin caché de CDN), así que un cambio de staff llega al instante; la
// URL raw puede servir una copia vieja hasta 5 minutos.
const RELAY_URL_KEY = 'kafer.relay.url'
const RELAY_FALLBACK = (
  process.env.NEXT_PUBLIC_KAFER_RELAY_URL || 'https://kaferprojects-relay.kaferprojects-launcher.workers.dev'
).replace(/\/+$/, '')

export function relayBaseUrl(): string {
  if (!hasWindow()) return RELAY_FALLBACK
  try {
    const stored = String(window.localStorage.getItem(RELAY_URL_KEY) || '')
      .trim()
      .replace(/\/+$/, '')
    return stored || RELAY_FALLBACK
  } catch {
    return RELAY_FALLBACK
  }
}

// --- Token de administrador (solo en memoria tras cargarlo del llavero) ---
let adminToken: string | null = null
let tokenPersisted = false
let tokenLoaded = false
let tokenLoading: Promise<void> | null = null
let tokenRejected = false

function hasWindow(): boolean {
  return typeof window !== 'undefined'
}

export function loadRemoteSettings(): RemoteSettings {
  const defaults: RemoteSettings = { url: DEFAULT_CONFIG_URL, gistId: DEFAULT_GIST_ID }
  if (!hasWindow()) return defaults
  try {
    const raw = window.localStorage.getItem(SETTINGS_KEY)
    if (!raw) return defaults
    const parsed = JSON.parse(raw) as Partial<RemoteSettings>
    return {
      url: String(parsed.url || '').trim() || DEFAULT_CONFIG_URL,
      gistId: String(parsed.gistId || '').trim() || DEFAULT_GIST_ID,
    }
  } catch {
    return defaults
  }
}

/** Guarda la dirección pública de la nube. El token NO entra aquí. */
export function saveRemoteSettings(settings: RemoteSettings) {
  if (!hasWindow()) return
  try {
    window.localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({ url: String(settings.url || '').trim(), gistId: String(settings.gistId || '').trim() }),
    )
  } catch {}
}

export function hasRemoteToken(): boolean {
  return Boolean(adminToken)
}

export function remoteTokenInfo(): RemoteTokenInfo {
  return { present: Boolean(adminToken), persisted: tokenPersisted, rejected: tokenRejected }
}

async function storeToken(token: string): Promise<boolean> {
  let persisted = false
  try {
    const bridge = secureBridge()
    if (bridge) {
      const result = await bridge.setSecret(TOKEN_SECRET_NAME, token)
      persisted = result?.ok === true
    }
  } catch {}
  if (!persisted && hasWindow()) {
    try {
      window.sessionStorage.setItem(TOKEN_SESSION_KEY, token)
    } catch {}
  }
  adminToken = token
  tokenPersisted = persisted
  tokenLoaded = true
  tokenRejected = false
  // La credencial cambió: hay que volver a leer fresco (y sin ETag viejo).
  freshEtag = null
  freshConfig = null
  return persisted
}

/**
 * Versiones anteriores guardaban el token en `kafer.admin.remote.v1` (y antes
 * aún se incrustaba al compilar). Se mueve al almacén seguro y se borra de
 * localStorage para no dejarlo en texto plano.
 */
async function migrateLegacyToken(): Promise<void> {
  if (!hasWindow()) return
  let raw: string | null = null
  try {
    raw = window.localStorage.getItem(SETTINGS_KEY)
  } catch {
    return
  }
  if (!raw) return
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (typeof parsed.token !== 'string' || !parsed.token.trim()) return
    const token = parsed.token.trim()
    delete parsed.token
    try {
      window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(parsed))
    } catch {}
    await storeToken(token)
  } catch {}
}

/** Carga el token del llavero una sola vez (idempotente y seguro de llamar en paralelo). */
export function ensureRemoteTokenLoaded(): Promise<void> {
  if (tokenLoaded) return Promise.resolve()
  if (tokenLoading) return tokenLoading
  tokenLoading = (async () => {
    if (!hasWindow()) {
      tokenLoaded = true
      return
    }
    try {
      await migrateLegacyToken()
      if (!adminToken) {
        try {
          const stored = await secureBridge()?.getSecret(TOKEN_SECRET_NAME)
          if (stored) {
            adminToken = stored
            tokenPersisted = true
            tokenRejected = false
          }
        } catch {}
      }
      if (!adminToken) {
        try {
          const raw = window.sessionStorage.getItem(TOKEN_SESSION_KEY)
          if (raw) {
            adminToken = raw
            tokenPersisted = false
          }
        } catch {}
      }
    } finally {
      tokenLoaded = true
    }
  })()
  return tokenLoading
}

/**
 * Guarda el token de administrador. Se cifra con el llavero del sistema cuando
 * existe; si no, queda solo para esta sesión.
 */
export async function setRemoteToken(
  value: string,
): Promise<{ ok: boolean; persisted: boolean; error?: string }> {
  const token = String(value || '').trim()
  if (!token) return { ok: false, persisted: false, error: 'Escribe el token de GitHub.' }
  if (token.length < 20 || token.length > 255 || !/^[A-Za-z0-9_]+$/.test(token)) {
    return {
      ok: false,
      persisted: false,
      error: 'El token no tiene un formato válido. Copia el token completo de GitHub (empieza por ghp_ o github_pat_).',
    }
  }
  const persisted = await storeToken(token)
  return { ok: true, persisted }
}

/** Olvida el token en este equipo (llavero y sesión). */
export async function clearRemoteToken(): Promise<void> {
  adminToken = null
  tokenPersisted = false
  tokenRejected = false
  tokenLoaded = true
  freshEtag = null
  freshConfig = null
  try {
    await secureBridge()?.deleteSecret(TOKEN_SECRET_NAME)
  } catch {}
  if (hasWindow()) {
    try {
      window.sessionStorage.removeItem(TOKEN_SESSION_KEY)
    } catch {}
  }
}

/** ¿Hay nube para LEER? (instancias, baneos, códigos...). No requiere token. */
export function isRemoteSyncEnabled(): boolean {
  const settings = loadRemoteSettings()
  return Boolean(settings.url || (settings.gistId && hasRemoteToken()))
}

/** ¿Este equipo puede PUBLICAR? Solo con token de administrador. */
export function isRemoteWriteEnabled(): boolean {
  const settings = loadRemoteSettings()
  return Boolean(settings.gistId && hasRemoteToken())
}

/**
 * Fusiona la vista local de instancias con la remota sin pérdidas:
 *  - las eliminaciones se propagan con tombstones (`deletedAt`);
 *  - por id gana la instancia con `updatedAt` más reciente;
 *  - lo que solo existe en un lado se conserva (adiciones concurrentes).
 */
export function mergeInstanceLists(view: CustomServer[], remote: CustomServer[]): CustomServer[] {
  const byId = new Map<string, CustomServer>()
  const put = (server: CustomServer) => {
    const id = String(server.id || '')
    if (!id) return
    const current = byId.get(id)
    if (!current) {
      byId.set(id, server)
      return
    }
    const currentDeleted = Boolean(current.deletedAt)
    const nextDeleted = Boolean(server.deletedAt)
    if (currentDeleted || nextDeleted) {
      // El borrado siempre gana; entre dos tombstones gana el más reciente.
      if (currentDeleted && nextDeleted) {
        if (String(server.deletedAt) >= String(current.deletedAt)) byId.set(id, server)
      } else {
        byId.set(id, currentDeleted ? current : server)
      }
      return
    }
    const currentAt = Date.parse(current.updatedAt || '') || 0
    const nextAt = Date.parse(server.updatedAt || '') || 0
    if (nextAt >= currentAt) byId.set(id, server)
  }
  // El orden de la vista manda (así se propagan reordenados y fijados).
  for (const server of view) put(server)
  for (const server of remote) put(server)
  const TOMBSTONE_TTL = 30 * 24 * 60 * 60 * 1000
  return [...byId.values()].filter(
    (server) =>
      !server.deletedAt || Date.now() - (Date.parse(server.deletedAt) || 0) < TOMBSTONE_TTL,
  )
}

/**
 * Fusiona los códigos de instancia: la colección local manda (el admin crea y
 * borra), pero los usos/registros remotos nunca se pierden.
 */
export function mergeCodeUsage(local: InstanceCode[], remote: InstanceCode[]): InstanceCode[] {
  const remoteById = new Map(remote.map((entry) => [entry.id, entry]))
  return local.map((entry) => {
    const other = remoteById.get(entry.id)
    if (!other) return entry
    const seen = new Set(entry.usedBy.map((use) => `${use.gamertag}|${use.at}`))
    const usedBy = [...entry.usedBy]
    for (const use of other.usedBy) {
      const key = `${use.gamertag}|${use.at}`
      if (!seen.has(key)) {
        seen.add(key)
        usedBy.push(use)
      }
    }
    return {
      ...entry,
      uses: Math.max(entry.uses, other.uses, usedBy.length),
      usedBy,
    }
  })
}

// Las mutaciones se serializan para evitar que dos publicaciones simultáneas se
// pisen entre lectura y escritura.
let changeQueue: Promise<unknown> = Promise.resolve()

// Caché de lectura fresca (API de GitHub con ETag): una respuesta 304 significa
// "sin cambios" y no consume límite de la API, así que el sondeo puede ser
// frecuente sin penalización. Solo se usa cuando hay token (admin).
let freshEtag: string | null = null
let freshConfig: AdminConfig | null = null

function authFailure(status: number): boolean {
  return status === 401 || status === 403
}

/**
 * Lectura autenticada (solo admin): fuente siempre fresca, porque la CDN de la
 * URL raw puede servir una copia vieja. Devuelve `null` si no hay cambios
 * desde la última lectura (HTTP 304).
 */
async function fetchFreshFromApi(settings: RemoteSettings): Promise<AdminConfig | null> {
  if (!adminToken) throw new Error('Falta el token de administrador.')
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${adminToken}`,
  }
  if (freshEtag) headers['If-None-Match'] = freshEtag
  const res = await fetch(`https://api.github.com/gists/${settings.gistId}`, {
    headers,
    cache: 'no-store',
  })
  if (res.status === 304) return null
  if (!res.ok) {
    const error = new Error(`GitHub ${res.status}`) as Error & { status?: number }
    error.status = res.status
    throw error
  }
  freshEtag = res.headers.get('etag')
  const info = (await res.json()) as {
    files?: Record<string, { content?: string; raw_url?: string; truncated?: boolean }>
  }
  const file = info?.files?.[CONFIG_FILENAME]
  if (!file) throw new Error(`El Gist no contiene ${CONFIG_FILENAME}`)
  tokenRejected = false
  // La API trunca el contenido de archivos de más de 1 MB: en ese caso se lee
  // el documento completo desde `raw_url` (que además está fijada al commit).
  const content =
    file.truncated || !file.content
      ? await fetchRawText(file.raw_url || settings.url)
      : file.content
  freshConfig = normalizeConfig(JSON.parse(content))
  return freshConfig
}

/**
 * Lee la configuración compartida.
 *
 * Cualquier launcher la lee por la URL raw pública (sin credenciales). Si el
 * equipo tiene token de administrador, se usa la API de GitHub con ETag para
 * recibir los cambios al instante; si el token falla, se cae a la URL pública
 * para no dejar al launcher sin instancias.
 */
export async function fetchFreshConfig(): Promise<AdminConfig | null> {
  await ensureRemoteTokenLoaded()
  const settings = loadRemoteSettings()

  if (adminToken && settings.gistId) {
    try {
      return await fetchFreshFromApi(settings)
    } catch (error) {
      const status = (error as { status?: number }).status
      if (status && authFailure(status)) tokenRejected = true
      if (settings.url) {
        try {
          const fallback = await fetchConfig(settings.url)
          freshConfig = fallback
          return fallback
        } catch {}
      }
      throw error
    }
  }

  // Sin token: se lee el relay (siempre fresco) antes que la URL raw, cuya CDN
  // puede tardar hasta 5 minutos en reflejar una expulsión del staff. El
  // documento pesa más de 10 MB por los banners de las instancias: con 5 s el
  // móvil abortaba justo aquí.
  const relay = relayBaseUrl()
  if (relay) {
    try {
      return await fetchConfig(`${relay}/config`, 30000)
    } catch {
      // Relay caído o sin red: se usa la copia pública.
    }
  }

  if (!settings.url) return null
  return fetchConfig(settings.url)
}

export type StaffSnapshot = { admins: string[]; bans: AdminConfig['bans']; updatedAt?: string }

/**
 * Último cambio de staff publicado por ESTE launcher.
 *
 * El sondeo puede tener una petición en vuelo hecha justo antes de la
 * escritura: su respuesta llega después y traería la lista anterior, de modo
 * que el administrador recién añadido "desaparecía" y volvía a aparecer en el
 * siguiente turno. Mientras la nube no lo diga más nuevo, se ignora.
 */
let lastStaffWrite: { at: number; updatedAt: string; admins: string[]; bans: AdminConfig['bans'] } | null = null

/** Margen para confiar en lo que este launcher acaba de publicar. */
const STAFF_WRITE_GRACE_MS = 5 * 60_000

/**
 * Copia vigente del staff. Si la lectura va atrás respecto al último cambio
 * publicado aquí (respuesta en vuelo hecha antes de escribir, o fuente
 * atrasada), se devuelve lo publicado en lugar de lo leído: el sondeo nunca
 * deshace el cambio y `staffRef` queda correcto, así el documento completo no
 * lo pisa con una lista antigua.
 */
export function resolveStaffSnapshot(snapshot: StaffSnapshot): StaffSnapshot {
  if (!lastStaffWrite || !snapshot.updatedAt) return snapshot
  if (Date.now() - lastStaffWrite.at > STAFF_WRITE_GRACE_MS) return snapshot
  if (snapshot.updatedAt > lastStaffWrite.updatedAt) return snapshot
  return { admins: lastStaffWrite.admins, bans: lastStaffWrite.bans, updatedAt: lastStaffWrite.updatedAt }
}

const STAFF_CACHE_KEY = 'eko.staff.v1'

/** Último valor escrito: el sondeo va cada 2 s y no hay por qué reescribirlo. */
let lastStaffCache = ''

/**
 * Copia local del staff: unos pocos bytes, SIEMPRE caben.
 *
 * La caché general no sirve para esto: el documento compartido pasa de 4 MB y
 * `saveCachedConfig` lo descarta, así que un launcher que arranca sin poder
 * leer la nube no tenía ni administradores ni baneos y alguien baneado entraba
 * igual. El staff se guarda aparte y se relee antes de la primera petición.
 */
export function loadCachedStaff(): StaffSnapshot | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(STAFF_CACHE_KEY)
    if (!raw) return null
    lastStaffCache = raw
    const parsed = JSON.parse(raw) as { admins?: unknown; bans?: unknown; updatedAt?: unknown }
    const clean = normalizeConfig({ admins: parsed.admins, bans: parsed.bans })
    return {
      admins: clean.admins,
      bans: clean.bans,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : undefined,
    }
  } catch {
    return null
  }
}

/** Guarda la copia local solo cuando cambia (el sondeo va cada 2 s). */
export function saveCachedStaff(snapshot: StaffSnapshot) {
  if (typeof window === 'undefined') return
  try {
    const raw = JSON.stringify({ admins: snapshot.admins, bans: snapshot.bans, updatedAt: snapshot.updatedAt })
    if (raw === lastStaffCache) return
    lastStaffCache = raw
    window.localStorage.setItem(STAFF_CACHE_KEY, raw)
  } catch {}
}

/**
 * Lee SOLO el staff (admins y baneos) por el endpoint ligero del relay.
 *
 * El documento completo incluye los banners/iconos de las instancias y pesa
 * más de 10 MB: en el móvil la lectura se cortaba por tiempo y el sondeo caía a
 * la copia con caché de la CDN, así que añadir o quitar un administrador no se
 * reflejaba nunca. Este JSON son unos pocos bytes y siempre está fresco.
 */
export async function fetchStaffConfig(timeoutMs = 8000): Promise<StaffSnapshot | null> {
  const base = relayBaseUrl()
  if (!base) return null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(`${base}/v1/staff`, {
      cache: 'no-store',
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    })
    if (!res.ok) return null
    const data = (await res.json()) as { ok?: boolean; admins?: unknown; bans?: unknown; updatedAt?: unknown }
    if (data?.ok !== true) return null
    const clean = normalizeConfig({ admins: data.admins, bans: data.bans })
    return { admins: clean.admins, bans: clean.bans, updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : undefined }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Comprueba que el token guardado puede acceder al Gist (lectura autenticada).
 * No publica nada.
 */
export async function verifyRemoteAccess(): Promise<{ ok: boolean; error?: string }> {
  await ensureRemoteTokenLoaded()
  const settings = loadRemoteSettings()
  if (!settings.gistId) return { ok: false, error: 'Falta el ID del Gist.' }
  if (!adminToken) return { ok: false, error: 'Falta el token de administrador.' }
  try {
    await fetchFreshFromApi(settings)
    return { ok: true }
  } catch (error) {
    const status = (error as { status?: number }).status
    if (status && authFailure(status)) {
      tokenRejected = true
      return {
        ok: false,
        error:
          status === 401
            ? 'GitHub rechazó el token (401). Revisa que esté completo y sin caducar.'
            : 'GitHub no permite usar ese token (403). Comprueba que tenga el scope `gist`.',
      }
    }
    if (status === 404) {
      return { ok: false, error: 'Ese Gist no existe o el token no tiene acceso a él (404).' }
    }
    return { ok: false, error: error instanceof Error ? error.message : 'No se pudo conectar con la nube.' }
  }
}

/**
 * Aplica un cambio a la configuración compartida de forma segura: lee la
 * última versión de la nube (API fresca, nunca la caché de CDN), aplica la
 * mutación y la publica (read-modify-write).
 *
 * Sin token de administrador no se publica: el cambio se aplica solo en este
 * equipo. Quien llama decide si eso tiene sentido (los launchers normales son
 * de solo lectura).
 */
/**
 * Publica la lista de staff (admins y baneos) desde el Panel de administración.
 *
 * Siempre pasa por el relay: allí el staff vive en su propio archivo (unos
 * pocos bytes), así que leer, validar y responder es inmediato. Antes el relay
 * re-leía y devolvía el documento completo (más de 20 MB por los banners de las
 * instancias): el panel no llegaba a procesarlo y terminaba mostrando "no se
 * pudo publicar el cambio en la nube", mientras que quitar un admin sí parecía
 * funcionar porque el cambio local ya se había pintado.
 *
 * Devuelve SOLO el trozo de staff actualizado: quien llama lo fusiona con su
 * copia local en lugar de sustituir el documento entero.
 */
export async function applyStaffChange(
  actor: string,
  admins: string[],
  bans: AdminConfig['bans'],
): Promise<StaffSnapshot | null> {
  const base = relayBaseUrl()
  if (!base) return null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 30_000)
  try {
    const res = await fetch(`${base}/v1/staff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ actor, admins, bans }),
      cache: 'no-store',
      signal: controller.signal,
    })
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean
      admins?: unknown
      bans?: unknown
      updatedAt?: unknown
      error?: string
    }
    if (!res.ok || data?.ok !== true) {
      throw new Error(data?.error || `http-${res.status}`)
    }
    const clean = normalizeConfig({ admins: data.admins, bans: data.bans })
    const updatedAt = typeof data.updatedAt === 'string' ? data.updatedAt : new Date().toISOString()
    // Se anota qué se publicó para que una lectura anterior (aún en vuelo, o
    // servida por una fuente atrasada) no pueda pisarlo en el sondeo siguiente.
    lastStaffWrite = { at: Date.now(), updatedAt, admins: clean.admins, bans: clean.bans }
    const snapshot = { admins: clean.admins, bans: clean.bans, updatedAt }
    // Se guarda en local: si este equipo se queda sin red, el baneo aplicado
    // aquí sigue vigente en el arranque siguiente.
    saveCachedStaff(snapshot)
    return snapshot
  } finally {
    clearTimeout(timer)
  }
}

export function applyRemoteChange(mutate: (doc: AdminConfig) => AdminConfig): Promise<AdminConfig> {
  const run = async (): Promise<AdminConfig> => {
    await ensureRemoteTokenLoaded()
    const settings = loadRemoteSettings()
    if (!isRemoteWriteEnabled()) {
      const next = mutate(normalizeConfig(readLocalCache()))
      saveCachedConfigSafe(next)
      return next
    }
    const remote = (await fetchFreshConfig()) ?? freshConfig ?? normalizeConfig(readLocalCache())
    const merged = mutate(remote)
    const result = await publishConfig(settings.gistId, adminToken || '', merged)
    // La publicación cambia el documento: invalidar el ETag para reler fresco.
    freshEtag = null
    freshConfig = result.config
    saveCachedConfigSafe(result.config)
    return result.config
  }
  const task = changeQueue.then(run, run)
  changeQueue = task.catch(() => {})
  return task
}

function readLocalCache(): unknown {
  if (!hasWindow()) return {}
  try {
    const raw = window.localStorage.getItem('eko.remote-config.v1')
    return raw ? JSON.parse(raw) : {}
  } catch {
    return {}
  }
}

function saveCachedConfigSafe(config: AdminConfig) {
  if (!hasWindow()) return
  const KEY = 'eko.remote-config.v1'
  try {
    window.localStorage.setItem(KEY, JSON.stringify(config))
    return
  } catch {
    // Sin cabida (el documento pasa de la cuota de ~5 MB): se guarda una copia
    // sin los baúles cifrados, que es lo que la pantalla de arranque necesita.
    // Antes se descartaba entero y el launcher arrancaba con una copia vieja
    // (con los banners cortados) hasta que la nube respondía.
  }
  try {
    const ligero: Record<string, unknown> = { ...(config as unknown as Record<string, unknown>) }
    delete ligero.vaults
    window.localStorage.setItem(KEY, JSON.stringify(ligero))
  } catch {}
}

/** Texto plano del Gist sin caché (evita el truncado de 1 MB de la API). */
async function fetchRawText(url: string, timeoutMs = 30_000): Promise<string> {
  if (!url) throw new Error('El Gist no expone una URL de lectura.')
  const target = url.includes('?') ? `${url}&t=${Date.now()}` : `${url}?t=${Date.now()}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(target, { cache: 'no-store', signal: controller.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.text()
  } finally {
    clearTimeout(timer)
  }
}

// El documento pesa más de 20 MB con los banners de las instancias: con 6 s el
// móvil se quedaba corto y la nube "dejaba de responder" en operaciones que
// sí tenían red.
export async function fetchConfig(url: string, timeoutMs = 30_000): Promise<AdminConfig> {
  const target = url.includes('?') ? `${url}&t=${Date.now()}` : `${url}?t=${Date.now()}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(target, {
      cache: 'no-store',
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return normalizeConfig(await res.json())
  } finally {
    clearTimeout(timer)
  }
}

async function github(path: string, token: string, init: RequestInit = {}) {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    ...(init.headers as Record<string, string> | undefined),
  }
  if (token) headers.Authorization = `Bearer ${token}`
  // Sin tiempo máximo, una petición colgada dejaba el panel en «Guardando…»
  // para siempre: el documento pesa más de 20 MB y subirlo puede tardar.
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 90_000)
  try {
    const res = await fetch(`https://api.github.com${path}`, { ...init, headers, signal: controller.signal })
    if (!res.ok) {
      let detail = ''
      try {
        const body = (await res.json()) as { message?: string }
        detail = body?.message || ''
      } catch {}
      throw new Error(`GitHub ${res.status}${detail ? `: ${detail}` : ''}`)
    }
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

export async function readConfigFromGist(gistId: string, token: string): Promise<AdminConfig> {
  const info = await github(`/gists/${gistId}`, token)
  const file = info?.files?.[CONFIG_FILENAME] as
    | { content?: string; raw_url?: string; truncated?: boolean }
    | undefined
  if (!file) throw new Error(`El Gist no contiene ${CONFIG_FILENAME}`)
  const content =
    file.truncated || !file.content
      ? await fetchRawText(file.raw_url || '')
      : file.content
  return normalizeConfig(JSON.parse(content))
}

export async function publishConfig(
  gistId: string,
  token: string,
  config: AdminConfig,
): Promise<{ config: AdminConfig; url: string }> {
  const payload: AdminConfig = { ...config, updatedAt: new Date().toISOString() }
  const info = await github(`/gists/${gistId}`, token, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      files: {
        [CONFIG_FILENAME]: { content: JSON.stringify(payload, null, 2) },
      },
    }),
  })
  const owner = String(info?.owner?.login || '')
  const url = owner
    ? `https://gist.githubusercontent.com/${owner}/${gistId}/raw/${CONFIG_FILENAME}`
    : ''
  return { config: payload, url }
}
