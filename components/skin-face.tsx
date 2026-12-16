'use client'

import { useEffect, useMemo, useState } from 'react'
import { isAndroidPlatform, subscribeToPlatform } from '@/lib/android-bridge'
import { relayAvatarUrl, relaySkinUrl } from '@/lib/relay'
import { getSkinOverride } from '@/lib/skin-upload'

type SkinFaceProps = {
  gamertag?: string
  xuid?: string
  skinTextureUrl?: string
  localSkin?: string | null
  size?: number
  className?: string
  alt?: string
  refreshKey?: number
}

const CACHE_BUST = Date.now()

type HeadFaces = {
  front: string
  back: string
  left: string
  right: string
  top: string
  bottom: string
}

/**
 * Extrae las 6 caras de la cabeza desde una textura de skin de Minecraft
 * (formato 64×64). Cada cara compone también su capa exterior (layer/gorro).
 *
 *   Cara    base(x,y)  layer(x,y)
 *   Frente  (8,8)      (40,8)
 *   Atrás   (24,8)     (56,8)
 *   Derecha (0,8)      (32,8)   → derecha del personaje
 *   Izq.    (16,8)     (48,8)   → izquierda del personaje
 *   Arriba  (8,0)      (40,0)
 *   Abajo   (16,0)     (48,0)
 */
/**
 * Resultado de recortar la textura. `loaded` distingue una textura que cargó
 * (aunque el canvas no se pueda leer) de una que ni siquiera descargó.
 */
type FaceExtraction = { faces: HeadFaces | null; loaded: boolean }

function extractHeadFaces(source: string): Promise<FaceExtraction> {
  return new Promise((resolve) => {
    if (!source) {
      resolve({ faces: null, loaded: false })
      return
    }
    const img = new Image()
    let settled = false
    const finish = (value: FaceExtraction) => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      resolve(value)
    }
    // Una URL que ni carga ni falla no deja la cabeza esperando para siempre.
    const timer = window.setTimeout(() => finish({ faces: null, loaded: false }), 8000)
    img.crossOrigin = 'anonymous'
    img.onload = () => {
      try {
        const w = img.width
        const h = img.height
        // Solo una hoja de skin real (64×64 o 64×32) sirve para recortar caras.
        // Una imagen de avatar/render (128×128, 512×512…) daría recortes de
        // basura: se ignora para que se pinte el avatar en su lugar.
        if (w !== 64 || (h !== 64 && h !== 32)) {
          finish({ faces: null, loaded: false })
          return
        }
        const unit = Math.round(w / 64) || 1
        const crop = (x: number, y: number) => {
          const canvas = document.createElement('canvas')
          const s = 8 * unit
          canvas.width = s
          canvas.height = s
          const ctx = canvas.getContext('2d')
          if (!ctx) return ''
          ctx.imageSmoothingEnabled = false
          // Capa base
          ctx.drawImage(img, x * unit, y * unit, s, s, 0, 0, s, s)
          // Capa exterior (hat/layer): +32px en X respecto a la base
          if (w >= 64) {
            ctx.drawImage(img, (x + 32) * unit, y * unit, s, s, 0, 0, s, s)
          }
          return canvas.toDataURL('image/png')
        }
        const faces: HeadFaces = {
          front: crop(8, 8),
          back: crop(24, 8),
          right: crop(16, 8),
          left: crop(0, 8),
          top: crop(8, 0),
          bottom: crop(16, 0),
        }
        // Un canvas bloqueado (imagen sin CORS) devuelve '' o 'data:,' en vez
        // de lanzar: pintar esas caras dejaba la cabeza vacía en el móvil.
        const painted = (value: string) =>
          value.startsWith('data:image/png;base64,') && value.length > 100
        if (!Object.values(faces).every(painted)) {
          finish({ faces: null, loaded: true })
          return
        }
        finish({ faces, loaded: true })
      } catch {
        // No se pudo leer el canvas, pero la textura sí cargó: se pinta con
        // recortes CSS en vez de caer a un avatar genérico.
        finish({ faces: null, loaded: true })
      }
    }
    img.onerror = () => finish({ faces: null, loaded: false })
    img.src = source
  })
}

/**
 * En Android el WebView puede fallar al pintar imágenes remotas en el canvas
 * (CORS/origen localhost). El puente nativo las descarga y las entrega como
 * data URL, así la textura de la skin siempre llega y nunca se queda en un
 * avatar genérico.
 */
async function textureSource(source: string): Promise<string | null> {
  if (!source || source.startsWith('data:')) return source || null
  const native = window.ekoLauncher?.fetchImage
  if (native) {
    try {
      const dataUrl = await native(source)
      if (dataUrl && dataUrl.startsWith('data:image/')) return dataUrl
    } catch {}
  }
  return source
}

/**
 * Cubo 3D cuando solo hay un avatar (sin hoja de skin recortable): las 6
 * caras se pintan con la misma imagen para que la cabeza no quede hueca ni
 * sin textura al girar. La delantera usa <img> para poder detectar errores
 * de carga y caer al avatar de respaldo.
 */
function AvatarCube({
  src,
  alt,
  title,
  size,
  depth,
  className,
  onError,
}: {
  src: string
  alt: string
  title: string
  size: number
  depth: number
  className?: string
  onError?: () => void
}) {
  const side = { backgroundImage: `url(${src})` }
  return (
    <div
      className={`skin-head-3d skin-head-flat ${className || ''}`}
      style={{ width: size, height: size, ['--head-depth' as string]: `${depth}px` }}
      title={title}
    >
      <div className="skin-head-cube">
        <img
          src={src}
          alt={alt}
          className="skin-head-face skin-head-front"
          style={{ width: '100%', height: '100%', objectFit: 'cover', imageRendering: 'pixelated', display: 'block' }}
          onError={onError}
        />
        <div className="skin-head-face skin-head-back" style={side} />
        <div className="skin-head-face skin-head-left" style={side} />
        <div className="skin-head-face skin-head-right" style={side} />
        <div className="skin-head-face skin-head-top" style={side} />
        <div className="skin-head-face skin-head-bottom" style={side} />
      </div>
    </div>
  )
}

export function SkinFace({ gamertag, xuid, localSkin, skinTextureUrl, size = 48, className, alt, refreshKey }: SkinFaceProps) {
  const [faces, setFaces] = useState<HeadFaces | null>(null)
  const [textureUrl, setTextureUrl] = useState('')
  const [avatarUrl, setAvatarUrl] = useState('')
  const [avatarFailed, setAvatarFailed] = useState(false)
  // En Android el puente nativo se instala un poco después del primer render.
  // Sin este reintento la cabeza se quedaba en el avatar genérico para siempre.
  const [bridgeTick, setBridgeTick] = useState(0)
  // El puente de Capacitor puede marcar `data-platform="android"` después del
  // primer render. Sin escuchar ese cambio, la skin se resolvía con el orden de
  // PC (sin `stored=1`) y el móvil seguía pintando la skin genérica.
  const [isAndroid, setIsAndroid] = useState(() => isAndroidPlatform())

  const sig = useMemo(() => `${gamertag || ''}|${xuid || ''}|${refreshKey || ''}`, [gamertag, xuid, refreshKey])
  const depth = Math.round(size / 2)
  // En Android la skin se resuelve por gamertag a través del relay: no se leen
  // archivos del juego ni se piden permisos de almacenamiento.
  const preferGamertag = isAndroid

  useEffect(() => {
    const sync = () => setIsAndroid(isAndroidPlatform())
    sync()
    return subscribeToPlatform(sync)
  }, [])

  useEffect(() => {
    if (!isAndroid) return
    const timer = window.setTimeout(() => setBridgeTick((value) => value + 1), 1500)
    return () => window.clearTimeout(timer)
  }, [isAndroid])

  useEffect(() => {
    let active = true
    setAvatarFailed(false)

    const run = async () => {
      const relaySkinBase = relaySkinUrl(gamertag, xuid)
      const relaySkin = relaySkinBase && refreshKey ? `${relaySkinBase}&t=${refreshKey}` : relaySkinBase
      // Solo la textura propia de la cuenta, sin el relleno de mc-heads.
      const storedSkinBase = relaySkinUrl(gamertag, xuid, true)
      const storedSkin = storedSkinBase && refreshKey ? `${storedSkinBase}&t=${refreshKey}` : storedSkinBase
      // Texturas a probar, en orden. En Android se resuelve por GAMERTAG (no
      // hay archivos del juego ni APIs de Bedrock fiables); en PC manda la
      // textura local de Minecraft.
      const candidates: string[] = []
      if (preferGamertag) {
        // 0) la skin que el usuario eligió a mano en Ajustes > Cuenta.
        const override = getSkinOverride(gamertag, xuid)
        if (override) candidates.push(override)
        // 1) la textura que publicó el PC de esta cuenta en su perfil,
        // 2) la textura guardada para ese gamertag en el relay con `stored=1`
        //    (sin el flag, el relay completa con la skin de mc-heads: para un
        //    gamertag de Bedrock devuelve Steve y tapa la skin real).
        if (skinTextureUrl) candidates.push(skinTextureUrl)
        if (storedSkin) candidates.push(storedSkin)
        // 3) la skin pública del nombre de usuario (Java/GeyserMC) desde el
        //    relay y mc-heads. Es la cabeza que se registra por el username.
        if (relaySkin) candidates.push(relaySkin)
        if (gamertag) candidates.push(`https://mc-heads.net/skin/${encodeURIComponent(gamertag)}`)
      } else {
        if (localSkin) candidates.push(localSkin)
        if (skinTextureUrl) candidates.push(skinTextureUrl)
        if (relaySkin) candidates.push(relaySkin)
        if (storedSkin) candidates.push(storedSkin)
        if (gamertag) candidates.push(`https://mc-heads.net/skin/${encodeURIComponent(gamertag)}`)
      }

      // Una textura que cargó pero el WebView no pudo recortar (canvas
      // bloqueado) se guarda para pintarla con recortes CSS; una que ni cargó
      // se ignora. Así ninguna textura rota deja la cabeza en blanco.
      let sprite = ''
      for (const candidate of candidates) {
        if (!active) return
        if (!candidate) continue
        const source = await textureSource(candidate)
        if (!active) return
        if (!source) continue
        const { faces: result, loaded } = await extractHeadFaces(source)
        if (!active) return
        if (result) {
          setTextureUrl(source)
          setFaces(result)
          setAvatarUrl('')
          return
        }
        if (loaded && !sprite) sprite = source
      }
      if (sprite) {
        setFaces(null)
        setTextureUrl(sprite)
        return
      }
      // Fallback: avatar renderizado como cara frontal (relay primero).
      const directAvatar = gamertag
        ? `https://mc-api.io/render/HEAD/${encodeURIComponent(gamertag)}/BEDROCK?size=128&t=${CACHE_BUST}`
        : xuid
          ? `https://mc-api.io/render/HEAD/${encodeURIComponent(xuid)}?size=128&t=${CACHE_BUST}`
          : 'https://mc-heads.net/avatar/Steve/128'
      const avatar = relayAvatarUrl(gamertag, xuid) || directAvatar
      if (active) setAvatarUrl(avatar)
    }

    void run()
    return () => {
      active = false
    }
  }, [skinTextureUrl, localSkin, gamertag, xuid, sig, bridgeTick, isAndroid])

  if (!gamertag && !xuid && !localSkin) {
    return (
      <span
        className={className}
        style={{ width: size, height: size, display: 'inline-block', borderRadius: 8, background: 'linear-gradient(135deg,#a950d8,#5b2a86)' }}
      />
    )
  }

  // Textura sin recortar (el canvas falló): cada cara se recorta con
  // `background-position` sobre la propia textura. Funciona en cualquier
  // WebView y mantiene la skin real en la cabeza 3D. Se pintan DOS capas: la
  // base y la exterior (gorro/capa, +32px en X), como hace el recorte en canvas.
  if (!faces && textureUrl) {
    const sprite = (x: number, y: number) => ({
      backgroundImage: `url(${textureUrl}), url(${textureUrl})`,
      backgroundSize: '800% 800%, 800% 800%',
      backgroundRepeat: 'no-repeat, no-repeat',
      backgroundPosition: `${((x + 32) / 56) * 100}% ${(y / 56) * 100}%, ${(x / 56) * 100}% ${(y / 56) * 100}%`,
      imageRendering: 'pixelated' as const,
    })
    return (
      <div
        className={`skin-head-3d ${className || ''}`}
        style={{ width: size, height: size, ['--head-depth' as string]: `${depth}px` }}
        title={alt || `Skin de ${gamertag || 'jugador'}`}
      >
        <div className="skin-head-cube">
          <div className="skin-head-face skin-head-front"  style={sprite(8, 8)} />
          <div className="skin-head-face skin-head-back"   style={sprite(24, 8)} />
          <div className="skin-head-face skin-head-left"   style={sprite(16, 8)} />
          <div className="skin-head-face skin-head-right"  style={sprite(0, 8)} />
          <div className="skin-head-face skin-head-top"    style={sprite(8, 0)} />
          <div className="skin-head-face skin-head-bottom" style={sprite(16, 0)} />
        </div>
      </div>
    )
  }

  // Si no se pudo extraer la textura, se muestra el avatar dentro del cubo 3D:
  // un <img> se ve en cualquier WebView aunque el canvas/CORS falle, y al
  // mantener el ratón encima gira igual que la cabeza con skin. Las 6 caras se
  // pintan con la misma imagen para que la cabeza no quede hueca al girar.
  if (!faces && avatarUrl && !avatarFailed) {
    const fallback = gamertag
      ? `https://mc-heads.net/avatar/${encodeURIComponent(gamertag)}/128?t=${CACHE_BUST}`
      : ''
    return (
      <AvatarCube
        src={avatarUrl}
        alt={alt || `Skin de ${gamertag || 'jugador'}`}
        title={alt || `Skin de ${gamertag || 'jugador'}`}
        size={size}
        depth={depth}
        className={className}
        onError={() => {
          if (fallback && avatarUrl !== fallback) setAvatarUrl(fallback)
          else setAvatarFailed(true)
        }}
      />
    )
  }

  // En el móvil nunca se pinta la letra del nombre: si falla todo, se muestra
  // una cabeza de Steve para que la skin siempre se vea como cabeza.
  if (isAndroid && !faces) {
    return (
      <AvatarCube
        src="https://mc-heads.net/avatar/Steve/128"
        alt={alt || `Skin de ${gamertag || 'jugador'}`}
        title={alt || `Skin de ${gamertag || 'jugador'}`}
        size={size}
        depth={depth}
        className={className}
      />
    )
  }

  if (!faces && avatarFailed) {
    return (
      <span
        className={className}
        style={{ width: size, height: size, display: 'inline-block', borderRadius: 8, background: 'linear-gradient(135deg,#a950d8,#5b2a86)' }}
      />
    )
  }

  // Nunca una cabeza vacía: un cubo con caras transparentes (textura ilegible)
  // se veía como un hueco. Sin textura ni avatar se pinta el cubo con la
  // inicial de la cuenta.
  if (!faces) {
    return (
      <span
        className={className}
        aria-label={alt || `Skin de ${gamertag || 'jugador'}`}
        style={{
          width: size,
          height: size,
          display: 'grid',
          placeItems: 'center',
          borderRadius: 8,
          background: 'linear-gradient(135deg,#a950d8,#5b2a86)',
          color: '#fff',
          fontSize: Math.round(size * 0.42),
          fontWeight: 800,
        }}
      >
        {(gamertag || '?').slice(0, 1).toUpperCase()}
      </span>
    )
  }

  // Imágenes para cada cara (fallback: avatar en todas si no hay skin extraída).
  const faceImg = (key: keyof HeadFaces) => faces?.[key] || avatarUrl

  return (
    <div
      className={`skin-head-3d ${className || ''}`}
      style={{ width: size, height: size, ['--head-depth' as string]: `${depth}px` }}
      title={alt || `Skin de ${gamertag || 'jugador'}`}
    >
      <div className="skin-head-cube">
        <div className="skin-head-face skin-head-front"  style={{ backgroundImage: `url(${faceImg('front')})` }} />
        <div className="skin-head-face skin-head-back"   style={{ backgroundImage: `url(${faceImg('back')})` }} />
        <div className="skin-head-face skin-head-left"   style={{ backgroundImage: `url(${faceImg('left')})` }} />
        <div className="skin-head-face skin-head-right"  style={{ backgroundImage: `url(${faceImg('right')})` }} />
        <div className="skin-head-face skin-head-top"    style={{ backgroundImage: `url(${faceImg('top')})` }} />
        <div className="skin-head-face skin-head-bottom" style={{ backgroundImage: `url(${faceImg('bottom')})` }} />
      </div>
    </div>
  )
}
