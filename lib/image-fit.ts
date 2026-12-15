'use client'

/**
 * Ajuste automático de imágenes de fondo.
 *
 * Una imagen de fondo debe LLenar toda el área: si se muestra "a su tamaño"
 * original quedan bandas vacías o se ve estirada. Aquí se recalcula en modo
 * *cover* (se escala hasta cubrir y se recorta por el centro), así la imagen
 * llena el fondo sin deformarse y sin perder lo importante del centro.
 *
 * El objetivo se limita a 1920×1080 de aspecto: la resolución de la pantalla
 * no cambia cómo se ve (solo pesa más), y un dataURL de 4K rompe la nube.
 */

/** Tope de píxeles del fondo recortado (1920×1080 = 2.073.600). */
const MAX_PIXELS = 1920 * 1080

/** Área de destino para el fondo actual (viewport), con el tope aplicado. */
export function backgroundTargetSize(): { width: number; height: number } {
  const vw = typeof window === 'undefined' ? 1920 : window.innerWidth || 1920
  const vh = typeof window === 'undefined' ? 1080 : window.innerHeight || 1080
  const pixels = vw * vh
  if (pixels <= MAX_PIXELS) return { width: Math.round(vw), height: Math.round(vh) }
  const factor = Math.sqrt(MAX_PIXELS / pixels)
  return { width: Math.round(vw * factor), height: Math.round(vh * factor) }
}

/**
 * Recorta la imagen para cubrir `target` exactamente (modo cover, centrado).
 * Devuelve un dataURL JPEG; si algo falla devuelve la imagen original.
 */
export function fitImageCover(
  source: string,
  target: { width: number; height: number } = backgroundTargetSize(),
  quality = 0.86,
): Promise<string> {
  return new Promise((resolve) => {
    if (!source) {
      resolve('')
      return
    }
    const img = new Image()
    let settled = false
    const finish = (value: string) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    const timer = window.setTimeout(() => finish(source), 10_000)
    img.onload = () => {
      window.clearTimeout(timer)
      try {
        const tw = Math.max(1, Math.round(target.width))
        const th = Math.max(1, Math.round(target.height))
        // Cover: el mayor de los dos factores, para que sobresalga por ambos lados.
        const scale = Math.max(tw / img.width, th / img.height)
        const w = Math.max(tw, Math.round(img.width * scale))
        const h = Math.max(th, Math.round(img.height * scale))
        const canvas = document.createElement('canvas')
        canvas.width = tw
        canvas.height = th
        const ctx = canvas.getContext('2d')
        if (!ctx) {
          finish(source)
          return
        }
        ctx.imageSmoothingEnabled = true
        ctx.imageSmoothingQuality = 'high'
        // Centrado: se recorta por igual por los cuatro lados.
        ctx.drawImage(img, Math.round((tw - w) / 2), Math.round((th - h) / 2), w, h)
        finish(canvas.toDataURL('image/jpeg', quality))
      } catch {
        finish(source)
      }
    }
    img.onerror = () => {
      window.clearTimeout(timer)
      finish(source)
    }
    img.src = source
  })
}
