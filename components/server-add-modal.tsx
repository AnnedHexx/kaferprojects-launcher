'use client'

import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ImagePlus,
  KeyRound,
  Link2,
  Palette,
  Plus,
  Search,
  Server,
  Upload,
  Wand2,
  X,
} from 'lucide-react'
import type { CustomServer } from '@/lib/servers'
import { fileToDataUrl } from '@/lib/media'
import { toCloudImage } from '@/lib/cloud-image'
import { useClosing } from '@/lib/use-closing'
import { PlayProperties } from '@/components/play-customizer'
import { type PlayButtonConfig, normalizePlayButton } from '@/lib/play-button'
import { generateInstanceCode, isValidInstanceCode, normalizeInstanceCode } from '@/lib/instance-codes'

/**
 * Lee la imagen del selector tal cual (sin comprimir: los renders se guardan
 * a calidad completa) y, si es grande, la sube al relay para que en el
 * documento de la nube solo viaje su URL. El relay recorta lo que pase de 3 M
 * de caracteres dentro del JSON y un data URL cortado deja el fondo en negro;
 * fuera del JSON no hay tope y se sirve con caché permanente.
 */
async function readImage(file: File, onDone: (value: string) => void, onError: (message: string) => void) {
  try {
    if (!file.type.startsWith('image/')) {
      onError('El archivo debe ser una imagen PNG, JPG o WEBP.')
      return
    }
    onDone(await toCloudImage(await fileToDataUrl(file)))
  } catch (error) {
    onError(error instanceof Error ? error.message : 'No se pudo leer la imagen.')
  }
}

export function ServerAddModal({
  onClose,
  onAdd,
  onUpdate,
  initial,
  isAdmin,
  existingCodes,
  onPreviewButton,
  previewControlRef,
}: {
  onClose: () => void
  onAdd: (server: CustomServer) => void
  onUpdate?: (server: CustomServer) => void
  initial?: CustomServer | null
  securityConfirmations: boolean
  isAdmin?: boolean
  /** Códigos ya usados: el generador evita repetirlos. */
  existingCodes?: string[]
  /** Muestra el botón JUGAR del menú con el diseño que se está editando. */
  onPreviewButton?: (preview: { config: PlayButtonConfig; fallbackColor: string } | null) => void
  /** Permite que el menú actualice la posición del botón al arrastrarlo. */
  previewControlRef?: React.MutableRefObject<React.Dispatch<React.SetStateAction<PlayButtonConfig>> | null>
}) {
  const { closing, requestClose } = useClosing(onClose)
  const editing = Boolean(initial)
  const [error, setError] = useState('')
  const [name, setName] = useState(initial?.name || '')
  const [ip, setIp] = useState(initial?.ip || '')
  const [port, setPort] = useState(initial?.port || '19132')
  const [banner, setBanner] = useState(initial?.banner || '')
  const [icon, setIcon] = useState(initial?.icon || '')
  const [background, setBackground] = useState(initial?.background || '')
  const [buttonColor, setButtonColor] = useState(initial?.buttonColor || '#7F49B4')
  const [buttonColorHex, setButtonColorHex] = useState(initial?.buttonColor || '#7F49B4')
  const [button, setButton] = useState<PlayButtonConfig>(() => normalizePlayButton(initial?.button))
  const [showButtonEditor, setShowButtonEditor] = useState(false)
  const [description, setDescription] = useState(initial?.description || '')
  const [scanning, setScanning] = useState(false)
  const [scanResults, setScanResults] = useState<{ port: number; motd?: string; players?: number; maxPlayers?: number; version?: string; offline?: boolean }[] | null>(null)
  const [scanError, setScanError] = useState('')
  const taken = (existingCodes || [])
    .map((entry) => entry.trim().toUpperCase())
    .filter((entry) => entry !== String(initial?.code || '').toUpperCase())
  const [code, setCode] = useState(() => initial?.code || generateInstanceCode(taken))
  const [codeError, setCodeError] = useState('')

  // Vista previa en vivo: mientras se edita, el botón JUGAR del menú usa este diseño.
  useEffect(() => {
    onPreviewButton?.(showButtonEditor ? { config: button, fallbackColor: buttonColor } : null)
    return () => onPreviewButton?.(null)
  }, [showButtonEditor, button, buttonColor, onPreviewButton])

  // El menú puede mover el botón mientras se arrastra en la vista previa.
  useEffect(() => {
    if (!previewControlRef) return
    previewControlRef.current = showButtonEditor ? setButton : null
    return () => {
      previewControlRef.current = null
    }
  }, [showButtonEditor, previewControlRef])

  const BUTTON_PRESETS = ['#7F49B4', '#A57FC4', '#5B2E86', '#CFCFCF', '#E05C8A', '#49B47F', '#4A90D9']

  function applyButtonColor(value: string) {
    const match = /^#?([0-9a-f]{6})$/i.exec(value.trim())
    if (!match) {
      setButtonColorHex(buttonColor)
      return
    }
    const hex = `#${match[1].toLowerCase()}`
    setButtonColor(hex)
    setButtonColorHex(hex)
  }

  function handleClose() {
    requestClose()
  }

  async function detectPort() {
    const host = ip.trim()
    if (!/^[a-zA-Z0-9.-]+$/.test(host)) {
      setScanError('Escribe primero la IP o dominio de la instancia.')
      return
    }
    setScanError('')
    setScanResults(null)
    setScanning(true)
    try {
      const result = await window.ekoLauncher?.discoverServer?.({ host })
      const servers = result?.servers || []
      setScanResults(servers)
      if (servers.length === 0) {
        setScanError('No encontré ninguna instancia Bedrock en ese host. Revisa la IP o copia el puerto exacto del panel.')
      } else if (servers.length === 1) {
        setPort(String(servers[0].port))
      }
    } catch {
      setScanError('No se pudo completar la búsqueda.')
    } finally {
      setScanning(false)
    }
  }

  function submit() {
    if (!name.trim()) {
      setError('Ponle un nombre a la instancia.')
      return
    }
    if (!/^[a-zA-Z0-9.-]+$/.test(ip.trim())) {
      setError('Introduce una IP o dominio válido (sin espacios).')
      return
    }
    const portNumber = Number(port)
    if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
      setError('El puerto debe estar entre 1 y 65535.')
      return
    }

    const finalCode = normalizeInstanceCode(code)
    if (!isValidInstanceCode(finalCode)) {
      setCodeError('El código debe tener el formato ABCD-1234.')
      return
    }
    if (taken.includes(finalCode)) {
      setCodeError('Ese código ya lo usa otra instancia. Genera otro o escribe uno distinto.')
      return
    }
    setCodeError('')

    const payload = {
      name: name.trim(),
      ip: ip.trim(),
      port: String(portNumber),
      banner: banner.trim(),
      icon: icon.trim(),
      background: background.trim(),
      description: description.trim(),
      buttonColor: buttonColor.toLowerCase(),
      button,
      code: finalCode,
      private: true,
    }

    if (editing && initial) {
      onUpdate?.({ ...initial, ...payload })
      requestClose()
      return
    }
    onAdd({
      id: `custom-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      available: true,
      ...payload,
    })
    requestClose()
  }

  // Mientras se personaliza el botón, se oculta el creador para ver el menú real.
  if (showButtonEditor) {
    return createPortal(
      <div className="play-props-layer" onClick={(event) => event.stopPropagation()}>
        <PlayProperties
          config={button}
          onChange={setButton}
          onClose={() => setShowButtonEditor(false)}
          fallbackColor={buttonColor}
          contextLabel={name.trim() || initial?.name || 'Nueva instancia'}
        />
      </div>,
      document.body,
    )
  }

  return (
    <div className={`server-modal-backdrop ${closing ? 'closing' : ''}`} onClick={handleClose}>
      <section className="server-add-modal" onClick={(event) => event.stopPropagation()} aria-label="Añadir instancia">
        <header className="instance-head">
          <div>
            <div className="modal-kicker">KAFERPROJECTS / INSTANCIA</div>
            <h1>{editing ? 'Editar instancia' : 'Nueva instancia'}</h1>
            <p>
              {editing
                ? `${initial?.name} · los cambios se guardan al confirmar`
                : 'Rellena los datos de conexión y guarda cuando quieras.'}
            </p>
          </div>
          <button className="modal-close instance-close" onClick={handleClose} aria-label="Cerrar">
            <X />
          </button>
        </header>

        <div className="instance-body">
          <section className="instance-section">
            <header className="instance-section-head">
              <Server />
              <div>
                <strong>Conexión</strong>
                <span>Nombre, IP y puerto de la instancia</span>
              </div>
            </header>

            <label className="server-field">
              <span>Nombre de la instancia</span>
              <div className="input-wrap">
                <Server />
                <input value={name} onChange={(event) => setName(event.target.value)} placeholder="Mi instancia de BedWars" />
              </div>
            </label>

            <div className="server-field-row">
              <label className="server-field">
                <span>IP o dominio</span>
                <div className="input-wrap">
                  <Link2 />
                  <input value={ip} onChange={(event) => setIp(event.target.value)} placeholder="play.miInstancia.net" />
                </div>
              </label>
              <label className="server-field small">
                <span>Puerto</span>
                <div className="input-wrap">
                  <input value={port} onChange={(event) => setPort(event.target.value)} placeholder="19132" inputMode="numeric" />
                </div>
              </label>
            </div>

            <div className="server-port-detect">
              <button type="button" className="btn-ghost" onClick={detectPort} disabled={scanning}>
                <Search /> {scanning ? 'Buscando puertos…' : 'Detectar puerto automáticamente'}
              </button>
              {scanning && <p className="settings-hint">Revisando todos los puertos del host. Tarda unos 15 segundos.</p>}
              {scanError && <p className="settings-error">{scanError}</p>}
              {scanResults && scanResults.length > 0 && (
                <div className="port-results">
                  {scanResults.map((item) => (
                    <button
                      type="button"
                      key={item.port}
                      className={`port-result ${String(item.port) === String(port) ? 'active' : ''}`}
                      onClick={() => setPort(String(item.port))}
                      title={item.motd || ''}
                    >
                      <b>:{item.port}</b>
                      <span>{item.motd || 'Instancia Bedrock'}</span>
                      <em>{item.maxPlayers ? `${item.players || 0}/${item.maxPlayers}` : item.version || ''}</em>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <p className="server-addon-hint">
              Todas las instancias son privadas: solo las ve quien añada su código.
            </p>
          </section>

          <section className="instance-section instance-code-section">
            <header className="instance-section-head">
              <KeyRound />
              <div>
                <strong>Código de la instancia</strong>
                <span>Con este código los jugadores podrán añadirla</span>
              </div>
            </header>
            <label className="server-field">
              <span>Código</span>
              <div className="input-wrap instance-code-input">
                <KeyRound />
                <input
                  value={code}
                  onChange={(event) => {
                    setCode(normalizeInstanceCode(event.target.value))
                    setCodeError('')
                  }}
                  placeholder="ABCD-1234"
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={9}
                />
                <button
                  type="button"
                  className="instance-code-generate"
                  onClick={() => {
                    setCode(generateInstanceCode(taken))
                    setCodeError('')
                  }}
                >
                  <Wand2 /> Generar
                </button>
              </div>
            </label>
            {codeError && <p className="settings-error">{codeError}</p>}
            <p className="server-addon-hint">
              Puedes escribir uno personalizado o generar uno aleatorio. Compártelo solo con quienes
              deban entrar.
            </p>
          </section>

          <section className="instance-section">
            <header className="instance-section-head">
              <ImagePlus />
              <div>
                <strong>Apariencia</strong>
                <span>Banner, icono y fondo de la instancia</span>
              </div>
            </header>

            <div className="server-assets">
              <div className="server-asset">
                <span>Banner</span>
                <div className="server-asset-preview banner">{banner ? <img src={banner} alt="Banner de la instancia" /> : <ImagePlus />}</div>
                <label className="btn-ghost server-upload">
                  <Upload /> Subir banner
                  <input
                    type="file"
                    accept="image/*"
                    hidden
                    onChange={(event) => {
                      const file = event.target.files?.[0]
                      if (file) readImage(file, setBanner, setError)
                      event.target.value = ''
                    }}
                  />
                </label>
              </div>
              <div className="server-asset">
                <span>Icono</span>
                <div className="server-asset-preview icon">{icon ? <img src={icon} alt="Icono de la instancia" /> : <ImagePlus />}</div>
                <label className="btn-ghost server-upload">
                  <Upload /> Subir icono
                  <input
                    type="file"
                    accept="image/*"
                    hidden
                    onChange={(event) => {
                      const file = event.target.files?.[0]
                      if (file) readImage(file, setIcon, setError)
                      event.target.value = ''
                    }}
                  />
                </label>
              </div>
              <div className="server-asset">
                <span>Fondo</span>
                <div className="server-asset-preview banner">{background ? <img src={background} alt="Fondo de la instancia" /> : <ImagePlus />}</div>
                <label className="btn-ghost server-upload">
                  <Upload /> Subir fondo
                  <input
                    type="file"
                    accept="image/*"
                    hidden
                    onChange={(event) => {
                      const file = event.target.files?.[0]
                      if (file) readImage(file, setBackground, setError)
                      event.target.value = ''
                    }}
                  />
                </label>
              </div>
            </div>
          </section>

          {isAdmin && (
          <section className="instance-section">
            <header className="instance-section-head">
              <Palette />
              <div>
                <strong>Color base del botón JUGAR</strong>
                <span>Se usa si no eliges un color principal en el personalizador</span>
              </div>
            </header>

            <div className="instance-color-row">
              <input
                type="color"
                className="instance-color-input"
                value={buttonColor}
                onChange={(event) => {
                  setButtonColor(event.target.value.toLowerCase())
                  setButtonColorHex(event.target.value.toLowerCase())
                }}
                aria-label="Elegir color del botón de la instancia"
              />
              <label className="server-field">
                <span>Código hexadecimal</span>
                <div className="input-wrap">
                  <input
                    value={buttonColorHex}
                    onChange={(event) => setButtonColorHex(event.target.value)}
                    onBlur={() => applyButtonColor(buttonColorHex)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') applyButtonColor(buttonColorHex)
                    }}
                    placeholder="#7F49B4"
                    maxLength={7}
                  />
                </div>
              </label>
            </div>
            <div className="instance-color-presets">
              {BUTTON_PRESETS.map((color) => (
                <button
                  key={color}
                  type="button"
                  className={buttonColor.toLowerCase() === color.toLowerCase() ? 'selected' : ''}
                  style={{ background: color }}
                  onClick={() => {
                    setButtonColor(color.toLowerCase())
                    setButtonColorHex(color.toLowerCase())
                  }}
                  aria-label={`Usar color ${color}`}
                  title={color}
                />
              ))}
            </div>
          </section>
          )}

          {error && <p className="settings-error">{error}</p>}
        </div>

        <footer className="instance-actions">
          {isAdmin && (
            <button type="button" className="instance-customize" onClick={() => setShowButtonEditor(true)}>
              <Wand2 /> Personalizar botón JUGAR
            </button>
          )}
          <div>
            <button className="btn-ghost" onClick={handleClose}>
              Cancelar
            </button>
            <button className="btn-primary" data-sfx="confirm" onClick={submit}>
              {editing ? 'Guardar cambios' : (<><Plus /> Añadir instancia</>)}
            </button>
          </div>
        </footer>
      </section>
    </div>
  )
}
