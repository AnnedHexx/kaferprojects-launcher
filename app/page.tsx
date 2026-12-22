'use client'

import { isAndroidPlatform } from '@/lib/android-bridge'
import { trackJoin, trackLogin } from '@/lib/telemetry'

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type Dispatch, type SetStateAction } from 'react'
import { ArrowDown, ArrowUp, Ban, Gamepad2, Pin, Play, Plus, Settings, Shield, Users, Wand2, X } from 'lucide-react'
import { AccessScreen, AuthProfile } from '@/components/access'
import { AdminPanel } from '@/components/admin-panel'
import { ProfileModal } from '@/components/profile-modal'
import { PlayProperties } from '@/components/play-customizer'
import { PlayButtonFace } from '@/components/play-button-face'
import { ServerAddModal } from '@/components/server-add-modal'
import { InstanceCodeModal } from '@/components/instance-code-modal'
import {
  findInstanceByCode,
  isValidInstanceCode,
  loadUnlockedInstanceIds,
  normalizeInstanceCode,
  saveUnlockedInstanceIds,
} from '@/lib/instance-codes'
import { SettingsModal, type SettingsTab } from '@/components/settings-modal'
import { SkinFace } from '@/components/skin-face'
import { clearDiscordActivity, setDiscordActivity, setDiscordEnabled } from '@/lib/discord'
import { publicPictureUrl } from '@/lib/presence-image'
import { EkoSettings, applyAppearance, loadSettings, normalizeSettings, saveSettings } from '@/lib/settings'
import { installUiSounds } from '@/lib/sfx'
import { ContextMenu, contextMenuIcons } from '@/components/context-menu'
import { isAdminGamertag } from '@/lib/roles'
import {
  banFor,
  isConfigAdmin,
  loadCachedConfig,
  saveCachedConfig,
  type AdminConfig,
  type BanEntry,
} from '@/lib/admin-config'
import { loadFriends } from '@/lib/social-store'
import { ensureJoinedAt, getProfile, mergeCloudProfiles, saveProfile } from '@/lib/profiles'
import { publishLocalSkins } from '@/lib/skins'
import { deleteAddonBlob } from '@/lib/addon-store'
import {
  CustomServer,
  type ServerAddon,
  clearJoinedServers,
  loadCustomServers,
  loadJoinedServerIds,
  lockServerVault,
  normalizeServers,
  saveCustomServers,
  saveJoinedServerIds,
  serverAddons,
  setVaultErrorHandler,
  unlockServerVault,
} from '@/lib/servers'
import { clearStoredSession, persistSession, restoreSession, syncLocalAccountsToCloud } from '@/lib/account-store'
import {
  applyRemoteChange,
  ensureRemoteTokenLoaded,
  fetchFreshConfig,
  fetchStaffConfig,
  isRemoteSyncEnabled,
  loadCachedStaff,
  mergeInstanceLists,
  resolveStaffSnapshot,
  saveCachedStaff,
} from '@/lib/remote-config'
import { resolveXuid } from '@/lib/microsoft-auth'
import { isCloudWritable, isRelayEnabled, relayPost } from '@/lib/relay'
import { offloadInstanceImages } from '@/lib/cloud-image'
import { decryptJson, encryptJson } from '@/lib/secure-crypto'
import {
  type PlayButtonConfig,
  normalizePlayButton,
  playButtonClassName,
  playButtonForServer,
  playButtonStyle,
} from '@/lib/play-button'

const loadingBatImage = './kp-logo.webp'
const loadingBackground = './kp-bg.webp'
const profileKey = 'eko.profile'
const pendingInstancesKey = 'kafer.pending.instances'

/** Cambios de instancias (altas o borrados) que la nube todavía no confirmó. */
function loadPendingInstances(): CustomServer[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = window.localStorage.getItem(pendingInstancesKey)
    const parsed = raw ? (JSON.parse(raw) as unknown) : []
    if (!Array.isArray(parsed)) return []
    return (parsed as CustomServer[]).filter((entry) => entry && typeof entry.id === 'string' && entry.id)
  } catch {
    return []
  }
}

/**
 * ¿Vale la pena reintentar este fallo al publicar?
 *
 * Solo los fallos de red (sin respuesta), los tiempos de espera, el límite de
 * peticiones y las caídas del servidor. Un 413 por un banner demasiado grande
 * o un 403 sin permiso no cambian por insistir: antes la cola los resubía cada
 * 30 s con todos sus megas.
 */
function isTransientPublishError(error: unknown): boolean {
  const status = Number((error as { status?: unknown } | null)?.status) || 0
  if (status > 0) return status === 408 || status === 425 || status === 429 || status >= 500
  const message = String((error as { message?: unknown } | null)?.message ?? error ?? '').toLowerCase()
  if (/http[- ]?5\d\d/.test(message)) return true
  if (/http[- ]?4\d\d|payload-too-large|not-admin|forbidden|unauthorized|bad-request|method-not-allowed/.test(message)) {
    return false
  }
  // Sin código: un error de fetch ("Failed to fetch", "Load failed", abortado
  // por tiempo) sí se reintenta.
  return /failed to fetch|network|load failed|time(d)? ?out|timed out|abort|offline|connection|econn|fetch/.test(message)
}

function savePendingInstances(list: CustomServer[]) {
  if (typeof window === 'undefined') return
  try {
    if (list.length === 0) window.localStorage.removeItem(pendingInstancesKey)
    else window.localStorage.setItem(pendingInstancesKey, JSON.stringify(list))
  } catch {}
}

/** Tope de imagen que admite el relay (MAX_MEDIA en relay/worker.js). */
const CLOUD_MEDIA_MAX = 3_000_000

function isTruncatedMedia(value: unknown): value is string {
  return typeof value === 'string' && value.length >= CLOUD_MEDIA_MAX
}

/**
 * Repara un documento que viene de la nube antes de aplicarlo al estado.
 *
 * El relay recorta a 3 M de caracteres las imágenes: un data URL cortado no
 * se decodifica y el fondo "desaparece" aunque el campo siga existiendo. Cada
 * imagen cortada se sustituye por la última copia buena conocida (estado
 * actual, baúl local o cola pendiente); si no la hay, se quita para no pintar
 * un trozo roto. También se recupera una imagen que la nube no trae mientras
 * la copia local no sea más vieja que la de la nube (así una borración hecha
 * en otro equipo no resucita).
 */
function healCloudMedia(config: AdminConfig, sources: CustomServer[][]): AdminConfig {
  const list = Array.isArray(config.instances) ? config.instances : []
  if (list.length === 0) return config
  const byId = new Map<string, CustomServer>()
  for (const source of sources) {
    for (const entry of source) {
      if (entry?.id && !byId.has(entry.id)) byId.set(entry.id, entry)
    }
  }
  const fields = ['background', 'banner', 'icon'] as const
  let changed = false
  const instances = list.map((entry) => {
    if (!entry) return entry
    const local = byId.get(entry.id)
    if (!local) return entry
    const cloudAt = Date.parse(entry.updatedAt || '') || 0
    const localAt = Date.parse(local.updatedAt || '') || 0
    const next: CustomServer = { ...entry }
    let touched = false
    for (const field of fields) {
      const cloudValue = next[field]
      const cloudBroken = isTruncatedMedia(cloudValue)
      const cloudMissing = typeof cloudValue !== 'string' || cloudValue === ''
      const localValue = local[field]
      const localGood = typeof localValue === 'string' && localValue !== '' && !isTruncatedMedia(localValue)
      if (cloudBroken) {
        // Cortado: solo sirve una copia buena; el trozo se descarta.
        if (localGood) next[field] = localValue
        else delete next[field]
        touched = true
      } else if (cloudMissing && localGood && localAt >= cloudAt) {
        // La nube no trae la imagen y la local es igual de reciente: se usa.
        next[field] = localValue
        touched = true
      }
    }
    if (touched) changed = true
    return touched ? next : entry
  })
  return changed ? { ...config, instances } : config
}

// Abre enlaces fuera del launcher. En Electron pasa por el proceso principal
// (que valida el dominio); en web usa una pestaña nueva.
function openExternalUrl(url: string) {
  if (typeof window === 'undefined') return
  if (window.ekoLauncher?.openExternal) {
    window.ekoLauncher.openExternal(url)
    return
  }
  window.open(url, '_blank', 'noopener,noreferrer')
}

/** Serializa un valor con las claves ordenadas (para comparar sin falsos negativos). */
function canonicalValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalValue).join(',')}]`
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const body = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalValue(record[key])}`)
      .join(',')
    return `{${body}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/**
 * Huella de una instancia con los campos que sincroniza la nube, normalizados
 * como lo hace el relay (los `false`/vacíos se omiten). Así una copia local y
 * la de la nube que solo difieren en campos que el relay descarta comparan igual.
 */
function instanceSignature(entry: CustomServer): string {
  const text = (value: unknown) => (String(value ?? '').trim() || null)
  return canonicalValue({
    name: text(entry.name),
    ip: text(entry.ip),
    port: text(entry.port) || '19132',
    banner: text(entry.banner),
    icon: text(entry.icon),
    description: text(entry.description),
    background: text(entry.background),
    available: entry.available === false ? false : null,
    pinned: entry.pinned ? true : null,
    buttonColor: entry.buttonColor ? String(entry.buttonColor).toLowerCase() : null,
    button: entry.button ?? null,
    addons: entry.addons && entry.addons.length > 0 ? entry.addons : entry.addon ?? null,
    deletedAt: text(entry.deletedAt),
  })
}

/**
 * Instancias públicas de este equipo que la nube no tiene (o que cambiaron
 * aquí después del último cambio remoto). Las demás no se suben.
 */
function pendingPublicInstances(local: CustomServer[], cloud: CustomServer[]): CustomServer[] {
  const byId = new Map(cloud.map((entry) => [entry.id, entry]))
  return local.filter((entry) => {
    if (entry.deletedAt) return false
    const remote = byId.get(entry.id)
    if (!remote) return true
    // Una tombstone remota gana siempre: reenviar la instancia no la revive.
    if (remote.deletedAt) return false
    const localAt = Date.parse(entry.updatedAt || '') || 0
    const remoteAt = Date.parse(remote.updatedAt || '') || 0
    if (localAt > remoteAt) return true
    if (localAt < remoteAt) return false
    // Misma fecha: solo se sube si el contenido difiere de verdad.
    return instanceSignature(entry) !== instanceSignature(remote)
  })
}

// Aviso de baneo. Se pinta ANTES de reiniciar el launcher para que el usuario
// llegue a leer el motivo: antes el launcher se quedaba en la pantalla de
// carga sin decir nada y parecía que se había roto.
function BannedScreen({ ban, onRestart }: { ban: BanEntry; onRestart: () => void }) {
  const reason = String(ban.reason || '').trim() || 'Sin motivo indicado'
  const parsed = ban.at ? new Date(ban.at) : null
  const when =
    parsed && !Number.isNaN(parsed.getTime())
      ? parsed.toLocaleString('es-ES', { dateStyle: 'long', timeStyle: 'short' })
      : ''
  return (
    <main className="banned-screen" role="alert" aria-label="Cuenta baneada">
      <div className="banned-card">
        <span className="banned-icon" aria-hidden="true">
          <Ban />
        </span>
        <h1>Has sido baneado</h1>
        <p className="banned-reason">
          Has sido baneado por: <strong>{reason}</strong>
        </p>
        {when && <p className="banned-when">Baneado el {when}</p>}
        <p className="banned-hint">
          Tu acceso al launcher está bloqueado. Si crees que es un error, habla con un administrador.
        </p>
        <button type="button" className="btn-primary" onClick={onRestart}>
          Reiniciar launcher
        </button>
      </div>
    </main>
  )
}

// Pantalla de arranque: el logo aparece hueco, se rellena como una barra y, al
// llegar al 100 %, muestra "Iniciando Launcher" durante 2 s antes de fundirse
// y dar paso al menú principal con un fade in.
function LoadingScreen({ duration, onFilled }: { duration: number | null; onFilled?: () => void }) {
  const [filled, setFilled] = useState(false)
  const [exiting, setExiting] = useState(false)
  const finished = useRef(false)
  const exitTimer = useRef<number | null>(null)

  const markFilled = useCallback(() => setFilled(true), [])

  // 100 % -> 2 s con el texto -> fundido de salida -> menú principal.
  const finish = useCallback(() => {
    if (finished.current) return
    finished.current = true
    if (!onFilled) return
    setExiting(true)
    exitTimer.current = window.setTimeout(() => onFilled(), 320)
  }, [onFilled])

  useEffect(() => {
    if (!filled) return
    const timer = window.setTimeout(finish, 2000)
    return () => window.clearTimeout(timer)
  }, [filled, finish])

  // Red de seguridad: si la animación no llega a disparar su final (por ejemplo
  // con el equipo muy cargado), no dejamos la pantalla bloqueada para siempre.
  useEffect(() => {
    if (!onFilled || !duration) return
    const timer = window.setTimeout(markFilled, duration + 2000)
    return () => window.clearTimeout(timer)
  }, [duration, markFilled, onFilled])

  useEffect(() => () => {
    if (exitTimer.current) window.clearTimeout(exitTimer.current)
  }, [])

  // El logo hace de silueta hueca y el color sube por dentro como agua.
  const logoMask = {
    maskImage: `url(${loadingBatImage})`,
    maskRepeat: 'no-repeat',
    maskSize: 'contain',
    maskPosition: 'center',
    WebkitMaskImage: `url(${loadingBatImage})`,
    WebkitMaskRepeat: 'no-repeat',
    WebkitMaskSize: 'contain',
    WebkitMaskPosition: 'center',
  } as CSSProperties

  return (
    <main
      className={`loading-screen${filled ? ' is-filled' : ''}${exiting ? ' is-exiting' : ''}`}
      style={{ backgroundImage: `url(${loadingBackground})` }}
      aria-label="Cargando KaferProjects Launcher"
    >
      <div
        className="loading-stage"
        style={{ '--boot-duration': `${duration ?? 4000}ms` } as CSSProperties}
      >
        <div
          className="loading-logo"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuetext={filled ? '100%' : undefined}
          style={logoMask}
        >
          <span className="loading-logo-empty" aria-hidden="true" />
          <span
            className="loading-logo-fill"
            aria-hidden="true"
            onAnimationEnd={(event) => {
              if (event.animationName === 'loading-water-fill') markFilled()
            }}
          />
          <span className="loading-logo-surface" aria-hidden="true" />
        </div>
        <span className={`loading-label${filled && onFilled ? ' is-visible' : ''}`} role="status" aria-live="polite">
          {filled && onFilled ? 'Iniciando Launcher' : ''}
        </span>
      </div>
    </main>
  )
}

type LauncherServer = {
  id: string
  name: string
  game: string
  image: string
  icon?: string
  status: 'online' | 'offline'
  ping: string
  custom?: boolean
  ip?: string
  port?: string
  description?: string
  background?: string
  available?: boolean
  pinned?: boolean
  buttonColor?: string
  button?: PlayButtonConfig
  addon?: ServerAddon
  addons?: ServerAddon[]
}

/**
 * Imagen grande del rich presence: la de la instancia (icono, banner o fondo) y,
 * si no hay ninguna que Discord pueda mostrar, el logo de la app.
 */
async function presencePicture(server?: LauncherServer | null): Promise<string> {
  for (const candidate of [server?.icon, server?.image, server?.background]) {
    const url = await publicPictureUrl(candidate)
    if (url) return url
  }
  return 'logo'
}

function ServerDots() {
  return (
    <span className="server-dots" aria-hidden="true">
      {Array.from({ length: 9 }).map((_, index) => (
        <i key={index} />
      ))}
    </span>
  )
}

export default function Page() {
  const [screen, setScreen] = useState<'loading' | 'access' | 'launcher'>('loading')
  // Duración por arranque (4–6,5 s): la animación del logo se ve con calma y
  // luego quedan 2 s más de "Iniciando Launcher" antes de entrar al menú.
  const [bootDuration, setBootDuration] = useState<number | null>(null)
  const [bootTarget, setBootTarget] = useState<'access' | 'launcher' | null>(null)
  const [logoFilled, setLogoFilled] = useState(false)
  const handleLogoFilled = useCallback(() => setLogoFilled(true), [])
  useEffect(() => {
    setBootDuration(4000 + Math.random() * 2500)
  }, [])
  const [showServers, setShowServers] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('general')
  const [showAddServer, setShowAddServer] = useState(false)
  const [showCodeModal, setShowCodeModal] = useState(false)
  const [unlockedIds, setUnlockedIds] = useState<string[]>(() => loadUnlockedInstanceIds())
  const [editingButtonId, setEditingButtonId] = useState<string | null>(null)
  const [buttonDraft, setButtonDraft] = useState<PlayButtonConfig | null>(null)
  // Vista previa del botón mientras se personaliza desde el creador de instancias.
  const [buttonPreview, setButtonPreview] = useState<{ config: PlayButtonConfig; fallbackColor: string } | null>(null)
  const buttonPreviewControl = useRef<Dispatch<SetStateAction<PlayButtonConfig>> | null>(null)
  const handlePreviewButton = useCallback(
    (preview: { config: PlayButtonConfig; fallbackColor: string } | null) => setButtonPreview(preview),
    [],
  )
  const playEditMode = Boolean(editingButtonId) || Boolean(buttonPreview)
  const [noInstanceNotice, setNoInstanceNotice] = useState(0)
  const playDrag = useRef<{ active: boolean; moved: boolean; startX: number; startY: number; originX: number; originY: number } | null>(null)
  const [profileGamertag, setProfileGamertag] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [quick, setQuick] = useState<{ id: string; pinned: boolean }[]>(() =>
    loadJoinedServerIds().map((id) => ({ id, pinned: true })),
  )
  const [customServers, setCustomServers] = useState<CustomServer[]>(() => loadCustomServers())
  const customServersRef = useRef<CustomServer[]>(customServers)
  // Última copia de la nube aplicada: evita re-crear la lista (y reiniciar el
  // ping) cuando el sondeo trae exactamente el mismo documento.
  const configSignatureRef = useRef('')
  // Último staff leído por el endpoint ligero (admins y baneos).
  const staffRef = useRef<{ admins: string[]; bans: AdminConfig['bans'] } | null>(null)
  // Firma del documento completo (instancias/perfiles) leído por el relay.
  const fullSignatureRef = useRef('')
  const [editingServer, setEditingServer] = useState<CustomServer | null>(null)
  const [playing, setPlaying] = useState<string | null>(null)
  const [toast, setToast] = useState<{ id: number; message: string; kind: 'error' | 'info' } | null>(null)
  const [joining, setJoining] = useState(false)
  // Guardia síncrona del doble clic: el estado `joining` llega tarde tras los
  // awaits (sondeo de red), así que sin este ref dos pulsaciones seguidas
  // podían lanzar dos partidas.
  const joiningRef = useRef(false)
  const [profile, setProfile] = useState<AuthProfile>({ gamertag: '', email: '', isAdmin: false })
  // XUID de la cuenta para los baneos: el login es local y no guarda uno, así
  // que un baneo hecho solo por XUID no podía coincidir nunca.
  const [banXuid, setBanXuid] = useState('')
  const [settings, setSettings] = useState<EkoSettings>(() => loadSettings())
  const [settingsPreview, setSettingsPreview] = useState<EkoSettings | null>(null)
  const [avatarRefreshKey, setAvatarRefreshKey] = useState(() => Date.now())
  const [localSkin, setLocalSkin] = useState<string | null>(null)
  const publishedSkinRef = useRef('')
  const publishedSkinsRef = useRef('')
  const [showAdmin, setShowAdmin] = useState(false)
  // El staff (admins y baneos) se relee de su propia caché: el documento
  // completo no cabe en localStorage, así que sin esto un arranque sin red no
  // tenía baneos y alguien baneado entraba igual.
  const [remoteConfig, setRemoteConfig] = useState<AdminConfig>(() => {
    const cached = loadCachedConfig()
    const staff = loadCachedStaff()
    return staff ? { ...cached, admins: staff.admins, bans: staff.bans } : cached
  })
  // Copia del estado para poder reparar imágenes dentro de funciones async sin
  // capturar una lista vieja del render.
  const remoteConfigRef = useRef(remoteConfig)
  useEffect(() => {
    remoteConfigRef.current = remoteConfig
  }, [remoteConfig])
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; server: LauncherServer } | null>(null)
  // Baúl cifrado de instancias privadas: clave/cuenta para sincronizarlo.
  const vaultKeyRef = useRef<CryptoKey | null>(null)
  const vaultOwnerRef = useRef('')
  const vaultSigRef = useRef('')
  const vaultMergedRef = useRef(false)
  const vaultHasRemoteRef = useRef(false)
  const vaultLocalSigRef = useRef('')
  const vaultTimerRef = useRef<number | null>(null)

  // Vista previa en vivo: mientras el modal de ajustes está abierto se usa el borrador.
  const view = settingsPreview ?? settings

  const gamertag = profile.gamertag
  const isAdmin = profile.isAdmin || isConfigAdmin(remoteConfig, gamertag)
  // Instancias del catálogo privado: solo se ven las que este usuario ha
  // desbloqueado con su código (un administrador ve todas para gestionarlas).
  const sharedServers = useMemo(
    () =>
      normalizeServers(remoteConfig.instances).filter(
        (entry) => !entry.deletedAt && (isAdmin || unlockedIds.includes(entry.id)),
      ),
    [remoteConfig, isAdmin, unlockedIds],
  )
  const sharedIds = useMemo(() => new Set(sharedServers.map((entry) => entry.id)), [sharedServers])
  // Códigos ya usados en la nube: se evitan al generar uno nuevo.
  const knownCodes = useMemo(
    () =>
      normalizeServers(remoteConfig.instances)
        .map((entry) => entry.code)
        .filter((code): code is string => Boolean(code)),
    [remoteConfig],
  )
  // Vista combinada: lo compartido manda y lo personal se añade detrás.
  const mergedServers = useMemo(() => {
    const personal = customServers.filter((entry) => !sharedIds.has(entry.id) && !entry.deletedAt)
    return [...sharedServers, ...personal]
  }, [sharedServers, customServers, sharedIds])

  const allServers = useMemo<LauncherServer[]>(
    () =>
      [...mergedServers]
        .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)))
        .map((server) => ({
          id: server.id,
          name: server.name,
          game: 'Instancia personalizada',
          image: server.banner,
          icon: server.icon,
          status: server.available === false ? ('offline' as const) : ('online' as const),
          ping: '—',
          custom: true,
          ip: server.ip,
          port: server.port,
          description: server.description || '',
          background: server.background,
          available: server.available !== false,
          pinned: Boolean(server.pinned),
          buttonColor: server.buttonColor,
          button: server.button,
          addon: server.addon,
          addons: server.addons,
        })),
    [mergedServers],
  )

  const server = selectedId ? allServers.find((item) => item.id === selectedId) || null : null
  const activeButton =
    editingButtonId && buttonDraft && server?.id === editingButtonId
      ? buttonDraft
      : buttonPreview?.config ?? playButtonForServer(server)
  const activeButtonFallback = buttonPreview?.fallbackColor ?? server?.buttonColor

  // El panel permite banear solo por XUID, pero el login local no guarda el
  // XUID de la cuenta: sin resolverlo, ese baneo no podía coincidir nunca. Se
  // pide una sola vez (y se guarda) mientras haya un baneo así pendiente.
  useEffect(() => {
    const tag = profile.gamertag
    if (!tag || profile.xuid) return
    if (!remoteConfig.bans.some((entry) => entry.xuid && !entry.gamertag)) return
    const key = `eko.xuid.${tag.toLowerCase()}`
    try {
      const cached = window.localStorage.getItem(key)
      if (cached) {
        setBanXuid(cached)
        return
      }
    } catch {}
    let alive = true
    void resolveXuid(tag).then((xuid) => {
      if (!alive || !xuid) return
      setBanXuid(xuid)
      try {
        window.localStorage.setItem(key, xuid)
      } catch {}
    })
    return () => {
      alive = false
    }
  }, [profile.gamertag, profile.xuid, remoteConfig.bans])

  const ban = useMemo(
    () => banFor(remoteConfig, { gamertag: profile.gamertag, xuid: profile.xuid || banXuid }),
    [remoteConfig, profile.gamertag, profile.xuid, banXuid],
  )
  // Barra lateral: 1 icono que cambia con la selección; solo se acumulan las instancias donde picaste JUGAR.
  const joinedServers = quick
    .map((item) => allServers.find((entry) => entry.id === item.id))
    .filter((entry): entry is LauncherServer => Boolean(entry))
  // Sin tope: la barra lateral tiene su propio scroll para que las instancias
  // extra no desaparezcan cuando hay más de tres.
  const quickServers = [
    ...(server && !joinedServers.some((item) => item.id === server.id) ? [server] : []),
    ...joinedServers,
  ]
  const ownProfile = Boolean(profileGamertag && profileGamertag.toLowerCase() === gamertag.toLowerCase())

  // Ping RakNet real (UDP) de las instancias: online, jugadores y latencia.
  const [pings, setPings] = useState<Record<string, { online: boolean; latency?: number; definitive?: boolean }>>({})

  // Aviso flotante pequeño: sube y se desvanece.
  useEffect(() => {
    if (!toast) return
    const timer = window.setTimeout(() => setToast(null), 3600)
    return () => window.clearTimeout(timer)
  }, [toast])

  function showToast(message: string, kind: 'error' | 'info' = 'error') {
    setToast({ id: Date.now(), message, kind })
  }

  useEffect(() => {
    customServersRef.current = mergedServers
  }, [mergedServers])

  // Cambios de instancias aún sin confirmar por la nube. Se guardan en el
  // equipo y se reintentan: antes, si el relay fallaba o el sondeo de 30 s
  // llegaba antes que la escritura, el alta desaparecía o el borrado volvía.
  const pendingInstancesRef = useRef<CustomServer[]>(loadPendingInstances())
  // Reintentos de la cola: espera creciente solo para fallos de red.
  const pendingFlushRef = useRef<{ failures: number; nextAt: number }>({ failures: 0, nextAt: 0 })
  // Último error permanente ya avisado (para no repetir el aviso cada vez).
  const pendingNoticeRef = useRef('')

  function rememberPendingInstances(list: CustomServer[]) {
    const byId = new Map(pendingInstancesRef.current.map((entry) => [entry.id, entry]))
    for (const entry of list) byId.set(entry.id, entry)
    pendingInstancesRef.current = [...byId.values()]
    savePendingInstances(pendingInstancesRef.current)
  }

  /** Publica instancias y las mantiene en cola hasta que la nube confirma. */
  async function publishInstances(list: CustomServer[]): Promise<AdminConfig> {
    rememberPendingInstances(list)
    const config = await publishShared(list)
    const done = new Set(list.map((entry) => entry.id))
    pendingInstancesRef.current = pendingInstancesRef.current.filter((entry) => !done.has(entry.id))
    savePendingInstances(pendingInstancesRef.current)
    return config
  }

  /**
 * Reintenta los cambios pendientes, pero solo si el último fallo fue de red y
 * ya pasó la espera (30 s, 60 s, 120 s… hasta 5 min). Un error permanente se
 * descarta: insistir con un banner de varios MB no arregla nada y gasta datos.
 */
  /**
   * Aplica un documento que viene de la nube al estado, reparando antes las
   * imágenes que el relay pudo cortar (ver `healCloudMedia`): sin esto, un
   * background truncado sustituiría a la copia buena y "desaparecía".
   */
  function applyCloudConfig(config: AdminConfig): AdminConfig {
    const healed = healCloudMedia(config, [
      remoteConfigRef.current.instances || [],
      customServersRef.current,
      pendingInstancesRef.current,
    ])
    setRemoteConfig(healed)
    return healed
  }

  async function flushPendingInstances() {
    if (!isAdmin || !isCloudWritable()) return
    const pending = pendingInstancesRef.current
    if (pending.length === 0) {
      pendingFlushRef.current = { failures: 0, nextAt: 0 }
      pendingNoticeRef.current = ''
      return
    }
    if (Date.now() < pendingFlushRef.current.nextAt) return
    try {
      const config = await publishInstances(pending)
      pendingFlushRef.current = { failures: 0, nextAt: 0 }
      pendingNoticeRef.current = ''
      saveCachedConfig(applyCloudConfig(config))
    } catch (error) {
      if (!isTransientPublishError(error)) {
        abandonPendingInstances(error)
        return
      }
      const failures = pendingFlushRef.current.failures + 1
      const wait = Math.min(30_000 * 2 ** (failures - 1), 300_000)
      pendingFlushRef.current = { failures, nextAt: Date.now() + wait }
    }
  }

  /**
   * Publica la lista compartida completa (con fusión anti-pérdidas).
   *  Las instancias privadas nunca se publican. Antes de enviar, las imágenes
   *  grandes se suben al relay y solo viaja su URL: así no se cortan y el
   *  documento que bajan todos los equipos se mantiene pequeño. */
  async function publishShared(view: CustomServer[]) {
    const offloaded = await Promise.all(view.map((entry) => offloadInstanceImages(entry)))
    if (isRelayEnabled()) {
      return relayPost('/v1/instances', { instances: offloaded }).then((result) => {
        if (!result.ok || !result.config) {
          // El código HTTP viaja con el error para saber si se puede reintentar.
          const failure = new Error(result.error || 'relay-error') as Error & { status?: number }
          failure.status = result.status
          throw failure
        }
        return result.config
      })
    }
    return applyRemoteChange((doc) => ({
      ...doc,
      instances: mergeInstanceLists(offloaded, doc.instances || []),
    }))
  }

  /**
 * Saca de la cola los cambios que la nube rechaza siempre (banner enorme,
 * falta de permiso…) para que dejen de subirse en cada sondeo, y avisa una
 * sola vez por motivo.
 */
  function abandonPendingInstances(error: unknown) {
    pendingInstancesRef.current = []
    savePendingInstances([])
    pendingFlushRef.current = { failures: 0, nextAt: 0 }
    const message = String((error as { message?: unknown } | null)?.message ?? error ?? '')
    if (pendingNoticeRef.current === message) return
    pendingNoticeRef.current = message
    if (/payload-too-large|413/i.test(message)) {
      showToast('Una instancia pesa demasiado para sincronizarse. Reduce su banner o icono.', 'error')
    } else {
      showToast('La nube rechazó un cambio de instancia; no se reintentará.', 'error')
    }
  }

  /**
 * Sube a la nube solo las instancias públicas que la nube no tiene o que
 * cambiaron aquí (por ejemplo, creadas antes de que existiera el relay). Antes
 * se reenviaban todas en cada login, con sus banners de varios MB, aunque el
 * relay respondiera `changed:false`.
 */
  async function publishLocalPublicInstances(cloud?: AdminConfig | null) {
    // Solo un administrador publica el catálogo; los jugadores no crean ni
    // comparten instancias.
    if (!isAdmin || !isCloudWritable()) return
    const local = loadCustomServers().filter((entry) => !entry.deletedAt)
    if (local.length === 0) return
    try {
      // `undefined` = nadie leyó la nube aún; `null` = la lectura falló.
      const known = cloud === undefined ? await fetchFreshConfig().catch(() => null) : cloud
      const pending = pendingPublicInstances(local, normalizeServers((known || loadCachedConfig()).instances))
      if (pending.length === 0) return
      const config = await publishInstances(pending)
      saveCachedConfig(applyCloudConfig(config))
    } catch (error) {
      // Los fallos de red siguen en cola y se reintentan con espera; un rechazo
      // permanente (413 por banner grande, 403 sin permiso) se avisa una vez y
      // sale de la cola para no volver a subir sus megas.
      if (!isTransientPublishError(error)) abandonPendingInstances(error)
    }
  }

  /** Publica el baúl cifrado de instancias privadas de esta cuenta. */
  async function publishPrivateVault() {
    const key = vaultKeyRef.current
    const owner = vaultOwnerRef.current
    if (!key || !owner || !isCloudWritable()) return
    try {
      // Antes de subir nada, se recupera lo que otros equipos hayan guardado.
      if (!vaultMergedRef.current) {
        const fresh = (await fetchFreshConfig().catch(() => null)) || loadCachedConfig()
        await mergePrivateVault(fresh)
      }
      const privates = loadCustomServers().filter((entry) => entry.private)
      const plainSignature = JSON.stringify(privates)
      // Sin privadas (ni baúl previo) no hay nada que subir: no se toca el Gist.
      if (privates.length === 0 && !vaultHasRemoteRef.current) return
      if (vaultHasRemoteRef.current && plainSignature === vaultLocalSigRef.current) return
      const payload = await encryptJson(key, privates, `kafer.private:${owner.toLowerCase()}`)
      const result = await relayPost('/v1/vault', {
        owner,
        updatedAt: new Date().toISOString(),
        payload,
      })
      if (result.ok && result.config) {
        vaultLocalSigRef.current = plainSignature
        vaultHasRemoteRef.current = true
        saveCachedConfig(applyCloudConfig(result.config))
      }
    } catch {}
  }

  function schedulePrivateVaultSync() {
    if (!vaultKeyRef.current) return
    if (vaultTimerRef.current) window.clearTimeout(vaultTimerRef.current)
    vaultTimerRef.current = window.setTimeout(() => {
      vaultTimerRef.current = null
      void publishPrivateVault()
    }, 900)
  }

  /**
   * Fusiona el baúl de privadas que viene de la nube (cifrado con la clave de
   * la cuenta) con el de este equipo. Así una instancia privada creada en PC
   * aparece también en Android sin publicar su IP en claro.
   */
  async function mergePrivateVault(config: AdminConfig) {
    const key = vaultKeyRef.current
    const owner = vaultOwnerRef.current.trim().toLowerCase()
    if (!key || !owner) return
    const remote = (config.vaults || []).find((entry) => entry.owner.trim().toLowerCase() === owner)
    vaultHasRemoteRef.current = Boolean(remote)
    if (!remote) {
      vaultMergedRef.current = true
      return
    }
    const signature = `${remote.updatedAt}|${remote.payload.data.length}`
    if (signature === vaultSigRef.current) {
      vaultMergedRef.current = true
      return
    }
    try {
      const list = await decryptJson<unknown>(key, remote.payload, `kafer.private:${owner}`)
      const remoteServers = normalizeServers(list).filter((entry) => entry.private)
      const local = loadCustomServers()
      const byId = new Map(local.map((entry) => [entry.id, entry]))
      for (const entry of remoteServers) {
        const current = byId.get(entry.id)
        if (!current) {
          byId.set(entry.id, entry)
          continue
        }
        const currentDeleted = Boolean(current.deletedAt)
        const nextDeleted = Boolean(entry.deletedAt)
        if (currentDeleted || nextDeleted) {
          if (currentDeleted && nextDeleted) {
            if (String(entry.deletedAt) >= String(current.deletedAt)) byId.set(entry.id, entry)
          } else if (nextDeleted) {
            byId.set(entry.id, entry)
          }
          continue
        }
        if ((Date.parse(entry.updatedAt || '') || 0) >= (Date.parse(current.updatedAt || '') || 0)) {
          byId.set(entry.id, entry)
        }
      }
      saveCustomServers([...byId.values()])
      setCustomServers(loadCustomServers())
      vaultSigRef.current = signature
      vaultLocalSigRef.current = JSON.stringify(loadCustomServers().filter((entry) => entry.private))
      vaultMergedRef.current = true
    } catch {
      // Clave distinta o baúl corrupto: se reintenta en la próxima sync.
    }
  }

  /** Al entrar: recupera el baúl privado de la nube y publica lo local. */
  async function syncAfterLogin() {
    // Una sola lectura de la nube: sirve al baúl privado y al diff de instancias.
    let cloud: AdminConfig | null | undefined
    if (vaultKeyRef.current || isCloudWritable()) {
      cloud = await fetchFreshConfig().catch(() => null)
    }
    if (vaultKeyRef.current) await mergePrivateVault(cloud || loadCachedConfig())
    await Promise.all([publishLocalPublicInstances(cloud), publishPrivateVault()])
  }

  /** Marca una instancia compartida como borrada para todos los equipos. */
  function removeSharedInstance(instance: CustomServer) {
    const tombstone: CustomServer = { ...instance, deletedAt: new Date().toISOString() }
    // También pasa por la cola: si la red falla, el borrado se reintenta en vez
    // de reaparecer a los 30 s con la próxima lectura de la nube.
    return publishInstances([tombstone])
  }

  /**
   * Persiste la lista combinada: lo personal al baúl de este equipo y lo
   * compartido a la nube (con actualización optimista de la vista).
   */

  function commitServers(nextMerged: CustomServer[], changedIds: Set<string>): boolean {
    const now = new Date().toISOString()
    const stamped = nextMerged.map((entry) =>
      changedIds.has(entry.id) ? { ...entry, updatedAt: now } : entry,
    )
    customServersRef.current = stamped
    // Las privadas van SIEMPRE al baúl local; las públicas, a la nube.
    const nextPersonal = stamped.filter((entry) => entry.private || !sharedIds.has(entry.id))
    // Se publican las instancias públicas editadas y también las que todavía no
    // estaban en la nube: antes se quedaban para siempre en el equipo donde se
    // creaban y por eso PC y Android mostraban listas distintas.
    const changedShared = stamped.filter(
      (entry) => changedIds.has(entry.id) || !sharedIds.has(entry.id),
    )
    setCustomServers(nextPersonal)
    const stored = saveCustomServers(nextPersonal)
    if (stamped.some((entry) => entry.private && changedIds.has(entry.id))) schedulePrivateVaultSync()
    if (isAdmin && isCloudWritable() && changedShared.length > 0) {
      const publishList = [...changedShared]
      setRemoteConfig((current) => ({
        ...current,
        instances: mergeInstanceLists(publishList, current.instances || []),
      }))
      void publishInstances(publishList)
        .then((config) => applyCloudConfig(config))
        .catch((error: unknown) => {
          // Un rechazo permanente sale de la cola y se avisa una sola vez; un
          // fallo de red se queda pendiente y se reintenta con espera.
          if (isTransientPublishError(error)) showToast('No se pudo sincronizar el cambio con la nube.')
          else abandonPendingInstances(error)
        })
    }
    return stored
  }

  // Guarda el botón de la instancia mientras se edita, con un pequeño retardo.
  useEffect(() => {
    if (!editingButtonId || !buttonDraft) return
    const id = editingButtonId
    const config = buttonDraft
    const timer = window.setTimeout(() => {
      const next = customServersRef.current.map((entry) =>
        entry.id === id ? { ...entry, button: config } : entry,
      )
      commitServers(next, new Set([id]))
    }, 500)
    return () => window.clearTimeout(timer)
  }, [editingButtonId, buttonDraft])

  useEffect(() => {
    if (!noInstanceNotice) return
    const timer = window.setTimeout(() => setNoInstanceNotice(0), 1700)
    return () => window.clearTimeout(timer)
  }, [noInstanceNotice])

  useEffect(() => {
    if (screen !== 'launcher' || allServers.length === 0) return
    let cancelled = false
    let running = false
    async function pingAll() {
      if (running) return
      running = true
      try {
        const results: Record<string, { online: boolean; latency?: number; definitive?: boolean }> = {}
        await Promise.allSettled(
          allServers.map(async (entry) => {
            try {
              // El ping ya distingue un servidor encendido del proxy dormido de
              // Aternos ("This server is offline."), así que manda él solo.
              const result = await window.ekoLauncher?.pingServer?.({ ip: entry.ip || '', port: entry.port || 19132 })
              results[entry.id] = {
                online: Boolean(result?.online),
                latency: result?.latencyMs || undefined,
                definitive: Boolean(result?.definitive),
              }
            } catch {
              results[entry.id] = { online: false }
            }
          }),
        )
        if (!cancelled) setPings((current) => ({ ...current, ...results }))
      } finally {
        running = false
      }
    }
    pingAll()
    const timer = window.setInterval(pingAll, 5000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [screen, allServers])


  useEffect(() => {
    let cancelled = false

    async function boot() {
      // Carga el token de administrador (si existe) antes de la primera sync.
      await ensureRemoteTokenLoaded()
      const restored = await restoreSession()
      trackLogin(restored ? 'sesión guardada restaurada' : 'sin sesión guardada')
      if (cancelled) return

      if (restored) {
        // Repara cuentas antiguas que nunca se publicaron en la nube (builds
        // sin configuración o sin token). Sin esto, móvil no las encuentra.
        void syncLocalAccountsToCloud()
        const unlocked = await unlockServerVault(restored.gamertag.trim().toLowerCase(), restored.vaultKey)
        if (cancelled) return
        if (unlocked.ok) {
          vaultKeyRef.current = restored.vaultKey
          vaultOwnerRef.current = restored.gamertag
          vaultMergedRef.current = false
          vaultHasRemoteRef.current = false
          vaultLocalSigRef.current = ''
          setProfile({ gamertag: restored.gamertag, email: '', isAdmin: restored.isAdmin })
          setCustomServers(loadCustomServers())
          setQuick(loadJoinedServerIds().map((id) => ({ id, pinned: true })))
          ensureJoinedAt(restored.gamertag)
          // Recupera el baúl privado de la nube y sube lo que solo tenía este equipo.
          void syncAfterLogin()
          if (!cancelled) setBootTarget('launcher')
          return
        }
        await clearStoredSession()
        if (cancelled) return
      }

      if (!cancelled) setBootTarget('access')
    }

    void boot()
    return () => {
      cancelled = true
    }
  }, [])

  // La pantalla de carga solo se abandona cuando la sesión está lista Y el logo
  // terminó de rellenarse (más los 2 s de "Iniciando Launcher"). Para entonces
  // ya está fundida en negro, así que el cambio es inmediato.
  useEffect(() => {
    if (!bootTarget || !logoFilled) return
    setScreen(bootTarget)
  }, [bootTarget, logoFilled])

  useEffect(() => {
    setVaultErrorHandler((message) => showToast(message))
    return () => setVaultErrorHandler(null)
  }, [])

  useEffect(() => installUiSounds(), [])

  // Sincronización en vivo. El staff (admins y baneos) se sondea cada 2 s con
  // `/v1/staff`, un JSON de unos pocos bytes: antes se pedía el documento
  // completo (más de 20 MB por los banners de las instancias) y en el móvil la
  // lectura se cortaba por tiempo, así que añadir o quitar un admin no se
  // aplicaba nunca en la otra cuenta. El documento completo se relee cada 30 s
  // para las instancias y los perfiles.
  useEffect(() => {
    let cancelled = false
    // Arranque con la última copia conocida: mientras no llegue la primera
    // lectura, el documento completo (que puede ir atrás) no puede pisar el
    // staff ni dejar los baneos vacíos.
    if (!staffRef.current) staffRef.current = loadCachedStaff()
    async function syncStaff() {
      try {
        const fetched = await fetchStaffConfig()
        if (cancelled || !fetched) return
        // Una respuesta pedida justo antes de publicar un cambio no puede
        // deshacerlo: mientras la nube no lo diga más nuevo, se sirve lo
        // publicado aquí.
        const staff = resolveStaffSnapshot(fetched)
        staffRef.current = staff
        saveCachedStaff(staff)
        // Se compara con el estado REAL y no con una firma guardada: abrir el
        // panel de admin sustituye la lista por la caché local (que no llega a
        // guardarse cuando el documento pasa de 4 MB) y, con la firma ya
        // puesta, el sondeo nunca volvía a corregirla.
        setRemoteConfig((current) => {
          const same =
            JSON.stringify(current.admins) === JSON.stringify(staff.admins) &&
            JSON.stringify(current.bans) === JSON.stringify(staff.bans)
          if (same) return current
          const next = { ...current, admins: staff.admins, bans: staff.bans }
          saveCachedConfig(next)
          return next
        })
      } catch {
        // Sin conexión se mantiene la última copia conocida.
      }
    }
    async function syncFull() {
      try {
        const config = await fetchFreshConfig()
        if (cancelled || !config) return
        // Sin token la lectura es pública y no hay 304: si el documento no
        // cambió, no se toca el estado (así el ping y los re-renders no se
        // reinician).
        const signature = `full:${JSON.stringify(config)}`
        if (signature !== fullSignatureRef.current) {
          fullSignatureRef.current = signature
          const staff = staffRef.current
          const base = staff ? { ...config, admins: staff.admins, bans: staff.bans } : config
          // Un cambio local todavía sin confirmar nunca se pisa con el documento
          // de la nube (antes la instancia recién creada "desaparecía").
          const merged = pendingInstancesRef.current.length
            ? { ...base, instances: mergeInstanceLists(pendingInstancesRef.current, base.instances || []) }
            : base
          // Imágenes cortadas por el relay: se reparan antes de pintar.
          const next = healCloudMedia(merged, [
            remoteConfigRef.current.instances || [],
            customServersRef.current,
            pendingInstancesRef.current,
          ])
          setRemoteConfig(next)
          saveCachedConfig(next)
          void mergePrivateVault(config)
          mergeCloudProfiles(config.profiles)
        }
        void flushPendingInstances()
      } catch {
        // Sin conexión se mantiene la última copia conocida.
      }
    }
    void syncStaff()
    void syncFull()
    const staffTimer = window.setInterval(syncStaff, 2000)
    const fullTimer = window.setInterval(syncFull, 30000)
    // Al volver a la app (móvil o PC) se relee en el acto: un cambio de staff
    // hecho mientras estaba en segundo plano se aplica sin esperar el turno.
    const kick = () => {
      if (document.visibilityState === 'visible') {
        void syncStaff()
        void syncFull()
      }
    }
    window.addEventListener('focus', kick)
    document.addEventListener('visibilitychange', kick)
    return () => {
      cancelled = true
      window.clearInterval(staffTimer)
      window.clearInterval(fullTimer)
      window.removeEventListener('focus', kick)
      document.removeEventListener('visibilitychange', kick)
    }
  }, [profile.gamertag])

  useEffect(() => {
    applyAppearance(view)
    setDiscordEnabled(view.discordPresence)
    window.ekoLauncher?.applySettings(view)
  }, [view])

  // Tooltip propio: al pasar el ratón por encima de un botón, la descripción
  // sale en un cuadrito fijo en la esquina inferior izquierda en vez del cuadro
  // nativo del navegador. Se "roba" el `title` de cada elemento (se guarda en
  // `data-tip` y se borra el original) para que nunca aparezca el nativo.
  useEffect(() => {
    // En pantallas táctiles no hay hover: se mantiene el comportamiento normal.
    if (!window.matchMedia('(hover: hover)').matches) return
    const box = document.createElement('div')
    box.className = 'launcher-tip'
    box.setAttribute('aria-hidden', 'true')
    document.body.appendChild(box)
    let current: Element | null = null

    const hide = () => {
      current = null
      box.textContent = ''
      box.classList.remove('is-visible')
    }

    const show = (holder: Element, text: string) => {
      current = holder
      box.textContent = text
      box.classList.add('is-visible')
    }

    // Busca el elemento con descripción más cercano (los `title` vacíos se
    // ignoran y se sigue subiendo hasta encontrar uno con texto).
    const findHolder = (start: Element | null) => {
      let node: Element | null = start
      while (node) {
        const native = node.getAttribute('title')
        if (native !== null && native.trim()) return node
        const stored = node.getAttribute('data-tip')
        if (stored && stored.trim()) return node
        node = node.parentElement
      }
      return null
    }

    const stealTitle = (holder: Element) => {
      const native = holder.getAttribute('title')
      if (native === null || !native.trim()) return holder.getAttribute('data-tip') || ''
      holder.setAttribute('data-tip', native)
      holder.removeAttribute('title')
      return native
    }

    const onOver = (event: Event) => {
      const target = event.target as Element | null
      if (!target || typeof target.closest !== 'function') return
      const holder = findHolder(target)
      if (!holder) {
        if (current) hide()
        return
      }
      const text = stealTitle(holder)
      if (!text) {
        if (current) hide()
        return
      }
      if (current !== holder || box.textContent !== text) show(holder, text)
    }

    const onOut = (event: MouseEvent) => {
      const to = event.relatedTarget as Node | null
      if (current && (!to || !current.contains(to))) hide()
    }

    // Al re-renderizar React vuelve a escribir el `title`; se vuelve a robar
    // para que el cuadro nativo no aparezca y el texto siga actualizado.
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        const holder = record.target as Element
        const native = holder.getAttribute('title')
        if (native === null || !native.trim()) continue
        holder.setAttribute('data-tip', native)
        holder.removeAttribute('title')
        if (current === holder) box.textContent = native
      }
    })

    document.addEventListener('mouseover', onOver, true)
    document.addEventListener('mouseout', onOut, true)
    observer.observe(document.body, { attributes: true, attributeFilter: ['title'], subtree: true })
    return () => {
      document.removeEventListener('mouseover', onOver, true)
      document.removeEventListener('mouseout', onOut, true)
      observer.disconnect()
      box.remove()
    }
  }, [])

  // Migración de las copias locales de este equipo: si el baúl guarda imágenes
  // grandes como data URL (subidas antes de que existiera el almacenamiento
  // externo), se suben al relay y se deja solo la URL. Así caben en localStorage
  // (cuota de ~5 MB) y la próxima publicación no arrastra megas. Si no hay red
  // se queda como está y se reintenta en el próximo arranque.
  useEffect(() => {
    let active = true
    const migrate = async () => {
      const local = loadCustomServers()
      const big = local.filter((entry) =>
        ['banner', 'icon', 'background'].some((field) => {
          const value = (entry as Record<string, unknown>)[field]
          return typeof value === 'string' && value.startsWith('data:image/') && value.length > 400_000
        }),
      )
      if (big.length === 0) return
      const done = new Set<string>()
      const migrated: CustomServer[] = []
      for (const entry of local) {
        const offloaded = big.includes(entry) ? await offloadInstanceImages(entry) : entry
        const changed = ['banner', 'icon', 'background'].some(
          (field) => (offloaded as Record<string, unknown>)[field] !== (entry as Record<string, unknown>)[field],
        )
        if (changed) done.add(entry.id)
        migrated.push(changed ? offloaded : entry)
      }
      if (!active || done.size === 0) return
      setCustomServers(migrated)
      customServersRef.current = migrated
      saveCustomServers(migrated)
    }
    void migrate()
    return () => {
      active = false
    }
  }, [])

  // La configuración de administración se guarda y se lee en este equipo.
  // Para llevarla a otro equipo se usa Exportar/Importar en el panel de admin.

  useEffect(() => {
    // En Android no se lee ningún archivo del juego: la skin llega por gamertag.
    if (isAndroidPlatform()) {
      setLocalSkin(null)
      return
    }
    if (!profile.gamertag) {
      setLocalSkin(null)
      return
    }
    let active = true
    const read = () => {
      window.ekoLauncher
        ?.getLocalSkin?.({ xuid: profile.xuid })
        .then((skin) => {
          if (active) setLocalSkin(skin || null)
        })
        .catch(() => {})
    }
    read()
    // En Android la textura vive en la carpeta de Minecraft: al volver de la
    // pantalla de permisos (o al volver al juego) hay que leerla otra vez.
    const retry = () => {
      if (document.visibilityState === 'visible') read()
    }
    window.addEventListener('eko:native-app-state', retry)
    document.addEventListener('visibilitychange', retry)
    return () => {
      active = false
      window.removeEventListener('eko:native-app-state', retry)
      document.removeEventListener('visibilitychange', retry)
    }
  }, [profile.gamertag, profile.xuid])

  // La skin real de Minecraft de este equipo (PC) se publica en el perfil de la
  // cuenta: Android no tiene el juego instalado y así muestra exactamente la
  // misma cabeza en lugar de un avatar genérico de las APIs de skins.
  useEffect(() => {
    const tag = profile.gamertag.trim()
    if (!tag || !localSkin) return
    if (!localSkin.startsWith('data:image/png;base64,') || localSkin.length > 120_000) return
    if (publishedSkinRef.current === localSkin) return
    const existing = getProfile(tag)
    if (existing?.skin === localSkin) {
      publishedSkinRef.current = localSkin
      return
    }
    publishedSkinRef.current = localSkin
    saveProfile({
      gamertag: tag,
      bio: '',
      ...(existing || {}),
      skin: localSkin,
      ...(profile.xuid ? { xuid: profile.xuid } : {}),
    })
  }, [profile.gamertag, profile.xuid, localSkin])

  // Todas las skins de Minecraft de este PC (una por cuenta del juego) se
  // publican en la nube: así el móvil pinta la skin real de cada cuenta y no
  // depende de las APIs de skins de Java, que no tienen las de Bedrock.
  useEffect(() => {
    const bridge = window.ekoLauncher
    const tag = profile.gamertag.trim()
    if (!bridge?.getAllLocalSkins || !tag) return
    let active = true
    void bridge
      .getAllLocalSkins()
      .then(async (list) => {
        if (!active || !Array.isArray(list) || list.length === 0) return
        const signature = list
          .map((entry) => `${entry.xuid || ''}:${entry.skin?.length || 0}`)
          .join('|')
        if (publishedSkinsRef.current === signature) return
        publishedSkinsRef.current = signature
        await publishLocalSkins(list, { gamertag: tag, xuid: profile.xuid }, remoteConfig.profiles)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [profile.gamertag, profile.xuid])

  // Skin que publicó el PC de esta cuenta: es la ruta que usa Android para ver
  // su skin (su `getLocalSkin` siempre devuelve null).
  const cloudSkin = useMemo(() => {
    const tag = profile.gamertag.trim().toLowerCase()
    if (!tag) return ''
    const local = getProfile(profile.gamertag)?.skin
    if (local) return local
    const remote = (remoteConfig.profiles || []).find(
      (entry) => entry.gamertag.trim().toLowerCase() === tag,
    )
    return remote?.skin || ''
  }, [profile.gamertag, remoteConfig, avatarRefreshKey])

  useEffect(() => {
    if (!profile.gamertag) return
    setAvatarRefreshKey(Date.now())
    const refreshTimer = window.setInterval(() => setAvatarRefreshKey(Date.now()), 60000)
    return () => window.clearInterval(refreshTimer)
  }, [profile.gamertag, profile.skinTextureUrl, profile.xuid])

  useEffect(() => {
    if (screen !== 'launcher') return
    if (!view.discordPresence) {
      clearDiscordActivity()
      return
    }
    let cancelled = false
    // Solo se anuncia "jugando" cuando el usuario se ha unido de verdad a una instancia.
    const playingServer = playing ? allServers.find((s) => s.name === playing) : null
    void (async () => {
      const picture = playing ? await presencePicture(playingServer) : 'logo'
      if (cancelled) return
      if (playing) {
        setDiscordActivity({
          details: view.richServers ? `Jugando en ${playing}` : 'Jugando en KaferProjects Launcher',
          largeImageKey: picture,
          largeImageText: view.richServers ? playing : 'KaferProjects Launcher',
        })
      } else {
        // Rich Presence del menú: funciona sin tener ninguna instancia predeterminada.
        setDiscordActivity({
          details: 'En el menú',
          largeImageKey: 'logo',
          largeImageText: 'KaferProjects Launcher - Launcher de Minecraft Bedrock',
        })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [screen, view.discordPresence, view.richServers, playing, allServers])

  useEffect(() => {
    if (!settings.saveHistory) {
      clearJoinedServers()
      return
    }
    const pinned = quick.filter((item) => item.pinned).map((item) => item.id)
    saveJoinedServerIds(pinned)
  }, [quick, settings.saveHistory])

  useEffect(() => {
    function onUnload() {
      if (settings.clearHistoryOnExit) clearJoinedServers()
    }
    window.addEventListener('beforeunload', onUnload)
    return () => window.removeEventListener('beforeunload', onUnload)
  }, [settings.clearHistoryOnExit])

  async function handleAuthenticated(next: AuthProfile, vaultKey: CryptoKey, remember: boolean) {
    const accountKey = next.gamertag.trim().toLowerCase()
    const unlocked = await unlockServerVault(accountKey, vaultKey)
    if (!unlocked.ok) {
      throw new Error(unlocked.error || 'No se pudieron descifrar las instancias de esta cuenta.')
    }
    const normalized = { ...next, isAdmin: isAdminGamertag(next.gamertag) }
    vaultKeyRef.current = vaultKey
    vaultOwnerRef.current = normalized.gamertag
    vaultMergedRef.current = false
    vaultHasRemoteRef.current = false
    vaultLocalSigRef.current = ''
    setProfile(normalized)
    setCustomServers(loadCustomServers())
    setQuick(loadJoinedServerIds().map((id) => ({ id, pinned: true })))
    ensureJoinedAt(normalized.gamertag)
    // Al entrar, se comparten las públicas y se recupera el baúl privado.
    void syncAfterLogin()
    await persistSession(normalized.gamertag, vaultKey, remember)
    try {
      window.localStorage.removeItem(profileKey)
    } catch {}
    setScreen('launcher')
  }

  async function handleLogout() {
    await clearStoredSession()
    await lockServerVault()
    vaultKeyRef.current = null
    vaultOwnerRef.current = ''
    vaultSigRef.current = ''
    vaultMergedRef.current = false
    vaultHasRemoteRef.current = false
    vaultLocalSigRef.current = ''
    if (vaultTimerRef.current) window.clearTimeout(vaultTimerRef.current)
    vaultTimerRef.current = null
    setProfile({ gamertag: '', email: '', isAdmin: false })
    setCustomServers([])
    setQuick([])
    setSelectedId(null)
    setCtxMenu(null)
    setSettingsPreview(null)
    setShowSettings(false)
    setShowAdmin(false)
    setScreen('access')
  }

  function handleSaveSettings(next: EkoSettings) {
    const normalized = normalizeSettings(next)
    setSettings(normalized)
    saveSettings(normalized)
    setSettingsPreview(null)
  }

  function closeSettings() {
    setSettingsPreview(null)
    setShowSettings(false)
  }

  function selectServer(id: string) {
    setSelectedId(id)
  }

  function togglePin(id: string) {
    const index = mergedServers.findIndex((entry) => entry.id === id)
    if (index < 0) return
    const item = mergedServers[index]
    const nextPinned = !item.pinned
    const rest = mergedServers.filter((entry) => entry.id !== id)
    let next: CustomServer[]
    if (nextPinned) {
      next = [{ ...item, pinned: true }, ...rest]
    } else {
      const lastPinned = rest.reduce((acc, entry, position) => (entry.pinned ? position : acc), -1)
      const copy = [...rest]
      copy.splice(lastPinned + 1, 0, { ...item, pinned: false })
      next = copy
    }
    commitServers(next, new Set([id]))
    showToast(nextPinned ? 'Instancia fijada arriba.' : 'Instancia desfijada.', 'info')
  }

  function moveServer(id: string, direction: -1 | 1) {
    const index = mergedServers.findIndex((entry) => entry.id === id)
    if (index < 0) return
    const target = index + direction
    if (target < 0 || target >= mergedServers.length) return
    const next = [...mergedServers]
    ;[next[index], next[target]] = [next[target], next[index]]
    commitServers(next, new Set())
  }

  function toggleServerAvailability(id: string) {
    const next = mergedServers.map((entry) =>
      entry.id === id ? { ...entry, available: entry.available === false } : entry,
    )
    commitServers(next, new Set([id]))
  }

  function deleteServer(id: string) {
    const target = mergedServers.find((entry) => entry.id === id)
    if (!target) return
    const removingFromList = !isAdmin && sharedIds.has(id)
    const question = removingFromList
      ? `¿Quitar "${target.name}" de tu lista? Podrás volver a añadirla con su código.`
      : `¿Eliminar la instancia "${target.name}"? Esta acción no se puede deshacer.`
    if (!window.confirm(question)) return
    if (removingFromList) {
      const nextUnlocked = unlockedIds.filter((entry) => entry !== id)
      setUnlockedIds(nextUnlocked)
      saveUnlockedInstanceIds(nextUnlocked)
      if (selectedId === id) setSelectedId(null)
      setQuick((current) => current.filter((item) => item.id !== id))
      setCtxMenu(null)
      showToast('Instancia quitada de tu lista.', 'info')
      return
    }
    if (sharedIds.has(id) && !isCloudWritable()) {
      showToast('Solo un administrador puede eliminar instancias compartidas. Puedes ocultarla desde el creador.')
      setCtxMenu(null)
      return
    }
    for (const pack of serverAddons(target)) {
      if (pack.fileId) void deleteAddonBlob(pack.fileId)
    }
    const next = mergedServers.filter((entry) => entry.id !== id)
    if (sharedIds.has(id)) {
      // Borrado compartido: tombstone para que no resucite en otros equipos.
      const tombstone: CustomServer = { ...target, deletedAt: new Date().toISOString() }
      customServersRef.current = next
      setRemoteConfig((current) => ({
        ...current,
        instances: mergeInstanceLists([tombstone], current.instances || []),
      }))
      void removeSharedInstance(target)
        .then((config) => applyCloudConfig(config))
        .catch(() => showToast('No se pudo sincronizar el borrado con la nube.'))
    } else if (target.private) {
      // Tombstone cifrado: evita que la privada reaparezca desde otro equipo.
      const tombstone: CustomServer = { ...target, deletedAt: new Date().toISOString() }
      commitServers([...next, tombstone], new Set([id]))
    } else {
      commitServers(next, new Set())
    }
    if (selectedId === id) setSelectedId(null)
    setQuick((current) => current.filter((item) => item.id !== id))
    setCtxMenu(null)
    showToast('Instancia eliminada.', 'info')
  }

  async function joinServer(id: string, options: { fresh?: boolean } = {}) {
    // Guardia de doble clic: `joining` (estado React) llega tarde tras los
    // awaits, así que se comprueba un ref síncrono antes de tocar la red.
    if (joiningRef.current) return
    const target = allServers.find((item) => item.id === id)
    if (!target) return
    trackJoin('intento', { instancia: target.name })
    if (target.available === false) {
      trackJoin('bloqueado: instancia no disponible', { instancia: target.name })
      showToast('Esta instancia está marcada como no disponible.')
      return
    }

    // Aviso inmediato: si el último sondeo ya confirmó que está apagado, se
    // muestra al instante sin esperar otra consulta de red.
    const cached = pings[id]
    if (cached && cached.online === false && cached.definitive) {
      trackJoin('bloqueado: instancia offline', { instancia: target.name })
      showToast('Esta instancia se encuentra offline.')
      return
    }

    joiningRef.current = true
    try {
      // Si el caché decía que estaba encendido, se confirma al pulsar: solo se
      // bloquea si el servidor contesta que está apagado (`definitive`). Un
      // sondeo perdido no bloquea, porque puede estar arriba.
      const freshPing = await window.ekoLauncher?.pingServer?.({
        ip: target.ip || '',
        port: target.port || 19132,
      })
      if (freshPing && freshPing.online === false && freshPing.definitive) {
        trackJoin('bloqueado: instancia offline', { instancia: target.name })
        showToast('Esta instancia se encuentra offline.')
        return
      }

      // Android: si el usuario prefiere entrar a mano, solo se copia la IP en vez de abrir el juego.
      if (isAndroidPlatform() && settings.androidOpenGameOnJoin === false) {
        const address = `${target.ip || ''}:${target.port || 19132}`
        try {
          await navigator.clipboard.writeText(address)
          showToast(`IP copiada: ${address}`, 'info')
        } catch {
          showToast(`IP de la instancia: ${address}`, 'info')
        }
        return
      }

      setJoining(true)
      trackJoin('lanzando juego', { instancia: target.name, host: target.ip, port: target.port })
      const result = await window.ekoLauncher?.joinGame?.({ ip: target.ip || '', port: target.port || 19132 })
      if (!result?.ok) {
        if (result?.error === 'not-installed') {
          showToast('No encontré Minecraft Bedrock instalado en este equipo.')
        } else {
          showToast('No se pudo abrir Minecraft. Inténtalo otra vez.')
        }
        return
      }
      setSelectedId(id)
      setQuick((current) => {
        const keptPinned = current.filter((item) => item.pinned && item.id !== id)
        return [{ id, pinned: true }, ...keptPinned].slice(0, 3)
      })
      if (result.started) {
        showToast('Minecraft está abierto: acepta el aviso del juego para unirte a la instancia.', 'info')
      }
      if (result.redirected && result.host && result.port) {
        showToast(`Conectando a ${result.host}:${result.port}`, 'info')
      }
      setPlaying(target.name)
      setShowServers(false)
      if (settings.minimizeOnPlay) window.ekoLauncher?.minimizeWindow?.()
    } catch (joinError) {
      // Sin catch, un fallo inesperado dejaba el botón en CONECTANDO… para
      // siempre y el error moría como promesa sin manejar.
      trackJoin('error: excepción al entrar', { instancia: target.name })
      showToast('No se pudo abrir Minecraft. Inténtalo otra vez.')
    } finally {
      joiningRef.current = false
      setJoining(false)
    }
  }

  function addCustomServer(input: CustomServer) {
    const entry: CustomServer = {
      ...input,
      updatedAt: new Date().toISOString(),
      createdBy: profile.gamertag || 'Sin sesión',
    }
    // Solo un administrador puede publicar en la nube; el resto se guarda en
    // el baúl local de este equipo.
    if (isAdmin && isCloudWritable()) {
      // Instancia compartida: vive en la nube y llega a todos en segundos.
      setRemoteConfig((current) => ({
        ...current,
        instances: mergeInstanceLists([entry], current.instances || []),
      }))
      void publishInstances([entry])
        .then((config) => applyCloudConfig(config))
        .catch((error: unknown) => {
          if (isTransientPublishError(error)) {
            showToast('Sin conexión con la nube: la instancia se guardó solo en este equipo.', 'info')
          } else {
            abandonPendingInstances(error)
          }
          const next = [...customServers, entry]
          setCustomServers(next)
          saveCustomServers(next)
        })
      selectServer(input.id)
      setShowServers(true)
      setEditingServer(null)
      return
    }
    const next = [...customServers, entry]
    setCustomServers(next)
    const stored = saveCustomServers(next)
    if (entry.private) schedulePrivateVaultSync()
    selectServer(input.id)
    setShowServers(true)
    setEditingServer(null)
    if (!stored) {
      window.alert('La instancia se añadió, pero no se pudo guardar en el dispositivo (espacio insuficiente).')
    } else if (!entry.private && isRemoteSyncEnabled()) {
      showToast(
        'La instancia quedó guardada solo en este equipo: para que la reciban los demás, un administrador debe publicarla en la nube.',
        'info',
      )
    }
  }

  function updateCustomServer(nextServer: CustomServer) {
    const previous = mergedServers.find((entry) => entry.id === nextServer.id)
    const previousIds = previous ? serverAddons(previous).map((pack) => pack.fileId).filter(Boolean) : []
    const nextIds = new Set(serverAddons(nextServer).map((pack) => pack.fileId).filter(Boolean))
    for (const fileId of previousIds) {
      if (fileId && !nextIds.has(fileId)) void deleteAddonBlob(fileId)
    }
    const next = mergedServers.map((entry) => (entry.id === nextServer.id ? nextServer : entry))
    const stored = commitServers(next, new Set([nextServer.id]))
    setEditingServer(null)
    setShowServers(true)
    if (!stored) {
      window.alert('Los cambios se guardaron, pero no se pudieron almacenar en el dispositivo (espacio insuficiente).')
    }
  }

  /** Guarda la personalización del botón solo en la instancia indicada. */
  function persistServerButton(id: string, config: PlayButtonConfig) {
    const next = customServersRef.current.map((entry) =>
      entry.id === id ? { ...entry, button: config } : entry,
    )
    commitServers(next, new Set([id]))
  }

  function openButtonEditor(id: string) {
    if (!isAdmin) return
    const target = customServersRef.current.find((entry) => entry.id === id)
    if (!target) return
    setShowServers(false)
    setShowAddServer(false)
    setEditingServer(null)
    setCtxMenu(null)
    selectServer(id)
    setButtonDraft(normalizePlayButton(target.button))
    setEditingButtonId(id)
  }

  function closeButtonEditor() {
    if (editingButtonId && buttonDraft) persistServerButton(editingButtonId, buttonDraft)
    setEditingButtonId(null)
    setButtonDraft(null)
  }

  /** Añade a la lista una instancia existente usando su código privado. */
  async function addInstanceByCode(rawCode: string): Promise<{ ok: boolean; message: string }> {
    const code = normalizeInstanceCode(rawCode)
    if (!isValidInstanceCode(code)) {
      return { ok: false, message: 'El código debe tener el formato ABCD-1234.' }
    }
    const lookup = (config: AdminConfig) =>
      findInstanceByCode(
        normalizeServers(config.instances).filter((entry) => !entry.deletedAt),
        code,
      )
    let found = lookup(remoteConfig)
    if (!found) {
      const fresh = await fetchFreshConfig().catch(() => null)
      if (fresh) {
        // El documento puede ir atrás en el staff: se le aplica encima para que
        // buscar una instancia por código no borre administradores ni baneos.
        const staff = staffRef.current
        const withStaff = staff ? { ...fresh, admins: staff.admins, bans: staff.bans } : fresh
        saveCachedConfig(applyCloudConfig(withStaff))
        found = lookup(fresh)
      }
    }
    if (!found) {
      return { ok: false, message: 'No existe ninguna instancia con ese código. Revísalo.' }
    }
    if (unlockedIds.includes(found.id)) {
      return { ok: false, message: 'Ya tienes esa instancia en tu lista.' }
    }
    const next = [...unlockedIds, found.id]
    setUnlockedIds(next)
    saveUnlockedInstanceIds(next)
    selectServer(found.id)
    setShowCodeModal(false)
    setShowServers(true)
    showToast(`Instancia añadida: ${found.name}`, 'info')
    return { ok: true, message: '' }
  }

  /** Solo administradores: crear una instancia nueva con su código. */
  function openNewInstance() {
    if (!isAdmin) return
    setEditingServer(null)
    setShowServers(false)
    setShowAddServer(true)
  }

  function openAccount() {
    setSettingsTab('account')
    setShowSettings(true)
  }

  function openProfile(tag: string) {
    if (!tag) return
    setProfileGamertag(tag)
  }

  /** Tras el aviso de baneo, se cierra la sesión y se recarga el launcher. */
  async function handleBanRestart() {
    try {
      await handleLogout()
    } catch {}
    window.location.reload()
  }

  if (ban) return <BannedScreen ban={ban} onRestart={() => void handleBanRestart()} />
  if (screen === 'loading') return <LoadingScreen duration={bootDuration} onFilled={handleLogoFilled} />
  if (screen === 'access') return <AccessScreen onAuthenticated={handleAuthenticated} />

  return (
    <main
      className={`launcher ${playEditMode ? 'is-editing' : ''}`}
      data-theme={view.theme}
      data-animations={view.animations && !view.reducedAnimations && !view.liteMode ? 'on' : 'off'}
    >
      {server?.background && (
        <div className="server-bg" style={{ backgroundImage: `url(${server.background})` }} aria-hidden="true" />
      )}
      <div className="launcher-overlay" style={{ opacity: view.transparency / 100 }} />

      {!server && !playEditMode && (
        <div className="launcher-empty" aria-hidden="true">
          <span>Selecciona una instancia</span>
        </div>
      )}

      {!playEditMode && (
      <aside className="launcher-rail" aria-label="Navegación principal">
        <button
          className="launcher-logo"
          aria-label={`Cuenta y ajustes de ${gamertag || 'jugador'}`}
          onClick={openAccount}
          title="Mi cuenta"
        >
          <SkinFace
            gamertag={gamertag}
            xuid={profile.xuid}
            localSkin={localSkin}
            skinTextureUrl={cloudSkin || profile.skinTextureUrl}
            refreshKey={avatarRefreshKey}
            size={44}
            alt={`Cara de la skin de ${gamertag || 'jugador'}`}
          />
        </button>

        {quickServers.length > 0 && (
          <div className="rail-servers" aria-label="Instancias recientes">
            {quickServers.map((item) => (
              <button
                key={item.id}
                className={`rail-server ${item.id === selectedId ? 'active' : ''}`}
                onClick={() => selectServer(item.id)}
                title={item.name}
                aria-label={`Instancia ${item.name}`}
              >
                {item.icon || item.image ? <img src={item.icon || item.image} alt="" /> : <Gamepad2 />}
              </button>
            ))}
          </div>
        )}

        <button className="rail-icon rail-servers-button rail-icon-instances" aria-label="Instancias" onClick={() => setShowServers(true)} title="Instancias">
          <ServerDots />
        </button>
        <button
          className="rail-icon rail-icon-add"
          aria-label="Añadir instancia por código"
          onClick={() => setShowCodeModal(true)}
          title="Añadir instancia por código"
        >
          <Plus />
        </button>
        <div className="rail-spacer" />
        <button
          className="rail-icon rail-icon-settings"
          aria-label="Configuración"
          onClick={() => {
            setSettingsTab('general')
            setShowSettings(true)
          }}
        >
          <Settings />
        </button>
      </aside>
      )}

      <section className="launcher-main">
        <header className="launcher-top">
          {isAdmin && (
            <button
              className="admin-open"
              onClick={() => {
                // Refresca los códigos y usos guardados por otras sesiones del mismo equipo.
                // El staff va aparte: esa caché puede ir atrás (el documento
                // completo no se guarda por tamaño) y el panel actuaría sobre
                // una lista antigua, quitando administradores de más.
                const cached = loadCachedConfig()
                const staffOnOpen = staffRef.current
                setRemoteConfig(
                  staffOnOpen ? { ...cached, admins: staffOnOpen.admins, bans: staffOnOpen.bans } : cached,
                )
                setShowAdmin(true)
              }}
              title="Panel de administración"
            >
              <Shield /> Admin
            </button>
          )}
        </header>



        <div className="launcher-footer">
          {server ? (
          <button
            className={playButtonClassName(
              activeButton,
              `${joining ? 'is-joining' : ''} ${playEditMode ? 'is-editing' : ''}`,
            )}
            disabled={joining}
            style={playButtonStyle(activeButton, activeButtonFallback)}
            onPointerDown={(event) => {
              if (!playEditMode) return
              if (event.pointerType === 'mouse' && event.button !== 0) return
              playDrag.current = {
                active: true,
                moved: false,
                startX: event.clientX,
                startY: event.clientY,
                originX: activeButton.x,
                originY: activeButton.y,
              }
              event.currentTarget.setPointerCapture(event.pointerId)
            }}
            onPointerMove={(event) => {
              const drag = playDrag.current
              if (!drag?.active) return
              const dx = event.clientX - drag.startX
              const dy = event.clientY - drag.startY
              if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 5) return
              drag.moved = true
              const nextX = Math.min(900, Math.max(-900, drag.originX + dx))
              const nextY = Math.min(600, Math.max(-600, drag.originY + dy))
              if (editingButtonId) {
                setButtonDraft((current) => (current ? { ...current, x: nextX, y: nextY } : current))
              } else {
                buttonPreviewControl.current?.((current) => ({ ...current, x: nextX, y: nextY }))
              }
            }}
            onPointerUp={(event) => {
              const drag = playDrag.current
              if (drag?.active) {
                try {
                  event.currentTarget.releasePointerCapture(event.pointerId)
                } catch {}
                window.setTimeout(() => {
                  playDrag.current = null
                }, 0)
              }
            }}
            onPointerCancel={() => {
              playDrag.current = null
            }}
            onClick={(event) => {
              if (playDrag.current?.moved) {
                event.preventDefault()
                return
              }
              if (playEditMode) return
              if (!server) {
                setNoInstanceNotice(Date.now())
                return
              }
              void joinServer(server.id)
            }}
            title={!server ? 'Selecciona una instancia' : `Jugar en ${server.name}`}
          >
            <PlayButtonFace config={activeButton} fallbackColor={activeButtonFallback}>
              {joining ? (
                <>
                  <Play /> CONECTANDO…
                </>
              ) : (
                <>
                  <Play /> JUGAR
                </>
              )}
            </PlayButtonFace>
          </button>
          ) : null}

          {!playEditMode && (
          <div className="launcher-socials">
            <button
              className="discord"
              onClick={() => openExternalUrl('https://discord.com/invite/JK7gZmNysM')}
              aria-label="Abrir Discord"
              title="Únete al Discord de KaferProjects"
            >
              <span className="discord-icon" aria-hidden="true">
                <svg className="discord-logo" viewBox="0 0 24 24" fill="currentColor">
                  <path d="M19.54 5.32A16.3 16.3 0 0 0 15.5 4l-.5 1.02a14.2 14.2 0 0 0-6 0L8.5 4a16.3 16.3 0 0 0-4.04 1.32C1.9 9.13 1.2 12.85 1.56 16.52A16.4 16.4 0 0 0 6.5 19l1.2-1.65a9.7 9.7 0 0 1-1.9-.92l.46-.35c3.67 1.7 7.65 1.7 11.28 0l.47.35c-.6.36-1.24.67-1.9.92L17.5 19a16.4 16.4 0 0 0 4.94-2.48c.42-4.26-.72-7.94-2.9-11.2ZM8.44 14.63c-1.1 0-2-.99-2-2.2s.88-2.2 2-2.2 2 .99 2 2.2-.9 2.2-2 2.2Zm7.12 0c-1.1 0-2-.99-2-2.2s.88-2.2 2-2.2 2 .99 2 2.2-.9 2.2-2 2.2Z" />
                </svg>
              </span>
            </button>
            <button
              className="social-x"
              onClick={() => openExternalUrl('https://x.com/Kafer_Projects')}
              aria-label="Abrir X (Twitter)"
              title="X (Twitter)"
            >
              <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24h-6.657l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231 5.45-6.231Zm-1.161 17.52h1.833L7.084 4.126H5.117L17.083 19.77Z" />
              </svg>
            </button>
          </div>
          )}
        </div>

        {noInstanceNotice > 0 && (
          <div key={noInstanceNotice} className="instance-required-notice" role="status" aria-live="polite">
            Debes tener una instancia seleccionada para jugar
          </div>
        )}
      </section>

      {showServers && (
        <div className="server-modal-backdrop" data-sfx="close" onClick={() => setShowServers(false)}>
          <section className="server-modal" onClick={(event) => event.stopPropagation()} aria-label="Instancias disponibles">
            <button className="modal-close" onClick={() => setShowServers(false)} aria-label="Cerrar selección">
              <X />
            </button>
            <div className="modal-kicker">KaferProjects Launcher / Instancias</div>
            <h1 className="server-grid-title">Instancias disponibles:</h1>

            <div className="server-grid">
              {allServers.length === 0 ? (
                <div className="server-empty-state">
                  <Gamepad2 />
                  <strong>Sin instancias</strong>
                  <span>Añade una instancia con sus datos.</span>
                </div>
              ) : (
                allServers.map((server) => {
                  const live = pings[server.id]
                  const online = server.available !== false && Boolean(live?.online)
                  return (
                  <div key={server.id} className={`server-tile ${server.available === false ? 'unavailable' : ''}`} onClick={() => server.available !== false && selectServer(server.id)} onContextMenu={(event) => {
                    event.preventDefault()
                    if (!server.custom) return
                    setCtxMenu({ x: event.clientX, y: event.clientY, server })
                  }} role="button">
                    <div className="server-tile-banner" style={{ background: server.image ? `url(${server.image}) center/cover` : 'linear-gradient(135deg,#1f0f2e,#0b0810)' }}>
                      {server.pinned && (
                        <span className="server-tile-pin" title="Instancia fijada" aria-label="Instancia fijada">
                          <Pin size={13} />
                        </span>
                      )}
                      {server.icon && <img className="server-tile-icon" src={server.icon} alt="" />}
                      {server.available === false && <span className="server-unavailable-tag">No disponible</span>}
                    </div>
                    <div className="server-tile-body">
                      <strong>{server.name}</strong>
                      {online && typeof live?.latency === 'number' && (
                        <span className="server-tile-ping">{live.latency} ms</span>
                      )}
                      <span
                        className={`server-tile-dot ${online ? 'ok' : 'off'}`}
                        title={online ? 'Online' : 'Offline o no responde'}
                      />
                    </div>
                  </div>
                  )
                })
              )}
            </div>

            <div className="modal-footer">
              <span>
                <Users />{' '}
                {isAdmin
                  ? 'Clic derecho en una instancia para fijarla, moverla, editarla o eliminarla'
                  : 'Las instancias se añaden con su código privado'}
              </span>
              {isAdmin && (
                <button className="btn-primary library-add" onClick={openNewInstance}>
                  <Plus /> Añadir instancia
                </button>
              )}
            </div>
          </section>
        </div>
      )}

      {ctxMenu && (
        <ContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          onClose={() => setCtxMenu(null)}
          items={[
            ...(isAdmin
              ? [
                  {
                    label: ctxMenu.server.pinned ? 'Quitar de fijadas' : 'Fijar instancia',
                    icon: ctxMenu.server.pinned ? contextMenuIcons.unpin : contextMenuIcons.pin,
                    onClick: () => togglePin(ctxMenu.server.id),
                  },
                  {
                    label: 'Editar instancia',
                    icon: contextMenuIcons.edit,
                    onClick: () => {
                      setEditingServer(mergedServers.find((entry) => entry.id === ctxMenu.server.id) || null)
                      setShowServers(false)
                      setShowAddServer(true)
                    },
                  },
                  {
                    label: 'Personalizar botón JUGAR',
                    icon: <Wand2 size={14} />,
                    onClick: () => openButtonEditor(ctxMenu.server.id),
                  },
                  {
                    label: 'Subir',
                    icon: <ArrowUp size={14} />,
                    onClick: () => moveServer(ctxMenu.server.id, -1),
                  },
                  {
                    label: 'Bajar',
                    icon: <ArrowDown size={14} />,
                    onClick: () => moveServer(ctxMenu.server.id, 1),
                  },
                  {
                    label:
                      ctxMenu.server.available === false
                        ? 'Marcar como disponible'
                        : 'Marcar como no disponible',
                    icon: contextMenuIcons.show,
                    onClick: () => toggleServerAvailability(ctxMenu.server.id),
                  },
                ]
              : []),
            {
              label: isAdmin ? 'Eliminar instancia' : 'Quitar de mi lista',
              icon: contextMenuIcons.delete,
              danger: true,
              divider: true,
              onClick: () => deleteServer(ctxMenu.server.id),
            },
          ]}
        />
      )}

      {showAddServer && (
        <ServerAddModal
          securityConfirmations={settings.securityConfirmations}
          isAdmin={isAdmin}
          initial={editingServer}
          onClose={() => { setShowAddServer(false); setEditingServer(null) }}
          existingCodes={knownCodes}
          onAdd={addCustomServer}
          onUpdate={updateCustomServer}
          onPreviewButton={handlePreviewButton}
          previewControlRef={buttonPreviewControl}
        />
      )}

      {showCodeModal && (
        <InstanceCodeModal onClose={() => setShowCodeModal(false)} onSubmit={addInstanceByCode} />
      )}

      {showSettings && (
        <SettingsModal
          settings={settings}
          initialTab={settingsTab}
          onSave={handleSaveSettings}
          onClose={closeSettings}
          onPreview={(next) => setSettingsPreview(next)}
          profile={{ gamertag: profile.gamertag, email: profile.email, xuid: profile.xuid }}
          onLogout={handleLogout}
          localSkin={localSkin}
          skinTextureUrl={cloudSkin || profile.skinTextureUrl}
          onOpenProfile={openProfile}
          onSkinChanged={() => setAvatarRefreshKey(Date.now())}
        />
      )}

      {showAdmin && isAdmin && (
        <AdminPanel
          gamertag={gamertag}
          config={remoteConfig}
          onChange={(next) => {
            setRemoteConfig(next)
            saveCachedConfig(next)
          }}
          onClose={() => setShowAdmin(false)}
        />
      )}

      {isAdmin && playEditMode && buttonDraft && (
        <PlayProperties
          config={buttonDraft}
          onChange={setButtonDraft}
          onClose={closeButtonEditor}
          fallbackColor={server?.buttonColor}
          contextLabel={server?.name}
        />
      )}

      {profileGamertag && (
        <ProfileModal
          gamertag={profileGamertag}
          viewer={gamertag}
          isAdmin={isAdmin}
          own={ownProfile}
          friends={loadFriends()}
          xuid={profile.xuid}
          localSkin={localSkin}
          skinTextureUrl={cloudSkin || profile.skinTextureUrl}
          onClose={() => setProfileGamertag(null)}
        />
      )}

      {toast && (
        <div key={toast.id} className={`eko-toast ${toast.kind}`} role="status" aria-live="polite">
          <span className="eko-toast-dot" aria-hidden="true" />
          {toast.message}
        </div>
      )}
    </main>
  )
}
