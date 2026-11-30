import { readFileSync, writeFileSync, mkdirSync, renameSync, chmodSync } from 'fs'
import { join, dirname } from 'path'
import { homedir } from 'os'
import type { HealthConfig, MoneyMuteRule } from './types.js'
import { DEFAULT_CONFIG } from './types.js'
import { resolveResignConfig } from './resign/policy.js'
import { resolveLiftVideoConfig } from './liftvideo.js'
import { MAX_MUTE_RULES, muteRuleFrom } from './money.js'

// HEALTH_CONFIG_PATH override exists for tests only; real installs use the default.
const CONFIG_PATH =
  process.env.HEALTH_CONFIG_PATH ?? join(homedir(), '.config', 'health', 'config.json')

// Runtime dir: db, socket, pidfile, log all live together (attn convention).
export const RUNTIME_DIR =
  process.env.HEALTH_RUNTIME_DIR ?? join(homedir(), '.claude', 'channels', 'health')

export const DB_PATH = join(RUNTIME_DIR, 'health.db')
export const SOCKET_PATH = join(RUNTIME_DIR, 'daemon.sock')
export const PID_PATH = join(RUNTIME_DIR, 'daemon.pid')
export const LOG_PATH = join(RUNTIME_DIR, 'daemon.log')

/** Route files (GPX) the phone's ride card previews, served at GET /route.
 *  Drop a file here and name it in plan.json's ride.route.file. */
export const ROUTES_DIR = join(RUNTIME_DIR, 'routes')

/** Meal photos, normalised to stripped JPEGs: meals/YYYY-MM-DD/<id>-<n>.jpg. */
export const MEALS_DIR = join(RUNTIME_DIR, 'meals')

export function ensureRuntimeDir(): void {
  mkdirSync(RUNTIME_DIR, { recursive: true })
  mkdirSync(ROUTES_DIR, { recursive: true })
  mkdirSync(MEALS_DIR, { recursive: true })
}

export function loadConfig(): HealthConfig {
  try {
    const raw = readFileSync(CONFIG_PATH, 'utf8')
    const parsed = JSON.parse(raw) as Partial<HealthConfig>
    return {
      whoop: { ...DEFAULT_CONFIG.whoop, ...parsed.whoop },
      events: { ...DEFAULT_CONFIG.events, ...parsed.events },
      thresholds: { ...DEFAULT_CONFIG.thresholds, ...parsed.thresholds },
      quiet_hours: parsed.quiet_hours === undefined ? DEFAULT_CONFIG.quiet_hours : parsed.quiet_hours,
      daily_budget: parsed.daily_budget ?? DEFAULT_CONFIG.daily_budget,
      cooldown_minutes: { ...DEFAULT_CONFIG.cooldown_minutes, ...parsed.cooldown_minutes },
      poll_interval_minutes: parsed.poll_interval_minutes ?? DEFAULT_CONFIG.poll_interval_minutes,
      webhook: { ...DEFAULT_CONFIG.webhook, ...parsed.webhook },
      strava: { ...DEFAULT_CONFIG.strava, ...parsed.strava },
      live: { ...DEFAULT_CONFIG.live, ...parsed.live, band: resolveBandPin(parsed.live?.band) },
      plan_path: parsed.plan_path ?? DEFAULT_CONFIG.plan_path,
      food: { ...DEFAULT_CONFIG.food, ...parsed.food },
      money: {
        own_names: Array.isArray(parsed.money?.own_names)
          ? parsed.money.own_names.filter((x: unknown): x is string => typeof x === 'string').slice(0, 10)
          : [],
        mute: resolveMuteRules(parsed.money?.mute),
      },
      // Field-by-field tolerant: a malformed value falls back to the default.
      resign: resolveResignConfig(parsed.resign, DEFAULT_CONFIG.resign),
      // Field by field: a hand-edited "false" string must not start the
      // tailnet listener, a non-string root must not fail every upload.
      lift_video: resolveLiftVideoConfig(parsed.lift_video, DEFAULT_CONFIG.lift_video),
      // Passed through as-is (src/scale.ts validates per field): dropping it
      // here would make every saveConfig() erase the block from disk.
      ...(parsed.scale && typeof parsed.scale === 'object' ? { scale: parsed.scale } : {}),
    }
  } catch {
    return structuredClone(DEFAULT_CONFIG)
  }
}

/** live.band: a non-empty name (trimmed, at most 64 chars) or null. Anything
 *  else is null: a malformed pin must fall back to the substring pick, never
 *  to a pin no band can ever match (that would silence the live feed). */
/** Longest band pin accepted (a WHOOP advertised name is ~16 characters). */
export const BAND_PIN_MAX = 64

export function resolveBandPin(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const t = v.trim()
  return t && t.length <= BAND_PIN_MAX ? t : null
}

/** The band pin from ONE read of the config file: ok=false when the file
 *  does not parse (a half-saved hand edit), so the caller keeps the last
 *  good pin instead of falling back to "no pin". Missing file = no pin. */
export function readBandPin(): { ok: boolean; pin: string | null } {
  let text: string
  try {
    text = readFileSync(CONFIG_PATH, 'utf8')
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { ok: true, pin: null } : { ok: false, pin: null }
  }
  try {
    const raw = JSON.parse(text) as { live?: { band?: unknown } }
    return { ok: true, pin: resolveBandPin(raw?.live?.band) }
  } catch {
    return { ok: false, pin: null }
  }
}

/** money.mute, rule by rule (the same validator health__money mute uses):
 *  a malformed rule is dropped, never the block. */
function resolveMuteRules(v: unknown): MoneyMuteRule[] {
  if (!Array.isArray(v)) return []
  const out: MoneyMuteRule[] = []
  for (const r of v.slice(0, MAX_MUTE_RULES)) {
    if (!r || typeof r !== 'object') continue
    try {
      out.push(muteRuleFrom(r as Record<string, unknown>))
    } catch {
      // a bad rule is skipped
    }
  }
  return out
}

/** Where the /gym plan JSON lives; config override or the runtime dir default. */
export function resolvePlanPath(config: HealthConfig): string {
  return config.plan_path || join(RUNTIME_DIR, 'plan.json')
}

export function saveConfig(config: HealthConfig): void {
  mkdirSync(dirname(CONFIG_PATH), { recursive: true })
  // Atomic: a crash mid-write must never leave a truncated config behind.
  // Owner-only: the file carries live.token, the bearer for every live route.
  // (mode applies only on create; chmod covers a leftover .tmp.)
  writeFileSync(CONFIG_PATH + '.tmp', JSON.stringify(config, null, 2) + '\n', { mode: 0o600 })
  chmodSync(CONFIG_PATH + '.tmp', 0o600)
  renameSync(CONFIG_PATH + '.tmp', CONFIG_PATH)
}

/**
 * Is the on-disk config safe to REWRITE? True when the file is absent (fresh
 * install) or parses cleanly. False means loadConfig() is serving defaults in
 * place of a malformed file the user can still repair: writing would destroy it.
 */
export function configFileWritable(): boolean {
  try {
    JSON.parse(readFileSync(CONFIG_PATH, 'utf8'))
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

export function inQuietHours(config: HealthConfig, now = new Date()): boolean {
  if (!config.quiet_hours?.start || !config.quiet_hours.end) return false // malformed = off, never a crash
  const current = now.getHours() * 60 + now.getMinutes()
  const [startH, startM] = config.quiet_hours.start.split(':').map(Number)
  const [endH, endM] = config.quiet_hours.end.split(':').map(Number)
  const start = startH * 60 + startM
  const end = endH * 60 + endM
  if (start > end) return current >= start || current < end // overnight window
  return current >= start && current < end
}
