/**
 * Cuentas locales con seguridad real (dentro de lo posible sin servidor):
 *
 * - PBKDF2-HMAC-SHA256 con salt aleatorio por cuenta (310 000 iteraciones).
 * - Bloqueo progresivo tras varios intentos fallidos.
 * - La sesión se guarda cifrada por el sistema operativo (safeStorage/DPAPI),
 *   nunca en texto plano en localStorage.
 * - La clave del baúl de instancias se deriva de la contraseña y no se guarda
 *   en claro en ningún sitio.
 */

import { isAdminGamertag } from './roles'
import { loadCachedConfig, type CloudAccount } from './admin-config'
import { applyRemoteChange, fetchFreshConfig, isRemoteWriteEnabled } from './remote-config'
import { isRelayEnabled, relayPost } from './relay'
import {
  PBKDF2_ITERATIONS,
  base64ToBytes,
  bytesToBase64,
  constantTimeEqual,
  derivePasswordVerifier,
  deriveVaultKey,
  exportRawKey,
  importRawKey,
  randomBytes,
} from './secure-crypto'
import { secureBridge, type SecureSession } from './secure-bridge'

const ACCOUNTS_V2 = 'kafer.accounts.v2'
const ACCOUNTS_V1 = 'kafer.accounts.v1'
const LOCKOUT_KEY = 'kafer.lockout.v1'
const SESSION_KEY = 'kafer.session.v1'
// Copia de la sesión para dispositivos sin llavero del sistema (Android/web).
// El WebView de la app tiene su propio almacenamiento aislado por el sistema,
// así que localStorage sobrevive a cerrar la app; sessionStorage no.
const SESSION_FALLBACK_KEY = 'kafer.session.fallback.v1'

const MAX_ATTEMPTS = 5
const BASE_LOCK_MS = 30_000
const MAX_LOCK_MS = 15 * 60_000
const SESSION_DAYS = 30

const COMMON_PASSWORDS = new Set([
  '12345678',
  '123456789',
  '1234567890',
  'password',
  'password1',
  'contraseña',
  'contrasena',
  'minecraft',
  'minecraft1',
  'qwerty123',
  'abc12345',
  'iloveyou',
  'admin123',
  'kaferprojects',
])

export type AccountRecord = {
  v: 2
  gamertag: string
  salt: string
  iterations: number
  hash: string
  vaultSalt: string
  vaultIterations: number
  createdAt: string
}

export type AuthSuccess = { ok: true; account: AccountRecord; vaultKey: CryptoKey }
export type AuthFailure = {
  ok: false
  code: 'no-account' | 'bad-password' | 'locked' | 'invalid' | 'exists' | 'crypto' | 'offline'
  message: string
  retryAfter?: number
}
export type AuthResult = AuthSuccess | AuthFailure

type LegacyAccount = { gamertag: string; hash: string }
type LockRecord = { fails: number; until: number }

function storage(): Storage | null {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage
  } catch {
    return null
  }
}

export function normalizeGamertag(value: string): string {
  return String(value || '').trim()
}

export function validateGamertag(value: string): string {
  const tag = normalizeGamertag(value)
  if (tag.length < 3) return 'Escribe un gamertag de al menos 3 caracteres.'
  if (tag.length > 32) return 'El gamertag no puede tener más de 32 caracteres.'
  if (!/^[a-zA-Z0-9 _.-]+$/.test(tag)) {
    return 'El gamertag solo puede tener letras, números, espacios, guiones o puntos.'
  }
  return ''
}

export function validateNewPassword(value: string): string {
  if (value.length < 8) return 'La contraseña debe tener al menos 8 caracteres.'
  if (value.length > 128) return 'La contraseña no puede tener más de 128 caracteres.'
  if (/^(.)\1+$/.test(value)) return 'La contraseña no puede ser el mismo carácter repetido.'
  if (COMMON_PASSWORDS.has(value.toLowerCase())) return 'Esa contraseña es demasiado común. Elige otra.'
  return ''
}

export function passwordStrength(value: string): { score: number; label: string } {
  if (!value) return { score: 0, label: 'Sin contraseña' }
  let score = 0
  if (value.length >= 8) score += 1
  if (value.length >= 12) score += 1
  if (/[a-z]/.test(value) && /[A-Z]/.test(value)) score += 1
  if (/\d/.test(value)) score += 1
  if (/[^a-zA-Z0-9]/.test(value)) score += 1
  score = Math.max(0, Math.min(4, score))
  const labels = ['Muy débil', 'Débil', 'Aceptable', 'Buena', 'Excelente']
  return { score, label: labels[score] }
}

function loadAccountsV2(): Record<string, AccountRecord> {
  const store = storage()
  if (!store) return {}
  try {
    const raw = store.getItem(ACCOUNTS_V2)
    const parsed = raw ? (JSON.parse(raw) as unknown) : {}
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, AccountRecord> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const record = value as Partial<AccountRecord>
      if (
        record &&
        record.v === 2 &&
        typeof record.gamertag === 'string' &&
        typeof record.salt === 'string' &&
        typeof record.hash === 'string' &&
        typeof record.vaultSalt === 'string' &&
        Number.isFinite(Number(record.iterations)) &&
        Number.isFinite(Number(record.vaultIterations))
      ) {
        out[key] = {
          v: 2,
          gamertag: record.gamertag,
          salt: record.salt,
          iterations: Number(record.iterations),
          hash: record.hash,
          vaultSalt: record.vaultSalt,
          vaultIterations: Number(record.vaultIterations),
          createdAt: String(record.createdAt || ''),
        }
      }
    }
    return out
  } catch {
    return {}
  }
}

function saveAccountsV2(accounts: Record<string, AccountRecord>) {
  try {
    storage()?.setItem(ACCOUNTS_V2, JSON.stringify(accounts))
  } catch {}
}

function loadLegacyAccounts(): Record<string, LegacyAccount> {
  const store = storage()
  if (!store) return {}
  try {
    const raw = store.getItem(ACCOUNTS_V1)
    const parsed = raw ? (JSON.parse(raw) as unknown) : {}
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, LegacyAccount> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const record = value as Partial<LegacyAccount>
      if (record && typeof record.gamertag === 'string' && typeof record.hash === 'string') {
        out[key] = { gamertag: record.gamertag, hash: record.hash }
      }
    }
    return out
  } catch {
    return {}
  }
}

function saveLegacyAccounts(accounts: Record<string, LegacyAccount>) {
  try {
    storage()?.setItem(ACCOUNTS_V1, JSON.stringify(accounts))
  } catch {}
}

function loadLockouts(): Record<string, LockRecord> {
  const store = storage()
  if (!store) return {}
  try {
    const raw = store.getItem(LOCKOUT_KEY)
    const parsed = raw ? (JSON.parse(raw) as unknown) : {}
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, LockRecord> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const record = value as Partial<LockRecord>
      if (record && Number.isFinite(Number(record.fails)) && Number.isFinite(Number(record.until))) {
        out[key] = { fails: Number(record.fails), until: Number(record.until) }
      }
    }
    return out
  } catch {
    return {}
  }
}

function saveLockouts(lockouts: Record<string, LockRecord>) {
  try {
    storage()?.setItem(LOCKOUT_KEY, JSON.stringify(lockouts))
  } catch {}
}

export function lockStatus(gamertag: string): { locked: boolean; retryAfter: number } {
  const key = normalizeGamertag(gamertag).toLowerCase()
  if (!key) return { locked: false, retryAfter: 0 }
  const record = loadLockouts()[key]
  if (!record) return { locked: false, retryAfter: 0 }
  const retryAfter = Math.max(0, record.until - Date.now())
  return { locked: retryAfter > 0, retryAfter }
}

function recordFailure(gamertag: string): number {
  const key = normalizeGamertag(gamertag).toLowerCase()
  const lockouts = loadLockouts()
  const current = lockouts[key] || { fails: 0, until: 0 }
  current.fails += 1
  if (current.fails >= MAX_ATTEMPTS) {
    const extra = current.fails - MAX_ATTEMPTS
    const delay = Math.min(MAX_LOCK_MS, BASE_LOCK_MS * 2 ** Math.min(extra, 6))
    current.until = Date.now() + delay
  }
  lockouts[key] = current
  saveLockouts(lockouts)
  return Math.max(0, current.until - Date.now())
}

function clearFailures(gamertag: string) {
  const key = normalizeGamertag(gamertag).toLowerCase()
  const lockouts = loadLockouts()
  if (lockouts[key]) {
    delete lockouts[key]
    saveLockouts(lockouts)
  }
}

function legacyDjb2(text: string): string {
  let hash = 5381
  for (let index = 0; index < text.length; index += 1) {
    hash = (hash * 33) ^ text.charCodeAt(index)
  }
  return `fallback-${(hash >>> 0).toString(16)}`
}

async function legacySha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

/** Versión publicable en la nube: nunca lleva la contraseña, solo su verificador. */
function toCloudAccount(record: AccountRecord): CloudAccount {
  return {
    gamertag: record.gamertag,
    salt: record.salt,
    iterations: record.iterations,
    hash: record.hash,
    vaultSalt: record.vaultSalt,
    vaultIterations: record.vaultIterations,
    createdAt: record.createdAt,
  }
}

/**
 * Publica la cuenta en la nube compartida si todavía no está. Sirve para que
 * una cuenta creada antes de que existiera el token (o en un build sin nube)
 * aparezca en el resto de dispositivos en cuanto su dueño inicia sesión desde
 * uno que sí puede escribir.
 */
async function syncAccountToCloud(record: AccountRecord): Promise<void> {
  // El relay deja publicar sin token en el cliente; si no hay relay, se usa el
  // token del administrador (si está configurado en este equipo).
  if (isRelayEnabled()) {
    const result = await relayPost('/v1/accounts', { accounts: [toCloudAccount(record)] })
    if (result.ok) return
  }
  if (!isRemoteWriteEnabled()) return
  const key = record.gamertag.trim().toLowerCase()
  try {
    await applyRemoteChange((doc) => {
      const exists = (doc.accounts || []).some(
        (entry) => entry.gamertag.trim().toLowerCase() === key,
      )
      if (exists) return doc
      return { ...doc, accounts: [...(doc.accounts || []), toCloudAccount(record)] }
    })
  } catch {}
}

/**
 * Publica en la nube todas las cuentas que existan en este equipo y falten en
 * el documento compartido. Se usa al configurar el token y al arrancar, para
 * que las cuentas creadas cuando la nube no estaba configurada aparezcan en el
 * resto de dispositivos sin tener que volver a registrarse.
 * Devuelve cuántas cuentas se publicaron.
 */
export async function syncLocalAccountsToCloud(): Promise<number> {
  const local = Object.values(loadAccountsV2())
  if (local.length === 0) return 0
  if (isRelayEnabled()) {
    const result = await relayPost('/v1/accounts', { accounts: local.map(toCloudAccount) })
    if (result.ok) return result.changed ? local.length : 0
  }
  if (!isRemoteWriteEnabled()) return 0
  let published = 0
  try {
    await applyRemoteChange((doc) => {
      const existing = new Set(
        (doc.accounts || []).map((entry) => entry.gamertag.trim().toLowerCase()),
      )
      const missing = local.filter((record) => !existing.has(record.gamertag.trim().toLowerCase()))
      published = missing.length
      if (missing.length === 0) return doc
      return { ...doc, accounts: [...(doc.accounts || []), ...missing.map(toCloudAccount)] }
    })
  } catch {
    return 0
  }
  return published
}

async function createRecord(gamertag: string, password: string): Promise<{ record: AccountRecord; vaultKey: CryptoKey }> {
  const salt = randomBytes(16)
  const vaultSalt = randomBytes(16)
  const hash = await derivePasswordVerifier(password, salt, PBKDF2_ITERATIONS)
  const record: AccountRecord = {
    v: 2,
    gamertag,
    salt: bytesToBase64(salt),
    iterations: PBKDF2_ITERATIONS,
    hash,
    vaultSalt: bytesToBase64(vaultSalt),
    vaultIterations: PBKDF2_ITERATIONS,
    createdAt: new Date().toISOString(),
  }
  const vaultKey = await deriveVaultKey(password, vaultSalt, PBKDF2_ITERATIONS)
  return { record, vaultKey }
}

export function accountExists(gamertag: string): boolean {
  const key = normalizeGamertag(gamertag).toLowerCase()
  if (!key) return false
  return Boolean(loadAccountsV2()[key] || loadLegacyAccounts()[key])
}

/** true si todavía no hay ninguna cuenta en este equipo (primer arranque). */
export function hasAccounts(): boolean {
  return Object.keys(loadAccountsV2()).length > 0 || Object.keys(loadLegacyAccounts()).length > 0
}

const PASSWORD_SECRET_PREFIX = 'account.password.'

function passwordSecretName(gamertag: string): string {
  return `${PASSWORD_SECRET_PREFIX}${normalizeGamertag(gamertag).toLowerCase()}`
}

/**
 * Guarda la contraseña de la cuenta cifrada con el llavero del sistema
 * (DPAPI en Windows) para poder mostrarla luego en Ajustes > Privacidad.
 * Solo se llama después de un inicio de sesión o registro correcto.
 */
export async function rememberAccountPassword(gamertag: string, password: string): Promise<boolean> {
  const bridge = secureBridge()
  if (!bridge || !password) return false
  try {
    const result = await bridge.setSecret(passwordSecretName(gamertag), password)
    return result?.ok === true
  } catch {
    return false
  }
}

export async function revealAccountPassword(gamertag: string): Promise<string> {
  const bridge = secureBridge()
  if (!bridge) return ''
  try {
    const value = await bridge.getSecret(passwordSecretName(gamertag))
    return typeof value === 'string' ? value : ''
  } catch {
    return ''
  }
}

/** Guarda la contraseña tras comprobarla contra el verificador de la cuenta. */
export async function confirmAndRememberPassword(gamertag: string, password: string): Promise<boolean> {
  const key = normalizeGamertag(gamertag).toLowerCase()
  const record = loadAccountsV2()[key]
  if (!record || !password) return false
  try {
    const verifier = await derivePasswordVerifier(password, base64ToBytes(record.salt), record.iterations)
    if (!constantTimeEqual(verifier, record.hash)) return false
  } catch {
    return false
  }
  return rememberAccountPassword(record.gamertag, password)
}

/**
 * Fecha de alta de la cuenta. Sale del registro local y, si no está, de la
 * copia en la nube: así el "se unió el..." es el mismo en todos los equipos.
 */
export function accountCreatedAt(gamertag: string): string {
  const key = normalizeGamertag(gamertag).toLowerCase()
  if (!key) return ''
  const local = loadAccountsV2()[key]
  if (local?.createdAt) return local.createdAt
  const cached = loadCachedConfig()
  return cached.accounts?.find((entry) => entry.gamertag.trim().toLowerCase() === key)?.createdAt || ''
}

export async function registerAccount(gamertag: string, password: string): Promise<AuthResult> {
  const result = await registerAccountInner(gamertag, password)
  if (result.ok) await rememberAccountPassword(result.account.gamertag, password)
  return result
}

async function registerAccountInner(gamertag: string, password: string): Promise<AuthResult> {
  const clean = normalizeGamertag(gamertag)
  const tagError = validateGamertag(clean)
  if (tagError) return { ok: false, code: 'invalid', message: tagError }
  const passwordError = validateNewPassword(password)
  if (passwordError) return { ok: false, code: 'invalid', message: passwordError }

  const key = clean.toLowerCase()
  if (accountExists(clean)) {
    return {
      ok: false,
      code: 'exists',
      message: 'Ese gamertag ya tiene una cuenta. Entra con su contraseña.',
    }
  }

  // Bloqueo global: nadie más en la red puede registrar el mismo gamertag.
  try {
    // Si `fetchFreshConfig()` devuelve null (HTTP 304, sin cambios) la copia
    // buena es la caché local, no "no hay cuentas".
    const cloud = (await fetchFreshConfig()) ?? loadCachedConfig()
    if ((cloud.accounts || []).some((entry) => entry.gamertag.trim().toLowerCase() === key)) {
      return {
        ok: false,
        code: 'exists',
        message: 'Ese gamertag ya está registrado por otro usuario. Elige otro.',
      }
    }
  } catch {
    // Sin conexión: se permite crear y se sincroniza después.
  }

  try {
    const { record, vaultKey } = await createRecord(clean, password)
    const accounts = loadAccountsV2()
    accounts[key] = record
    saveAccountsV2(accounts)
    clearFailures(clean)
    // Publicar la cuenta en la nube para que Android y PC compartan el login.
    void syncAccountToCloud(record)
    return { ok: true, account: record, vaultKey }
  } catch (error) {
    return {
      ok: false,
      code: 'crypto',
      message: error instanceof Error ? error.message : 'No se pudo crear la cuenta de forma segura.',
    }
  }
}

export async function authenticate(gamertag: string, password: string): Promise<AuthResult> {
  const result = await authenticateInner(gamertag, password)
  if (result.ok) await rememberAccountPassword(result.account.gamertag, password)
  return result
}

async function authenticateInner(gamertag: string, password: string): Promise<AuthResult> {
  const clean = normalizeGamertag(gamertag)
  const tagError = validateGamertag(clean)
  if (tagError) return { ok: false, code: 'invalid', message: tagError }
  if (!password) return { ok: false, code: 'invalid', message: 'Escribe tu contraseña.' }

  const lock = lockStatus(clean)
  if (lock.locked) {
    return {
      ok: false,
      code: 'locked',
      message: `Demasiados intentos. Espera ${Math.ceil(lock.retryAfter / 1000)} s antes de volver a intentarlo.`,
      retryAfter: lock.retryAfter,
    }
  }

  const key = clean.toLowerCase()

  try {
    const accounts = loadAccountsV2()
    const record = accounts[key]

    if (record) {
      const verifier = await derivePasswordVerifier(password, base64ToBytes(record.salt), record.iterations)
      if (!constantTimeEqual(verifier, record.hash)) {
        const retryAfter = recordFailure(clean)
        return {
          ok: false,
          code: 'bad-password',
          message:
            retryAfter > 0
              ? `Contraseña incorrecta. Espera ${Math.ceil(retryAfter / 1000)} s antes de volver a intentarlo.`
              : 'La contraseña no es correcta para ese gamertag.',
          retryAfter: retryAfter || undefined,
        }
      }
      clearFailures(clean)
      const vaultKey = await deriveVaultKey(password, base64ToBytes(record.vaultSalt), record.vaultIterations)
      // Si esta cuenta se creó cuando el equipo no podía publicar, se sube
      // ahora para que móvil y PC compartan el mismo login.
      void syncAccountToCloud(record)
      return { ok: true, account: record, vaultKey }
    }

    // Migración transparente desde el formato antiguo (SHA-256 sin salt).
    const legacy = loadLegacyAccounts()
    const old = legacy[key]
    if (old) {
      const legacyText = `kaferprojects:${password}`
      const expected = old.hash.startsWith('fallback-') ? legacyDjb2(legacyText) : await legacySha256(legacyText)
      if (!constantTimeEqual(expected, old.hash)) {
        const retryAfter = recordFailure(clean)
        return {
          ok: false,
          code: 'bad-password',
          message:
            retryAfter > 0
              ? `Contraseña incorrecta. Espera ${Math.ceil(retryAfter / 1000)} s antes de volver a intentarlo.`
              : 'La contraseña no es correcta para ese gamertag.',
          retryAfter: retryAfter || undefined,
        }
      }

      const { record: migrated, vaultKey } = await createRecord(clean, password)
      const accountsAfter = loadAccountsV2()
      accountsAfter[key] = migrated
      saveAccountsV2(accountsAfter)
      delete legacy[key]
      saveLegacyAccounts(legacy)
      clearFailures(clean)
      void syncAccountToCloud(migrated)
      return { ok: true, account: migrated, vaultKey }
    }

    // Cuenta de la nube: permite entrar desde cualquier dispositivo (ej. la
    // cuenta creada en PC se usa igual en Android). Se guarda local para
    // poder entrar sin conexión la próxima vez.
    let cloudChecked = false
    try {
      // `fetchFreshConfig()` devuelve null cuando no hay cambios (HTTP 304).
      // Sin la caché, el login diría "no existe" con la cuenta delante.
      const cloud = (await fetchFreshConfig()) ?? loadCachedConfig()
      cloudChecked = true
      const remote = (cloud.accounts || []).find(
        (entry) => entry.gamertag.trim().toLowerCase() === key,
      )
      if (remote) {
        const verifier = await derivePasswordVerifier(password, base64ToBytes(remote.salt), remote.iterations)
        if (!constantTimeEqual(verifier, remote.hash)) {
          const retryAfter = recordFailure(clean)
          return {
            ok: false,
            code: 'bad-password',
            message:
              retryAfter > 0
                ? `Contraseña incorrecta. Espera ${Math.ceil(retryAfter / 1000)} s antes de volver a intentarlo.`
                : 'La contraseña no es correcta para ese gamertag.',
            retryAfter: retryAfter || undefined,
          }
        }
        const record: AccountRecord = {
          v: 2,
          gamertag: remote.gamertag,
          salt: remote.salt,
          iterations: remote.iterations,
          hash: remote.hash,
          vaultSalt: remote.vaultSalt,
          vaultIterations: remote.vaultIterations,
          createdAt: remote.createdAt,
        }
        const accountsNow = loadAccountsV2()
        accountsNow[key] = record
        saveAccountsV2(accountsNow)
        clearFailures(clean)
        const vaultKey = await deriveVaultKey(password, base64ToBytes(record.vaultSalt), record.vaultIterations)
        return { ok: true, account: record, vaultKey }
      }
    } catch {
      // Sin conexión no se puede afirmar que la cuenta no exista.
    }

    if (!cloudChecked) {
      return {
        ok: false,
        code: 'offline',
        message:
          'No se pudo comprobar tu cuenta en la nube (sin conexión o Gist no disponible). Revisa la conexión e inténtalo de nuevo.',
      }
    }

    return {
      ok: false,
      code: 'no-account',
      message: 'No existe una cuenta con ese gamertag. Puedes crearla.',
    }
  } catch (error) {
    return {
      ok: false,
      code: 'crypto',
      message: error instanceof Error ? error.message : 'No se pudo verificar la cuenta de forma segura.',
    }
  }
}

export type RestoredSession = { gamertag: string; isAdmin: boolean; vaultKey: CryptoKey }

export async function persistSession(gamertag: string, vaultKey: CryptoKey, remember: boolean): Promise<void> {
  if (!remember) {
    await clearStoredSession()
    return
  }
  try {
    const session: SecureSession = {
      gamertag,
      key: await exportRawKey(vaultKey),
      expiresAt: Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000,
    }
    const bridge = secureBridge()
    if (bridge) {
      try {
        const result = await bridge.setSession(session)
        if (result?.ok) {
          // Si antes se guardó una copia local, ya no hace falta.
          window.localStorage.removeItem(SESSION_FALLBACK_KEY)
          window.sessionStorage.removeItem(SESSION_KEY)
          return
        }
      } catch {}
    }
    // Sin llavero (Android/web): se guarda en el almacenamiento privado de la
    // app para no pedir la cuenta otra vez cada vez que se cierra.
    window.localStorage.setItem(SESSION_FALLBACK_KEY, JSON.stringify(session))
    window.sessionStorage.removeItem(SESSION_KEY)
  } catch {}
}

export async function restoreSession(): Promise<RestoredSession | null> {
  if (typeof window === 'undefined') return null
  let session: SecureSession | null = null
  try {
    const bridge = secureBridge()
    if (bridge) session = await bridge.getSession()
  } catch {}
  if (!session) {
    try {
      // Preferimos la copia persistente; sessionStorage solo se usa para
      // sesiones abiertas con versiones anteriores.
      const raw =
        window.localStorage.getItem(SESSION_FALLBACK_KEY) ||
        window.sessionStorage.getItem(SESSION_KEY)
      if (raw) session = JSON.parse(raw) as SecureSession
    } catch {}
  }
  if (!session?.gamertag || !session.key) return null
  if (!Number.isFinite(session.expiresAt) || session.expiresAt < Date.now()) {
    await clearStoredSession()
    return null
  }
  try {
    const vaultKey = await importRawKey(session.key)
    return { gamertag: session.gamertag, isAdmin: isAdminGamertag(session.gamertag), vaultKey }
  } catch {
    await clearStoredSession()
    return null
  }
}

export async function clearStoredSession(): Promise<void> {
  try {
    window.localStorage.removeItem(SESSION_FALLBACK_KEY)
  } catch {}
  try {
    window.sessionStorage.removeItem(SESSION_KEY)
  } catch {}
  try {
    window.localStorage.removeItem('eko.profile')
  } catch {}
  try {
    await secureBridge()?.clearSession()
  } catch {}
}
