'use client'

import { relayUrl } from './relay'

/**
 * Elección manual de skin (solo Android).
 *
 * El usuario puede subir su propio PNG de skin y usarlo en la cabeza del
 * launcher aunque la cuenta no tenga textura publicada. Se guarda en el
 * dispositivo (para verla al instante) y en el catálogo del relay (para que
 * la sincronice con cualquier otro dispositivo con la misma cuenta).
 */

const OVERRIDE_PREFIX = 'kafer.skin.override.'
/** Tope del relay: `cleanSkin()` rechaza dataURLs de PNG por encima de esto. */
const MAX_PNG_CHARS = 120_000

function overrideKey(gamertag?: string, xuid?: string): string {
  const id = String(xuid || gamertag || '').trim().toLowerCase()
  return id ? `${OVERRIDE_PREFIX}${id}` : ''
}

/** Skin elegida a mano para esta cuenta (vacío si no hay). */
export function getSkinOverride(gamertag?: string, xuid?: string): string {
  const key = overrideKey(gamertag, xuid)
  if (!key || typeof window === 'undefined') return ''
  try {
    return String(window.localStorage.getItem(key) || '')
  } catch {
    return ''
  }
}

export function hasSkinOverride(gamertag?: string, xuid?: string): boolean {
  return Boolean(getSkinOverride(gamertag, xuid))
}

export function setSkinOverride(skin: string, gamertag?: string, xuid?: string): void {
  const key = overrideKey(gamertag, xuid)
  if (!key || typeof window === 'undefined') return
  try {
    window.localStorage.setItem(key, skin)
  } catch {}
}

export function clearSkinOverride(gamertag?: string, xuid?: string): void {
  const key = overrideKey(gamertag, xuid)
  if (!key || typeof window === 'undefined') return
  try {
    window.localStorage.removeItem(key)
  } catch {}
}

function loadImage(source: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('image-load-failed'))
    img.src = source
  })
}

function readFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(new Error('file-read-failed'))
    reader.readAsDataURL(file)
  })
}

/**
 * Convierte cualquier imagen de skin a un PNG 64×64 listo para el relay:
 * - 64×64: se usa tal cual.
 * - 64×32 (skin clásica): se completa con los brazo/pierna izquierdos en espejo.
 * - otro tamaño: se escala para que llene 64×64.
 */
export async function normalizeSkinPng(file: File): Promise<string> {
  if (file.type && !file.type.startsWith('image/')) throw new Error('not-an-image')
  const source = await readFile(file)
  const img = await loadImage(source)
  const w = img.width
  const h = img.height
  if (!w || !h) throw new Error('empty-image')

  const canvas = document.createElement('canvas')
  canvas.width = 64
  canvas.height = 64
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('no-canvas')
  ctx.imageSmoothingEnabled = false

  if (w === 64 && h === 64) {
    ctx.drawImage(img, 0, 0)
  } else if (w === 64 && h === 32) {
    // Mitad superior idéntica; la inferior se copia y se espeja para crear
    // el brazo y la pierna izquierdos que la skin clásica no trae.
    ctx.drawImage(img, 0, 0, 64, 32, 0, 0, 64, 32)
    // Pierna izquierda (x16..32, y48..64) = pierna derecha (x0..16, y16..32) en espejo.
    ctx.save()
    ctx.translate(32, 48)
    ctx.scale(-1, 1)
    ctx.drawImage(img, 0, 16, 16, 16, 0, 0, 16, 16)
    ctx.restore()
    // Brazo izquierdo (x32..48, y48..64) = brazo derecho (x40..56, y16..32) en espejo.
    ctx.save()
    ctx.translate(48, 48)
    ctx.scale(-1, 1)
    ctx.drawImage(img, 40, 16, 16, 16, 0, 0, 16, 16)
    ctx.restore()
  } else {
    // Tamaño raro: se estira para llenar 64×64 (mejor una skin deforme que ninguna).
    ctx.drawImage(img, 0, 0, 64, 64)
  }

  const dataUrl = canvas.toDataURL('image/png')
  if (!dataUrl.startsWith('data:image/png;base64,') || dataUrl.length > MAX_PNG_CHARS) {
    throw new Error('skin-too-big')
  }
  return dataUrl
}

/** Publica la skin elegida en el catálogo del relay para esta cuenta. */
export async function uploadSkinToRelay(gamertag?: string, xuid?: string, skin = ''): Promise<void> {
  if (!skin || (!gamertag && !xuid)) throw new Error('missing-account')
  const response = await fetch(`${relayUrl()}/v1/skins`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      skins: [{ gamertag: gamertag || '', xuid: xuid || '', skin, updatedAt: new Date().toISOString() }],
    }),
  })
  if (!response.ok) throw new Error('relay-rejected')
  const result = await response.json().catch(() => null)
  if (result && result.error) throw new Error(String(result.error))
}
