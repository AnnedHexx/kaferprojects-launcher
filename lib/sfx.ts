'use client'

/**
 * Sonidos de la interfaz:
 * - click.ogg    → cualquier botón, enlace o tarjeta.
 * - confirmar.ogg → al guardar cambios (ajustes, instancias, botón JUGAR).
 * - cerrar.ogg   → al cerrar cualquier menú (X, fondo, Escape).
 */

type SoundId = 'click' | 'confirm' | 'close'

const SOURCES: Record<SoundId, string> = {
  click: './click.ogg',
  confirm: './confirmar.ogg',
  close: './cerrar.ogg',
}

const VOLUMES: Record<SoundId, number> = {
  click: 0.6,
  confirm: 0.6,
  close: 0.55,
}

const players: Partial<Record<SoundId, HTMLAudioElement>> = {}
let installed = false

function audioFor(id: SoundId): HTMLAudioElement | null {
  if (typeof window === 'undefined') return null
  let audio = players[id]
  if (!audio) {
    audio = new Audio(SOURCES[id])
    audio.preload = 'auto'
    audio.volume = VOLUMES[id]
    players[id] = audio
  }
  return audio
}

function safePlay(audio: HTMLAudioElement | null) {
  if (!audio) return
  try {
    audio.currentTime = 0
    const result = audio.play()
    if (result && typeof result.catch === 'function') result.catch(() => {})
  } catch {}
}

export function playClickSound() {
  safePlay(audioFor('click'))
}

/** Cambios guardados: ajustes, instancias, personalización del botón. */
export function playConfirmSound() {
  safePlay(audioFor('confirm'))
}

/** Cierre de cualquier menú o ventana emergente. */
export function playCloseSound() {
  safePlay(audioFor('close'))
}

const INTERACTIVE_SELECTOR = 'button, a, [role="switch"], .client-card, .rail-server'

function findInteractive(target: Element | null): HTMLElement | null {
  if (!target) return null
  const element = target.closest(INTERACTIVE_SELECTOR) as HTMLElement | null
  if (!element) return null
  if (element.matches(':disabled')) return null
  if (element.getAttribute('aria-disabled') === 'true') return null
  return element
}

function isCloseControl(element: Element | null): boolean {
  if (!element) return false
  if (element.closest('[data-sfx="close"], .modal-close')) return true
  const label = (element.getAttribute('aria-label') || element.getAttribute('title') || '').trim()
  return /^cerrar\b/i.test(label)
}

function isConfirmControl(element: Element | null): boolean {
  if (!element) return false
  if (element.closest('[data-sfx="confirm"]')) return true
  const text = (element.textContent || '').replace(/\s+/g, ' ').trim()
  return /^(guardar|añadir instancia|crear instancia|aplicar)\b/i.test(text)
}

/** ¿Hay un menú abierto? Escape solo suena al cerrar algo. */
function hasOpenMenu(): boolean {
  return Boolean(
    document.querySelector(
      '.server-modal-backdrop, .settings-modal, .server-add-modal, .server-modal, [role="dialog"]',
    ),
  )
}

export function installUiSounds(): () => void {
  if (typeof window === 'undefined' || installed) return () => {}
  installed = true
  audioFor('click')

  function onClick(event: MouseEvent) {
    const target = event.target as Element | null
    // Clic en el fondo oscuro de un modal: eso cierra el menú.
    if (target?.classList?.contains('server-modal-backdrop')) {
      playCloseSound()
      return
    }
    const element = findInteractive(target)
    if (!element) return
    if (isCloseControl(element)) playCloseSound()
    else if (isConfirmControl(element)) playConfirmSound()
    else playClickSound()
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.key !== 'Escape') return
    if (hasOpenMenu()) playCloseSound()
  }

  function unlock() {
    audioFor('click')
  }

  document.addEventListener('click', onClick, true)
  document.addEventListener('keydown', onKeyDown, true)
  document.addEventListener('pointerdown', unlock, { capture: true, once: true })
  document.addEventListener('keydown', unlock, { capture: true, once: true })

  return () => {
    installed = false
    document.removeEventListener('click', onClick, true)
    document.removeEventListener('keydown', onKeyDown, true)
    document.removeEventListener('pointerdown', unlock, true)
    document.removeEventListener('keydown', unlock, true)
  }
}
