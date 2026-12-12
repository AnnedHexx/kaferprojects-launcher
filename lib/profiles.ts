'use client'

import type { CloudProfile } from './admin-config'
import { applyRemoteChange } from './remote-config'
import { isRelayEnabled, relayPost } from './relay'

export type ProfileBannerPreset = {
  id: string
  label: string
  gradient: string
}

export const PROFILE_BANNERS: ProfileBannerPreset[] = [
  { id: 'aurora', label: 'Aurora EKO', gradient: 'linear-gradient(120deg,#7b2ff7,#f107a3 55%,#ff7a45)' },
  { id: 'nebula', label: 'Nebulosa', gradient: 'linear-gradient(120deg,#12c2e9,#6a11cb 55%,#c471ed)' },
  { id: 'forest', label: 'Bosque', gradient: 'linear-gradient(120deg,#11998e,#38ef7d 60%,#0b6b5c)' },
  { id: 'sunset', label: 'Atardecer', gradient: 'linear-gradient(120deg,#fc5c7d,#6a82fb)' },
  { id: 'midnight', label: 'Medianoche', gradient: 'linear-gradient(120deg,#050a14,#1b2a4a 55%,#4b2a6b)' },
  { id: 'ember', label: 'Brasa', gradient: 'linear-gradient(120deg,#232526,#7f00ff 60%,#e100ff)' },
]

export const NAME_FONTS = [
  { id: 'arial', label: 'Arial', value: 'Arial, Helvetica, sans-serif', className: '' },
  { id: 'georgia', label: 'Georgia', value: 'Georgia, serif', className: '' },
  { id: 'trebuchet', label: 'Trebuchet', value: '"Trebuchet MS", sans-serif', className: '' },
  { id: 'courier', label: 'Monoespaciada', value: '"Courier New", monospace', className: '' },
  { id: 'impact', label: 'Impacto', value: 'Impact, Haettenschweiler, sans-serif', className: '' },
  { id: 'sakura', label: 'Sakura', value: '"Segoe Script", "Lucida Handwriting", cursive', className: 'font-sakura' },
  { id: 'jellybean', label: 'Jellybean', value: '"Comic Sans MS", cursive, sans-serif', className: 'font-jellybean' },
  { id: 'modern', label: 'Modern', value: '"Inter", "Segoe UI", sans-serif', className: 'font-modern' },
  { id: 'medieval', label: 'Medieval', value: '"UnifrakturCook", "Times New Roman", serif', className: 'font-medieval' },
  { id: 'mainframe', label: 'Mainframe', value: '"Consolas", "Courier New", monospace', className: 'font-mainframe' },
  { id: 'monkeybars', label: 'Monkey Bars', value: 'Impact, "Arial Black", sans-serif', className: 'font-monkeybars' },
  { id: 'vampyre', label: 'Vampyre', value: '"Cinzel", "Times New Roman", serif', className: 'font-vampyre' },
  { id: 'headbang', label: 'Headbang', value: 'Anton, "Arial Black", sans-serif', className: 'font-headbang' },
  { id: 'journal', label: 'Journal', value: '"Patrick Hand", cursive', className: 'font-journal' },
  { id: 'minecraft', label: 'Minecraft', value: '"Minecraft", "Courier New", monospace', className: 'font-minecraft' },
]

export type UserProfile = {
  gamertag: string
  bio: string
  joinedAt?: string
  banner?: string
  bannerPreset?: string
  title?: string
  nameColor?: string
  nameFont?: string
  friendGamertags?: string[]
  profileTheme?: string
  nameEffect?: string
  nameColors?: string[]
  /** Textura de skin (data URL PNG) leída de Minecraft en el PC de la cuenta. */
  skin?: string
  /** XUID de Xbox: enlaza la cuenta con su skin local del PC. */
  xuid?: string
  /** Última edición (ISO). Se usa para resolver conflictos con la nube. */
  updatedAt?: string
}

const STORAGE_KEY = 'eko.profiles.v1'
const joinedKeyPrefix = 'eko.joinedAt'

function normalizeGamertag(value: string): string {
  return value.trim().toLowerCase()
}

export function loadProfiles(): Record<string, UserProfile> {
  if (typeof window === 'undefined') return {}
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    const parsed = raw ? (JSON.parse(raw) as unknown) : {}
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const entries = Object.entries(parsed as Record<string, unknown>).filter(([, value]) => {
      return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    })
    return Object.fromEntries(entries) as Record<string, UserProfile>
  } catch {
    return {}
  }
}

export function saveProfiles(profiles: Record<string, UserProfile>) {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(profiles))
  } catch {}
}

export function getProfile(gamertag: string): UserProfile | null {
  if (!gamertag) return null
  return loadProfiles()[normalizeGamertag(gamertag)] || null
}

export function saveProfile(profile: UserProfile) {
  if (!profile.gamertag.trim()) return
  const next: UserProfile = { ...profile, updatedAt: new Date().toISOString() }
  const profiles = loadProfiles()
  profiles[normalizeGamertag(next.gamertag)] = next
  saveProfiles(profiles)
  void pushProfileToCloud(next)
}

export function removeProfile(gamertag: string) {
  const profiles = loadProfiles()
  delete profiles[normalizeGamertag(gamertag)]
  saveProfiles(profiles)
}

export function profileBannerStyle(profile: UserProfile | null): string {
  if (profile?.banner) return `url(${profile.banner}) center / cover no-repeat`
  const preset = PROFILE_BANNERS.find((item) => item.id === profile?.bannerPreset)
  return (preset || PROFILE_BANNERS[0]).gradient
}

export function loadJoinedAt(gamertag?: string): string {
  if (typeof window === 'undefined') return ''
  try {
    const perAccount = gamertag ? window.localStorage.getItem(joinedKeyFor(gamertag)) : ''
    if (perAccount) return perAccount
    // Compatibilidad: versiones anteriores guardaban una sola fecha global.
    return window.localStorage.getItem(joinedKeyPrefix) || ''
  } catch {
    return ''
  }
}

export function ensureJoinedAt(gamertag?: string): string {
  const existing = loadJoinedAt(gamertag)
  if (existing) {
    // Migra la fecha global antigua a la clave de esta cuenta.
    if (gamertag) {
      try {
        window.localStorage.setItem(joinedKeyFor(gamertag), existing)
      } catch {}
    }
    return existing
  }
  const now = new Date().toISOString()
  try {
    window.localStorage.setItem(gamertag ? joinedKeyFor(gamertag) : joinedKeyPrefix, now)
  } catch {}
  return now
}

function joinedKeyFor(gamertag: string): string {
  const tag = normalizeGamertag(gamertag)
  return tag ? `${joinedKeyPrefix}.${tag}` : joinedKeyPrefix
}

/** Fecha completa: 15 de noviembre de 2026. */
export function formatJoined(value?: string): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleDateString('es-ES', { day: 'numeric', month: 'long', year: 'numeric' })
}

function toCloudProfile(profile: UserProfile): CloudProfile {
  return {
    gamertag: profile.gamertag,
    ...(profile.bio ? { bio: profile.bio } : {}),
    ...(profile.joinedAt ? { joinedAt: profile.joinedAt } : {}),
    ...(profile.bannerPreset ? { bannerPreset: profile.bannerPreset } : {}),
    ...(profile.title ? { title: profile.title } : {}),
    ...(profile.nameColor ? { nameColor: profile.nameColor } : {}),
    ...(profile.nameFont ? { nameFont: profile.nameFont } : {}),
    ...(profile.profileTheme ? { profileTheme: profile.profileTheme } : {}),
    ...(profile.nameEffect ? { nameEffect: profile.nameEffect } : {}),
    ...(profile.nameColors?.length ? { nameColors: profile.nameColors } : {}),
    ...(profile.friendGamertags?.length ? { friendGamertags: profile.friendGamertags } : {}),
    ...(profile.skin ? { skin: profile.skin } : {}),
    ...(profile.xuid ? { xuid: profile.xuid } : {}),
    updatedAt: profile.updatedAt || new Date().toISOString(),
  }
}

/** Publica el perfil en la nube (sin la imagen del banner, que se queda local). */
async function pushProfileToCloud(profile: UserProfile): Promise<void> {
  const cloud = toCloudProfile(profile)
  // Con relay, cualquier usuario publica su perfil sin token en el cliente.
  if (isRelayEnabled()) {
    const result = await relayPost('/v1/profiles', { profiles: [cloud] })
    if (result.ok) return
  }
  try {
    await applyRemoteChange((doc) => ({
      ...doc,
      profiles: [
        ...(doc.profiles || []).filter(
          (entry) => entry.gamertag.trim().toLowerCase() !== cloud.gamertag.trim().toLowerCase(),
        ),
        cloud,
      ],
    }))
  } catch {
    // Sin conexión: se reintenta la próxima vez que se guarde el perfil.
  }
}

/**
 * Fusiona los perfiles de la nube con los locales. Gana el más reciente según
 * `updatedAt`, y la imagen del banner siempre se conserva del equipo local.
 */
export function mergeCloudProfiles(remote?: CloudProfile[]): boolean {
  if (!Array.isArray(remote) || remote.length === 0) return false
  const local = loadProfiles()
  let changed = false
  for (const entry of remote) {
    const key = normalizeGamertag(entry.gamertag)
    if (!key) continue
    const current = local[key]
    const remoteAt = Date.parse(entry.updatedAt || '') || 0
    const localAt = Date.parse(current?.updatedAt || '') || 0
    if (current && remoteAt <= localAt) continue
    local[key] = {
      gamertag: entry.gamertag,
      bio: entry.bio || '',
      joinedAt: entry.joinedAt,
      bannerPreset: entry.bannerPreset,
      title: entry.title,
      nameColor: entry.nameColor,
      nameFont: entry.nameFont,
      profileTheme: entry.profileTheme,
      nameEffect: entry.nameEffect,
      nameColors: entry.nameColors,
      friendGamertags: entry.friendGamertags,
      skin: entry.skin || current?.skin,
      xuid: entry.xuid || current?.xuid,
      banner: current?.banner,
      updatedAt: entry.updatedAt,
    }
    changed = true
  }
  if (changed) saveProfiles(local)
  return changed
}

export function hashBanner(gamertag: string): ProfileBannerPreset {
  let hash = 0
  for (const char of gamertag.toLowerCase()) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return PROFILE_BANNERS[hash % PROFILE_BANNERS.length]
}
