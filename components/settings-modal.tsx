'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Check,
  Cpu,
  Eye,
  ExternalLink,
  EyeOff,
  Info,
  MessageCircle,
  Play,
  RotateCw,
  Save,
  Shield,
  SlidersHorizontal,
  Trash2,
  User,
  X,
} from 'lucide-react'
import {
  EkoSettings,
  defaultSettings,
  normalizeHex,
} from '@/lib/settings'
import { clearJoinedServers } from '@/lib/servers'
import { revealAccountPassword, confirmAndRememberPassword } from '@/lib/account-store'
import { SkinFace } from '@/components/skin-face'
import { useClosing } from '@/lib/use-closing'
import { isAndroidPlatform, subscribeToPlatform } from '@/lib/android-bridge'
import { fitImageCover } from '@/lib/image-fit'
import {
  clearSkinOverride,
  hasSkinOverride,
  normalizeSkinPng,
  setSkinOverride,
  uploadSkinToRelay,
} from '@/lib/skin-upload'

type TabId =
  | 'general'
  | 'performance'
  | 'privacy'
  | 'account'
  | 'about'

export type SettingsTab = TabId

const tabs: { id: TabId; label: string; icon: React.ElementType }[] = [
  { id: 'general', label: 'General', icon: SlidersHorizontal },
  { id: 'performance', label: 'Rendimiento', icon: Cpu },
  { id: 'privacy', label: 'Privacidad', icon: Shield },
  { id: 'account', label: 'Cuenta', icon: User },
  { id: 'about', label: 'Acerca de KaferProjects', icon: Info },
]

const APP_VERSION = process.env.NEXT_PUBLIC_APP_VERSION || '1.0.3'

// Releases de GitHub: el botón de actualizar lee el último release publicado y
// ofrece el asset que corresponde a esta plataforma (.apk en Android, .exe en PC).
const RELEASES_REPO = 'AnnedHexx/kaferprojects-launcher'
const RELEASES_API = `https://api.github.com/repos/${RELEASES_REPO}/releases/latest`
const RELEASES_PAGE = `https://github.com/${RELEASES_REPO}/releases/latest`

/** Compara dos versiones semver simples ("1.0.10" > "1.0.9"). */
function compareVersions(left: string, right: string): number {
  const parse = (value: string) => value.replace(/^v/i, '').split('.').map((part) => parseInt(part, 10) || 0)
  const a = parse(left)
  const b = parse(right)
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const av = a[index] || 0
    const bv = b[index] || 0
    if (av > bv) return 1
    if (av < bv) return -1
  }
  return 0
}

/**
 * En móvil no existen los ajustes de escritorio.
 * La plataforma se sigue en vivo: Capacitor puede marcarla después del primer render.
 */
function useIsAndroidPlatform(): boolean {
  const [isAndroid, setIsAndroid] = useState(isAndroidPlatform)
  useEffect(() => {
    const sync = () => setIsAndroid(isAndroidPlatform())
    sync()
    return subscribeToPlatform(sync)
  }, [])
  return isAndroid
}

/** Abre enlaces de soporte en el navegador (nunca dentro del launcher). */
function openExternalLink(url: string) {
  if (typeof window === 'undefined') return
  if (window.ekoLauncher?.openExternal) {
    window.ekoLauncher.openExternal(url)
    return
  }
  window.open(url, '_blank', 'noopener,noreferrer')
}

function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (value: boolean) => void; label: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`switch ${checked ? 'on' : ''}`}
      onClick={() => onChange(!checked)}
    >
      <span />
    </button>
  )
}

function Row({ title, description, children }: { title: string; description?: string; children: React.ReactNode }) {
  return (
    <div className="settings-toggle">
      <div>
        <strong>{title}</strong>
        {description && <span>{description}</span>}
      </div>
      {children}
    </div>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="settings-field">
      <span>{label}</span>
      {children}
    </label>
  )
}

function ColorRow({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return (
    <div className="color-row">
      <span>{label}</span>
      <div className="color-control">
        <input
          type="color"
          value={normalizeHex(value)}
          onChange={(event) => onChange(event.target.value)}
          aria-label={label}
        />
        <input
          className="color-hex"
          value={value}
          maxLength={7}
          spellCheck={false}
          onChange={(event) => onChange(event.target.value)}
          onBlur={(event) => onChange(normalizeHex(event.target.value, normalizeHex(value)))}
          aria-label={`${label} en hexadecimal`}
        />
      </div>
    </div>
  )
}

export function SettingsModal({
  settings,
  onSave,
  onClose,
  onPreview,
  profile,
  onLogout,
  initialTab = 'general',
  servers,
  localSkin,
  skinTextureUrl,
  onOpenProfile,
}: {
  settings: EkoSettings
  onSave: (settings: EkoSettings) => void
  onClose: () => void
  onPreview?: (settings: EkoSettings) => void
  profile?: { gamertag: string; email: string; xuid?: string }
  onLogout?: () => void
  initialTab?: TabId
  servers?: { id: number; name: string }[]
  localSkin?: string | null
  skinTextureUrl?: string
  onOpenProfile?: (gamertag: string) => void
}) {
  const { closing, requestClose } = useClosing(onClose)
  const isAndroid = useIsAndroidPlatform()
  const [tab, setTab] = useState<TabId>(initialTab)
  const visibleTabs = tabs
  const [deviceInfo, setDeviceInfo] = useState('')
  // En Android la pestaña General muestra datos del propio dispositivo.
  useEffect(() => {
    if (!isAndroid) {
      setDeviceInfo('')
      return
    }
    let active = true
    void (async () => {
      try {
        const info = await window.ekoLauncher?.getSystemInfo?.()
        if (!active || !info) return
        const parts = [info.platform, info.hostname, info.arch]
          .map((value) => (value ? String(value) : ''))
          .filter(Boolean)
        if (parts.length) setDeviceInfo(parts.join(' · '))
      } catch {}
    })()
    return () => {
      active = false
    }
  }, [isAndroid])
  const [draft, setDraft] = useState<EkoSettings>(settings)
  const [saved, setSaved] = useState(false)
  const [assetError, setAssetError] = useState('')
  const [updateState, setUpdateState] = useState<'idle' | 'checking' | 'latest' | 'new' | 'error'>('idle')
  const [updateVersion, setUpdateVersion] = useState('')
  const [updateDownloadUrl, setUpdateDownloadUrl] = useState<string | null>(null)
  const [revealedPassword, setRevealedPassword] = useState('')
  const [passwordHint, setPasswordHint] = useState('')
  const [passwordForm, setPasswordForm] = useState(false)
  const [passwordDraft, setPasswordDraft] = useState('')
  const holdingPassword = useRef(false)

  /** Muestra la contraseña real de la cuenta mientras se mantiene pulsado el botón. */
  async function revealPassword() {
    holdingPassword.current = true
    const tag = profile?.gamertag
    if (!tag) {
      setPasswordHint('Inicia sesión para ver la contraseña de tu cuenta.')
      return
    }
    const saved = await revealAccountPassword(tag)
    if (!holdingPassword.current) return
    if (!saved) {
      // Todavía no está guardada: se pide una vez y queda para siempre.
      setPasswordHint('Escribe tu contraseña una vez para guardarla en este equipo. Después el botón la mostrará al instante.')
      setPasswordForm(true)
      return
    }
    setPasswordHint('')
    setRevealedPassword(saved)
  }

  function hidePassword() {
    holdingPassword.current = false
    setRevealedPassword('')
  }

  async function savePasswordOnce() {
    const tag = profile?.gamertag
    if (!tag || !passwordDraft) return
    const ok = await confirmAndRememberPassword(tag, passwordDraft)
    if (!ok) {
      setPasswordHint('Esa contraseña no coincide con la de tu cuenta.')
      return
    }
    setRevealedPassword(passwordDraft)
    setPasswordDraft('')
    setPasswordForm(false)
    setPasswordHint('Contraseña guardada en este equipo. Ya puedes verla cuando quieras.')
    window.setTimeout(() => setRevealedPassword(''), 15000)
  }

  const set = <K extends keyof EkoSettings>(key: K, value: EkoSettings[K]) =>
    setDraft((current) => ({ ...current, [key]: value }))

  // Vista previa en vivo de la apariencia: cada cambio se refleja al instante en el launcher.
  useEffect(() => {
    onPreview?.(draft)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft])

  function setColorAt(key: 'accentGradient' | 'playColors', index: number, value: string) {
    setDraft((current) => {
      const next = [...current[key]]
      next[index] = value
      return { ...current, [key]: next }
    })
  }

  function setColorCount(key: 'accentGradient' | 'playColors', count: number) {
    setDraft((current) => {
      const next = current[key].slice(0, count)
      while (next.length < count) {
        next.push(defaultSettings[key][next.length] || current.accentColor)
      }
      return { ...current, [key]: next }
    })
  }

  const accentColors = useMemo(
    () => draft.accentGradient.map((color) => normalizeHex(color, draft.accentColor)),
    [draft.accentGradient, draft.accentColor],
  )
  const playColors = useMemo(
    () => draft.playColors.map((color) => normalizeHex(color, draft.accentColor)),
    [draft.playColors, draft.accentColor],
  )
  const accentBackground =
    draft.accentMode === 'gradient' && accentColors.length > 1
      ? `linear-gradient(135deg, ${accentColors.join(', ')})`
      : normalizeHex(draft.accentColor)
  const playBackground = playColors.length > 1 ? `linear-gradient(90deg, ${playColors.join(', ')})` : playColors[0]

  const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(settings), [draft, settings])

  function handleSave() {
    onSave(draft)
    setSaved(true)
    window.setTimeout(() => setSaved(false), 1800)
  }

  function handleReset() {
    if (draft.securityConfirmations && !window.confirm('¿Restablecer todos los Ajustes de KaferProjects?')) return
    setDraft({ ...defaultSettings })
  }

  async function handleBackgroundFile(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    if (!file.type.startsWith('image/')) {
      setAssetError('El fondo debe ser una imagen PNG, JPG o WEBP.')
      return
    }
    const reader = new FileReader()
    reader.onload = async () => {
      setAssetError('')
      try {
        // Se recorta al tamaño del área para que LLenE el fondo sin deformarse.
        const fitted = await fitImageCover(String(reader.result || ''))
        set('backgroundImage', fitted || String(reader.result || ''))
      } catch {
        set('backgroundImage', String(reader.result || ''))
      }
    }
    reader.readAsDataURL(file)
  }

  // --- Skin elegida a mano (solo Android) ---
  const [skinRefresh, setSkinRefresh] = useState(0)
  const [skinOverrideOn, setSkinOverrideOn] = useState(false)
  const [skinStatus, setSkinStatus] = useState('')

  useEffect(() => {
    setSkinOverrideOn(hasSkinOverride(profile?.gamertag, profile?.xuid))
  }, [profile?.gamertag, profile?.xuid])

  async function handleSkinFile(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    const gamertag = profile?.gamertag
    const xuid = profile?.xuid
    if (!gamertag && !xuid) {
      setAssetError('Inicia sesión para elegir una skin.')
      return
    }
    try {
      const skin = await normalizeSkinPng(file)
      setAssetError('')
      // Primero en el dispositivo (se ve al instante), luego en la nube.
      setSkinOverride(skin, gamertag, xuid)
      setSkinOverrideOn(true)
      setSkinRefresh((value) => value + 1)
      setSkinStatus('Skin aplicada en este dispositivo.')
      try {
        await uploadSkinToRelay(gamertag, xuid, skin)
        setSkinStatus('Skin guardada en la nube: se verá en todos tus dispositivos.')
      } catch {
        setSkinStatus('Skin aplicada en este dispositivo. La nube no respondió; se sincronizará al volver a intentarlo.')
      }
    } catch {
      setAssetError('No se pudo leer la imagen. Usa un PNG de skin (64×64 px).')
    }
  }

  function handleClearSkin() {
    clearSkinOverride(profile?.gamertag, profile?.xuid)
    setSkinOverrideOn(false)
    setSkinRefresh((value) => value + 1)
    setSkinStatus('')
  }

  async function checkUpdates() {
    setUpdateState('checking')
    setUpdateVersion('')
    setUpdateDownloadUrl(null)
    try {
      const res = await fetch(RELEASES_API, { headers: { Accept: 'application/vnd.github+json' } })
      if (!res.ok) throw new Error(`github-${res.status}`)
      const data = (await res.json()) as {
        tag_name?: string
        html_url?: string
        assets?: { name?: string; browser_download_url?: string }[]
      }
      const latest = (data.tag_name || '').replace(/^v/i, '')
      if (!latest) throw new Error('sin-tag')
      setUpdateVersion(latest)
      if (compareVersions(latest, APP_VERSION) <= 0) {
        setUpdateState('latest')
        return
      }
      // Asset de esta plataforma; si el release aún no lo trae, se abre la página
      // del release para que el enlace nunca quede muerto.
      const asset = (data.assets || []).find((item) => {
        const name = (item.name || '').toLowerCase()
        return isAndroid ? name.endsWith('.apk') : name.endsWith('.exe')
      })
      setUpdateDownloadUrl(asset?.browser_download_url || data.html_url || RELEASES_PAGE)
      setUpdateState('new')
    } catch {
      setUpdateState('error')
    }
  }

  return (
    <div className={`server-modal-backdrop ${closing ? 'closing' : ''}`} onClick={requestClose}>
      <section className="settings-modal" onClick={(event) => event.stopPropagation()} aria-label="Configuración de KaferProjects Launcher">
        <button className="modal-close" onClick={requestClose} aria-label="Cerrar configuración">
          <X />
        </button>
        <div className="settings-layout">
          <nav className="settings-tabs" aria-label="Secciones de configuración">
            <div className="settings-tabs-brand">
              <strong>Configuración</strong>
              <span>Ajustes de KaferProjects</span>
            </div>
            {visibleTabs.map((item) => {
              const Icon = item.icon
              return (
                <button key={item.id} className={tab === item.id ? 'active' : ''} onClick={() => setTab(item.id)}>
                  <Icon /> {item.label}
                </button>
              )
            })}
          </nav>

          <div className="settings-content">
            {tab === 'general' && (
              <>
                <div className="settings-pane-head">
                  <h2>General</h2>
                  <p>{isAndroid ? 'Comportamiento del launcher en Android.' : 'Comportamiento del launcher en Windows.'}</p>
                </div>
                <div className="settings-body">
                  {isAndroid ? (
                    <>
                      <Row
                        title="Abrir Minecraft al entrar"
                        description="Al pulsar JUGAR se abre Minecraft y entra a la instancia. Si lo desactivas, solo se copia la IP para pegarla a mano."
                      >
                        <Toggle
                          checked={draft.androidOpenGameOnJoin}
                          onChange={(v) => set('androidOpenGameOnJoin', v)}
                          label="Abrir Minecraft al entrar"
                        />
                      </Row>
                      <p className="settings-note">
                        {deviceInfo ? `Dispositivo: ${deviceInfo}.` : 'Leyendo los datos del dispositivo…'}
                      </p>
                    </>
                  ) : (
                    <>
                      <Row title="Iniciar con Windows" description="Abre KaferProjects Launcher al encender el equipo.">
                        <Toggle
                          checked={draft.startWithWindows}
                          onChange={(v) => set('startWithWindows', v)}
                          label="Iniciar con Windows"
                        />
                      </Row>
                      <Row title="Minimizar al cerrar" description="Oculta el launcher en la bandeja en vez de cerrarlo.">
                        <Toggle
                          checked={draft.minimizeOnClose}
                          onChange={(v) => set('minimizeOnClose', v)}
                          label="Minimizar al cerrar"
                        />
                      </Row>
                      <Row title="Minimizar al jugar" description="Oculta el launcher al unirte a una instancia.">
                        <Toggle
                          checked={draft.minimizeOnPlay}
                          onChange={(v) => set('minimizeOnPlay', v)}
                          label="Minimizar al jugar"
                        />
                      </Row>
                    </>
                  )}
                  <Row
                    title="Fondo del launcher"
                    description="Elige una imagen de fondo. Se ajusta automáticamente para llenar toda la pantalla."
                  >
                    <div className="background-actions">
                      <label className="settings-file-btn">
                        Elegir imagen
                        <input
                          type="file"
                          accept="image/png,image/jpeg,image/webp"
                          onChange={handleBackgroundFile}
                          aria-label="Elegir imagen de fondo"
                        />
                      </label>
                      {draft.backgroundImage && (
                        <button
                          type="button"
                          className="ghost-button"
                          onClick={() => set('backgroundImage', '')}
                        >
                          <Trash2 /> Quitar
                        </button>
                      )}
                    </div>
                  </Row>
                  <p className="settings-note">
                    Recomendado: usa una imagen con el mismo tamaño/resolución que el fondo actual (1920×1080) para evitar errores de
                    recorte o bandas vacías. Se adapta sola, pero así se ve exactamente como en el archivo original.
                  </p>
                  {servers && servers.length > 0 && (
                    <p className="settings-note">
                      No hay una instancia predeterminada: al abrir KaferProjects Launcher no se selecciona ninguna. Elige una desde
                      JUGAR o desde la barra lateral.
                    </p>
                  )}
                  <p className="settings-note">
                    KaferProjects Launcher está pensado para Minecraft Bedrock Edition. Los ajustes de Java no se incluyen.
                  </p>
                </div>
              </>
            )}

            {tab === 'performance' && (
              <>
                <div className="settings-pane-head">
                  <h2>Rendimiento</h2>
                  <p>Reduce el consumo del launcher en equipos modestos.</p>
                </div>
                <div className="settings-body">
                  <Row title="Modo ligero" description="Desactiva animaciones y efectos para consumir menos recursos.">
                    <Toggle checked={draft.liteMode} onChange={(v) => set('liteMode', v)} label="Modo ligero" />
                  </Row>
                  <Row title="Animaciones reducidas" description="Menos movimiento en la interfaz.">
                    <Toggle checked={draft.reducedAnimations} onChange={(v) => set('reducedAnimations', v)} label="Animaciones reducidas" />
                  </Row>
                  {!isAndroid && (
                    <>
                      <Row title="Rich Presence de Discord" description="Muestra tu actividad de KaferProjects en Discord.">
                        <Toggle checked={draft.discordPresence} onChange={(v) => set('discordPresence', v)} label="Rich Presence" />
                      </Row>
                      <Row title="Mostrar instancia en Discord" description="Solo muestra la instancia cuando estás jugando de verdad.">
                        <Toggle checked={draft.richServers} onChange={(v) => set('richServers', v)} label="Mostrar instancia en Discord" />
                      </Row>
                    </>
                  )}
                  {isAndroid && (
                    <p className="settings-note">El estado de Discord solo existe en la versión de Windows.</p>
                  )}
                </div>
              </>
            )}

            {tab === 'privacy' && (
              <>
                <div className="settings-pane-head">
                  <h2>Privacidad y seguridad</h2>
                  <p>Control de datos y confirmaciones.</p>
                </div>
                <div className="settings-body">
                  <Row
                    title="Contraseña de la cuenta"
                    description="Mantén pulsado el botón para ver la contraseña real de tu cuenta. Se guarda cifrada con tu sesión, no en texto plano."
                  >
                    {passwordForm ? (
                      <div className="password-save">
                        <input
                          type="password"
                          className="settings-password-input"
                          placeholder="Tu contraseña"
                          value={passwordDraft}
                          autoFocus
                          onChange={(event) => setPasswordDraft(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') void savePasswordOnce()
                          }}
                        />
                        <button type="button" className="btn-primary" onClick={() => void savePasswordOnce()}>
                          <Save /> Guardar
                        </button>
                        <button
                          type="button"
                          className="btn-ghost"
                          onClick={() => {
                            setPasswordForm(false)
                            setPasswordDraft('')
                            setPasswordHint('')
                          }}
                        >
                          <X />
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className={`btn-ghost password-reveal${revealedPassword ? ' is-revealed' : ''}`}
                        onPointerDown={(event) => {
                          event.preventDefault()
                          void revealPassword()
                        }}
                        onPointerUp={hidePassword}
                        onPointerLeave={hidePassword}
                        onPointerCancel={hidePassword}
                        onContextMenu={(event) => event.preventDefault()}
                      >
                        {revealedPassword ? <EyeOff /> : <Eye />}
                        {revealedPassword ? 'Suelta para ocultar' : 'Mantener pulsado'}
                      </button>
                    )}
                  </Row>
                  {revealedPassword && (
                    <p className="settings-note password-reveal-value">
                      <code>{revealedPassword}</code>
                    </p>
                  )}
                  {passwordHint && <p className="settings-note">{passwordHint}</p>}
                  <Row title="Confirmaciones de seguridad" description="Pide confirmación al cerrar sesión, añadir instancias o restablecer ajustes.">
                    <Toggle
                      checked={draft.securityConfirmations}
                      onChange={(v) => set('securityConfirmations', v)}
                      label="Confirmaciones de seguridad"
                    />
                  </Row>
                  <Row title="Guardar historial de instancias" description="Mantiene en la barra lateral las instancias a las que te uniste.">
                    <Toggle checked={draft.saveHistory} onChange={(v) => set('saveHistory', v)} label="Guardar historial" />
                  </Row>
                  <Row title="Borrar historial al salir" description="Elimina el historial de instancias al cerrar el launcher.">
                    <Toggle checked={draft.clearHistoryOnExit} onChange={(v) => set('clearHistoryOnExit', v)} label="Borrar historial al salir" />
                  </Row>
                  <div className="settings-actions">
                    <button
                      className="btn-ghost"
                      onClick={() => {
                        if (!draft.securityConfirmations || window.confirm('¿Borrar el historial de instancias?')) {
                          clearJoinedServers()
                          setAssetError('')
                          window.alert('Historial de instancias borrado.')
                        }
                      }}
                    >
                      <Trash2 /> Borrar historial ahora
                    </button>
                  </div>
                </div>
              </>
            )}

            {tab === 'account' && (
              <>
                <div className="settings-pane-head">
                  <h2>Cuenta</h2>
                  <p>Tu cuenta local y opciones de sesión.</p>
                </div>
                <div className="settings-body">
                  <div className="account-card">
                    <SkinFace
                      gamertag={profile?.gamertag}
                      xuid={profile?.xuid}
                      localSkin={localSkin}
                      skinTextureUrl={skinTextureUrl}
                      refreshKey={skinRefresh}
                      size={64}
                    />
                    <div>
                      <strong>{profile?.gamertag || 'Sin iniciar sesión'}</strong>
                      <span>{profile?.email || 'Cuenta local de KaferProjects'}</span>
                      {profile?.xuid && <span className="account-xuid">XUID {profile.xuid}</span>}
                    </div>
                    {profile?.gamertag && (
                      <button
                        type="button"
                        className="btn-ghost account-profile-btn"
                        onClick={() => onOpenProfile?.(profile.gamertag)}
                      >
                        Ver mi perfil
                      </button>
                    )}
                  </div>
                  {isAndroid && (
                    <>
                      <Row
                        title="Elegir skin"
                        description="Sube el PNG de la skin que quieras (64×64) y se usará en tu cabeza en lugar de la skin de la cuenta."
                      >
                        <div className="background-actions">
                          <label className="settings-file-btn">
                            {skinOverrideOn ? 'Cambiar skin' : 'Elegir skin'}
                            <input
                              type="file"
                              accept="image/png,image/*"
                              onChange={handleSkinFile}
                              aria-label="Elegir skin de Minecraft"
                            />
                          </label>
                          {skinOverrideOn && (
                            <button type="button" className="btn-ghost" onClick={handleClearSkin}>
                              <Trash2 /> Quitar
                            </button>
                          )}
                        </div>
                      </Row>
                      {skinStatus && <p className="settings-note">{skinStatus}</p>}
                      <p className="settings-note">
                        Recomendado: PNG de skin de 64×64 px. Las skins de 64×32 (clásicas) se convierten solas. La skin se guarda en
                        la nube para la cuenta {profile?.gamertag || 'actual'}.
                      </p>
                    </>
                  )}
                  <Row title="Cerrar sesión" description="Cierra la sesión actual y vuelve a la pantalla de acceso.">
                    <button
                      className="btn-ghost"
                      type="button"
                      onClick={() => {
                        if (!draft.securityConfirmations || window.confirm('¿Cerrar sesión de KaferProjects Launcher?')) {
                          onLogout?.()
                        }
                      }}
                    >
                      Cerrar sesión
                    </button>
                  </Row>
                  <p className="settings-note">
                    Tu cuenta y tus instancias se guardan en este dispositivo.
                  </p>
                </div>
              </>
            )}

            {tab === 'about' && (
              <>
                <div className="settings-pane-head">
                  <h2>Acerca de KaferProjects</h2>
                  <p>Información del launcher.</p>
                </div>
                <div className="settings-body">
                  <div className="about-card">
                    <div className="about-logo">
                      <img src="./kafer-logo.svg" alt="" />
                    </div>
                    <div>
                      <strong>KaferProjects Launcher</strong>
                      <span>Versión {APP_VERSION} · Minecraft Bedrock</span>
                    </div>
                  </div>
                  <div className="settings-actions">
                    <button className="btn-primary" onClick={checkUpdates} disabled={updateState === 'checking'}>
                      <RotateCw className={updateState === 'checking' ? 'spin' : ''} />
                      {updateState === 'checking' ? 'Buscando…' : 'Buscar actualizaciones'}
                    </button>
                    {updateState === 'latest' && (
                      <span className="settings-inline-note">
                        <Check /> Ya tienes la última versión (V{APP_VERSION}).
                      </span>
                    )}
                    {updateState === 'error' && (
                      <span className="settings-inline-note is-error">
                        No se pudo comprobar la actualización. Revisa tu conexión.
                      </span>
                    )}
                    {updateState === 'new' && (
                      <div className="settings-inline-note update-available">
                        <Check /> Encontramos la nueva V{updateVersion}.
                        {updateDownloadUrl && (
                          <button
                            className="btn-ghost update-download"
                            onClick={() => openExternalLink(updateDownloadUrl)}
                          >
                            <ExternalLink /> Descargar
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                  <p className="about-credits">
                    Launcher de Minecraft Bedrock. Créditos: KaferProjects.
                  </p>
                  <div className="settings-actions">
                    <button className="btn-ghost" onClick={() => openExternalLink('https://discord.com/invite/JK7gZmNysM')}>
                      <MessageCircle /> Soporte en Discord
                    </button>
                    <button className="btn-ghost" onClick={() => openExternalLink('https://x.com/Kafer_Projects')}>
                      <ExternalLink /> x.com/Kafer_Projects
                    </button>
                  </div>
                </div>
              </>
            )}

            {saved && (
              <p className="form-ok">
                <Check /> Ajustes guardados correctamente.
              </p>
            )}

            <div className="settings-footer">
              <span className="settings-note">
                {dirty ? 'Vista previa activa · se revierte si cierras sin guardar.' : 'Los cambios se aplican al guardar.'}
              </span>
              <div className="settings-actions">
                <button className="btn-ghost" onClick={handleReset}>
                  <RotateCw /> Restablecer todo
                </button>
                <button
                  className="btn-ghost"
                  onClick={() => setDraft(settings)}
                  disabled={!dirty}
                  title="Volver a la apariencia guardada"
                >
                  <X /> Descartar
                </button>
                <button className="btn-primary" data-sfx="confirm" onClick={handleSave} disabled={!dirty && !saved}>
                  <Save /> Guardar cambios
                </button>
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>
  )
}
