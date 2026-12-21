import { normalizeServers, type CustomServer } from './servers'

export type BanEntry = {
  gamertag?: string
  xuid?: string
  reason?: string
  at?: string
}

export type InstanceCodeUse = {
  gamertag: string
  at: string
}

export type InstanceCode = {
  id: string
  code: string
  createdAt: string
  /** Fecha ISO en la que caduca. `null` o vacío = nunca caduca. */
  expiresAt?: string | null
  /** 0 = usos ilimitados. */
  maxUses: number
  uses: number
  usedBy: InstanceCodeUse[]
}

export type AdminConfig = {
  admins: string[]
  bans: BanEntry[]
  codes: InstanceCode[]
  /** Instancias compartidas por la nube (incluye tombstones de borrado). */
  instances?: CustomServer[]
  /** Cuentas registradas (gamertag + hash). Permite login multi-dispositivo
   *  y bloquea gamertags duplicados. */
  accounts?: CloudAccount[]
  /** Perfiles públicos (bio, banner, colores, fecha de registro). */
  profiles?: CloudProfile[]
  /** Baúles cifrados de instancias privadas, uno por cuenta. */
  vaults?: CloudVault[]
  updatedAt?: string
}

/** Instancias privadas cifradas de una cuenta (AES-GCM con su clave de baúl). */
export type CloudVault = {
  owner: string
  updatedAt: string
  payload: { v: 1; alg: 'AES-GCM'; iv: string; data: string }
}

/**
 * Perfil sincronizado en la nube. No incluye la imagen del banner (pesa
 * demasiado para el Gist y ralentizaría a todos los clientes): esa se queda
 * en el equipo donde se subió.
 */
export type CloudProfile = {
  gamertag: string
  bio?: string
  joinedAt?: string
  bannerPreset?: string
  title?: string
  nameColor?: string
  nameFont?: string
  profileTheme?: string
  nameEffect?: string
  nameColors?: string[]
  friendGamertags?: string[]
  /** XUID de Xbox de la cuenta: enlaza el perfil con su skin local del PC. */
  xuid?: string
  /** Textura de skin (data URL PNG) publicada por el PC de la cuenta, para que
   *  Android muestre la misma skin aunque allí no esté instalado Minecraft. */
  skin?: string
  updatedAt: string
}

/** Cuenta en la nube: nunca guarda la contraseña, solo su verificador PBKDF2. */
export type CloudAccount = {
  gamertag: string
  salt: string
  iterations: number
  hash: string
  vaultSalt: string
  vaultIterations: number
  createdAt: string
}

const CONFIG_KEY = 'eko.remote-config.v1'

export function emptyConfig(): AdminConfig {
  return { admins: [], bans: [], codes: [], instances: [], updatedAt: new Date().toISOString() }
}

function cleanTag(value: unknown): string {
  return String(value ?? '').trim().toLowerCase()
}

function cleanCode(value: unknown): string {
  return String(value ?? '').trim().toUpperCase()
}

function normalizeAccounts(input: unknown): CloudAccount[] {
  if (!Array.isArray(input)) return []
  const seen = new Set<string>()
  const out: CloudAccount[] = []
  for (const entry of input) {
    const raw = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>
    const gamertag = String(raw.gamertag ?? '').trim()
    const salt = String(raw.salt ?? '')
    const hash = String(raw.hash ?? '')
    const vaultSalt = String(raw.vaultSalt ?? '')
    if (!gamertag || !salt || !hash || !vaultSalt) continue
    const key = gamertag.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      gamertag,
      salt,
      iterations: Math.max(1000, Math.floor(Number(raw.iterations) || 310000)),
      hash,
      vaultSalt,
      vaultIterations: Math.max(1000, Math.floor(Number(raw.vaultIterations) || 310000)),
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
    })
  }
  return out
}

function normalizeInstanceCode(input: unknown): InstanceCode | null {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const code = cleanCode(raw.code)
  if (!/^[A-Z0-9-]{4,32}$/.test(code)) return null
  const id = String(raw.id ?? '').trim() || code
  const maxUsesRaw = Math.floor(Number(raw.maxUses))
  const maxUses = Number.isFinite(maxUsesRaw) ? Math.max(0, Math.min(100000, maxUsesRaw)) : 0
  const usesRaw = Math.floor(Number(raw.uses))
  const uses = Number.isFinite(usesRaw) ? Math.max(0, usesRaw) : 0
  const usedBy: InstanceCodeUse[] = []
  if (Array.isArray(raw.usedBy)) {
    for (const entry of raw.usedBy) {
      const item = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>
      const gamertag = String(item.gamertag ?? '').trim()
      if (!gamertag) continue
      usedBy.push({
        gamertag,
        at: typeof item.at === 'string' ? item.at : new Date().toISOString(),
      })
    }
  }
  return {
    id,
    code,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
    expiresAt: typeof raw.expiresAt === 'string' && raw.expiresAt ? raw.expiresAt : null,
    maxUses,
    uses,
    usedBy,
  }
}

function cleanText(value: unknown, max: number): string {
  return String(value ?? '').trim().slice(0, max)
}

function cleanList(value: unknown, max: number, itemMax: number): string[] {
  if (!Array.isArray(value)) return []
  return value
    .map((entry) => cleanText(entry, itemMax))
    .filter(Boolean)
    .slice(0, max)
}

function normalizeVaults(input: unknown): CloudVault[] {
  if (!Array.isArray(input)) return []
  const seen = new Set<string>()
  const out: CloudVault[] = []
  for (const entry of input) {
    const raw = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>
    const owner = cleanText(raw.owner, 32)
    const payload = (raw.payload && typeof raw.payload === 'object' ? raw.payload : {}) as Record<string, unknown>
    const iv = cleanText(payload.iv, 64)
    const data = cleanText(payload.data, 4_500_000)
    if (!owner || !iv || !data) continue
    const key = owner.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      owner,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
      payload: { v: 1, alg: 'AES-GCM', iv, data },
    })
  }
  return out
}

function normalizeProfiles(input: unknown): CloudProfile[] {
  if (!Array.isArray(input)) return []
  const seen = new Set<string>()
  const out: CloudProfile[] = []
  for (const entry of input) {
    const raw = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>
    const gamertag = cleanText(raw.gamertag, 32)
    if (!gamertag) continue
    const key = gamertag.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      gamertag,
      ...(raw.bio ? { bio: cleanText(raw.bio, 280) } : {}),
      ...(raw.joinedAt ? { joinedAt: cleanText(raw.joinedAt, 40) } : {}),
      ...(raw.bannerPreset ? { bannerPreset: cleanText(raw.bannerPreset, 40) } : {}),
      ...(raw.title ? { title: cleanText(raw.title, 32) } : {}),
      ...(raw.nameColor ? { nameColor: cleanText(raw.nameColor, 32) } : {}),
      ...(raw.nameFont ? { nameFont: cleanText(raw.nameFont, 32) } : {}),
      ...(raw.profileTheme ? { profileTheme: cleanText(raw.profileTheme, 32) } : {}),
      ...(raw.nameEffect ? { nameEffect: cleanText(raw.nameEffect, 32) } : {}),
      ...(Array.isArray(raw.nameColors) ? { nameColors: cleanList(raw.nameColors, 4, 32) } : {}),
      ...(Array.isArray(raw.friendGamertags) ? { friendGamertags: cleanList(raw.friendGamertags, 200, 32) } : {}),
      ...(raw.xuid ? { xuid: cleanText(raw.xuid, 24) } : {}),
      ...(typeof raw.skin === 'string' &&
      raw.skin.startsWith('data:image/png;base64,') &&
      raw.skin.length <= 120_000
        ? { skin: raw.skin }
        : {}),
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
    })
  }
  return out
}

export function normalizeConfig(input: unknown): AdminConfig {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const admins = Array.isArray(raw.admins)
    ? Array.from(new Set(raw.admins.map(cleanTag).filter(Boolean)))
    : []
  const bans: BanEntry[] = []
  if (Array.isArray(raw.bans)) {
    for (const entry of raw.bans) {
      const item = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>
      const gamertag = String(item.gamertag ?? '').trim()
      const xuid = String(item.xuid ?? '').trim()
      if (!gamertag && !xuid) continue
      bans.push({
        ...(gamertag ? { gamertag } : {}),
        ...(xuid ? { xuid } : {}),
        ...(item.reason ? { reason: String(item.reason) } : {}),
        ...(item.at ? { at: String(item.at) } : {}),
      })
    }
  }
  const codes: InstanceCode[] = []
  const seen = new Set<string>()
  if (Array.isArray(raw.codes)) {
    for (const entry of raw.codes) {
      const parsed = normalizeInstanceCode(entry)
      if (!parsed) continue
      const key = `${parsed.id}|${parsed.code}`
      if (seen.has(key)) continue
      seen.add(key)
      codes.push(parsed)
    }
  }
  return {
    admins,
    bans,
    codes,
    instances: normalizeServers(raw.instances),
    accounts: normalizeAccounts(raw.accounts),
    profiles: normalizeProfiles(raw.profiles),
    vaults: normalizeVaults(raw.vaults),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : undefined,
  }
}

export function loadCachedConfig(): AdminConfig {
  if (typeof window === 'undefined') return emptyConfig()
  try {
    const raw = window.localStorage.getItem(CONFIG_KEY)
    if (!raw) return emptyConfig()
    return normalizeConfig(JSON.parse(raw))
  } catch {
    return emptyConfig()
  }
}

export function saveCachedConfig(config: AdminConfig) {
  if (typeof window === 'undefined') return
  const guardar = (text: string) => {
    try {
      window.localStorage.setItem(CONFIG_KEY, text)
      return true
    } catch {
      return false
    }
  }
  const raw = JSON.stringify(config)
  // localStorage admite ~5 MB. El documento compartido pasa de ese tope (casi
  // todo son baúles cifrados) y antes se descartaba entero: la caché se quedaba
  // con una copia vieja —con los banners cortados— y el launcher arrancaba roto
  // hasta que la nube respondía.
  if (raw.length <= 4_000_000 && guardar(raw)) return
  // Sin cabida: se guarda la copia sin los baúles (se releen de la nube y
  // además tienen su propio almacenamiento por cuenta).
  const ligero: Record<string, unknown> = { ...(config as unknown as Record<string, unknown>) }
  delete ligero.vaults
  const lightRaw = JSON.stringify(ligero)
  if (lightRaw.length <= 4_000_000) guardar(lightRaw)
}

export function isConfigAdmin(config: AdminConfig, gamertag?: string | null): boolean {
  const tag = cleanTag(gamertag)
  return Boolean(tag) && config.admins.includes(tag)
}

export function banFor(
  config: AdminConfig,
  profile: { gamertag?: string | null; xuid?: string | null },
): BanEntry | null {
  const tag = cleanTag(profile.gamertag)
  const xuid = String(profile.xuid || '').trim()
  for (const ban of config.bans) {
    if (ban.xuid && xuid && ban.xuid === xuid) return ban
    if (ban.gamertag && tag && cleanTag(ban.gamertag) === tag) return ban
  }
  return null
}

export { CONFIG_KEY as ADMIN_CONFIG_STORAGE_KEY }
