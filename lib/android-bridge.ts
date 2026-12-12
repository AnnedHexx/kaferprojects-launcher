'use client'

import { reportError, trackBridgeError, trackJoin, trackPing } from '@/lib/telemetry'

/**
 * Puente para la app Android (Capacitor).
 * Define window.ekoLauncher con la misma interfaz que usa el launcher de Windows,
 * pero apoyándose en el plugin nativo EkoNative.
 * En Windows/Electron no hace nada: el preload ya define el puente real.
 */

type NativePlugin = {
  pingServer: (options: { ip: string; port?: number }) => Promise<Record<string, unknown>>
  openMinecraft: (options: { ip?: string; port?: number }) => Promise<Record<string, unknown>>
  httpRequest: (options: {
    url: string
    method?: string
    headers?: Record<string, string>
    body?: string
  }) => Promise<Record<string, unknown>>
  fetchImage: (options: { url: string }) => Promise<{ dataUrl?: string }>
  openExternal: (options: { url: string }) => Promise<unknown>
  getSystemInfo: () => Promise<Record<string, unknown>>
  isAppForeground: () => Promise<{ active?: boolean }>
  notifyUser: (options: { title: string; body: string; icon?: string }) => Promise<unknown>
}

/** ¿Estamos en la app Android? Capacitor puede marcar la plataforma después del primer render. */
export function isAndroidPlatform(): boolean {
  if (typeof document === 'undefined') return false
  if (document.documentElement.dataset.platform === 'android') return true
  const cap = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor
  try {
    return Boolean(cap?.isNativePlatform?.())
  } catch {
    return false
  }
}

/**
 * Estado real de primer plano que envía Android (onResume/onPause).
 * En Android `document.hasFocus()` sigue siendo true en segundo plano, así que no sirve.
 * Devuelve null mientras no se conozca (primer render, o Windows).
 */
let nativeForeground: boolean | null = null

export function isAndroidAppActive(): boolean | null {
  return nativeForeground
}

if (typeof window !== 'undefined') {
  window.addEventListener('eko:native-app-state', (event) => {
    const active = (event as CustomEvent<{ active?: boolean }>).detail?.active
    if (typeof active === 'boolean') nativeForeground = active
  })
}

/** Avisa cuando Cambia la plataforma detectada (Capacitor se marca tarde). */
export function subscribeToPlatform(callback: () => void): () => void {
  if (typeof document === 'undefined') return () => {}
  const observer = new MutationObserver(() => callback())
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-platform'] })
  return () => observer.disconnect()
}

function install(attempt = 0) {
  if (typeof window === 'undefined') return
  const cap = (window as unknown as { Capacitor?: any }).Capacitor
  if (!cap) {
    if (attempt < 25) window.setTimeout(() => install(attempt + 1), 120)
    return
  }
  if (typeof cap.isNativePlatform === 'function' && !cap.isNativePlatform()) return
  // Marca el documento para que el CSS aplique los ajustes de pantalla de móvil
  // y para que la interfaz reaccione aunque Capacitor llegue después del render.
  try {
    if (document.documentElement.dataset.platform !== 'android') {
      document.documentElement.setAttribute('data-platform', 'android')
    }
  } catch {}
  const plugin = cap.Plugins?.EkoNative as NativePlugin | undefined
  if (!plugin) {
    if (attempt < 25) window.setTimeout(() => install(attempt + 1), 120)
    return
  }
  if (window.ekoLauncher) return
  plugin
    .isAppForeground?.()
    .then((state) => {
      if (typeof state?.active === 'boolean') nativeForeground = state.active
    })
    .catch(() => {})

  window.ekoLauncher = {
    setActivity: () => {},
    clearActivity: () => {},
    setEnabled: () => {},
    onStatus: (callback) => {
      try {
        callback({ connected: false })
      } catch {}
      return () => {}
    },
    applySettings: () => {},
    chooseDownloadFolder: async () => null,
    getSystemInfo: async () => {
      try {
        return await plugin.getSystemInfo()
      } catch {
        return {}
      }
    },
    onSystemInfo: () => () => {},
    microsoftRequest: async (options) => {
      try {
        const result = await plugin.httpRequest(options)
        return result as { ok: boolean; status: number; data?: unknown; error?: string }
      } catch (error) {
        trackBridgeError('microsoftRequest', error, { url: options.url.slice(0, 120) })
        reportError(error, { bridge: 'microsoftRequest' })
        return {
          ok: false,
          status: 0,
          error: error instanceof Error ? error.message : 'Error de red',
        }
      }
    },
    fetchImage: async (url) => {
      try {
        const result = await plugin.fetchImage({ url })
        return result?.dataUrl || null
      } catch {
        return null
      }
    },
    pingServer: async (options) => {
      const port = Number(options.port) || 19132
      try {
        const result = (await plugin.pingServer({ ip: options.ip, port })) as {
          online?: boolean
          edition?: string
          dormant?: boolean
          definitive?: boolean
          playersUnknown?: boolean
          latencyMs?: number
        }
        trackPing(options.ip, port, result)
        // `dormant` = el servidor contestó que está apagado (Aternos). Es un dato
        // definitivo: con él JUGAR se bloquea igual que en PC.
        const definitive = Boolean(result?.definitive || result?.dormant)
        return { ...result, definitive } as never
      } catch (error) {
        trackBridgeError('pingServer', error, { host: options.ip, port })
        trackPing(options.ip, port, null)
        return { online: false }
      }
    },
    discoverServer: async (options) => ({ ip: options.host, servers: [] }),
    joinGame: async (options) => {
      const port = Number(options.port) || 19132
      trackJoin('solicitud al juego', { host: options.ip, port })
      try {
        const result = await plugin.openMinecraft({ ip: options.ip, port })
        const detail = result as { ok?: boolean; started?: boolean; redirected?: boolean; error?: string }
        trackJoin(detail.ok ? 'juego lanzado' : 'rechazado', {
          host: options.ip,
          port,
          iniciado: detail.started,
          redirigido: detail.redirected,
          error: detail.error,
        })
        return result as never
      } catch (error) {
        trackBridgeError('joinGame', error, { host: options.ip, port })
        reportError(error, { bridge: 'joinGame' })
        return { ok: false, error: 'launch-failed' as const }
      }
    },
    // En el móvil la skin se resuelve por gamertag (relay): nada de leer
    // archivos de Minecraft ni de pedir permisos de almacenamiento.
    getLocalSkin: async () => null,
    getAllLocalSkins: async () => [],
    openExternal: async (url) => {
      try {
        await plugin.openExternal({ url })
        return true
      } catch {
        return false
      }
    },
    minimizeWindow: () => {},
    notify: (payload) => {
      plugin.notifyUser(payload).catch(() => {})
    },
  }
}

install()
