#!/usr/bin/env bun
// healthd: the always-on daemon. Owns the token rotator, the SQLite archive,
// the poller, the webhook receiver, the decision engine, and event delivery
// to every connected CC session. Exactly one instance runs (launchd + pidfile).

import { readFileSync, writeFileSync, unlinkSync, existsSync } from 'fs'
import { join } from 'path'
import { randomBytes } from 'node:crypto'
import { AuthBrokenError } from './auth.js'
import { signedHoursLeft, signingNag, resignAlerts, loudSigningPush, localDate as signingLocalDate } from './signing.js'
import { SigningPushDelivery } from './signing-push.js'
import { exec as execChild } from './resign/exec.js'
import { readState, paths as resignPaths, writeJsonAtomic } from './resign/state.js'
import { resolveResignConfig } from './resign/policy.js'
import {
  HelloKicker,
  RESIGN_LABEL,
  blockerInputFrom,
  buildPreflight,
  helloKickDecision,
  resignStatus,
  type KickDecision,
  type ResignPreflight,
} from './resign/hooks.js'
import { ensureRuntimeDir, loadConfig, saveConfig, configFileWritable, inQuietHours, resolvePlanPath, resolveBandPin, readBandPin, BAND_PIN_MAX, PID_PATH, SOCKET_PATH, RUNTIME_DIR, ROUTES_DIR, MEALS_DIR } from './config.js'
import { FoodService } from './food.js'
import { KJ_PER_KCAL } from './energy.js'
import { MAX_MUTE_RULES, MoneyService, muteRuleFrom, muteTarget, sameMuteTarget } from './money.js'
import { ScaleService } from './scale.js'
import { LiftVideoService, TAILNET_PORT, discoverTailnetIPv4, resolveLiftRoot, tailnetPlan } from './liftvideo.js'
import { piercesQuietHours } from './types.js'
import { Store } from './store.js'
import { Engine } from './engine.js'
import { IpcServer } from './ipc.js'
import { InFlightTracker } from './delivery.js'
import { backfill, pollOnce, type Fact } from './poller.js'
import { startWebhookReceiver } from './webhook.js'
import { isWakeSignal, wakeReleaseActive } from './wake.js'
import { LiveState, intentRearmPlan } from './livestate.js'
import { LiveListener, noBandAlertText, parseYieldMinutes } from './live.js'
import { StravaWatch } from './strava-watch.js'
import { api as stravaApi, stravaConfigured, StravaAuthError, type PlanRide } from './strava.js'

function log(msg: string): void {
  process.stderr.write(`healthd: ${new Date().toISOString()} ${msg}\n`)
}

// ── Singleton guard ───────────────────────────────────────────────

ensureRuntimeDir()

// Is `pid` alive AND actually a healthd process? kill(pid,0) alone is not enough:
// after an unclean shutdown the pidfile persists, and across a reboot that PID
// number is often reused by an unrelated process, which would make every start
// falsely see "another daemon" and exit into a KeepAlive loop with nothing
// running. So confirm the process command references this daemon entrypoint.
function isHealthdRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false // no such process
  }
  const ps = Bun.spawnSync(['ps', '-p', String(pid), '-o', 'command='])
  if (ps.exitCode !== 0) return false
  return ps.stdout.toString().includes('daemon.ts')
}

if (existsSync(PID_PATH)) {
  const oldPid = Number(readFileSync(PID_PATH, 'utf8').trim())
  if (oldPid > 0 && oldPid !== process.pid) {
    if (isHealthdRunning(oldPid)) {
      log(`another healthd is already running (pid ${oldPid}), exiting`)
      process.exit(0)
    }
    log(`stale pidfile (pid ${oldPid} not a live healthd), taking over`)
  }
}
writeFileSync(PID_PATH, String(process.pid))

// ── Wiring ────────────────────────────────────────────────────────

const store = new Store()
const config = () => loadConfig()

let deliverScheduled = false
const scheduleDelivery = (): void => {
  if (deliverScheduled) return
  deliverScheduled = true
  setTimeout(() => {
    deliverScheduled = false
    deliverPending()
  }, 250)
}

const engine = new Engine(store, config, scheduleDelivery)

// ── Live HR feed (BLE relayers stream raw frames in over WS) ──────

// Relayers on this machine authenticate with a token from the config file;
// generate it once so the file is ready before the first relayer starts.
// NEVER write when the on-disk file is malformed: loadConfig() would be
// serving defaults and the write would destroy the user's repairable config.
if (!config().live.token) {
  if (configFileWritable()) {
    const current = loadConfig()
    saveConfig({ ...current, live: { ...current.live, token: randomBytes(24).toString('hex') } })
    log('generated live-ingest token')
  } else {
    log('config.json is malformed: refusing to write a live token over it (live ingest stays locked until the file is repaired)')
  }
}

// These deps are consulted for EVERY 1Hz sample (and 600-frame buffer
// flushes); a config-file read + SQLite query per sample is waste. 30s TTL
// keeps config edits near-live without the per-sample cost.
function cached<T>(fn: () => T, ttlMs = 30_000): () => T {
  let value: T
  let at = 0
  return () => {
    if (Date.now() - at > ttlMs) {
      value = fn()
      at = Date.now()
    }
    return value
  }
}

/** One failure-tolerant scored-workout probe for every live-side caller
 *  (the confirm gate, restart re-arm, end-of-session corroboration): a
 *  lookup hiccup must read as "no scored workout", never break the caller. */
function scoredOverlapSafe(startIso: string, endIso: string): boolean {
  try {
    return store.hasScoredWorkoutOverlapping(startIso, endIso)
  } catch (err) {
    log(`scored-overlap lookup failed: ${err}`)
    return false
  }
}

const liveState = new LiveState({
  // Canon (his ruling, Jul 9 2026): config override first, else the WHOOP
  // profile max HR (187) auto-raised by any higher observed workout max.
  // Observed alone is useless early (lifting never approaches true max).
  getMaxHr: cached(() => {
    const override = config().live.max_hr
    if (override) return override
    const profile =
      ((store.db.query('SELECT max_heart_rate FROM body WHERE id = 1').get() as
        | { max_heart_rate?: number }
        | null)?.max_heart_rate) || 187
    return Math.max(store.maxWorkoutHr() ?? 0, profile, 187)
  }),
  getRestHr: cached(() => {
    // Rolling 7-day MEDIAN, never last night's number: a single hot/short
    // night moves RHR 2-3 bpm and every Karvonen zone edge with it (the
    // Jul 21 Strava-mirror lesson), and a median won't let one fever night
    // drag the edges the way a mean would.
    const vals = store
      .recentRecoveries(7)
      .map((r) => r.resting_heart_rate)
      .filter((v): v is number => typeof v === 'number' && v > 25)
    if (vals.length === 0) return 60
    vals.sort((a, b) => a - b)
    const mid = Math.floor(vals.length / 2)
    return vals.length % 2 ? vals[mid] : Math.round((vals[mid - 1] + vals[mid]) / 2)
  }),
  getHotBpm: cached(() => config().live.hot_bpm),
  emit: (cls, dedupeKey, payload, opts) => {
    engine.liveEvent(cls, dedupeKey, payload, opts)
  },
  hasScoredOverlap: scoredOverlapSafe,
  onIntentClaim: (startedIso) => {
    try {
      store.setMeta('live_intent_open', startedIso)
    } catch (err) {
      log(`live intent persist failed: ${err}`)
    }
  },
  onIntentRelease: () => {
    try {
      store.setMeta('live_intent_open', '')
    } catch (err) {
      log(`live intent release failed: ${err}`)
    }
  },
  onSessionEnd: (summary) => {
    // Reverse corroboration at insert: a workout can SCORE while the live
    // session is still running (no row to stamp yet) and never re-scores,
    // so check the archive now; the forward pass in engine.onWorkout covers
    // scoring that lands after this row exists. 60s slack, matching the
    // forward pass: adjacency is not overlap. The lookup gets its own guard:
    // a corroboration failure must never cost the archive row itself.
    const corroborated = scoredOverlapSafe(
      new Date(Date.parse(summary.started_at) - 60_000).toISOString(),
      new Date(Date.parse(summary.ended_at) + 60_000).toISOString(),
    )
    try {
      store.insertLiveSession({ ...summary, corroborated })
    } catch (err) {
      log(`live session persist failed: ${err}`)
    }
  },
})
// Every intent path (phone tap, MCP tool) also informs the live state machine:
// a declared intent is the highest-confidence session signal there is.
function declareIntent(activity: string): boolean {
  liveState.noteIntent(Date.now())
  return engine.workoutIntent(activity, intentEnrichment(activity))
}

// The food log. broadcast reaches the listener lazily: it is constructed below.
const food = new FoodService({
  db: store.db,
  photosDir: MEALS_DIR,
  getConfig: () => config().food,
  getMeta: (k) => store.getMeta(k),
  setMeta: (k, v) => store.setMeta(k, v),
  getScaleReferenceSources: () => {
    const v = config().scale?.reference_sources
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0) : undefined
  },
  getScaleProfile: () => config().scale?.profile,
  emit: (cls, key, payload) => engine.actionEvent(cls, key, payload),
  broadcast: (msg) => {
    liveListener.broadcast(msg)
  },
  // Main sleeps (naps out): their ends anchor the first-wake weigh-in window.
  whoopSleepsSince: (sinceIso) =>
    store.db
      .query('SELECT start, end FROM sleeps WHERE nap = 0 AND end IS NOT NULL AND end >= ? ORDER BY start ASC')
      .all(sinceIso) as Array<{ start: string; end: string }>,
  // Every cycle overlapping the range, the in-progress one included (end
  // NULL): the energy mapping decides coverage, never this query.
  whoopCyclesSince: (sinceIso) =>
    (
      store.db
        .query('SELECT id, start, end, score_state, kilojoule FROM cycles WHERE (end IS NULL OR end >= ?) ORDER BY start ASC')
        .all(sinceIso) as Array<{ id: number; start: string; end: string | null; score_state: string | null; kilojoule: number | null }>
    ).map((c) => ({
      id: c.id,
      start: c.start,
      end: c.end || null,
      score_state: c.score_state,
      kcal: c.kilojoule == null ? null : c.kilojoule / KJ_PER_KCAL,
    })),
  log: (msg) => log(`food: ${msg}`),
})
// Boot: run the weigh-in rules over stored rows (they used to run only on
// ingest). Confounder records are personal: they are added at runtime with
// health__meal confounder_add, never seeded from source.
// meals.date follows food.rollover_hour: a changed hour re-stamps past meals
// once (and the weigh-in rules below then re-decide on the new day cut).
try {
  food.syncRollover()
} catch (err) {
  log(`food: rollover sync failed: ${err}`)
}
try {
  // The friend rule FIRST (a housemate's weigh-in must never pair), then the
  // S400 fat calibration (pre-v0.19.1 S400 rows were backfilled at store
  // open), then the timing rules (the replay rule reads the calibrated fat
  // values), then the calibration again if those filed one as maybe not his.
  food.settleWeighins()
} catch (err) {
  log(`food: boot weigh-in rules failed: ${err}`)
}

// S400 scale weigh-ins over passive BLE (relayer/scale-listen.swift posts
// raw MiBeacon frames to /scale-adv). Off until config has a scale block.
// The bindkey is read from the Keychain in the background at start (retried
// every minute on the settle timer while missing, re-read when frames keep
// failing to authenticate), never logged.
const scale = new ScaleService({
  getConfig: () => config().scale,
  ingest: (samples, raw) => food.ingestBodySamples(samples, [], raw),
  // Replay guard: the last accepted MiBeacon counter survives restarts.
  loadHighWater: () => {
    const v = store.getMeta('scale.counter_hwm')
    return v && /^\d+$/.test(v) ? Number(v) : null
  },
  saveHighWater: (n) => store.setMeta('scale.counter_hwm', n == null ? '' : String(n)),
  log: (msg) => log(msg),
})
let scaleStarted = false
if (config().scale) {
  scaleStarted = true
  scale.start()
}

// Money notifications (bank / wallet alerts forwarded by the phone).
const money = new MoneyService({
  db: store.db,
  emit: (key, payload, priority) => engine.actionEvent('money.notif', key, payload, priority ? { priority } : undefined),
  log: (msg) => log(`money: ${msg}`),
  ownNames: () => config().money?.own_names ?? [],
  muteRules: () => config().money?.mute ?? [],
})

// Lift clips from the phone (POST /lift-video): streamed into ~/Pictures/lift
// and announced as lift.video. Never wired to any auto-review: the main
// session owns review, one agent per clip.
const liftVideo = new LiftVideoService({
  db: store.db,
  getRoot: () => config().lift_video?.root ?? '',
  emit: (key, payload) => engine.actionEvent('lift.video', key, payload),
  log: (msg) => log(`lift video: ${msg}`),
})

// Loud signing pushes (phone + Mac notifications), on top of system.health.
// pushPhone reaches the listener lazily: it is constructed below.
const signingPush = new SigningPushDelivery({
  getMeta: (k) => store.getMeta(k),
  setMeta: (k, v) => store.setMeta(k, v),
  pushPhone: (obj) => liveListener.pushPhones(obj),
  exec: execChild,
  log: (msg) => log(msg),
  // The phone surface is dead (notification permission off): one notable a
  // day so he can fix it, instead of a log line nobody reads.
  onPhoneNotShown: (id, reason) =>
    engine.systemProblem(
      `Phone relayer: a loud signing alert (${id}) reached the phone but was NOT shown (${reason ?? 'notification permission is off'}). Allow notifications for HealthRelay in Settings > Notifications, or the Mac banner is the only loud surface.`,
      `notify-permission-off:${signingLocalDate(Date.now())}`,
      { bypassCooldown: true },
    ),
})

// The no-band alert's dedupe key when no frame is on record: one alert per
// daemon lifetime for a band never heard since boot.
const DAEMON_BOOT_ISO = new Date().toISOString()

let lastGoodBandPin: string | null = null
const liveListener = new LiveListener(liveState, () => config().live.token, {
  // Band pin (config live.band): read at every hello and arb tick; the short
  // TTL keeps a config_set near-instant while sparing a file read per tick.
  // A malformed config.json makes loadConfig() fall back to defaults (band
  // null): that must never unpin the relays (the gym failure the pin stops),
  // so a file that does not parse keeps the last good pin.
  getBandPin: cached(() => {
    // ONE read: parseability and the value come from the same bytes, so a
    // file rewritten between two reads can never unpin the relays.
    const r = readBandPin()
    if (r.ok) lastGoodBandPin = r.pin
    return lastGoodBandPin
  }, 4_000),
  // The no-band clock survives restarts: last frame from any leg, persisted
  // throttled (live.ts flushes the exact final frame within a minute).
  onFrameSeen: (atIso) => store.setMeta('live_last_frame_at', atIso),
  lastFrameAt: store.getMeta('live_last_frame_at') || null,
  phoneLastSeenAt: store.getMeta('phone_relayer_last_seen') || null,
  // The band can stop broadcasting while the WHOOP app still shows the
  // toggle on (Nov 30: 36 h, nothing alerted). Once per outage; bypassCooldown
  // so an unrelated system.health earlier in the day cannot swallow it.
  onNoBand: (lastFrameIso, hours) =>
    engine.systemProblem(noBandAlertText(lastFrameIso, hours), `live-no-band:${lastFrameIso ?? DAEMON_BOOT_ISO}`, {
      bypassCooldown: true,
    }),
  foodHttp: (req, url) => food.handleHttp(req, url),
  onNotifyAck: (id, shown, reason) => signingPush.onAck(id, shown, reason),
  moneyHttp: (req, url) => money.handleHttp(req, url),
  liftVideoHttp: (req, url) => liftVideo.handleHttp(req, url),
  // Lazy start: a scale block added after boot arms the leg on first frame.
  scaleHttp: (req, url) => {
    if (!config().scale) return Promise.resolve(null)
    if (!scaleStarted) {
      scaleStarted = true
      scale.start()
    }
    return scale.handleHttp(req, url)
  },
  onBodyMass: (samples, deleted) => food.ingestBodySamples(samples, deleted),
  // Phone-side surfaces: intent taps ride the same event path as the MCP tool,
  // steps land in the archive, plan reads come from the /gym-authored file,
  // and phone liveness persists for the cert-expiry watchdog.
  onIntent: (activity) => declareIntent(activity),
  onSteps: (samples, deletedUuids) => {
    const { added } = store.upsertStepsSamples(samples)
    const { deleted } = store.deleteStepsSamples(deletedUuids)
    return { added, deleted }
  },
  getPlanPath: () => resolvePlanPath(config()),
  getRoutesDir: () => ROUTES_DIR,
  onPhoneSeen: (atIso) => store.setMeta('phone_relayer_last_seen', atIso),
  // The phone reads its own signature expiry off the embedded profile and
  // reports it at hello; persisting it turns the 5-day last-seen guess into
  // a countdown against the real date (see phoneSigningWatchdog).
  // Only ever OVERWRITE with a real value: a hello from an older build (or a
  // repackaged one with no embedded profile) must not wipe a known-good
  // expiry and silently switch the countdown off.
  onPhoneApp: ({ version, signedUntil }) => {
    if (version) store.setMeta('phone_app_version', version)
    if (signedUntil) store.setMeta('phone_app_signed_until', signedUntil)
    // The HELLO instant (phone_relayer_last_seen also moves on frames): the
    // re-sign runner tells "installed but the app still reports the old
    // date" from "no hello yet" with it.
    store.setMeta('phone_app_hello_at', new Date().toISOString())
    // Armed only while the feature is on: with resign disabled a hello costs
    // nothing (no 90 s timer, no preflight queries, no "skipped" log line).
    if (config().resign?.enabled) helloKicker.onHello()
    // A suspended iPhone's socket rarely spans a 5-min watchdog tick (a BLE
    // wake, a brief open, the relaunch after an install): hand it every
    // unacked loud push right at hello. Recomputed AFTER the meta write above,
    // so a freshly re-signed phone never gets a stale "expires in 3h".
    // setTimeout 0: the hello verdict goes out first.
    setTimeout(() => resendSigningPushToPhones(), 0)
  },
  // Yield survives daemon restarts: the window is persisted and re-applied at
  // boot (below), so a kickstart mid-ride cannot silently re-arm the legs and
  // steal the band back from Strava.
  onYieldChange: (untilIso, reason, sinceIso) => {
    store.setMeta('live_yield_until', untilIso ?? '')
    store.setMeta('live_yield_since', untilIso ? (sinceIso ?? new Date().toISOString()) : '')
    if (reason === 'expired') {
      // bypassCooldown: this advisory is time-critical and must not be
      // swallowed by the 6h class-wide system.health cooldown (a breach
      // warning earlier in the same ride would otherwise mute it).
      engine.systemProblem(
        'Live HR: the yield window ended and the relayers re-armed; they will reclaim the band when the external app releases it. If a Strava recording is still running, re-yield now (a BLE blip could hand the sensor back to the relayers mid-ride).',
        `yield-expired:${new Date().toISOString()}`,
        { bypassCooldown: true },
      )
    }
  },
  onYieldBreach: (source) => {
    engine.systemProblem(
      `Live HR: yield breach: the ${source} relayer is still holding the band while yielded (it likely missed the disarm push). Strava cannot see a held band. ${source === 'mac' ? 'Restart the mac relay: launchctl kickstart -k gui/$UID/com.s0nderlabs.health.relay' : 'Open the HealthRelay app once (it will yield), or force-quit it.'}`,
      `yield-breach:${source}:${new Date().toISOString()}`,
      { bypassCooldown: true },
    )
  },
  onYieldReminder: (sinceIso) => {
    // Indefinite yields never auto-reclaim (by design: nothing on our side
    // may ever interrupt the external app). This daily nag is the only
    // guard against a forgotten toggle silently costing live coverage.
    engine.systemProblem(
      `Live HR: the band is still yielded to an external app (since ${sinceIso}, no expiry). Live coaching stays dark until you reclaim: /health reclaim or the app's antenna toggle.`,
      `yield-reminder:${new Date().toISOString().slice(0, 10)}`,
      { bypassCooldown: true },
    )
  },
})

// ── Auto re-sign (daemon side: preflight, status, hello kick, alerts) ──
// The runner (scripts/resign.ts under its own LaunchAgent) never alerts and
// never sees live state; the daemon answers resign_preflight with the clock
// and the install blocker, and turns state.json into alerts on its tick.

const RESIGN_PATHS = resignPaths()

// "Awake" for the re-sign backstop: since the last wake, not since process
// start. A 5-min tick that arrives more than 10 min after the previous one
// means the Mac slept in between. Declared before the listener starts: a
// phone hello during the startup poll reads it (resendSigningPushToPhones).
let awakeSince = Date.now()
let lastTickAt = Date.now()

function resignPreflight(now = Date.now()): ResignPreflight {
  const signedUntil = store.getMeta('phone_app_signed_until') || null
  const hoursLeft = signedHoursLeft(signedUntil, now)
  const cfg = config()
  const resign = cfg.resign // loadConfig already resolved it
  const snap = liveState.snapshot(now) as { session?: unknown }
  const lastScored =
    (store.db.query("SELECT MAX(end) AS t FROM workouts WHERE score_state = 'SCORED'").get() as { t: string | null } | null)
      ?.t ?? null
  const lastRest =
    (store.db.query('SELECT MAX(ended_at) AS t FROM live_sessions').get() as { t: string | null } | null)?.t ?? null
  return buildPreflight({
    signedUntil,
    hoursLeft,
    phoneVersion: store.getMeta('phone_app_version') || null,
    phoneLastSeen: store.getMeta('phone_relayer_last_seen') || null,
    phoneHelloAt: store.getMeta('phone_app_hello_at') || null,
    blockerInput: blockerInputFrom({
      now,
      hoursLeft,
      liveSessionOpen: snap.session != null,
      intentLogRaw: store.getMeta('intent_log'),
      lastScoredWorkoutAt: lastScored,
      lastRestAt: lastRest,
      live: liveListener.status(),
    }),
    cfg: resign,
    systemHealthEnabled: cfg.events['system.health'] !== false,
  })
}

/** launchctl kickstart (never -k: a running re-sign is never killed), with a
 *  one-shot flags file so the run logs trigger=hello. Bounded: the child is
 *  killed after 10s. */
function kickResign(): void {
  try {
    const { flagsFile } = RESIGN_PATHS
    if (!existsSync(flagsFile)) writeJsonAtomic(flagsFile, { trigger: 'hello', at: new Date().toISOString() })
  } catch (err) {
    log(`resign hello kick: flags write failed: ${err}`)
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 501
  const child = Bun.spawn(['/bin/launchctl', 'kickstart', `gui/${uid}/${RESIGN_LABEL}`], {
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
  })
  const t = setTimeout(() => {
    try {
      child.kill()
    } catch {
      // gone
    }
  }, 10_000)
  void child.exited.finally(() => clearTimeout(t))
}

const helloKicker: HelloKicker = new HelloKicker({
  evaluate: (): KickDecision => {
    const pf = resignPreflight()
    return helloKickDecision({
      cfg: config().resign,
      state: readState(RESIGN_PATHS.stateFile),
      hoursLeft: pf.hours_left,
      blocker: pf.blocker,
      lastKickAt: helloKicker.lastKickAt,
      now: Date.now(),
    })
  },
  kick: kickResign,
  log,
})

// ── Strava ride watcher ───────────────────────────────────────────
// Dormant until setup:strava has stored tokens; the webhook path still
// answers its challenge either way (subscription creation precedes traffic).

/** The plan's ride block, only when the given ride actually started on the
 *  plan's own date (local calendar): a stale plan must never name a ride. */
function planRideFor(rideStartIso: string): PlanRide | null {
  const plan = readPlanToday(resolvePlanPath(config()))
  if (!plan || typeof plan.date !== 'string') return null
  const startMs = Date.parse(rideStartIso)
  if (!Number.isFinite(startMs)) return null
  if (new Date(startMs).toLocaleDateString('sv') !== plan.date) return null
  const ride = plan.ride
  if (ride == null || typeof ride !== 'object') return null
  const r = ride as Record<string, unknown>
  return {
    title: typeof r.title === 'string' ? r.title : undefined,
    duration_min: typeof r.duration_min === 'number' ? r.duration_min : undefined,
  }
}

const stravaWatch = new StravaWatch({
  api: stravaApi,
  store,
  emit: (cls, key, payload) => engine.actionEvent(cls, key, payload),
  getPlanRide: planRideFor,
  getWatermark: () => config().strava.watermark,
  log,
})

/** Shared error funnel for every Strava-touching background task: an auth
 *  break nags once per broken day; anything else just logs (the reconcile
 *  sweep retries on its own cadence). */
function stravaGuard(label: string, err: unknown): void {
  if (err instanceof StravaAuthError) {
    engine.systemProblem(err.message, `strava-auth-broken:${new Date().toISOString().slice(0, 10)}`, {
      bypassCooldown: true,
    })
  }
  log(`${label} failed: ${err}`)
}

// Re-apply a persisted yield window (daemon restarted mid-yield). Legs are
// not connected yet; each gets its disarm from the hello-during-yield path.
{
  const persisted = store.getMeta('live_yield_until')
  const untilMs = persisted ? Date.parse(persisted) : NaN
  const sinceMeta = store.getMeta('live_yield_since')
  const sinceMs = sinceMeta ? Date.parse(sinceMeta) : NaN
  if (Number.isFinite(untilMs) && untilMs > Date.now()) {
    liveListener.restoreYield(untilMs, Number.isFinite(sinceMs) ? sinceMs : undefined)
  } else if (persisted) {
    // The window expired while the daemon was down: the advisory the live
    // expiry path guarantees must still fire (this is exactly the case where
    // the user was not told). Legs self-heal on their next hello/app-open.
    store.setMeta('live_yield_until', '')
    store.setMeta('live_yield_since', '')
    engine.systemProblem(
      'Live HR: a yield window expired while the daemon was down; relayers re-arm on their next contact (the mac at its next hello, the phone when its app is next opened). If a recording is still running, re-yield now.',
      `yield-expired:${new Date().toISOString()}`,
      { bypassCooldown: true },
    )
  }
}

// Events only flow once the initial backfill has completed. Until then the
// archive is still filling: if a partial backfill left tables sparse, a poll
// would otherwise replay years of history through the engine as "fresh" facts.
// The archive keeps filling (upserts happen before onFact); only engine
// emission is gated.
let ready = !!store.getMeta('backfill_done')

const onFact = (fact: Fact): void => {
  if (!ready) return
  try {
    // A freshly-ended scored sleep (or its recovery) arriving inside quiet
    // hours means the user just woke: lift the hold for this window so the
    // morning brief lands with the wake, not at the clock boundary.
    const cfg = config()
    if (
      cfg.quiet_hours?.wake_release !== false &&
      inQuietHours(cfg) &&
      !wakeReleaseActive(cfg, store.getMeta('wake_detected_at')) &&
      isWakeSignal(fact, (id) => store.getSleepById(id))
    ) {
      store.setMeta('wake_detected_at', new Date().toISOString())
      log('wake detected: quiet-hours hold lifted for this window')
      scheduleDelivery()
    }
    engine.onFact(fact)
    // A reading taken on waking, before WHOOP synced the sleep, counts now.
    if (fact.kind === 'sleep') food.onSleep()
    // The durable memory anchor: any archive-changing fact refreshes the
    // one-line-per-day log that the /gym skill and journal tooling read.
    if (fact.kind === 'recovery' || fact.kind === 'sleep' || fact.kind === 'cycle' || fact.kind === 'workout') {
      scheduleDailyLog()
    }
  } catch (err) {
    log(`engine error on ${fact.kind}: ${err}`)
  }
}

// ── Daily log (health -> memory-system bridge) ────────────────────
// Regenerated wholesale from the archive (idempotent, no append bookkeeping):
// one terse line per day, newest first, 90 days. Local file only: the same
// privacy domain as the SQLite archive it summarizes.
let dailyLogScheduled = false
function scheduleDailyLog(): void {
  if (dailyLogScheduled) return
  dailyLogScheduled = true
  setTimeout(() => {
    dailyLogScheduled = false
    try {
      writeDailyLog(store)
    } catch (err) {
      log(`daily-log write failed: ${err}`)
    }
  }, 5_000)
}
// Boot refresh so the daily log exists/reflects the archive even before the
// next fact arrives. Lives BELOW the let-binding: module-scope `let` has a
// temporal dead zone, and calling above it crashes the daemon at startup.
if (ready) scheduleDailyLog()

// Per-event, per-recipient in-flight tracking: prevents duplicate injection
// while an ack is pending, gives latecomer sessions a targeted push, frees an
// event when all its recipients drop, and TTL-frees it when no ack arrives
// (failed handler, suspended session) so nothing strands. See delivery.ts.
const inFlight = new InFlightTracker()

const ipc = new IpcServer(SOCKET_PATH, {
  onAck: (eventId) => {
    store.markDelivered(eventId)
    inFlight.acked(eventId)
  },
  onSubscriberConnected: (sessionId) => {
    log(`session ${sessionId} subscribed (${ipc.subscriberCount()} live), draining queue`)
    scheduleDelivery()
  },
  onSubscriberDisconnected: (sessionId) => {
    inFlight.sessionDropped(sessionId) // fully-dropped events become redeliverable
    scheduleDelivery()
  },
  onRpc: async (method, params) => rpc(method, params),
})

function deliverPending(): void {
  if (!ipc.hasSubscriber()) return
  const cfg = config()
  const quiet = inQuietHours(cfg) && !wakeReleaseActive(cfg, store.getMeta('wake_detected_at'))
  for (const e of store.undeliveredEvents()) {
    if (quiet && !piercesQuietHours(e)) continue // holds until quiet hours end (policy: types.ts)
    const pushedTo = ipc.pushEvent(e, inFlight.exclusions(e.id))
    inFlight.pushed(e.id, pushedTo) // delivered_at is stamped on ack
  }
}

// ── RPC surface (the MCP server's tool backend) ───────────────────

async function rpc(method: string, params: Record<string, unknown>): Promise<unknown> {
  switch (method) {
    case 'status': {
      return {
        pid: process.pid,
        backfill_done: store.getMeta('backfill_done'),
        last_poll_at: store.getMeta('last_poll_at'),
        webhook_last_rx: store.getMeta('webhook_last_rx'),
        counts: store.counts(),
        subscriber: ipc.hasSubscriber(),
        quiet_hours_now: inQuietHours(config()),
        // Only meaningful INSIDE quiet hours; gate it so status never claims
        // an active release while no hold exists.
        wake_release_active:
          inQuietHours(config()) && wakeReleaseActive(config(), store.getMeta('wake_detected_at')),
        live: liveListener.status(),
        lift_video_tailnet: liveListener.tailnetAddress(),
        // Free-tier sideload certs die silently after 7 days; surface staleness
        // so an expired phone relayer can never cost a workout unnoticed.
        phone_relayer_last_seen: store.getMeta('phone_relayer_last_seen'),
        // The real sideload clock, self-reported by the phone build at hello
        // (null until a build that carries it has connected once).
        phone_app_version: store.getMeta('phone_app_version') || null,
        phone_app_signed_until: store.getMeta('phone_app_signed_until') || null,
        phone_app_signed_hours_left: signedHoursLeft(store.getMeta('phone_app_signed_until')),
        strava: {
          configured: stravaConfigured(),
          webhook_armed: !!(config().strava.webhook_path && config().strava.verify_token),
          webhook_last_rx: store.getMeta('strava_webhook_last_rx') || null,
        },
        // Auto re-sign: the runner's last facts (state.json), never secrets.
        resign: (() => {
          try {
            return resignStatus(readState(RESIGN_PATHS.stateFile), config().resign, Date.now())
          } catch (err) {
            return { error: String(err) }
          }
        })(),
      }
    }
    case 'resign_preflight':
      return resignPreflight()
    case 'read': {
      return {
        recovery: store.latestRecovery(),
        sleep: store.latestSleep(),
        cycle: store.latestCycle(),
        workouts_today: store.recentWorkouts(1),
        body: store.db.query('SELECT * FROM body WHERE id = 1').get(),
        steps_today: store.stepsToday(),
        // Food log today: intake vs targets + baseline progress (meals via health__meal day).
        food_today: (() => {
          try {
            const d = food.day()
            return { date: d.date, totals: d.totals, targets: d.targets, baseline: d.baseline, energy: d.energy, weight: d.weight }
          } catch (err) {
            return { error: String(err) }
          }
        })(),
        // Today's programmed session from the /gym-authored plan file, so the
        // in-chat coach is never schedule-blind (it used to coach "if you
        // lift today" on programmed rest days). Training data only; is_today
        // false means the file is stale and should be read as "no plan yet".
        plan_today: readPlanToday(resolvePlanPath(config())),
        // How far into WHOOP's calibration we are: scores are ballpark the
        // first ~4 days, baselines firm up around day 30.
        calibration: calibrationStatus(store),
      }
    }
    case 'trend': {
      const days = Math.min(Number(params.days ?? 30), 365)
      return {
        recoveries: store.recentRecoveries(days),
        sleeps: store.recentSleeps(days),
        cycles: store.recentCycles(days),
        workouts: store.recentWorkouts(days),
        steps_daily: store.stepsByDay(days),
      }
    }
    case 'intent': {
      const activity = String(params.activity ?? 'workout')
      const surfaced = declareIntent(activity)
      return { activity, surfaced }
    }
    case 'meal':
      return mealRpc(params)
    case 'money':
      return moneyRpc(params)
    case 'poll_now': {
      const changes = await pollOnce(store, onFact)
      return { changes }
    }
    case 'live': {
      return {
        ...liveState.snapshot(Date.now()),
        ...liveListener.status(),
        sessions_24h: store.recentLiveSessions(1), // rolling window, not calendar-today
      }
    }
    case 'live_yield': {
      // Surrender the band to an external receiver (Strava). Live coaching is
      // dark for the window; WHOOP's own recording/scoring is unaffected.
      // minutes 0 = INDEFINITE (until an explicit reclaim): the strongest
      // guarantee that nothing on our side can interrupt the external app.
      const minutes = parseYieldMinutes(params.minutes, 240)
      const res = liveListener.yieldBand(minutes * 60_000)
      // yieldBand already enumerated every connected leg; no status() rebuild.
      const phoneConnected = [...res.disarmed, ...res.capless].some(
        (source) => source !== 'mac' && source !== 'unknown',
      )
      const lastSeen = store.getMeta('phone_relayer_last_seen')
      const phoneRecent =
        !!lastSeen && Date.now() - Date.parse(lastSeen) < 7 * 86_400_000
      const warnings: string[] = []
      if (!phoneConnected && phoneRecent) {
        // The one leg we cannot reach is the one that can silently defeat the
        // yield: a suspended phone's pending connect survives suspension and
        // will grab the freed band at the OS level. Only the user can fix it.
        warnings.push(
          'The phone relayer is not connected right now, but was seen recently: its parked BLE anchor may grab the freed band before Strava can. Open the HealthRelay app once (it will receive the disarm and show "Yielded"), or force-quit it, BEFORE pairing the sensor.',
        )
      }
      if (res.capless.length > 0) {
        warnings.push(
          `These relayers predate the disarm protocol and were NOT disarmed: ${res.capless.join(', ')}. Update/restart them or they will keep the band.`,
        )
      }
      return {
        ...(minutes === 0
          ? { yielded: 'indefinitely (until an explicit reclaim; a daily reminder fires while active)' }
          : { yielded_until: res.until, minutes }),
        legs_disarmed: res.disarmed,
        legs_without_disarm_cap: res.capless,
        ...(warnings.length ? { warnings } : {}),
        note:
          minutes === 0
            ? 'Live coaching (live.session/zone/rest) is dark until reclaimed. NOTHING time-based can re-arm the relayers; only live action:reclaim (or the app toggle) ends this.'
            : 'Live coaching (live.session/zone/rest) is dark while yielded. Reclaim early with live action:reclaim; otherwise the window expires on its own. Pick a window longer than the planned activity: expiry mid-ride re-arms the relayers, and a Strava BLE blip could then hand them the band. For an ironclad hold, use minutes 0 (indefinite).',
      }
    }
    case 'live_reclaim': {
      const wasActive = liveListener.yielded()
      const phoneConnected = liveListener
        .status()
        .relayers.some((r) => r.source !== 'mac' && r.source !== 'unknown')
      liveListener.reclaim('manual')
      return {
        reclaimed: wasActive,
        note: wasActive
          ? `Relayers re-armed; they will reclaim the band as soon as the external app releases it (a held band cannot be stolen).${phoneConnected ? '' : ' The phone relayer is not connected: it stays dark until the HealthRelay app is next opened (open it once after the activity).'}`
          : 'No yield was active.',
      }
    }
    case 'strava_annotate': {
      if (!stravaConfigured()) {
        throw new Error('the Strava leg is not set up (no tokens); run: bun run setup:strava')
      }
      const id = Number(params.activity_id)
      if (!Number.isFinite(id) || id <= 0) throw new Error('activity_id must be a positive number')
      return stravaWatch.annotate(id, {
        title: typeof params.title === 'string' ? params.title : undefined,
        description: typeof params.description === 'string' ? params.description : undefined,
        overwrite: params.overwrite === true,
      })
    }
    case 'config_get':
      return redactConfig(config())
    case 'config_set': {
      const current = config()
      const patch = params as Partial<ReturnType<typeof loadConfig>>
      // Secrets are redacted in config_get output; a patch echoing those
      // placeholders back must not overwrite the real values.
      if (patch.live && (patch.live as Record<string, unknown>).token === REDACTED) {
        delete (patch.live as Record<string, unknown>).token
      }
      if (patch.strava) {
        const s = patch.strava as Record<string, unknown>
        if (s.webhook_path === REDACTED) delete s.webhook_path
        if (s.verify_token === REDACTED) delete s.verify_token
      }
      if (patch.resign && (patch.resign as unknown as Record<string, unknown>).device_udid === REDACTED) {
        delete (patch.resign as unknown as Record<string, unknown>).device_udid
      }
      const merged = {
        ...current,
        ...patch,
        whoop: { ...current.whoop, ...patch.whoop },
        events: { ...current.events, ...patch.events },
        thresholds: { ...current.thresholds, ...patch.thresholds },
        cooldown_minutes: { ...current.cooldown_minutes, ...patch.cooldown_minutes },
        webhook: { ...current.webhook, ...patch.webhook },
        strava: { ...current.strava, ...patch.strava },
        // Deep-merge or a partial patch (e.g. {live:{max_hr:190}}) would wipe
        // the generated live.token and lock every relayer out.
        live: { ...current.live, ...patch.live },
        food: { ...current.food, ...patch.food },
        lift_video: { ...current.lift_video, ...patch.lift_video },
        // A partial money patch must not wipe own_names or the mute rules.
        money: { ...current.money, ...patch.money },
        // Partial resign patches merge field by field ({resign:{enabled:true}}
        // keeps device_udid and the bands).
        resign: patch.resign === undefined ? current.resign : resolveResignConfig(patch.resign, current.resign),
        // Same for quiet_hours: a partial patch ({quiet_hours:{start:'22:30'}})
        // must not drop end or the wake_release flag. null still disables.
        quiet_hours:
          patch.quiet_hours === undefined
            ? current.quiet_hours
            : patch.quiet_hours === null
              ? null
              : { ...current.quiet_hours, ...patch.quiet_hours },
      }
      // live.band: a name or null; "" clears. Validated here (loadConfig would
      // silently null a bad value, and a typo'd pin must be refused loudly).
      if (patch.live && 'band' in (patch.live as Record<string, unknown>)) {
        const raw = (patch.live as Record<string, unknown>).band
        if (raw != null && typeof raw !== 'string') throw new Error('live.band must be the band name string (e.g. "WHOOP 4A0...") or null')
        if (typeof raw === 'string' && raw.trim().length > BAND_PIN_MAX) throw new Error(`live.band must be at most ${BAND_PIN_MAX} characters`)
        merged.live.band = resolveBandPin(raw)
      }
      const f = merged.food
      if (!(f.protein_target_g >= 0 && f.protein_target_g <= 400)) throw new Error('food.protein_target_g must be 0-400')
      if (!(Number.isInteger(f.rollover_hour) && f.rollover_hour >= 0 && f.rollover_hour <= 12))
        throw new Error('food.rollover_hour must be an integer 0-12')
      if (!(f.deficit_kcal >= 0 && f.deficit_kcal <= 1500)) throw new Error('food.deficit_kcal must be 0-1500')
      if (f.weighins_from != null && !(typeof f.weighins_from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(f.weighins_from) && Number.isFinite(Date.parse(f.weighins_from))))
        throw new Error('food.weighins_from must be YYYY-MM-DD or null')
      const lv = merged.lift_video
      if (typeof lv.root !== 'string') throw new Error('lift_video.root must be a path string ("" = ~/Pictures/lift)')
      const lvRoot = resolveLiftRoot(lv.root)
      if ('error' in lvRoot) throw new Error(lvRoot.error)
      if (typeof lv.tailnet_listener !== 'boolean') throw new Error('lift_video.tailnet_listener must be true or false')
      if (merged.quiet_hours && (!merged.quiet_hours.start || !merged.quiet_hours.end)) {
        throw new Error('quiet_hours needs both start and end (or null to disable)')
      }
      // The daemon is the ONLY re-sign alerter, through system.health: with
      // those events off, an enabled re-sign could fail silently until the
      // app dies. Checked only when the patch touches either side.
      if ((patch.resign !== undefined || patch.events !== undefined) && merged.resign.enabled && merged.events['system.health'] === false) {
        throw new Error('resign.enabled needs system.health events on (the daemon is the only re-sign alerter): enable events.system.health first')
      }
      const { saveConfig } = await import('./config.js')
      saveConfig(merged)
      // A new weighins_from re-decides the date rule over stored readings now,
      // not at the next ingest (config() re-reads the file just saved).
      try {
        food.onConfigChanged(current.food, merged.food)
      } catch (err) {
        log(`food: weigh-in re-classification after config_set failed: ${err}`)
      }
      // The poll interval is picked up live by the self-rescheduling poll timer.
      // The webhook listener binds once at startup and cannot rebind live, so a
      // port/path change needs a daemon restart to take effect.
      const webhookChanged =
        patch.webhook != null &&
        (merged.webhook.port !== current.webhook.port || merged.webhook.path !== current.webhook.path)
      // The plan file watcher captures its directory once at startup, so a
      // plan_path change keeps GET /plan working (it re-reads the path) but
      // stops live plan_updated pushes until the daemon is restarted.
      const planPathChanged = patch.plan_path != null && merged.plan_path !== current.plan_path
      // The tailnet listener binds (or not) once at startup.
      const tailnetChanged =
        patch.lift_video != null &&
        merged.lift_video.tailnet_listener !== current.lift_video.tailnet_listener
      const restartHint = 'requires a daemon restart: launchctl kickstart -k gui/$UID/com.s0nderlabs.health'
      const notes = [
        webhookChanged ? `Webhook port/path change ${restartHint}` : null,
        planPathChanged ? `plan_path change: live plan push ${restartHint}` : null,
        tailnetChanged ? `lift_video tailnet listener change ${restartHint}` : null,
      ].filter(Boolean)
      return {
        config: redactConfig(merged),
        ...(notes.length ? { note: notes.join(' ') } : {}),
      }
    }
    default:
      throw new Error(`unknown rpc method: ${method}`)
  }
}

/** health__money: list (default) recent notifications, or edit the mute
 *  rules in the local config (mute adds or replaces the rule for that
 *  app / keyword target, unmute removes it). */
function moneyRpc(p: Record<string, unknown>): unknown {
  const action = typeof p.action === 'string' ? p.action : 'list'
  if (action === 'list') return money.recent(p.days ?? 7)
  if (action !== 'mute' && action !== 'unmute') throw new Error(`unknown health__money action: ${action}`)
  // A malformed config.json loads as the defaults: writing that back would
  // erase the live token, own names and every other setting.
  if (!configFileWritable()) throw new Error('config.json does not parse: fix it by hand before changing mute rules')
  const current = config()
  const rules = [...(current.money?.mute ?? [])]
  let changed = false
  if (action === 'mute') {
    const rule = muteRuleFrom(p)
    const at = rules.findIndex((r) => sameMuteTarget(r, rule))
    if (at >= 0) {
      changed = rules[at].mode !== rule.mode
      rules[at] = rule
    } else {
      if (rules.length >= MAX_MUTE_RULES) throw new Error(`${MAX_MUTE_RULES} mute rules is the cap: unmute one first`)
      rules.push(rule)
      changed = true
    }
  } else {
    const target = muteTarget(p)
    if (!target.app && !target.keyword) throw new Error('unmute needs the app and/or keyword of the rule to remove')
    const before = rules.length
    for (let k = rules.length - 1; k >= 0; k--) if (sameMuteTarget(rules[k], target)) rules.splice(k, 1)
    changed = rules.length !== before
  }
  if (changed) saveConfig({ ...current, money: { ...current.money, mute: rules } })
  return { action, changed, mute_rules: rules }
}


// health__meal: chat's front door to the food log (same rules as the phone).
async function mealRpc(p: Record<string, unknown>): Promise<unknown> {
  const action = String(p.action ?? 'day')
  switch (action) {
    case 'log': {
      // Paths would make THIS launchd process open files in the user's
      // folders, which TCC parks behind an invisible consent prompt (the
      // request hangs). The MCP server reads them in-session and sends bytes.
      if (p.photos != null) {
        throw new Error('send photos as photo_data (base64 bytes); the daemon does not open files in your folders (macOS privacy control blocks it). health__meal does this conversion for you.')
      }
      const meal = await food.logFromChat(p)
      return { summary: food.summary(meal), meal: food.mealView(meal) }
    }
    case 'estimate': {
      const meal = food.estimate(p)
      return { summary: food.summary(meal), meal: food.mealView(meal) }
    }
    case 'void': {
      const meal = food.void(p)
      return { summary: food.summary(meal) }
    }
    case 'day': {
      const day = food.day(p.date)
      return { summary: food.summaryOf(null, day), ...day }
    }
    case 'day_complete':
      return food.setDayComplete(p)
    case 'preset_save':
      return { preset: food.presetSave(p) }
    case 'preset_list':
      return { presets: food.book.listPresets() }
    case 'preset_delete': {
      const slug = String(p.slug ?? '')
      return { deleted: food.book.deletePreset(slug), slug }
    }
    case 'baseline':
      if (p.accept === true || p.target_kcal != null) return food.acceptTarget(p)
      // The WHOOP factor refreshes weekly (or when a provisional one outlives
      // its window); recalibrate:true forces a recompute now.
      return {
        ...food.baseline({ refreshCalibration: p.recalibrate === true }),
        current_target_kcal: food.targetKcal(),
        current_target_provisional: store.getMeta('food_target_provisional') === '1',
      }
    case 'confounder_add':
      return food.addConfounder(p)
    case 'confounder_close':
      return food.closeConfounder(p)
    case 'goal_set':
      return food.setGoal(p)
    case 'goal_clear':
      return food.clearGoal()
    case 'weighins':
      return food.weighins(typeof p.days === 'number' ? p.days : 14)
    case 'weighin_set':
      return food.setWeighin(p)
    case 'weighin_replace':
      return food.replaceWeighin(p)
    case 'scale_calibration':
      return food.scaleCalibration()
    case 'weighin_pair':
      return food.weighinPair(p)
    case 'weighin_unpair':
      return food.weighinUnpair(p)
    default:
      throw new Error(`unknown health__meal action: ${action}`)
  }
}

// The live-ingest token is a secret; RPC responses land in session transcripts
// that leave this machine. Relayers read it from the config FILE, never RPC.
// The Strava webhook path IS the shared secret for its endpoint (and the
// verify_token authenticates the challenge), so both redact too.
const REDACTED = '<redacted>'
function redactConfig(cfg: ReturnType<typeof loadConfig>): ReturnType<typeof loadConfig> {
  return {
    ...cfg,
    live: { ...cfg.live, token: cfg.live.token ? REDACTED : '' },
    strava: {
      ...cfg.strava,
      webhook_path: cfg.strava.webhook_path ? REDACTED : '',
      verify_token: cfg.strava.verify_token ? REDACTED : '',
    },
    // The phone's hardware UDID stays on this machine.
    resign: { ...cfg.resign, device_udid: cfg.resign.device_udid ? REDACTED : null },
  }
}

// ── Startup ───────────────────────────────────────────────────────

ipc.start()
log(`ipc listening on ${SOCKET_PATH}`)

const stravaCfg = config().strava
const webhookServer = startWebhookReceiver(
  store,
  config().webhook.port,
  config().webhook.path,
  onFact,
  stravaCfg.webhook_path && stravaCfg.verify_token
    ? {
        path: stravaCfg.webhook_path,
        verifyToken: stravaCfg.verify_token,
        onEvent: (e) => {
          if (!stravaConfigured()) return // subscribed but tokens gone: stay quiet
          stravaWatch.onWebhookEvent(e).catch((err) => stravaGuard('strava webhook', err))
        },
      }
    : undefined,
)

// Restart amnesia guard, BEFORE live ingest binds: a reconnecting relayer
// replays its offline buffer within seconds, and re-detection must find the
// intent already re-armed (Sep 1 2026: two mid-workout restarts decapitated
// a declared session; the review then showed the naive re-arm would hand a
// consumed intent to the post-workout shower, hence intentRearmPlan's
// cover-the-start probe + 5-min fuse, and the tap restore for the
// declared-but-not-yet-detected window).
try {
  let lastTapIso: string | null = null
  try {
    const raw = store.getMeta('intent_log')
    const parsed = raw ? (JSON.parse(raw) as Array<{ ts?: string }>) : []
    lastTapIso = parsed.length ? (parsed[parsed.length - 1]?.ts ?? null) : null
  } catch {
    // Unreadable log = no unclaimed restore; the claimed path still runs.
  }
  const openIso = store.getMeta('live_intent_open') || null
  const openStart = openIso ? Date.parse(openIso) : NaN
  const plan = intentRearmPlan({
    openSessionIso: openIso,
    lastTapIso,
    now: Date.now(),
    scoredCoveringOpen: Number.isFinite(openStart)
      ? scoredOverlapSafe(
          new Date(openStart - 60_000).toISOString(),
          new Date(openStart + 60_000).toISOString(),
        )
      : false,
  })
  if (plan.armAt != null) {
    liveState.noteIntent(plan.armAt)
    log(
      `live: re-armed declared intent across restart (${
        openIso ? `claimed session open since ${openIso}, 5-min fuse` : `unclaimed tap at ${lastTapIso}`
      })`,
    )
  }
  if (plan.clearOpen) store.setMeta('live_intent_open', '')
} catch (err) {
  log(`live intent re-arm failed: ${err}`)
}

// Live ingest is OPTIONAL: a bind failure (port taken) must degrade to
// no-live-feed, never take the poller/webhooks/delivery down with it.
try {
  liveListener.start(config().live.port, config().live.bind)
} catch (err) {
  log(`live listener failed to start (live HR disabled): ${err}`)
  engine.systemProblem(
    `Live HR ingest could not bind ${config().live.bind}:${config().live.port}: ${err}`,
    `live-bind:${new Date().toISOString().slice(0, 10)}`,
  )
}

// The tailnet-only lift-video listener (plain HTTP on the Mac's 100.x
// address, never 0.0.0.0). Optional: no tailnet IP (Tailscale not up yet at
// login) = one log line, then a quiet re-check every 5 min. The same check
// rebinds when the Mac's tailnet IP changes (node re-auth, account switch),
// so the listener never sits on a dead address. A bind failure never touches
// the main listener. Toggle / port changes in config need a restart.
let tailnetTimer: ReturnType<typeof setInterval> | null = null
let tailnetBoundIp: string | null = null
let tailnetMissLogged = false
async function reconcileTailnetListener(): Promise<void> {
  const cfg = config().lift_video
  if (!cfg?.tailnet_listener) return
  const port = TAILNET_PORT
  const ip = await discoverTailnetIPv4()
  const plan = tailnetPlan(tailnetBoundIp, ip)
  if (plan === 'keep') return
  if (plan === 'wait') {
    if (!tailnetMissLogged) log('tailnet listener not started: no tailnet IPv4 found (re-checking every 5 min)')
    tailnetMissLogged = true
    return
  }
  if (plan === 'rebind') {
    log(`tailnet IPv4 changed ${tailnetBoundIp} -> ${ip}: rebinding the lift-video listener`)
    liveListener.stopTailnet()
    tailnetBoundIp = null
  }
  try {
    liveListener.startTailnet(port, ip!)
    tailnetBoundIp = ip
    tailnetMissLogged = false
  } catch (err) {
    if (!tailnetMissLogged) log(`tailnet listener failed to bind ${ip}:${port}: ${err} (re-checking every 5 min)`)
    tailnetMissLogged = true
  }
}
if (config().lift_video?.tailnet_listener) {
  void reconcileTailnetListener()
  tailnetTimer = setInterval(() => void reconcileTailnetListener().catch((err) => log(`tailnet check failed: ${err}`)), 5 * 60_000)
} else {
  log('tailnet listener disabled (lift_video.tailnet_listener=false)')
}

// Partials orphaned by a daemon killed mid-upload (nothing is in flight yet).
void liftVideo.sweepPartials().catch((err) => log(`lift video: partial sweep failed: ${err}`))

// Live transitions that need wall-clock time (a dead feed ends a session).
setInterval(() => {
  try {
    liveState.tick(Date.now())
  } catch (err) {
    log(`live tick failed: ${err}`)
  }
}, 30_000)

async function guarded(label: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn()
  } catch (err) {
    if (err instanceof AuthBrokenError) {
      // Re-asserted every failing cycle, not just on the transition: the
      // date-scoped dedupe key makes this one nag per broken DAY. The old
      // transition-only gate emitted a single event for an entire multi-day
      // outage (Jul 22: broke at 02:12 WIB, one event, then silence forever).
      // bypassCooldown: self-throttled by the daily key; without it, the 6h
      // system.health class cooldown delays a new day's nag for hours and a
      // recurring sibling system.health event can suppress it entirely.
      engine.systemProblem(err.message, `auth-broken:${new Date().toISOString().slice(0, 10)}`, {
        bypassCooldown: true,
      })
      log(`${label}: ${err.message}`)
    } else {
      log(`${label} failed: ${err}`)
    }
  }
}

if (!ready) {
  // Retry backfill until it completes; do NOT start emitting events until it
  // does (the `ready` gate). A partial backfill must not replay history.
  let attempt = 0
  while (!store.getMeta('backfill_done')) {
    attempt++
    log(`first run: backfilling full history (attempt ${attempt})`)
    await guarded('backfill', () => backfill(store))
    if (!store.getMeta('backfill_done')) {
      const backoff = Math.min(attempt * 30, 300)
      log(`backfill incomplete, retrying in ${backoff}s`)
      await Bun.sleep(backoff * 1000)
    }
  }
  ready = true
  log('backfill complete: event engine is now live')
  scheduleDailyLog() // fresh install: write the log now, not one poll later
} else {
  await guarded('startup poll', () => pollOnce(store, onFact))
}

// Poll on a self-rescheduling timer that re-reads the interval each cycle, so a
// config_set of poll_interval_minutes takes effect without a daemon restart.
async function scheduleNextPoll(): Promise<void> {
  const delayMs = Math.max(config().poll_interval_minutes, 1) * 60_000
  setTimeout(() => {
    void guarded('poll', () => pollOnce(store, onFact)).finally(scheduleNextPoll)
  }, delayMs)
}
void scheduleNextPoll()

// Data-freshness watchdog: cause-AGNOSTIC. Detects the ABSENCE of successful
// polls rather than any particular failure, so it catches the auth-burn class
// AND every future cause of stale cloud data nobody has thought of yet
// (additive safeguards report events; only a staleness gate notices silence:
// the Jul 22 lesson, 11 hours hard-down behind 133 identical log lines).
// priority alert = pierces quiet hours, cooldown, and budget; the date-scoped
// key throttles it to one alarm per broken day. The uptime grace stops a
// daemon that was simply off (laptop shut, reboot) from alarming before its
// startup poll has had a chance to catch up.
const daemonStartedAt = Date.now()
const STALE_DATA_FLOOR_MS = 90 * 60_000
// The uptime grace covers "the daemon was simply off" (reboot, laptop shut):
// the startup poll needs a chance to catch up before staleness means
// anything. Known limit: an in-process watchdog cannot observe its own
// crash-loop (a process that dies every few minutes never accumulates
// grace); that failure mode needs an EXTERNAL monitor and is out of scope.
const WATCHDOG_UPTIME_GRACE_MS = 15 * 60_000

/** The sideload clock, daemon side: the pure logic lives in signing.ts
 *  (tested); this is the glue to the store and the engine. bypassCooldown:
 *  self-throttled by the day-scoped key and bounded by the nag window. */
function signingAlertsNow(now: number) {
  const signedUntil = store.getMeta('phone_app_signed_until')
  const resign = config().resign
  const state = readState(RESIGN_PATHS.stateFile)
  const awakeMs = now - awakeSince
  // Legacy nag: defers ONLY while the automation is healthy (signing.ts).
  const nag = signingNag(signedUntil, now, { enabled: resign.enabled, state, daemonAwakeMs: awakeMs })
  const alerts = resignAlerts(state, signedUntil, now, awakeMs, {
    enabled: resign.enabled,
    windowHours: resign.window_hours,
    alertedBetween: (fromIso, toIso) =>
      !!store.db
        .query(
          `SELECT 1 FROM events WHERE class = 'system.health'
             AND (dedupe_key LIKE 'system.health:resign-%' OR dedupe_key LIKE 'system.health:phone-sign-%')
             AND dedupe_key NOT LIKE 'system.health:resign-resolved%'
             AND created_at >= ? AND created_at <= ? LIMIT 1`,
        )
        .get(fromIso, toIso),
  })
  const pushes = loudSigningPush(nag ? [nag, ...alerts] : alerts, signedUntil, now)
  return { nag, alerts, pushes }
}

function phoneSigningWatchdog(now = Date.now()): void {
  const { nag, alerts, pushes } = signingAlertsNow(now)
  if (nag) engine.systemProblem(nag.problem, nag.key, { bypassCooldown: true, ...(nag.priority ? { priority: nag.priority } : {}) })
  for (const a of alerts) {
    engine.systemProblem(a.problem, a.key, { bypassCooldown: true, priority: a.priority })
  }
  // The loud subset ALSO goes out as notifications: phone legs every tick
  // until acked, the Mac once per id (signing-push.ts). Async, never throws.
  if (pushes.length) {
    void signingPush.tick(pushes).catch((err) => log(`signing push failed: ${err}`))
  }
}

/** The hello half of phone delivery: unacked loud pushes, phone legs only. */
function resendSigningPushToPhones(now = Date.now()): void {
  try {
    const { pushes } = signingAlertsNow(now)
    if (pushes.length) {
      void signingPush.tick(pushes, { phoneOnly: true }).catch((err) => log(`signing push (hello) failed: ${err}`))
    }
  } catch (err) {
    log(`signing push (hello) failed: ${err}`)
  }
}

setInterval(() => {
  {
    const t = Date.now()
    if (t - lastTickAt > 10 * 60_000) awakeSince = t
    lastTickAt = t
  }
  try {
    engine.tick()
  } catch (err) {
    log(`tick failed: ${err}`)
  }
  try {
    phoneSigningWatchdog()
  } catch (err) {
    log(`signing watchdog failed: ${err}`)
  }
  if (stravaConfigured()) {
    stravaWatch.fallbackTick().catch((err) => stravaGuard('strava fallback', err))
  }
  try {
    // Anchor on the last successful poll; an install that has NEVER polled
    // successfully (backfill done, then every poll failing on some non-auth
    // cause) anchors on backfill completion so it still alarms.
    const anchorIso = store.getMeta('last_poll_at') ?? store.getMeta('backfill_done')
    const anchor = anchorIso ? Date.parse(anchorIso) : Number.NaN
    // Derived from the LIVE config, floored at 90 min: a legitimately raised
    // poll interval must not read as an outage (a healthy 2h-interval daemon
    // has 2h-old last_poll_at by design).
    const staleMs = Math.max(STALE_DATA_FLOOR_MS, 3 * config().poll_interval_minutes * 60_000)
    if (
      Number.isFinite(anchor) &&
      Date.now() - daemonStartedAt > WATCHDOG_UPTIME_GRACE_MS &&
      Date.now() - anchor > staleMs
    ) {
      const staleMin = Math.round((Date.now() - anchor) / 60_000)
      engine.systemProblem(
        `no successful WHOOP poll in ${staleMin} minutes: cloud data (recovery, sleep, cycles) is STALE regardless of cause. Check daemon.log; if auth is broken, run: bun run setup (it validates the stored tokens and re-consents only if needed)`,
        `stale-data:${new Date().toISOString().slice(0, 10)}`,
        { priority: 'alert', bypassCooldown: true },
      )
    }
  } catch (err) {
    log(`freshness watchdog failed: ${err}`)
  }
  scheduleDelivery() // re-check quiet-hours holds
}, 5 * 60_000)

// Delivery heartbeat: picks up TTL-expired in-flight events (failed handler,
// suspended session) within a minute instead of waiting for the 5-min tick.
setInterval(scheduleDelivery, 60_000)

// Strava reconcile: the webhook is the primary signal (delivery caps at 3
// attempts with no replay), this sweep is the guarantee. 15 min keeps the
// whole leg under ~100 read calls/day on the shared clawdrunner app.
if (stravaConfigured()) {
  stravaWatch.reconcile().catch((err) => stravaGuard('strava reconcile', err))
}
setInterval(() => {
  if (!stravaConfigured()) return
  stravaWatch.reconcile().catch((err) => stravaGuard('strava reconcile', err))
}, 15 * 60_000)

log(`up: poll every ${config().poll_interval_minutes}min, webhook :${config().webhook.port}${config().webhook.path}, events push to every connected session`)

// ── Shutdown ──────────────────────────────────────────────────────

let shuttingDown = false
function shutdown(reason: string): void {
  if (shuttingDown) return
  shuttingDown = true
  log(`shutting down (${reason})`)
  try { webhookServer.stop(true) } catch {}
  try { if (tailnetTimer) clearInterval(tailnetTimer) } catch {}
  try { liveListener.stop() } catch {}
  try { scale.stop() } catch {}
  try { ipc.stop() } catch {}
  try { store.close() } catch {}
  try { if (existsSync(PID_PATH)) unlinkSync(PID_PATH) } catch {}
  process.exit(0)
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('unhandledRejection', (err) => log(`unhandled rejection: ${err}`))
process.on('uncaughtException', (err) => {
  log(`uncaught exception: ${err}`)
  shutdown('uncaught exception')
})

/** Parse the /gym-authored plan file for health__read's plan_today block.
 *  Adds is_today (local date match) so a stale file reads as "no plan yet"
 *  instead of yesterday's session. Never throws: a missing/garbled file is
 *  simply null (the plan bridge is optional). */
function readPlanToday(planPath: string): Record<string, unknown> | null {
  try {
    const raw = JSON.parse(readFileSync(planPath, 'utf8')) as Record<string, unknown>
    if (raw == null || typeof raw !== 'object') return null
    const today = new Date().toLocaleDateString('sv') // YYYY-MM-DD, local tz
    return { ...raw, is_today: raw.date === today }
  } catch {
    return null
  }
}

/** Days of scored data + whether WHOOP still flags calibration, so the coach
 *  can hedge with a number ("day 3 of ~30") instead of guessing from vibes. */
function calibrationStatus(s: Store): Record<string, unknown> {
  const first = s.db.query('SELECT MIN(created_at) AS at FROM recoveries').get() as {
    at: string | null
  } | null
  const days = first?.at ? Math.floor((Date.now() - Date.parse(first.at)) / 86_400_000) + 1 : 0
  const latest = s.latestRecovery()
  return {
    days_of_data: days,
    calibrating: Boolean(latest?.user_calibrating),
    baselines_solid_after_days: 30,
  }
}

/** Plan-derived enrichment for a workout intent: when the declared activity
 *  IS today's programmed session, carry the plan title as the label and
 *  detect a PR day (title or any rung mentions PR/1RM), so the intent and
 *  the eventual scored card are self-describing. */
function intentEnrichment(activity: string): { label?: string; pr?: boolean } {
  const plan = readPlanToday(resolvePlanPath(config()))
  if (!plan || plan.is_today !== true || plan.rest === true) return {}
  const title = typeof plan.title === 'string' ? plan.title : ''
  if (!title || activity.trim().toLowerCase() !== title.trim().toLowerCase()) return {}
  // PR detection: the TITLE only, never free-text notes. Scanning the whole
  // plan JSON matched negating note text ("not a PR day") and flipped pr on.
  const pr = /\b(1\s*rm|pr)\b/i.test(title)
  return { label: title, pr }
}

/** One line per day, newest first, regenerated from the archive. The bridge
 *  between the live health feed and the durable memory system: /gym and the
 *  journal tooling read this instead of querying SQLite. */
function writeDailyLog(s: Store): void {
  const days = 90
  const byDay = new Map<string, { rec?: string; sleep?: string; strain?: string; steps?: string }>()
  const localDate = (iso: string, shiftMs = 0) =>
    new Date(Date.parse(iso) + shiftMs).toLocaleDateString('sv')
  const row = (d: string) => {
    let r = byDay.get(d)
    if (!r) {
      r = {}
      byDay.set(d, r)
    }
    return r
  }
  for (const rec of s.recentRecoveries(days)) {
    if (rec.score_state !== 'SCORED' || rec.recovery_score == null) continue
    const score = Math.round(rec.recovery_score as number)
    const band = score >= 67 ? 'green' : score >= 34 ? 'amber' : 'red'
    const sleep = rec.sleep_id ? s.getSleepById(rec.sleep_id as string) : null
    const d = localDate(rec.created_at as string)
    row(d).rec =
      `recovery ${score}% ${band} · HRV ${Math.round(rec.hrv_rmssd_milli as number)} · RHR ${Math.round(rec.resting_heart_rate as number)}` +
      (rec.user_calibrating ? ' (calibrating)' : '')
    if (sleep?.in_bed_milli != null) {
      const h = Math.floor((sleep.in_bed_milli as number) / 3_600_000)
      const m = Math.round(((sleep.in_bed_milli as number) % 3_600_000) / 60_000)
      const perf = sleep.performance_pct != null ? ` (${Math.round(sleep.performance_pct as number)}% of need)` : ''
      row(d).sleep = `sleep ${h}h${String(m).padStart(2, '0')}m${perf}`
    }
  }
  for (const c of s.recentCycles(days)) {
    if (c.score_state !== 'SCORED' || c.strain == null) continue
    // Cycles start at the previous evening's sleep onset; +12h lands the
    // label on the day the cycle actually covers.
    const d = localDate(c.start as string, 12 * 3_600_000)
    row(d).strain = `strain ${(c.strain as number).toFixed(1)}`
  }
  for (const st of s.stepsByDay(days) as Array<{ day: string; total: number }>) {
    row(st.day).steps = `steps ${st.total}`
  }
  const dates = [...byDay.keys()].sort().reverse()
  const lines = dates.map((d) => {
    const r = byDay.get(d)
    if (!r) return d
    return [d, r.rec, r.sleep, r.strain, r.steps].filter(Boolean).join(' | ')
  })
  const header =
    '# health daily log (daemon-maintained, regenerated on every scored fact)\n' +
    '# one line per day, newest first, last 90 days. Source of truth: health.db.\n\n'
  writeFileSync(join(RUNTIME_DIR, 'daily-log.md'), header + lines.join('\n') + '\n')
}
