import { normalizeConfig, type AdminConfig } from './admin-config'
import { isRemoteWriteEnabled } from './remote-config'

/**
 * Cliente del relay de escritura.
 *
 * El relay (carpeta `relay/`) guarda el token de GitHub y expone operaciones de
 * fusión por HTTP. Gracias a él, cualquier launcher (PC o Android) puede
 * registrar cuentas, publicar instancias y perfiles sin llevar credenciales
 * dentro del .exe/APK. El token en Ajustes > Admin sigue existiendo para las
 * acciones de administración (admins, baneos, códigos), que el relay no toca.
 */
const RELAY_URL_KEY = 'kafer.relay.url'

/** Endpoint público del relay. Se puede sobrescribir al compilar o en Admin. */
const DEFAULT_RELAY_URL = 'https://kaferprojects-relay.kaferprojects-launcher.workers.dev'

export function relayUrl(): string {
  const fallback = (process.env.NEXT_PUBLIC_KAFER_RELAY_URL || DEFAULT_RELAY_URL).trim().replace(/\/+$/, '')
  if (typeof window === 'undefined') return fallback
  try {
    const stored = String(window.localStorage.getItem(RELAY_URL_KEY) || '').trim().replace(/\/+$/, '')
    return stored || fallback
  } catch {
    return fallback
  }
}

/** Fija una URL de relay en este equipo ('' vuelve a la de fábrica). */
export function setRelayUrl(url: string) {
  if (typeof window === 'undefined') return
  try {
    const clean = String(url || '').trim().replace(/\/+$/, '')
    if (clean) window.localStorage.setItem(RELAY_URL_KEY, clean)
    else window.localStorage.removeItem(RELAY_URL_KEY)
  } catch {}
}

export function isRelayEnabled(): boolean {
  return Boolean(relayUrl())
}

/** ¿Este equipo puede publicar en la nube, por relay o con token de admin? */
export function isCloudWritable(): boolean {
  return isRelayEnabled() || isRemoteWriteEnabled()
}

export type RelayResult = {
  ok: boolean
  changed?: boolean
  config?: AdminConfig
  error?: string
  /** Código HTTP del fallo (0 = no hubo respuesta). Sirve para no reintentar
   *  errores permanentes como un 413 por un banner demasiado grande. */
  status?: number
}

export async function relayPost(path: string, body: unknown): Promise<RelayResult> {
  const base = relayUrl()
  if (!base) return { ok: false, error: 'relay-disabled' }
  const controller = new AbortController()
  // Los banners de instancia pueden pesar varios MB: 12 s no bastaban en móvil.
  const timer = setTimeout(() => controller.abort(), 45_000)
  try {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
      signal: controller.signal,
    })
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean
      changed?: boolean
      config?: unknown
      error?: string
    }
    if (!res.ok || data?.ok !== true) {
      return { ok: false, error: data?.error || `http-${res.status}`, status: res.status }
    }
    return {
      ok: true,
      changed: Boolean(data.changed),
      config: data.config ? normalizeConfig(data.config) : undefined,
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'network', status: 0 }
  } finally {
    clearTimeout(timer)
  }
}

/** Textura de skin actual servida por el relay (sin CORS ni user-agent del WebView). */
export function relaySkinUrl(
  gamertag?: string | null,
  xuid?: string | null,
  storedOnly = false,
): string {
  const base = relayUrl()
  const tag = String(gamertag || '').trim()
  const id = String(xuid || '').trim()
  if (!base) return ''
  // `storedOnly` pide SOLO la textura que guardó el PC de la cuenta: sin ese
  // flag el relay completa con la skin de mc-heads, que para un gamertag de
  // Bedrock es Steve y tapaba la skin real publicada en el perfil.
  const suffix = storedOnly ? '&stored=1' : ''
  // Se envían ambos: el relay prefiere la skin guardada por XUID y, si no la
  // tiene, resuelve por gamertag.
  if (tag && id)
    return `${base}/v1/skin?tag=${encodeURIComponent(tag)}&xuid=${encodeURIComponent(id)}${suffix}`
  if (tag) return `${base}/v1/skin?tag=${encodeURIComponent(tag)}${suffix}`
  if (id) return `${base}/v1/skin?xuid=${encodeURIComponent(id)}${suffix}`
  return ''
}

/** Avatar (cara ya recortada) servido por el relay. */
export function relayAvatarUrl(gamertag?: string | null, xuid?: string | null): string {
  const base = relayUrl()
  const tag = String(gamertag || '').trim()
  const id = String(xuid || '').trim()
  if (!base) return ''
  if (tag) return `${base}/v1/avatar?tag=${encodeURIComponent(tag)}`
  if (id) return `${base}/v1/avatar?xuid=${encodeURIComponent(id)}`
  return ''
}

/** Comprueba que el relay responde y si tiene el token configurado en el servidor. */
export async function relayHealth(): Promise<{ ok: boolean; configured: boolean; error?: string }> {
  const base = relayUrl()
  if (!base) return { ok: false, configured: false, error: 'relay-disabled' }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 8_000)
  try {
    const res = await fetch(`${base}/health`, { cache: 'no-store', signal: controller.signal })
    if (!res.ok) return { ok: false, configured: false, error: `http-${res.status}` }
    const data = (await res.json()) as { ok?: boolean; configured?: boolean }
    return { ok: data?.ok === true, configured: data?.configured === true }
  } catch (error) {
    return { ok: false, configured: false, error: error instanceof Error ? error.message : 'network' }
  } finally {
    clearTimeout(timer)
  }
}
