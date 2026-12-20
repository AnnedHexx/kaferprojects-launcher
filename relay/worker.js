/**
 * Relay de escritura de KaferProjects Launcher.
 *
 * Problema que resuelve: el launcher sincroniza cuentas, perfiles, instancias y
 * usos de códigos en un Gist público. Escribir en un Gist exige un token de
 * GitHub, y ese token NO puede viajar dentro del .exe/APK. Con este relay el
 * token vive solo aquí (secreto del Worker) y los launchers envían cambios por
 * HTTP a un endpoint público.
 *
 * Límites de seguridad (importante):
 *  - `admins` y `bans` solo se tocan por `/v1/staff`, y solo si quien lo pide
 *    ya es administrador (o el dueño raíz). Así el panel funciona sin que el
 *    admin tenga que pegar un token de GitHub, pero un jugador cualquiera no
 *    puede nombrarse staff.
 *  - Las operaciones son de fusión, no de sobrescritura: añadir cuentas que
 *    falten, actualizar perfiles, fusionar instancias con tombstones y sumar
 *    usos de un código.
 *  - Validación de forma y tamaño, topes por colección y límite por IP.
 */
const GIST_ID = '7607a14e034e559b830afef0baba6cb0'
const FILENAME = 'kafer-admin-config.json'
const RAW_URL = `https://gist.githubusercontent.com/AnnedHexx/${GIST_ID}/raw/${FILENAME}`
// El catálogo de skins vive en su PROPIO archivo del Gist: si viajara dentro
// del documento compartido (que todos los launchers sondean cada 3 s) engordaría
// el JSON y cada `/v1/skin` tendría que bajarse el documento entero.
const SKINS_FILENAME = 'kafer-skins.json'
const SKINS_RAW_URL = `https://gist.githubusercontent.com/AnnedHexx/${GIST_ID}/raw/${SKINS_FILENAME}`
// Lecturas: el catálogo se cachea en el isolate (y una skin publicada se ve en
// el móvil en menos de un minuto) para no golpear GitHub en cada imagen.
const SKINS_TTL = 60_000

// Staff (admins y baneos) en SU propio archivo, igual que las skins. El
// documento compartido pesa más de 20 MB por los banners de las instancias:
// leerlo entero en cada sondeo tardaba más de lo que el cliente aguanta (8 s)
// y devolverlo en cada cambio hacía fallar al panel, que veía "no se pudo
// publicar". Estos JSON son de unos pocos bytes: lectura y escritura al
// instante, y respuesta pequeña.
const STAFF_FILENAME = 'kafer-staff.json'
const STAFF_RAW_URL = `https://gist.githubusercontent.com/AnnedHexx/${GIST_ID}/raw/${STAFF_FILENAME}`
// Frescura del sondeo: el cliente pregunta cada 2 s, así que 1 s de caché en el
// isolate basta para no repetir la petición sin retrasar ningún cambio.
const STAFF_TTL = 1_000
// Si el archivo todavía no existe se cae al documento compartido (builds
// antiguos). Esa respaldo sí pesa 20 MB, así que se cachea bastante más.
const STAFF_FALLBACK_TTL = 15_000

// Los banners/iconos de las instancias viajan dentro del JSON y pueden pesar
// varios MB (base64). El límite anterior de 96 KB hacía que publicar o editar
// esas instancias fallara con 413 y el cliente se quedara sin sincronizar.
// Cuerpo máximo de una publicación. Con las imágenes fuera del JSON los
// payloads son pequeños; el tope solo cubre el peor caso (data URLs de
// 400k-3M que no se pudieron subir por estar sin conexión).
const MAX_BODY = 16 * 1024 * 1024
// Tope por imagen (banner, icono o fondo) en caracteres del data URL.
const MAX_MEDIA = 3_000_000
const LIMITS = { accounts: 1000, profiles: 1000, instances: 300, usedBy: 500, skins: 250 }
// Administradores que pueden operar aunque el documento todavía no los liste
// (arranque / recuperación). El resto sale del documento compartido.
const ROOT_ADMINS = ['anneowo6379']
const GITHUB_HEADERS = {
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'KaferProjects-Relay',
}
const TOMBSTONE_TTL = 30 * 24 * 60 * 60 * 1000
// Imágenes de instancia (icono/banner/fondo) guardadas FUERA del documento:
// en KV, por hash, con caché permanente. El tope es el de un valor de KV
// (25 MB): así un render a calidad completa entra entero y en el JSON solo
// viaje su URL (que es lo que el relay recorta a MAX_MEDIA).
const MAX_IMAGE = 24 * 1024 * 1024

/** Tipo real de la imagen por sus primeros bytes (nada de confiar en el nombre). */
function imageType(bytes) {
  if (!bytes || bytes.length < 12) return null
  const at = (index) => bytes[index]
  if (at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) {
    return { ext: 'png', mime: 'image/png' }
  }
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return { ext: 'jpg', mime: 'image/jpeg' }
  if (at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46) return { ext: 'gif', mime: 'image/gif' }
  const tag = String.fromCharCode(at(0), at(1), at(2), at(3))
  if (tag === 'RIFF' && String.fromCharCode(at(8), at(9), at(10), at(11)) === 'WEBP') {
    return { ext: 'webp', mime: 'image/webp' }
  }
  if (at(4) === 0x66 && at(5) === 0x74 && at(6) === 0x79 && at(7) === 0x70) {
    // ISO-BMFF: avif o heic.
    if (String.fromCharCode(at(8), at(9), at(10), at(11)) === 'avif') return { ext: 'avif', mime: 'image/avif' }
  }
  return null
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS,
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

const text = (value, max = 200) => String(value ?? '').trim().slice(0, max)
// Un data URL más largo que el tope NO se guarda cortado: un trozo de imagen
// no se decodifica y el cliente pinta el fondo vacío (el "fondo que
// desaparece"). Si la imagen no cabe, se conserva la copia anterior siempre
// que fuera válida; si no la hay, el campo se descarta entero.
const isMediaValid = (value) => {
  const raw = String(value ?? '').trim()
  return raw.length > 0 && raw.length < MAX_MEDIA
}
const mediaOrKeep = (value, previousValue) => {
  const raw = String(value ?? '').trim()
  if (raw.length < MAX_MEDIA) return raw
  return isMediaValid(previousValue) ? String(previousValue).trim() : ''
}
const int = (value, min, max, fallback) => {
  const n = Math.floor(Number(value))
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, n))
}
const iso = (value, fallback) => {
  const t = Date.parse(String(value || ''))
  return Number.isFinite(t) ? new Date(t).toISOString() : fallback
}
const isGamertag = (value) => /^[a-zA-Z0-9 _.-]{3,32}$/.test(value)

// --- Packs de instancia en R2 ---
// Se guardan por hash SHA-256: el mismo pack subido dos veces ocupa un solo
// objeto y la URL es estable para todos los dispositivos.
const MAX_PACK = 60 * 1024 * 1024

function safePackName(value) {
  const name = text(value, 120)
  if (!name || !/\.(mcaddon|mcpack)$/i.test(name)) return ''
  return name.replace(/[^\w.\-() ]+/g, '_')
}

async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest('SHA-256', buffer)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

// --- Límite de escrituras por IP (besteffort, por isolate) ---
const hits = new Map()
function rateLimited(ip) {
  const now = Date.now()
  const windowStart = now - 60_000
  const list = (hits.get(ip) || []).filter((t) => t > windowStart)
  list.push(now)
  hits.set(ip, list)
  if (hits.size > 5000) hits.clear()
  return list.length > 40
}

function normalizeDoc(raw) {
  const doc = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const out = {
    ...doc,
    admins: Array.isArray(doc.admins) ? doc.admins : [],
    bans: Array.isArray(doc.bans) ? doc.bans : [],
    codes: Array.isArray(doc.codes) ? doc.codes : [],
    instances: Array.isArray(doc.instances) ? doc.instances : [],
    accounts: Array.isArray(doc.accounts) ? doc.accounts : [],
    profiles: Array.isArray(doc.profiles) ? doc.profiles : [],
    vaults: Array.isArray(doc.vaults) ? doc.vaults : [],
  }
  // Las skins ya no forman parte del documento compartido.
  delete out.skins
  return out
}

// La URL `raw/<archivo>` del Gist puede servir una revisión vieja (y dar 404 con
// un archivo recién creado). Se pregunta a la API por la revisión actual —con
// ETag, así las comprobaciones sin cambios no gastan cuota— y se lee el archivo
// fijado a ese commit. Es también lo que evita leer un documento obsoleto.
const gistMeta = { etag: null, files: {} }

async function gistFileUrls(env) {
  const headers = { ...GITHUB_HEADERS }
  if (env.GITHUB_TOKEN) headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`
  if (gistMeta.etag) headers['If-None-Match'] = gistMeta.etag
  const res = await fetch(`https://api.github.com/gists/${GIST_ID}`, { headers, cache: 'no-store' })
  if (res.status === 304) return gistMeta.files
  if (!res.ok) throw new Error(`github-${res.status}`)
  const info = await res.json()
  const files = {}
  for (const [name, file] of Object.entries(info?.files || {})) {
    if (file && typeof file.raw_url === 'string') files[name] = file.raw_url
  }
  gistMeta.etag = res.headers.get('etag')
  gistMeta.files = files
  return files
}

/** Texto de un archivo del Gist en su última revisión (null si no existe). */
async function readGistText(env, name, aliasUrl) {
  let url = aliasUrl
  try {
    url = (await gistFileUrls(env))[name] || aliasUrl
  } catch {}
  const sep = url.includes('?') ? '&' : '?'
  const res = await fetch(`${url}${sep}t=${Date.now()}`, {
    headers: { 'User-Agent': 'KaferProjects-Relay' },
    cache: 'no-store',
  })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`github-read-${res.status}`)
  return res.text()
}

async function readGistJson(env, name, aliasUrl) {
  const content = await readGistText(env, name, aliasUrl)
  if (!content || !content.trim()) return null
  return JSON.parse(content)
}

async function readDoc(env) {
  const raw = await readGistJson(env, FILENAME, RAW_URL)
  if (!raw) throw new Error('github-empty-file')
  return normalizeDoc(raw)
}

async function writeDoc(env, doc) {
  const { skins: _legacySkins, ...rest } = doc || {}
  const payload = { ...rest, updatedAt: new Date().toISOString() }
  const res = await fetch(`https://api.github.com/gists/${GIST_ID}`, {
    method: 'PATCH',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
      'User-Agent': 'KaferProjects-Relay',
    },
    body: JSON.stringify({ files: { [FILENAME]: { content: JSON.stringify(payload, null, 2) } } }),
  })
  if (!res.ok) throw new Error(`github-write-${res.status}`)
  // El commit cambió: hay que volver a resolver la revisión actual.
  gistMeta.etag = null
  return payload
}

/** read-modify-write con reintentos: si `fn` devuelve null no hay cambios. */
async function mutate(env, fn) {
  let lastError = null
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const doc = await readDoc(env)
      const next = fn(doc)
      if (!next) return { doc, changed: false }
      const saved = await writeDoc(env, next)
      return { doc: saved, changed: true }
    } catch (error) {
      lastError = error
    }
  }
  throw lastError || new Error('conflict')
}

// --- Saneado de cada tipo de dato ---

function cleanAccount(raw) {
  if (!raw || typeof raw !== 'object') return null
  const gamertag = text(raw.gamertag, 32)
  const salt = text(raw.salt, 64)
  const hash = text(raw.hash, 128)
  const vaultSalt = text(raw.vaultSalt, 64)
  if (!isGamertag(gamertag) || !salt || !hash || !vaultSalt) return null
  return {
    gamertag,
    salt,
    iterations: int(raw.iterations, 1000, 1_000_000, 310000),
    hash,
    vaultSalt,
    vaultIterations: int(raw.vaultIterations, 1000, 1_000_000, 310000),
    createdAt: iso(raw.createdAt, new Date().toISOString()),
  }
}

function cleanProfile(raw) {
  if (!raw || typeof raw !== 'object') return null
  const gamertag = text(raw.gamertag, 32)
  if (!isGamertag(gamertag)) return null
  const out = { gamertag, updatedAt: iso(raw.updatedAt, new Date().toISOString()) }
  const optional = {
    xuid: 24,
    bio: 280,
    joinedAt: 40,
    bannerPreset: 40,
    title: 32,
    nameColor: 32,
    nameFont: 32,
    profileTheme: 32,
    nameEffect: 32,
  }
  for (const [key, max] of Object.entries(optional)) {
    const value = text(raw[key], max)
    if (value) out[key] = value
  }
  if (Array.isArray(raw.nameColors)) {
    out.nameColors = raw.nameColors.slice(0, 4).map((c) => text(c, 32)).filter(Boolean)
  }
  if (Array.isArray(raw.friendGamertags)) {
    out.friendGamertags = raw.friendGamertags.slice(0, 200).map((t) => text(t, 32)).filter(Boolean)
  }
  // Textura de skin (PNG en base64) que publica el PC de la cuenta: así el
  // móvil muestra la misma cabeza sin depender de APIs de skins de Java.
  if (typeof raw.skin === 'string' && raw.skin.startsWith('data:image/png;base64,') && raw.skin.length <= 120000) {
    out.skin = raw.skin
  }
  return out
}

// Textura de skin de una cuenta de Minecraft, indexada por XUID (o gamertag).
function cleanSkin(raw) {
  if (!raw || typeof raw !== 'object') return null
  const xuid = text(raw.xuid, 24)
  const gamertag = text(raw.gamertag, 32)
  const skin = typeof raw.skin === 'string' ? raw.skin : ''
  if (!skin.startsWith('data:image/png;base64,') || skin.length > 120000) return null
  if (xuid && !/^\d{5,24}$/.test(xuid)) return null
  if (!xuid && !isGamertag(gamertag)) return null
  return {
    ...(xuid ? { xuid } : {}),
    ...(gamertag && isGamertag(gamertag) ? { gamertag } : {}),
    skin,
    updatedAt: iso(raw.updatedAt, new Date().toISOString()),
  }
}

// --- Catálogo de skins en su propio archivo del Gist ---

/** Entradas válidas de un catálogo ya guardado (sin tocar `updatedAt`). */
function readSkinEntries(input) {
  if (!Array.isArray(input)) return []
  const out = []
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue
    const xuid = text(raw.xuid, 24)
    const gamertag = text(raw.gamertag, 32)
    const skin = typeof raw.skin === 'string' ? raw.skin : ''
    if (!skin.startsWith('data:image/png;base64,') || skin.length > 120000) continue
    if (xuid && !/^\d{5,24}$/.test(xuid)) continue
    if (!xuid && !isGamertag(gamertag)) continue
    out.push({
      ...(xuid ? { xuid } : {}),
      ...(gamertag && isGamertag(gamertag) ? { gamertag } : {}),
      skin,
      updatedAt: iso(raw.updatedAt, new Date(0).toISOString()),
    })
  }
  return out
}

let skinCatalog = { at: 0, entries: [], missing: true }

async function readSkinCatalog(env, force = false) {
  if (!force && Date.now() - skinCatalog.at < SKINS_TTL) return skinCatalog.entries
  try {
    const body = await readGistJson(env, SKINS_FILENAME, SKINS_RAW_URL)
    // Sin archivo = catálogo aún no publicado (builds antiguas): se usa el
    // respaldo de los perfiles del documento.
    if (!body) {
      skinCatalog = { at: Date.now(), entries: [], missing: true }
      return skinCatalog.entries
    }
    skinCatalog = { at: Date.now(), entries: readSkinEntries(body?.skins), missing: false }
    return skinCatalog.entries
  } catch {
    return skinCatalog.entries
  }
}

async function writeSkinCatalog(env, entries) {
  const content = JSON.stringify({ updatedAt: new Date().toISOString(), skins: entries }, null, 2)
    const res = await fetch(`https://api.github.com/gists/${GIST_ID}`, {
    method: 'PATCH',
    headers: {
      ...GITHUB_HEADERS,
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      'Content-Type': 'application/json',
    },
    // Solo se envía `kafer-skins.json`: el documento compartido no se reescribe.
    body: JSON.stringify({ files: { [SKINS_FILENAME]: { content } } }),
  })
  if (!res.ok) throw new Error(`github-write-${res.status}`)
  gistMeta.etag = null
  skinCatalog = { at: Date.now(), entries, missing: false }
  return entries
}

function catalogSkin(entries, tag, xuid) {
  const id = String(xuid || '').trim()
  if (id) {
    const hit = entries.find((entry) => text(entry?.xuid, 24) === id)
    if (hit && typeof hit.skin === 'string') return hit.skin
  }
  const key = String(tag || '').toLowerCase()
  if (!key) return ''
  const byTag = entries.find((entry) => text(entry?.gamertag, 32).toLowerCase() === key)
  return byTag && typeof byTag.skin === 'string' ? byTag.skin : ''
}

// Respaldo para cuentas que todavía tienen su skin en el perfil del documento
// (una sola textura, no el catálogo). Se cachea para no leer el documento en
// cada imagen.
let legacySkinCache = { at: 0, entries: [] }

async function legacyProfileSkins(env) {
  if (Date.now() - legacySkinCache.at < SKINS_TTL) return legacySkinCache.entries
  try {
    const body = await readGistJson(env, FILENAME, RAW_URL)
    // Catálogo antiguo (aún dentro del documento) + perfiles con skin.
    const entries = [
      ...readSkinEntries(body?.skins),
      ...(Array.isArray(body?.profiles) ? body.profiles : [])
        .filter(
          (entry) =>
            entry &&
            typeof entry.skin === 'string' &&
            entry.skin.startsWith('data:image/png;base64,'),
        )
        .map((entry) => ({ gamertag: text(entry.gamertag, 32), skin: entry.skin })),
    ]
    legacySkinCache = { at: Date.now(), entries }
    return entries
  } catch {
    return legacySkinCache.entries
  }
}

/**
 * Skin de la cuenta resuelta por gamertag: primero el catálogo y, si no hay
 * entrada, la textura publicada en el perfil de esa cuenta. El gamertag del
 * launcher es el nombre de usuario de la cuenta (no un nombre de Minecraft
 * Java), así que sin este respaldo se terminaba sirviendo la skin por defecto
 * de mc-heads.
 */
async function storedSkin(env, tag, xuid) {
  const entries = await readSkinCatalog(env)
  const hit = catalogSkin(entries, tag, xuid)
  if (hit) return hit
  return catalogSkin(await legacyProfileSkins(env), tag, xuid)
}

/** Guarda el lote de skins en su archivo, con el tope del catálogo. */
async function saveSkinCatalog(env, body) {
  const incoming = (Array.isArray(body?.skins) ? body.skins.slice(0, 30) : [])
    .map(cleanSkin)
    .filter(Boolean)
  if (incoming.length === 0) return { changed: false, count: skinCatalog.entries.length, legacy: false }
  let entries = await readSkinCatalog(env, true)
  let legacy = false
  if (entries.length === 0) {
    // Migración: el catálogo antiguo vivía dentro del documento compartido.
    try {
      const raw = await readGistJson(env, FILENAME, RAW_URL)
      entries = readSkinEntries(raw?.skins)
      legacy = entries.length > 0
    } catch {}
  }
  const byKey = new Map()
  for (const entry of entries) {
    const key = entry.xuid || text(entry.gamertag, 32).toLowerCase()
    if (key) byKey.set(key, entry)
  }
  let changed = false
  for (const entry of incoming) {
    const key = entry.xuid || entry.gamertag.toLowerCase()
    if (!key) continue
    const current = byKey.get(key)
    if (current) {
      if ((Date.parse(current.updatedAt || '') || 0) > (Date.parse(entry.updatedAt) || 0)) continue
      if (current.skin === entry.skin && text(current.gamertag, 32) === text(entry.gamertag, 32)) continue
    }
    byKey.set(key, entry)
    changed = true
  }
  let next = [...byKey.values()]
  if (next.length > LIMITS.skins) {
    next = next
      .sort((a, b) => (Date.parse(a.updatedAt || '') || 0) - (Date.parse(b.updatedAt || '') || 0))
      .slice(-LIMITS.skins)
    changed = true
  }
  if (changed) await writeSkinCatalog(env, next)
  return { changed, count: next.length, legacy }
}

/** Quita el catálogo antiguo del documento compartido (una sola vez). */
async function stripLegacySkins(env) {
  try {
    const raw = await readGistJson(env, FILENAME, RAW_URL)
    if (!Array.isArray(raw?.skins)) return
    await mutate(env, (doc) => ({ ...doc }))
  } catch {}
}

function cleanBan(raw) {
  if (!raw || typeof raw !== 'object') return null
  const gamertag = text(raw.gamertag, 32)
  const xuid = text(raw.xuid, 24)
  if (!gamertag && !xuid) return null
  const out = {}
  if (gamertag) out.gamertag = gamertag
  if (xuid && /^\d{5,24}$/.test(xuid)) out.xuid = xuid
  const reason = text(raw.reason, 200)
  if (reason) out.reason = reason
  out.at = iso(raw.at, new Date().toISOString())
  return out
}

// --- Staff (admins y baneos) en su propio archivo ---

const cleanAdminList = (raw) =>
  Array.isArray(raw)
    ? Array.from(
        new Set(raw.map((entry) => text(entry, 32).toLowerCase()).filter((entry) => entry && isGamertag(entry))),
      ).slice(0, 50)
    : []

const cleanBanList = (raw) => (Array.isArray(raw) ? raw.slice(0, 1000).map(cleanBan).filter(Boolean) : [])

let staffCache = { at: 0, ok: false, missing: true, admins: [], bans: [], updatedAt: '' }

/** Copia del staff en KV: se lee y se escribe al instante, sin CDN de por medio. */
const STAFF_KV_KEY = 'staff/current'

/**
 * Texto del archivo de staff: primero la URL sin fijar a una revisión (con `t=`
 * para saltarse la CDN, así siempre llega la última versión) y, solo si eso
 * falla, la resolución por la API (archivo recién creado).
 */
async function readStaffText(env) {
  try {
    const res = await fetch(`${STAFF_RAW_URL}?t=${Date.now()}`, {
      headers: { 'User-Agent': 'KaferProjects-Relay', Accept: 'application/json' },
      cache: 'no-store',
    })
    if (res.ok) return await res.text()
  } catch {}
  try {
    return await readGistText(env, STAFF_FILENAME, STAFF_RAW_URL)
  } catch {
    return null
  }
}

/** Admins y baneos ya limpios de un JSON cualquiera (KV, Gist o documento). */
const staffFrom = (parsed) => ({
  admins: cleanAdminList(parsed?.admins),
  bans: cleanBanList(parsed?.bans),
  updatedAt: text(parsed?.updatedAt, 40),
})

/** Staff desde KV: lo último que publicó este relay, visible al instante. */
async function readStaffKv(env) {
  if (!env.FILES) return null
  try {
    const raw = await env.FILES.get(STAFF_KV_KEY)
    return raw ? staffFrom(JSON.parse(raw)) : null
  } catch {
    return null
  }
}

/** Staff desde el archivo del Gist (respaldo durable). */
async function readStaffGist(env) {
  try {
    const body = await readStaffText(env)
    return body && body.trim() ? staffFrom(JSON.parse(body)) : null
  } catch {
    return null
  }
}

/** De varias copias se queda la más reciente (los ISO-8601 se comparan solos). */
const newestStaff = (...list) =>
  list.reduce((best, item) => (item && (!best || item.updatedAt > best.updatedAt) ? item : best), null)

/**
 * Staff actual (admins y baneos). `force` salta la caché corta del isolate.
 *
 * Se leen KV y el Gist a la vez y gana la más nueva. La URL del Gist pasa por
 * una CDN que tarda minutos en reflejar una escritura: usándola sola, el
 * sondeo de 2 s devolvía la lista anterior y el administrador recién añadido
 * "desaparecía" y volvía a aparecer unos segundos después.
 */
async function readStaff(env, force = false) {
  const ttl = staffCache.missing ? STAFF_FALLBACK_TTL : STAFF_TTL
  if (!force && staffCache.ok && Date.now() - staffCache.at < ttl) return staffCache

  const [kv, gist] = await Promise.all([readStaffKv(env), readStaffGist(env)])
  // Lo ya servido (p. ej. lo que este isolate acaba de publicar) entra en la
  // comparación: una fuente atrasada nunca deshace un cambio confirmado.
  const served =
    staffCache.ok && !staffCache.missing
      ? { admins: staffCache.admins, bans: staffCache.bans, updatedAt: staffCache.updatedAt }
      : null
  const best = newestStaff(kv, gist, served)
  if (best) {
    staffCache = { at: Date.now(), ok: true, missing: false, ...best }
    return staffCache
  }

  // Sin archivo ni KV: el staff sigue dentro del documento compartido. Se
  // cachea más tiempo para no leer 20 MB en cada sondeo.
  try {
    const doc = await readDoc(env)
    staffCache = {
      at: Date.now(),
      ok: true,
      missing: true,
      admins: cleanAdminList(doc.admins),
      bans: cleanBanList(doc.bans),
      updatedAt: text(doc.updatedAt, 40),
    }
  } catch {
    staffCache = { ...staffCache, at: Date.now() }
  }
  return staffCache
}

/** Escribe SOLO el archivo del staff (unos pocos bytes). */
async function writeStaff(env, admins, bans) {
  const payload = { updatedAt: new Date().toISOString(), admins, bans }
  const res = await fetch(`https://api.github.com/gists/${GIST_ID}`, {
    method: 'PATCH',
    headers: {
      ...GITHUB_HEADERS,
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ files: { [STAFF_FILENAME]: { content: JSON.stringify(payload, null, 2) } } }),
  })
  if (!res.ok) throw new Error(`github-write-${res.status}`)
  // El listado de archivos del Gist cambió: hay que volver a resolverlo.
  gistMeta.etag = null
  // Copia en KV: la URL del Gist tarda minutos en actualizarse, así que sin
  // esta copia el sondeo inmediato devolvía la lista anterior y el cambio
  // parecía deshacerse.
  if (env.FILES) {
    try {
      await env.FILES.put(STAFF_KV_KEY, JSON.stringify(payload))
    } catch {}
  }
  staffCache = { at: Date.now(), ok: true, missing: false, admins, bans, updatedAt: payload.updatedAt }
  return payload
}

/**
 * Actualiza el documento compartido EN SEGUNDO PLANO. Los builds antiguos
 * siguen leyendo admins y baneos de ahí; el cambio no puede bloquear la
 * respuesta (20 MB) así que se hace después de responder.
 */
async function syncStaffIntoDoc(env, admins, bans) {
  try {
    await mutate(env, (doc) => {
      const same =
        JSON.stringify(cleanAdminList(doc.admins)) === JSON.stringify(admins) &&
        JSON.stringify(cleanBanList(doc.bans)) === JSON.stringify(bans)
      return same ? null : { ...doc, admins, bans }
    })
  } catch {}
}

function cleanInstance(raw, previous) {
  if (!raw || typeof raw !== 'object') return null
  const id = text(raw.id, 80)
  const name = text(raw.name, 64)
  const ip = text(raw.ip, 255)
  if (!id || !name || !ip) return null
  const prev = previous && typeof previous === 'object' ? previous : null
  const inst = {
    id,
    name,
    ip,
    port: text(raw.port, 8) || '19132',
    banner: mediaOrKeep(raw.banner, prev?.banner),
    icon: mediaOrKeep(raw.icon, prev?.icon),
  }
  const description = text(raw.description, 500)
  const background = mediaOrKeep(raw.background, prev?.background)
  const createdBy = text(raw.createdBy, 32)
  if (description) inst.description = description
  if (background) inst.background = background
  if (createdBy) inst.createdBy = createdBy
  if (raw.available === false) inst.available = false
  if (raw.pinned) inst.pinned = true
  if (typeof raw.buttonColor === 'string' && /^#[0-9a-f]{6}$/i.test(raw.buttonColor.trim())) {
    inst.buttonColor = raw.buttonColor.trim().toLowerCase()
  }
  if (raw.button && typeof raw.button === 'object') inst.button = raw.button
  if (Array.isArray(raw.addons)) inst.addons = raw.addons.slice(0, 20)
  if (!inst.addons && raw.addon && typeof raw.addon === 'object') inst.addon = raw.addon
  // Código privado de la instancia (ABCD-1234) y marca de privacidad: sin
  // ellos el launcher no podría resolver las instancias añadidas por código.
  const code = text(raw.code, 9).toUpperCase()
  if (/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) inst.code = code
  if (raw.private === true) inst.private = true
  if (raw.updatedAt) inst.updatedAt = iso(raw.updatedAt, new Date().toISOString())
  if (raw.deletedAt) inst.deletedAt = iso(raw.deletedAt, new Date().toISOString())
  return inst
}

/** Misma fusión que usa el launcher: tombstones y `updatedAt` más reciente. */
function mergeInstances(view, remote) {
  const byId = new Map()
  const put = (server) => {
    const id = String(server?.id || '')
    if (!id) return
    const current = byId.get(id)
    if (!current) {
      byId.set(id, server)
      return
    }
    const currentDeleted = Boolean(current.deletedAt)
    const nextDeleted = Boolean(server.deletedAt)
    if (currentDeleted || nextDeleted) {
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
  for (const server of view) put(server)
  for (const server of remote) put(server)
  return [...byId.values()].filter(
    (server) => !server.deletedAt || Date.now() - (Date.parse(server.deletedAt) || 0) < TOMBSTONE_TTL,
  )
}

// --- Operaciones ---

function opAccounts(doc, body) {
  const list = Array.isArray(body.accounts) ? body.accounts.slice(0, 10) : []
  const existing = new Set(doc.accounts.map((a) => text(a.gamertag, 32).toLowerCase()))
  const added = []
  for (const raw of list) {
    const account = cleanAccount(raw)
    if (!account) continue
    const key = account.gamertag.toLowerCase()
    if (existing.has(key)) continue
    existing.add(key)
    added.push(account)
  }
  if (added.length === 0) return null
  if (doc.accounts.length + added.length > LIMITS.accounts) return null
  return { ...doc, accounts: [...doc.accounts, ...added] }
}

function opProfiles(doc, body) {
  const list = Array.isArray(body.profiles) ? body.profiles.slice(0, 5) : []
  const incoming = list.map(cleanProfile).filter(Boolean)
  if (incoming.length === 0) return null
  let changed = false
  const byKey = new Map(doc.profiles.map((p) => [text(p.gamertag, 32).toLowerCase(), p]))
  for (const profile of incoming) {
    const key = profile.gamertag.toLowerCase()
    const current = byKey.get(key)
    // Solo se acepta un perfil más reciente que el guardado.
    if (current && (Date.parse(current.updatedAt || '') || 0) > (Date.parse(profile.updatedAt) || 0)) {
      continue
    }
    byKey.set(key, profile)
    changed = true
  }
  if (!changed) return null
  const profiles = [...byKey.values()]
  if (profiles.length > LIMITS.profiles) return null
  return { ...doc, profiles }
}

function opInstances(doc, body) {
  const list = Array.isArray(body.instances) ? body.instances.slice(0, 50) : []
  const previous = new Map((doc.instances || []).map((entry) => [entry.id, entry]))
  const incoming = list.map((raw) => cleanInstance(raw, previous.get(raw?.id))).filter(Boolean)
  if (incoming.length === 0) return null
  const before = JSON.stringify(doc.instances)
  const instances = mergeInstances(incoming, doc.instances)
  if (instances.length > LIMITS.instances) return null
  if (JSON.stringify(instances) === before) return null
  return { ...doc, instances }
}

// Baúl cifrado de instancias privadas por cuenta. El relay solo ve ciphertext:
// la clave AES-GCM se deriva de la contraseña y nunca sale del dispositivo.
function cleanVault(raw) {
  if (!raw || typeof raw !== 'object') return null
  const owner = text(raw.owner, 32)
  if (!isGamertag(owner)) return null
  const payload = raw.payload && typeof raw.payload === 'object' ? raw.payload : null
  if (!payload) return null
  const iv = text(payload.iv, 64)
  const data = text(payload.data, 4_500_000)
  if (!iv || !data) return null
  return {
    owner,
    updatedAt: iso(raw.updatedAt, new Date().toISOString()),
    payload: { v: 1, alg: 'AES-GCM', iv, data },
  }
}

function opVault(doc, body) {
  const entry = cleanVault(body)
  if (!entry) return null
  const key = entry.owner.toLowerCase()
  const vaults = Array.isArray(doc.vaults) ? doc.vaults : []
  const current = vaults.find((v) => text(v?.owner, 32).toLowerCase() === key)
  if (current && (Date.parse(current.updatedAt || '') || 0) > (Date.parse(entry.updatedAt) || 0)) {
    return null
  }
  if (current && current.payload?.iv === entry.payload.iv && current.payload?.data === entry.payload.data) {
    return null
  }
  return {
    ...doc,
    vaults: [...vaults.filter((v) => text(v?.owner, 32).toLowerCase() !== key), entry].slice(0, 50),
  }
}

function opCodeUse(doc, body) {
  const codeId = text(body.codeId, 80)
  const gamertag = text(body.gamertag, 32) || 'Sin sesión'
  if (!codeId) return null
  let changed = false
  const codes = doc.codes.map((entry) => {
    if (!entry || entry.id !== codeId) return entry
    const now = Date.now()
    if (entry.expiresAt && Date.parse(entry.expiresAt) <= now) return entry
    const uses = Number(entry.uses) || 0
    const maxUses = Number(entry.maxUses) || 0
    if (maxUses > 0 && uses >= maxUses) return entry
    changed = true
    const usedBy = Array.isArray(entry.usedBy) ? entry.usedBy : []
    return {
      ...entry,
      uses: uses + 1,
      usedBy: [...usedBy, { gamertag, at: new Date().toISOString() }].slice(-LIMITS.usedBy),
    }
  })
  if (!changed) return null
  return { ...doc, codes }
}

const IMAGE_TAG = /^[A-Za-z0-9_ .-]{1,32}$/

// Descarga la textura/avatar del jugador desde los servicios de skins. Al
// servirse desde el relay, Android no depende de CORS ni del user-agent del
// WebView y recibe exactamente la skin actual de Minecraft.
function pngBytes(dataUrl) {
  const comma = String(dataUrl || '').indexOf(',')
  if (comma < 0) return null
  try {
    const binary = atob(dataUrl.slice(comma + 1))
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
    return bytes
  } catch {
    return null
  }
}

async function cachedImage(ctx, upstream) {
  let cache = null
  try {
    cache = typeof caches !== 'undefined' ? caches.default : null
  } catch {}
  const key = new Request(upstream, { method: 'GET' })
  if (cache) {
    try {
      const hit = await cache.match(key)
      if (hit) return hit
    } catch {}
  }
  const res = await fetch(upstream, {
    headers: { 'User-Agent': 'KaferProjects-Relay', Accept: 'image/png,image/*' },
    redirect: 'follow',
  })
  if (!res.ok) return null
  const headers = new Headers({
    'content-type': res.headers.get('content-type') || 'image/png',
    'cache-control': 'public, max-age=21600',
    'access-control-allow-origin': '*',
  })
  const out = new Response(res.body, { status: 200, headers })
  if (cache) {
    try {
      ctx.waitUntil(cache.put(key, out.clone()))
    } catch {}
  }
  return out
}

/**
 * JSON cacheado (6 h). Lo usa para resolver la skin de Bedrock: mc-api.io
 * devuelve la URL de la textura en `decodedTexture.textures.SKIN.url`.
 */
async function cachedJson(ctx, upstream) {
  let cache = null
  try {
    cache = typeof caches !== 'undefined' ? caches.default : null
  } catch {}
  const key = new Request(upstream, { method: 'GET' })
  if (cache) {
    try {
      const hit = await cache.match(key)
      if (hit) return await hit.json()
    } catch {}
  }
  const res = await fetch(upstream, {
    headers: { 'User-Agent': 'KaferProjects-Relay', Accept: 'application/json' },
    redirect: 'follow',
  })
  if (!res.ok) return null
  const text = await res.text()
  let doc = null
  try {
    doc = JSON.parse(text)
  } catch {
    return null
  }
  if (cache) {
    try {
      ctx.waitUntil(
        cache.put(
          key,
          new Response(text, {
            status: 200,
            headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=21600' },
          }),
        ),
      )
    } catch {}
  }
  return doc
}

/**
 * URL de la textura real de una cuenta de Bedrock (por gamertag o XUID).
 * Es la única API pública que sirve skins de Bedrock por nombre; la de mc-heads
 * solo conoce cuentas de Java, así que para Bedrock devolvía la skin de otro.
 */
async function bedrockSkinUrl(tag, xuid) {
  const ident = tag && IMAGE_TAG.test(tag)
    ? `${encodeURIComponent(tag)}/BEDROCK`
    : /^\d{5,24}$/.test(String(xuid || ''))
      ? encodeURIComponent(String(xuid))
      : ''
  if (!ident) return ''
  const doc = await cachedJson(`https://mc-api.io/profile/${ident}`)
  return String(doc?.decodedTexture?.textures?.SKIN?.url || '').replace(/^http:/, 'https:')
}

async function readBody(request) {
  const length = Number(request.headers.get('content-length') || 0)
  if (length > MAX_BODY) throw new Error('payload-too-large')
  const raw = await request.text()
  if (raw.length > MAX_BODY) throw new Error('payload-too-large')
  try {
    return raw ? JSON.parse(raw) : {}
  } catch {
    throw new Error('bad-json')
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url)
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })

    if (url.pathname === '/health') {
      return json({ ok: true, configured: Boolean(env.GITHUB_TOKEN), service: 'kafer-relay' })
    }

    // Skin/avatar actual del jugador, sin CORS ni user-agent del WebView.
    if (url.pathname === '/v1/skin' || url.pathname === '/v1/avatar') {
      const tag = text(url.searchParams.get('tag'), 32)
      const xuid = text(url.searchParams.get('xuid'), 24)
      const avatar = url.pathname === '/v1/avatar'
      // `stored=1`: solo la textura propia de la cuenta. Si no hay ninguna se
      // responde 404 en lugar de una skin genérica de mc-heads, que hacía que el
      // móvil pintara Steve y pareciera que el gamertag no servía.
      const storedOnly = url.searchParams.get('stored') === '1'
      // 1) Skin guardada por el PC de la cuenta (catálogo en su propio archivo).
      if (!avatar) {
        try {
          const saved = await storedSkin(env, tag, xuid)
          const bytes = saved ? pngBytes(saved) : null
          if (bytes) {
            return new Response(bytes, {
              headers: {
                ...CORS,
                'content-type': 'image/png',
                'cache-control': 'public, max-age=60',
              },
            })
          }
        } catch {}
      }
      if (storedOnly) return json({ error: 'no-stored-skin' }, 404)
      // 2) Skin real de Bedrock por gamertag/XUID (mc-api.io). mc-heads solo
      //    conoce cuentas de Java: para un nombre de Bedrock devolvía la skin
      //    de otro jugador y parecía que el gamertag no se detectaba.
      if (IMAGE_TAG.test(tag) || /^\d{5,24}$/.test(xuid)) {
        try {
          if (avatar) {
            const head = IMAGE_TAG.test(tag)
              ? `https://mc-api.io/render/HEAD/${encodeURIComponent(tag)}/BEDROCK?size=128`
              : `https://mc-api.io/render/HEAD/${encodeURIComponent(xuid)}?size=128`
            const rendered = await cachedImage(ctx, head)
            if (rendered) return rendered
          } else {
            const texture = await bedrockSkinUrl(tag, xuid)
            if (texture) {
              const image = await cachedImage(ctx, texture)
              if (image) return image
            }
          }
        } catch {}
      }
      // 3) Último recurso: mc-heads (solo sirve si el nombre existe en Java).
      let upstream = ''
      if (IMAGE_TAG.test(tag)) {
        upstream = avatar
          ? `https://mc-heads.net/avatar/${encodeURIComponent(tag)}/128`
          : `https://mc-heads.net/skin/${encodeURIComponent(tag)}`
      } else if (/^\d{5,24}$/.test(xuid)) {
        upstream = avatar
          ? `https://mc-api.io/render/FACE/${encodeURIComponent(xuid)}?size=128`
          : `https://mc-api.io/skin/${encodeURIComponent(xuid)}`
      }
      if (!upstream) return json({ error: 'bad-tag' }, 400)
      try {
        const image = await cachedImage(ctx, upstream)
        if (!image) return json({ error: 'not-found' }, 404)
        return image
      } catch {
        return json({ error: 'network' }, 502)
      }
    }

    // Lectura pública: no necesita token y evita la caché de la CDN.
    if (url.pathname === '/config' && request.method === 'GET') {
      try {
        let body = await readGistText(env, FILENAME, RAW_URL)
        if (!body) return json({ error: 'github-404' }, 502)
        // El catálogo de skins no viaja en el documento sondeado cada 3 s.
        if (body.includes('"skins"')) {
          try {
            const doc = JSON.parse(body)
            delete doc.skins
            body = JSON.stringify(doc)
          } catch {}
        }
        return new Response(body, {
          headers: {
            ...CORS,
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          },
        })
      } catch {
        return json({ error: 'network' }, 502)
      }
    }

    // Catálogo de skins: escribe SOLO `kafer-skins.json`, sin tocar el documento
    // compartido y sin devolverlo en la respuesta.
    if (url.pathname === '/v1/skins') {
      if (request.method !== 'POST') return json({ error: 'method-not-allowed' }, 405)
      if (!env.GITHUB_TOKEN) return json({ error: 'relay-not-configured' }, 503)
      const ip = request.headers.get('cf-connecting-ip') || 'unknown'
      if (rateLimited(ip)) return json({ error: 'rate-limited' }, 429)
      let body
      try {
        body = await readBody(request)
      } catch (error) {
        return json({ error: error.message || 'bad-request' }, 413)
      }
      try {
        const result = await saveSkinCatalog(env, body)
        if (result.legacy) ctx.waitUntil(stripLegacySkins(env))
        return json({ ok: true, changed: result.changed, count: result.count })
      } catch (error) {
        return json({ error: error.message || 'relay-error' }, 502)
      }
    }

    // Packs de instancia (.mcaddon/.mcpack) en R2: la app los sube una vez y
    // cualquier dispositivo los descarga por URL al entrar a la instancia.
    if (url.pathname === '/v1/pack') {
      if (!env.FILES) return json({ error: 'storage-not-configured' }, 503)
      if (request.method !== 'POST') return json({ error: 'method-not-allowed' }, 405)
      const ip = request.headers.get('cf-connecting-ip') || 'unknown'
      if (rateLimited(ip)) return json({ error: 'rate-limited' }, 429)
      const declared = Number(request.headers.get('content-length') || 0)
      if (declared > MAX_PACK) return json({ error: 'payload-too-large' }, 413)
      const name = safePackName(url.searchParams.get('name'))
      if (!name) return json({ error: 'bad-name' }, 400)
      let bytes
      try {
        bytes = await request.arrayBuffer()
      } catch {
        return json({ error: 'bad-body' }, 400)
      }
      if (!bytes || bytes.byteLength === 0) return json({ error: 'bad-body' }, 400)
      if (bytes.byteLength > MAX_PACK) return json({ error: 'payload-too-large' }, 413)
      const digest = await sha256Hex(bytes)
      const key = `packs/${digest}`
      try {
        await env.FILES.put(key, bytes, {
          httpMetadata: { contentType: 'application/octet-stream' },
          customMetadata: { name, size: String(bytes.byteLength) },
        })
      } catch {
        return json({ error: 'storage-error' }, 502)
      }
      return json({
        ok: true,
        key,
        sha256: digest,
        size: bytes.byteLength,
        name,
        // El nombre va en la ruta para que el launcher deduzca la extensión
        // (.mcaddon / .mcpack) al descargarlo en el móvil.
        url: `${url.origin}/v1/pack/${digest}/${encodeURIComponent(name)}`,
      })
    }

    // Imágenes públicas de instancia (icono/banner) usadas por el rich presence
    // de Discord, que solo acepta URLs https. Se guardan en R2 con su tipo real.
    if (url.pathname === '/v1/image') {
      if (!env.FILES) return json({ error: 'storage-not-configured' }, 503)
      if (request.method !== 'POST') return json({ error: 'method-not-allowed' }, 405)
      const ip = request.headers.get('cf-connecting-ip') || 'unknown'
      if (rateLimited(ip)) return json({ error: 'rate-limited' }, 429)
      const declared = Number(request.headers.get('content-length') || 0)
      if (declared > MAX_IMAGE) return json({ error: 'payload-too-large' }, 413)
      let bytes
      try {
        bytes = new Uint8Array(await request.arrayBuffer())
      } catch {
        return json({ error: 'bad-body' }, 400)
      }
      if (!bytes || bytes.byteLength === 0) return json({ error: 'bad-body' }, 400)
      if (bytes.byteLength > MAX_IMAGE) return json({ error: 'payload-too-large' }, 413)
      const type = imageType(bytes)
      if (!type) return json({ error: 'not-an-image' }, 415)
      const digest = await sha256Hex(bytes)
      const key = `images/${digest}.${type.ext}`
      try {
        await env.FILES.put(key, bytes, {
          httpMetadata: { contentType: type.mime },
          customMetadata: { size: String(bytes.byteLength) },
        })
      } catch {
        return json({ error: 'storage-error' }, 502)
      }
      return json({ ok: true, sha256: digest, size: bytes.byteLength, url: `${url.origin}/v1/image/${digest}.${type.ext}` })
    }

    if (url.pathname.startsWith('/v1/image/')) {
      if (!env.FILES) return json({ error: 'storage-not-configured' }, 503)
      const name = text(url.pathname.slice('/v1/image/'.length).split('/')[0], 80)
      const match = /^([0-9a-f]{64})\.(png|jpg|gif|webp|avif)$/.exec(name)
      if (!match) return json({ error: 'not-found' }, 404)
      // FILES es un binding de KV: `get` devuelve el valor directamente (no un
      // objeto con `.body` como R2). Sin el tipo `arrayBuffer` se leería como
      // texto y la imagen llegaría vacía.
      const bytes = await env.FILES.get(`images/${name}`, 'arrayBuffer')
      if (!bytes) return json({ error: 'not-found' }, 404)
      const mime = {
        png: 'image/png',
        jpg: 'image/jpeg',
        gif: 'image/gif',
        webp: 'image/webp',
        avif: 'image/avif',
      }[match[2]]
      return new Response(bytes, {
        status: 200,
        headers: {
          ...CORS,
          'content-type': mime,
          'content-length': String(bytes.byteLength),
          'cache-control': 'public, max-age=31536000, immutable',
          etag: `"${match[1]}"`,
        },
      })
    }

    if (url.pathname.startsWith('/v1/pack/')) {
      if (!env.FILES) return json({ error: 'storage-not-configured' }, 503)
      const rest = url.pathname.slice('/v1/pack/'.length)
      const digest = text(rest.split('/')[0], 64)
      if (!/^[0-9a-f]{64}$/.test(digest)) return json({ error: 'not-found' }, 404)
      // FILES es KV (ver arriba): se lee como bytes y el nombre del archivo
      // vive en los metadatos, que `head` sí devuelve.
      const key = `packs/${digest}`
      const bytes = await env.FILES.get(key, 'arrayBuffer')
      if (!bytes) return json({ error: 'not-found' }, 404)
      const head = await env.FILES.head(key)
      const headers = {
        ...CORS,
        'content-type': 'application/octet-stream',
        'content-length': String(bytes.byteLength),
        'cache-control': 'public, max-age=31536000, immutable',
        etag: `"${digest}"`,
      }
      const name = head?.metadata?.name
      if (name) headers['content-disposition'] = `attachment; filename="${name.replace(/["\\]/g, '')}"`
      return new Response(bytes, { status: 200, headers })
    }

    // Staff (admins y baneos): se guarda en su propio archivo (unos pocos
    // bytes), así que leer y escribir es inmediato. Antes se leía y se
    // devolvía el documento completo (más de 20 MB con los banners de las
    // instancias): el sondeo se cortaba por tiempo y el panel no podía
    // publicar el cambio.
    if (url.pathname === '/v1/staff') {
      // Lectura ligera: solo admins y baneos, siempre frescos.
      if (request.method === 'GET') {
        try {
          const staff = await readStaff(env)
          // Sin lectura posible se responde error (no listas vacías): el
          // cliente conserva la última copia conocida en vez de creer que
          // ya no hay administradores ni baneos.
          if (!staff.ok) return json({ error: 'staff-unavailable' }, 503)
          return json({ ok: true, admins: staff.admins, bans: staff.bans, updatedAt: staff.updatedAt })
        } catch {
          return json({ error: 'network' }, 502)
        }
      }
      const ipStaff = request.headers.get('cf-connecting-ip') || 'unknown'
      if (rateLimited(ipStaff)) return json({ error: 'rate-limited' }, 429)
      let staffBody
      try {
        staffBody = await readBody(request)
      } catch (error) {
        return json({ error: error.message || 'bad-request' }, 413)
      }
      try {
        const actor = text(staffBody?.actor, 32).toLowerCase()
        const current = await readStaff(env, true)
        // Sin lectura no se puede autorizar ni fusionar: se rechaza en lugar
        // de publicar a ciegas sobre una lista desconocida.
        if (!current.ok) return json({ error: 'staff-unavailable' }, 503)
        const currentAdmins = cleanAdminList(current.admins)
        const allowed = new Set([...ROOT_ADMINS, ...currentAdmins])
        if (!actor || !allowed.has(actor)) return json({ error: 'not-authorized' }, 403)

        const admins = cleanAdminList(staffBody?.admins)
        const bans = cleanBanList(staffBody?.bans)

        // Solo el dueño raíz puede dar de baja a un administrador: los admins
        // del panel gestionan baneos y usuarios, pero no quitan a otro admin.
        const removed = currentAdmins.filter((entry) => !admins.includes(entry))
        if (removed.length > 0 && !ROOT_ADMINS.includes(actor)) {
          return json({ error: 'only-root-can-remove-admins' }, 403)
        }

        const changed =
          JSON.stringify(currentAdmins) !== JSON.stringify(admins) ||
          JSON.stringify(cleanBanList(current.bans)) !== JSON.stringify(bans)
        if (!changed) return json({ ok: true, changed: false, admins, bans, updatedAt: current.updatedAt })

        const saved = await writeStaff(env, admins, bans)
        // Los builds antiguos leen el staff del documento compartido: se
        // actualiza en segundo plano para que también ellos vean el cambio.
        ctx.waitUntil(syncStaffIntoDoc(env, admins, bans))
        return json({ ok: true, changed: true, admins: saved.admins, bans: saved.bans, updatedAt: saved.updatedAt })
      } catch (error) {
        return json({ error: error.message || 'relay-error' }, 502)
      }
    }

    const routes = {
      '/v1/accounts': opAccounts,
      '/v1/profiles': opProfiles,
      '/v1/instances': opInstances,
      '/v1/vault': opVault,
      '/v1/codes/use': opCodeUse,
    }
    const operation = routes[url.pathname]
    if (!operation) return json({ error: 'not-found' }, 404)
    if (request.method !== 'POST') return json({ error: 'method-not-allowed' }, 405)
    if (!env.GITHUB_TOKEN) return json({ error: 'relay-not-configured' }, 503)

    const ip = request.headers.get('cf-connecting-ip') || 'unknown'
    if (rateLimited(ip)) return json({ error: 'rate-limited' }, 429)

    let body
    try {
      body = await readBody(request)
    } catch (error) {
      return json({ error: error.message || 'bad-request' }, 413)
    }

    try {
      const result = await mutate(env, (doc) => operation(doc, body))
      return json({ ok: true, changed: result.changed, config: result.doc })
    } catch (error) {
      return json({ error: error.message || 'relay-error' }, 502)
    }
  },
}
