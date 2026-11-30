// Live HR ingest: a WebSocket listener BLE relayers stream into. Relayers are
// dumb pipes; every frame carries the raw 0x2A37 bytes and interpretation
// happens here (hrparse) so the parser exists exactly once. The mac relayer
// connects over loopback; the phone relayer reaches the same port through a
// tailnet-only `tailscale serve` proxy (TLS terminates in tailscaled).
//
// Protocol (JSON per message):
//   relayer -> daemon:
//     {type:'hello', source:'mac'|'phone', device?, transport?, caps?:[...]}
//         -> {type:'ok', band?} | {type:'standdown', band?} | {type:'disarm', until, band?}
//            band = the pinned band name (config live.band), omitted when unpinned
//     {type:'hr', ts:<ISO|epoch-ms>, raw:<base64>}      (buffered frames replay with original ts)
//     {type:'status', connected:bool, device?, rssi?, transport?}
//         connected:true + device = Heart Rate notify is SUBSCRIBED (streaming),
//         not the raw link connect; connected:false carries no device. Older
//         builds send connected:true at the link connect: harmless, frames
//         and the pin guard below still tell the truth.
//     {type:'transport', transport:'wifi'|'cellular'}   (network path changed)
//     {type:'battery', level:0..1, charging:bool}       (phone power state changed)
//     {type:'steps', samples:[{uuid,start,end,count}], batch?}  -> {type:'steps_ack', received, added, batch?}
//     {type:'intent', activity}                         -> {type:'intent_ack', activity, surfaced}
//     {type:'body_mass', samples:[{uuid,ts,kind:'mass'|'fat',value,source?}], deleted?:[uuid], batch?}
//                                                       -> {type:'body_mass_ack', received, added, deleted, batch?}
//     batch (optional int): echoed on the ack so the phone matches acks to batches
//     {type:'notify_ack', id, shown:bool, reason?}      (the phone got a notify; shown=false when
//                                                         it was not shown; reason 'add_failed' =
//                                                         transient (resent), else 'no_permission'
//                                                         or 'empty'; older builds send no reason)
//   daemon -> relayer (arbitration; the band normally serves ONE receiver, but
//   accepts a second central when two connects land inside its post-drop
//   advertising window; the daemon exploits that deliberately, see dual-up):
//     {type:'standdown'}          drop BLE, keep the socket, wait for resume
//     {type:'resume'}             start scanning again
//     {type:'pause', seconds:N}   drop BLE for N seconds so the mac can try a
//                                 blind reacquire; a standdown or resume follows
//     {type:'release'}            drop the band NOW but keep hunting it (caps
//                                 gated; the dual-up race: both receivers'
//                                 anchors fire into the advertising window)
//     {type:'disarm', until:ms}   YIELD: drop the band, cancel the pending
//                                 connect, stop hunting entirely, so an
//                                 external receiver (Strava) can take the
//                                 broadcast. Unlike release/standdown, NOTHING
//                                 stays armed. 'disarm' hello cap marks builds
//                                 that obey; old builds ignore it silently.
//     {type:'rearm'}              yield over: resume normal hunting. Relayers
//                                 also treat a hello reply of 'ok' as ensure-
//                                 armed, so a leg that missed the one-shot
//                                 rearm (socket down at reclaim) self-heals on
//                                 its next reconnect.
//     {type:'band', name:string|null}
//                                 the band pin: sent to every leg when config
//                                 live.band changes, and to one leg whose status
//                                 reports a band that is not the pin. A pinned
//                                 relayer adopts only a band whose trimmed name
//                                 equals the pin (case-insensitive), drops a
//                                 held/pending one that does not, and rescans;
//                                 null = back to the "name contains WHOOP" pick.
//                                 Old builds ignore it (unknown type).
//     {type:'plan_updated'}       the workout plan file changed; refetch GET /plan
//     {type:'meals_updated', date} the food log changed (an estimate landed, a
//                                 chat log, a void); refetch GET /meals?date=
//     {type:'notify', id, title, body, level:'loud'|'critical'}
//                                 PHONE legs only (pushPhones): post a local
//                                 notification with identifier = id (a resend
//                                 replaces), then notify_ack it, duplicates too
//   HTTP (same token): POST /meal, POST /meal/fix, GET /meals, GET /meal-photo
//   are the food log's routes, and GET /body the Body tab's one payload
//   (src/bodyview.ts), all served by FoodService (src/food.ts).
//   POST /money-notif {app, title?, body, ts?, client_id?, via?} forwards a
//   bank / wallet notification, served by MoneyService (src/money.ts).
//   POST /scale-adv {frame_hex, rssi?, ts?} carries one raw MiBeacon frame
//   from relayer/scale-listen.swift, served by ScaleService (src/scale.ts).
//   POST /lift-video (raw clip body + X-Lift-Meta) and POST /lift-video/probe
//   are the lift-clip upload, served by LiftVideoService (src/liftvideo.ts).
//   They are also the ONLY routes (with /healthz) of the optional tailnet
//   listener: plain HTTP bound to the Mac's 100.64.0.0/10 address only
//   (WireGuard already encrypts the tailnet), so a background URLSession
//   upload need not traverse the tailscale serve TLS proxy.
//
// DUAL-UP (deterministic-through-retries dual connection): at home, at rest,
// phone on wifi + power-eligible, the daemon periodically forces the band
// free (release to whichever leg holds it) so BOTH pre-armed pending connects
// race into the advertising window. When both win, the band streams to both:
// mac is the single WRITER into LiveState, the phone is a hot standby whose
// frames are shadowed (they keep freshness, never feed the math), and a
// stale mac promotes the phone with zero gap. A lost leg is re-dualed at the
// next eligible window. Legacy pause-probes remain for clients without caps.
//
// BAND PIN GUARD (works with old relayers too): with live.band set, a leg
// whose status names any other band is told the pin and its hr frames are
// dropped (counted in foreign_frames, never fed to LiveState, never stamped
// as freshness) until it reports the pinned band or disconnects. Born of a
// gym where the phone bound a stranger's WHOOP while his own had silently
// stopped broadcasting.
//
// NO-BAND ALERT: not yielded, no frame from any leg for NO_BAND_ALERT_MS,
// and a relayer is alive (connected now, or the phone seen within 2 h) ->
// one onNoBand per outage. The band's broadcast can die while the WHOOP app
// still shows it on; only a band reboot brings it back, and nothing else
// would ever say so. The last-frame instant persists (onFrameSeen) so a
// daemon restart neither forgets the outage nor re-alerts it.

import { readFileSync, statSync, watch, type FSWatcher } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { LiveState, RejectReason } from './livestate.js'
import { parseBase64Frame } from './hrparse.js'
import { LIFT_VIDEO_MAX_BYTES, isTailnetIPv4 } from './liftvideo.js'
import { resolveBandPin } from './config.js'

/** Body cap for every route but the lift-video upload: Bun's own default,
 *  which the raised maxRequestBodySize (for clips) would otherwise lift. */
const NON_CLIP_MAX_BODY = 128 * 1024 * 1024

const LIFT_PATHS = new Set(['/lift-video', '/lift-video/probe'])

/** Idle timeout (s) for a lift-clip request. Bun's 10 s default would kill an
 *  upload on any 10 s gap in incoming bytes (gym cell signal, a DERP relay),
 *  and the phone would restart from byte 0. */
export const LIFT_IDLE_TIMEOUT_S = 120

type BunServer = ReturnType<typeof Bun.serve>

function log(msg: string): void {
  process.stderr.write(`healthd live: ${msg}\n`)
}

/** The phone's self-reported signature expiry: an ISO timestamp, sanity
 *  bounded (a free-team profile lives 7 days; anything more than 30 days in
 *  the past or 400 days ahead is garbage, not a date). Normalised to ISO so
 *  status consumers never see the client's own formatting. */
export function parseSignedUntil(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 40) return null
  const t = Date.parse(v)
  if (!Number.isFinite(t)) return null
  const now = Date.now()
  if (t < now - 30 * 86_400_000 || t > now + 400 * 86_400_000) return null
  return new Date(t).toISOString()
}

/** A relayer that said hello as anything but the Mac relay. */
function isPhoneSource(source: string): boolean {
  return source !== 'mac' && source !== 'unknown'
}

function parseTransport(v: unknown): 'wifi' | 'cellular' | 'unknown' {
  return v === 'wifi' || v === 'cellular' ? v : 'unknown'
}

/** Echo a relayer's batch id on an ack, only when it is a sane integer. */
export function batchEcho(v: unknown): { batch?: number } {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 2 ** 31 ? { batch: v } : {}
}

export interface StepsSample {
  uuid: string
  start: string
  end: string
  count: number
}

export interface LiveListenerOpts {
  /** Phone-side workout intent; returns whether the event surfaced. */
  onIntent?: (activity: string) => boolean
  /** Food log HTTP routes (POST /meal, GET /meals, GET /body, ...). Null = not a food route. */
  foodHttp?: (req: Request, url: URL) => Promise<Response | null>
  /** Money notification route (POST /money-notif). Null = not handled. */
  moneyHttp?: (req: Request, url: URL) => Promise<Response | null>
  /** S400 scale advertisements (POST /scale-adv). Null = not handled. */
  scaleHttp?: (req: Request, url: URL) => Promise<Response | null>
  /** Lift-clip upload + transport probe (POST /lift-video[/probe]). Served
   *  on the live listener AND the tailnet listener. Null = not handled. */
  liftVideoHttp?: (req: Request, url: URL) => Promise<Response | null>
  /** Tests shorten the lift-clip idle timeout; production uses LIFT_IDLE_TIMEOUT_S. */
  liftIdleTimeoutS?: number
  /** HealthKit weigh-ins (body mass / body fat). Null = malformed batch. */
  onBodyMass?: (samples: unknown, deleted: unknown) => { received: number; added: number; deleted: number } | null
  /** Validated HealthKit steps: new/updated samples + UUIDs deleted upstream. */
  onSteps?: (samples: StepsSample[], deletedUuids: string[]) => { added: number; deleted: number }
  /** Path of the workout-plan JSON served at GET /plan (empty = disabled). */
  getPlanPath?: () => string
  /** Directory of route files (GPX) served at GET /route?file= (empty =
   *  disabled). The plan's ride.route.file names one of them; the phone
   *  draws the line as a preview. */
  getRoutesDir?: () => string
  /** Persist "a phone relayer was alive at <iso>" (cert-expiry watchdog). */
  onPhoneSeen?: (atIso: string) => void
  /** The phone's self-reported build: version + sideload signature expiry
   *  (ISO, or null when the build carries no profile). Fires on every phone
   *  hello so the daemon can count down the real date. */
  onPhoneApp?: (info: { version: string | null; signedUntil: string | null }) => void
  /** Yield state changed: untilIso to persist, null on reclaim. The reclaim
   *  reason rides along so the daemon can surface auto-reclaims. */
  onYieldChange?: (untilIso: string | null, reason?: YieldReclaimReason, sinceIso?: string) => void
  /** A leg kept streaming while yielded (missed/ignored its disarm). */
  onYieldBreach?: (source: string) => void
  /** An INDEFINITE yield has been active for another reminder interval:
   *  surface a nag (never an auto-reclaim; that is the whole point). */
  onYieldReminder?: (sinceIso: string) => void
  /** The phone acked a notify push (shown=false: not shown; reason says why,
   *  null from builds that predate it). */
  onNotifyAck?: (id: string, shown: boolean, reason: string | null) => void
  /** The pinned band name (config live.band), null = unpinned. Read at every
   *  hello and every arb tick; a change is pushed to every leg. */
  getBandPin?: () => string | null
  /** Persist "the last hr frame from any leg arrived at <iso>" (throttled):
   *  the no-band alert's clock must survive daemon restarts. */
  onFrameSeen?: (atIso: string) => void
  /** Boot seed for that clock (the persisted value), ISO or null. */
  lastFrameAt?: string | null
  /** Boot seed for "the phone was last seen at" (no-band liveness gate). */
  phoneLastSeenAt?: string | null
  /** No frame from any leg for NO_BAND_ALERT_MS while a relayer is alive:
   *  once per outage. lastFrameIso null = no frame on record since boot. */
  onNoBand?: (lastFrameIso: string | null, hours: number) => void
  timing?: Partial<ArbTiming>
}

export type YieldReclaimReason = 'manual' | 'expired'

/** Indefinite-yield sentinel: far enough that expiry never fires, near
 *  enough that Date/ISO round-trips stay exact. */
export const YIELD_FOREVER_MS = Date.UTC(9999, 0, 1)

/** The one yield-minutes parser, shared by the RPC and the phone request so
 *  their contracts cannot drift. 0 (and any non-positive value) = INDEFINITE.
 *  NOTE: never `|| dflt` a number here: 0 is falsy and is the most important
 *  value in the domain (the xhigh review caught exactly that bug). */
export function parseYieldMinutes(v: unknown, dflt: number): number {
  if (v == null) return dflt
  const n = Math.round(Number(v))
  if (!Number.isFinite(n)) return dflt
  return n <= 0 ? 0 : Math.min(Math.max(n, 5), 720)
}

/** Arbitration timing; overridable so tests run in milliseconds. */
export interface ArbTiming {
  macFreshMs: number // mac feed counts as live this long after its last frame
  arbTickMs: number // arbitration cadence
  probeIntervalMs: number // min gap between pause probes
  pauseMs: number // probe window: how long the phone stays quiet
  planDebounceMs: number // collapse editor write bursts into one plan_updated
  phoneSeenThrottleMs: number // meta-write throttle while frames stream
  dualUpWindowMs: number // how long after a release we wait for both legs
  dualUpCooldownMs: number // min gap between dual-up attempts
  dualUpExhaustedMs: number // rest period after maxAttempts strikeout
  dualUpMaxAttempts: number // attempts per epoch before backing off long
  dualUpPeerRecentMs: number // the other leg must have seen band frames this recently before we release a holder
  yieldRepushMs: number // min gap between disarm re-pushes to a leg still streaming while yielded
  yieldReminderMs: number // nag cadence while an INDEFINITE yield stays active
  noBandAlertMs: number // silence from every leg this long = band broadcast presumed dead
  noBandPhoneRecentMs: number // "system alive" = a relayer connected now, or the phone seen this recently
  frameSeenThrottleMs: number // meta-write throttle for the persisted last-frame instant
  noBandGraceMs: number // after boot or a Mac wake, no no-band alert until the relays had this long to rescan
}

/** Four hours of silence from every leg while a relayer is alive: long enough
 *  that a shower, a nap away from the Mac, or a short errand never trips it,
 *  short enough to catch a dead broadcast before the next workout. */
export const NO_BAND_ALERT_MS = 4 * 3_600_000

const DEFAULT_TIMING: ArbTiming = {
  macFreshMs: 15_000,
  arbTickMs: 5_000,
  probeIntervalMs: 600_000,
  pauseMs: 25_000,
  planDebounceMs: 750,
  phoneSeenThrottleMs: 60_000,
  dualUpWindowMs: 15_000,
  dualUpCooldownMs: 180_000,
  dualUpExhaustedMs: 1_800_000,
  dualUpMaxAttempts: 4,
  dualUpPeerRecentMs: 600_000,
  yieldRepushMs: 30_000,
  yieldReminderMs: 24 * 3_600_000,
  noBandAlertMs: NO_BAND_ALERT_MS,
  noBandPhoneRecentMs: 2 * 3_600_000,
  frameSeenThrottleMs: 60_000,
  noBandGraceMs: 10 * 60_000,
}

/** The one band-match rule under a pin: trimmed names equal, case-insensitive.
 *  No pin = everything matches here (the relayers keep their substring pick;
 *  the daemon only guards when pinned). */
export function bandMatchesPin(name: string, pin: string | null): boolean {
  if (!pin) return true
  return name.trim().toLowerCase() === pin.trim().toLowerCase()
}

/** Normalise a pin from config: trimmed non-empty string, else null. */

/** The no-band system.health text (daemon wiring; exported for tests). */
export function noBandAlertText(lastFrameIso: string | null, hours: number): string {
  let last = 'none on record since the daemon started'
  if (lastFrameIso) {
    const d = new Date(lastFrameIso)
    const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
    const day = d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })
    last = `${hhmm}, ${day}`
  }
  return `Live HR: no WHOOP heart rate on either relay for ${hours} h (last frame ${last}). If the band is on your wrist and your phone is with you, reboot the band from the WHOOP app (Device settings): its broadcast can stop while the toggle still shows on.`
}

type RelayerMode = 'active' | 'standdown' | 'paused' | 'disarmed'
type Transport = 'wifi' | 'cellular' | 'unknown'

interface RelayerData {
  source: string
  device: string | null
  mode: RelayerMode
  transport: Transport
  caps: string[]
  battery: { level: number; charging: boolean } | null
  /// Self-reported by the phone build: its version and the date its
  /// free-team signature dies (read off embedded.mobileprovision).
  app: { version: string | null; signed_until: string | null }
  /// Band this leg holds, per its own status (null = none or not reported).
  /// Per socket on purpose: one global name went stale across legs and lied.
  band: string | null
  /// The leg holds A band (a status connected:true, or frames arriving),
  /// named or not; cleared by status connected:false or socket close.
  held: boolean
  /// Its band is not the pin: frames dropped until it says otherwise.
  foreign: boolean
}

interface RelayerWs {
  data: RelayerData
  send: (s: string) => void
}

export interface LiveFeedStatus {
  relayer_connected: boolean
  relayer_source: string | null
  relayers: Array<{
    source: string
    device: string | null
    mode: RelayerMode
    transport: Transport
    battery: { level: number; charging: boolean } | null
    band_seen_ago_s: number | null
    band: string | null
    band_foreign: boolean
    app_version: string | null
    signed_until: string | null
  }>
  active_source: string | null
  dual: boolean
  band_connected: boolean
  band_device: string | null
  band_pin: string | null
  foreign_frames: number
  no_band_alerted: boolean
  last_frame_at: string | null
  frames: number
  parse_errors: number
  rejected_samples: number
  yield: {
    active: boolean
    indefinite: boolean
    since: string | null
    until: string | null
    breach_source: string | null
  }
}

export class LiveListener {
  private server: ReturnType<typeof Bun.serve> | null = null
  private tailnetServer: ReturnType<typeof Bun.serve> | null = null
  private tailnetAddr: string | null = null
  private relayers = new Set<RelayerWs>()
  // The leg that most recently reported connected: band_device falls back to
  // it when the writer holds nothing named.
  private lastHolder: RelayerWs | null = null
  private bandPin: string | null = null
  private foreignFrames = 0
  private lastFrameAt = 0
  // No-band alert clock: the last frame from ANY leg, ever (seeded from
  // persistence, unlike lastFrameAt which status reports for this process).
  private lastFrameEver = 0
  private lastFramePersisted = 0
  private lastFramePersistWrite = 0
  private bootAt = Date.now()
  private lastReclaimAt = 0
  private lastArbTickAt = 0
  private lastWakeAt = 0
  private phoneSeenAt = 0
  private noBandAlerted = false
  private frames = 0
  private parseErrors = 0
  private lastParseErrorLog = 0
  private lastRejectLog = 0
  private timing: ArbTiming
  // Frame ARRIVAL times per source (wall clock, not frame ts: a buffer flush
  // replays old timestamps but proves the feed is alive right now).
  private frameArrival = new Map<string, number>()
  // Long-memory sibling of frameArrival: when did each source LAST deliver a
  // band frame, surviving disconnects and status:false (which wipe
  // frameArrival for zero-gap failover). This is the only signal that can
  // answer "is the band plausibly near that leg" for the dual-up gate: gym
  // wifi passes dualEligible, but a mac that has not seen the band in half
  // an hour must never cost the sole holder its connection.
  private bandSeen = new Map<string, number>()
  private arbTimer: ReturnType<typeof setInterval> | null = null
  private probing: RelayerWs | null = null
  private probeStartedAt = 0
  private lastProbeAt = 0
  // Dual-up orchestration: one release-and-race cycle at a time.
  private dualWindowUntil = 0
  private dualAttempts = 0
  private lastDualAttemptAt = 0
  private dualExhaustedUntil = 0
  private wasDual = false
  // Battery-low episode tracker (per source, survives ws reconnects). The old
  // behavior released the low-battery standby every eligible arb tick; the
  // phone's ALWAYS-ARMED pending connect re-grabbed the band within ~a minute
  // and the cycle churned 111 release/reconnect holes in 2h (Jul 12). A
  // release cannot shed the phone (standdown keeps the anchor armed by
  // design: it is the walk-out lifeline), so the daemon tolerates the spare
  // hold and logs ONCE per episode. Actually keeping the phone off the band
  // needs an app-side anchor-disarm message: queued for the next app build.
  private batteryStandDown = new Map<string, number>()
  // Yield: the band is deliberately surrendered to an external receiver
  // (Strava). While yieldUntil is in the future, every leg is disarmed and
  // ALL arbitration is suspended. Reclaim is deterministic only: expiry timer
  // or an explicit call (sighting-based auto-reclaim was designed and cut:
  // name-matched sightings can't tell his band from a stranger's WHOOP, and a
  // 3-min mid-ride BLE dropout is indistinguishable from "ride over").
  private yieldUntil = 0
  private yieldSince = 0
  // Per-source disarm re-push throttle for legs still streaming while yielded
  // (a leg whose socket was down at yield time never saw the disarm).
  private yieldRepush = new Map<string, number>()
  private yieldBreachSource: string | null = null
  private lastYieldReminder = 0
  private planWatcher: FSWatcher | null = null
  private planDebounce: ReturnType<typeof setTimeout> | null = null
  private lastPhoneSeenWrite = 0

  constructor(
    private state: LiveState,
    private getToken: () => string,
    private opts: LiveListenerOpts = {},
  ) {
    this.timing = { ...DEFAULT_TIMING, ...opts.timing }
    // Initial pin read is silent: no relayer is connected yet, and each gets
    // the pin on its hello reply.
    this.bandPin = this.readPin()
    const seed = (iso: string | null | undefined): number => {
      const t = iso ? Date.parse(iso) : Number.NaN
      return Number.isFinite(t) && t <= Date.now() ? t : 0
    }
    this.lastFrameEver = seed(opts.lastFrameAt)
    this.lastFramePersisted = this.lastFrameEver
    this.phoneSeenAt = seed(opts.phoneLastSeenAt)
  }

  start(port: number, bind: string): void {
    const self = this
    this.server = Bun.serve<RelayerData, never>({
      port,
      hostname: bind,
      // Raised for lift clips (Bun's default is 128 MiB); every other route
      // keeps the old ceiling through the Content-Length gate below.
      maxRequestBodySize: LIFT_VIDEO_MAX_BYTES,
      fetch(req, server) {
        const url = new URL(req.url)
        // A token-gated route that reads a JSON body: the body is held to the
        // non-clip cap even when chunked (the server-wide limit is the clip
        // cap), so every such route goes through here, never around it.
        const jsonRoute = (
          r0: Request,
          u: URL,
          handler: (r: Request, u: URL) => Promise<Response | null>,
          label: string,
        ): Response | Promise<Response> => {
          if (!self.authorized(r0, u)) return new Response('unauthorized', { status: 401 })
          return boundedBody(r0)
            .then((r) => (r instanceof Response ? r : handler(r, u)))
            .then((res) => res ?? new Response('not found', { status: 404 }))
            .catch((err) => {
              log(`${label} route failed: ${err}`)
              return new Response('internal error', { status: 500 })
            })
        }
        if (req.method === 'GET' && url.pathname === '/healthz') {
          return new Response('ok', { status: 200 })
        }
        if (LIFT_PATHS.has(url.pathname)) return self.liftRoute(req, url, server)
        if (Number(req.headers.get('content-length') ?? 0) > NON_CLIP_MAX_BODY) {
          return new Response('payload too large', { status: 413 })
        }
        if (req.method === 'GET' && url.pathname === '/plan') {
          if (!self.authorized(req, url)) return new Response('unauthorized', { status: 401 })
          return self.servePlan()
        }
        if (req.method === 'GET' && url.pathname === '/route') {
          if (!self.authorized(req, url)) return new Response('unauthorized', { status: 401 })
          return self.serveRoute(url.searchParams.get('file') ?? '')
        }
        if (self.opts.moneyHttp && url.pathname === '/money-notif') {
          return jsonRoute(req, url, self.opts.moneyHttp, 'money')
        }
        if (self.opts.scaleHttp && url.pathname === '/scale-adv') {
          return jsonRoute(req, url, self.opts.scaleHttp, 'scale')
        }
        if (self.opts.foodHttp && (url.pathname.startsWith('/meal') || url.pathname === '/body')) {
          return jsonRoute(req, url, self.opts.foodHttp, 'food')
        }
        if (url.pathname !== '/stream') return new Response('not found', { status: 404 })
        if (!self.authorized(req, url)) {
          log('rejected stream connection (bad token)')
          return new Response('unauthorized', { status: 401 })
        }
        if (
          server.upgrade(req, {
            data: {
              source: 'unknown',
              device: null,
              mode: 'active',
              transport: 'unknown',
              caps: [],
              battery: null,
              app: { version: null, signed_until: null },
              band: null,
              held: false,
              foreign: false,
            },
          })
        ) {
          return undefined as unknown as Response
        }
        return new Response('expected a websocket', { status: 426 })
      },
      websocket: {
        open(ws) {
          self.relayers.add(ws)
          log(`relayer connected (${self.relayers.size} total)`)
        },
        message(ws, msg) {
          // One bad frame (SQLite hiccup inside the emit path, state bug) must
          // degrade to a dropped frame, never escape into Bun's ws handler and
          // bounce the whole daemon mid-workout.
          try {
            self.onMessage(ws, typeof msg === 'string' ? msg : msg.toString())
          } catch (err) {
            self.countParseError(`frame handling threw: ${err}`)
          }
        },
        close(ws) {
          self.relayers.delete(ws)
          if (self.probing === ws) {
            self.probing = null // a probe target that vanished ends the probe
          }
          // Its feed is gone: drop its freshness so status() can't keep naming
          // a departed relayer as the active source. If a same-source relayer
          // is still streaming, its next frame re-stamps the arrival time.
          if (![...self.relayers].some((r) => r.data.source === ws.data.source)) {
            const wasFresh = self.sourceFresh(ws.data.source)
            self.frameArrival.delete(ws.data.source)
            // Same walk-out grace as the status:false path: a vanished live
            // feed must not trigger a release at the surviving holder.
            if (wasFresh) self.lastDualAttemptAt = Date.now()
            // Real socket teardown (an app restart, not a band drop: those
            // keep the ws) is a clean battery-episode boundary; without this,
            // a stale entry could mute the one log line of a NEW episode.
            self.batteryStandDown.delete(ws.data.source)
          }
          // The departing relayer's band hold goes with it (band state is per
          // socket, so the survivors' holds stand untouched).
          if (ws.data.held) log(`band disconnected via ${ws.data.source} at ${new Date().toISOString()} (socket closed)`)
          if (self.lastHolder === ws) self.lastHolder = null
          if (ws.data.source !== 'mac' && ws.data.source !== 'unknown') self.phoneSeen(true)
          log(`relayer disconnected (${ws.data.source}, ${self.relayers.size} left)`)
        },
      },
    })
    this.arbTimer = setInterval(() => {
      try {
        this.arbitrate()
      } catch (err) {
        log(`arbitration failed: ${err}`)
      }
    }, this.timing.arbTickMs)
    this.startPlanWatch()
    log(`listening on ${bind}:${port}/stream`)
  }

  /** The lift-clip routes, identical on both listeners. */
  private liftRoute(req: Request, url: URL, server: BunServer): Response | Promise<Response> {
    if (!this.opts.liftVideoHttp) return new Response('not found', { status: 404 })
    if (!this.authorized(req, url)) return new Response('unauthorized', { status: 401 })
    // A long clip over a patchy link: allow real gaps between bytes.
    server.timeout(req, this.opts.liftIdleTimeoutS ?? LIFT_IDLE_TIMEOUT_S)
    return this.opts
      .liftVideoHttp(req, url)
      .then((res) => res ?? new Response('not found', { status: 404 }))
      .catch((err) => {
        log(`lift video route failed: ${err}`)
        return new Response('internal error', { status: 500 })
      })
  }

  /**
   * The tailnet-only listener: plain HTTP on the Mac's tailnet IPv4, serving
   * /healthz and the lift-clip routes and NOTHING else (no /stream, no food,
   * no money). Refuses any address outside 100.64.0.0/10: never 0.0.0.0,
   * never a LAN address. Throws on a bad address or a failed bind.
   */
  startTailnet(port: number, ip: string): void {
    if (!isTailnetIPv4(ip)) throw new Error(`refusing to bind ${ip}: not a tailnet (100.64.0.0/10) address`)
    this.serveTailnet(port, ip)
  }

  /** The bind itself (split out so tests can exercise the routing on loopback). */
  private serveTailnet(port: number, hostname: string): void {
    if (this.tailnetServer) return
    const self = this
    this.tailnetServer = Bun.serve({
      port,
      hostname,
      maxRequestBodySize: LIFT_VIDEO_MAX_BYTES,
      fetch(req, server) {
        const url = new URL(req.url)
        if (req.method === 'GET' && url.pathname === '/healthz') return new Response('ok', { status: 200 })
        if (LIFT_PATHS.has(url.pathname)) return self.liftRoute(req, url, server)
        return new Response('not found', { status: 404 })
      },
    })
    this.tailnetAddr = `${hostname}:${this.tailnetServer.port}`
    log(`tailnet listener on ${this.tailnetAddr} (lift-video only)`)
  }

  /** "100.x.y.z:8791" while the tailnet listener runs, else null. */
  tailnetAddress(): string | null {
    return this.tailnetAddr
  }

  /** Close the tailnet listener (a changed tailnet IP rebinds through this). */
  stopTailnet(): void {
    this.tailnetServer?.stop(true)
    this.tailnetServer = null
    this.tailnetAddr = null
  }

  private authorized(req: Request, url: URL): boolean {
    const token =
      url.searchParams.get('token') ??
      req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ??
      ''
    const expected = this.getToken()
    return !!expected && token === expected
  }

  // ── Arbitration (mac-priority; dual-up keeps both legs when possible) ──

  private sourceFresh(source: string, now = Date.now()): boolean {
    const at = this.frameArrival.get(source)
    return at != null && now - at <= this.timing.macFreshMs
  }

  /** The one source allowed to WRITE into LiveState. Mac while its feed is
   *  live (home priority, phone shadows as hot standby); otherwise the
   *  freshest phone. Stale mac -> the phone's very next frame promotes it,
   *  which is the zero-gap failover dual-up exists for. */
  private primarySource(now = Date.now()): string | null {
    if (this.sourceFresh('mac', now)) return 'mac'
    let best: string | null = null
    let bestAt = 0
    for (const [source, at] of this.frameArrival) {
      if (source === 'mac') continue
      if (now - at <= this.timing.macFreshMs && at > bestAt) {
        best = source
        bestAt = at
      }
    }
    return best
  }

  /** Dual = mac and at least one phone feed fresh simultaneously. */
  private isDual(now = Date.now()): boolean {
    if (!this.sourceFresh('mac', now)) return false
    for (const [source, at] of this.frameArrival) {
      if (source !== 'mac' && now - at <= this.timing.macFreshMs) return true
    }
    return false
  }

  /** Power/transport gate for holding a standby connection: on wifi (home)
   *  and charging or comfortably charged. Battery report doubles as the
   *  capability signal: a client that reports power also handles 'release'. */
  private dualEligible(ws: RelayerWs): boolean {
    if (ws.data.transport !== 'wifi') return false
    if (!ws.data.caps.includes('release')) return false
    const b = ws.data.battery
    if (!b) return false
    return b.charging || b.level >= 0.4
  }

  /** Push to every connected relayer (relayers ignore types they do not know). */
  broadcast(obj: Record<string, unknown>): number {
    let n = 0
    for (const ws of this.relayers) {
      this.push(ws, obj)
      n++
    }
    return n
  }

  /** Push to connected PHONE legs only (never the Mac relay, which need not
   *  tolerate unknown types); returns how many got it. A leg is a phone once
   *  its hello named a non-mac source, the same test the hello path uses. */
  pushPhones(obj: Record<string, unknown>): number {
    let n = 0
    for (const ws of this.relayers) {
      if (!isPhoneSource(ws.data.source)) continue
      this.push(ws, obj)
      n++
    }
    return n
  }

  private push(ws: RelayerWs, obj: Record<string, unknown>): void {
    try {
      ws.send(JSON.stringify(obj))
    } catch (err) {
      log(`push to ${ws.data.source} failed: ${err}`)
    }
  }

  /**
   * The state machine, run every arbTickMs:
   * - mac feed live -> idle/paused phones stand down; a phone that is ALSO
   *   fresh is the dual-hold standby and is left connected (its frames are
   *   shadowed by the single-writer ingest gate).
   * - mac feed dead -> paused phones resume when their window expires,
   *   standing-down phones resume immediately (their parked anchor usually
   *   already fired; the resume is the mode-level confirmation).
   * - DUAL-UP: at rest, phone on wifi + power-eligible, both legs present but
   *   only one holding -> release the holder so both pre-armed pending
   *   connects race into the band's post-drop advertising window. Retry with
   *   cooldowns until dual sticks; long backoff after a strikeout epoch.
   * - Legacy pause-probe: for wifi phones WITHOUT dual caps, the old blind
   *   mac-reacquire probe still runs. Never anything during a live session.
   */
  private arbitrate(now = Date.now()): void {
    // Pin and last-frame bookkeeping run even while yielded: storing a pin
    // never re-arms a disarmed leg, and the persisted clock must stay exact.
    this.refreshPin()
    this.flushLastFrame(now)
    // A gap between ticks far past the cadence = the Mac slept (or the event
    // loop stalled): the relays need a moment to rescan before silence means
    // anything, so the no-band alert gets the same grace as a fresh boot.
    if (this.lastArbTickAt > 0 && now - this.lastArbTickAt > 4 * this.timing.arbTickMs) this.lastWakeAt = now
    this.lastArbTickAt = now
    // Yield short-circuits EVERYTHING: no standdown/resume, no dual-up, no
    // probes. The only arbitration while yielded is the expiry check, which
    // an INDEFINITE yield never reaches: nothing but an explicit reclaim can
    // re-arm a leg then (the "no force on earth" guarantee), so the daemon
    // nags on a timer instead of ever acting on one.
    if (this.yieldUntil > 0) {
      if (now >= this.yieldUntil) {
        this.reclaim('expired', now)
      } else {
        if (
          this.yieldUntil === YIELD_FOREVER_MS &&
          now - Math.max(this.yieldSince, this.lastYieldReminder) >= this.timing.yieldReminderMs
        ) {
          this.lastYieldReminder = now
          try {
            this.opts.onYieldReminder?.(new Date(this.yieldSince).toISOString())
          } catch (err) {
            log(`yield reminder failed: ${err}`)
          }
        }
        return
      }
    }

    // AFTER the yield block: an expiring yield runs reclaim() first (which
    // restarts the silence clock), and an active one returned above, so a
    // long Strava yield never ends in a false "reboot your band".
    this.noBandTick(now)

    const macFresh = this.sourceFresh('mac', now)
    for (const ws of this.relayers) {
      if (ws.data.source === 'mac' || ws.data.source === 'unknown') continue
      if (macFresh) {
        const idle = ws.data.mode === 'active' && !this.sourceFresh(ws.data.source, now)
        if (ws.data.mode === 'paused' || idle) {
          if (this.probing === ws) this.probing = null
          ws.data.mode = 'standdown'
          this.push(ws, { type: 'standdown' })
          log(`${ws.data.source} standing down (mac feed live)`)
        }
      } else if (ws.data.mode === 'paused') {
        if (now - this.probeStartedAt >= this.timing.pauseMs) {
          if (this.probing === ws) this.probing = null
          ws.data.mode = 'active'
          this.push(ws, { type: 'resume' })
          log(`probe over, mac did not take the band: ${ws.data.source} resumed`)
        }
      } else if (ws.data.mode === 'standdown') {
        ws.data.mode = 'active'
        this.push(ws, { type: 'resume' })
        log(`mac feed dropped: ${ws.data.source} resumed`)
      }
    }

    this.dualUpTick(now, macFresh)
    this.legacyProbeTick(now, macFresh)
  }

  /** One release-and-race cycle at a time; see the protocol comment up top. */
  private dualUpTick(now: number, macFresh: boolean): void {
    const dual = this.isDual(now)
    if (dual) {
      if (!this.wasDual) {
        log('dual-up: both legs live (mac writes, phone shadows)')
        this.pushRole('standby')
      }
      this.wasDual = true
      this.dualAttempts = 0
      this.dualWindowUntil = 0
      // A standby draining on battery is a wall-power luxury we would rather
      // shed, but a release cannot shed it: the phone's pending-connect
      // anchor (armed even in standdown; it is the walk-out lifeline)
      // re-grabs the band within ~a minute, so a release just punches a hole
      // in the standby feed and reforms dual. 111 such cycles in 2h on
      // Jul 12. Until the app grows an anchor-disarm, the spare hold is
      // TOLERATED: note the episode once, release nothing. 0.35 vs the 0.4
      // dual-entry bar = hysteresis. Battery-only on purpose: transport
      // flips mid-walk-out while dual is still nominally true.
      for (const ws of this.relayers) {
        if (ws.data.source === 'mac' || ws.data.source === 'unknown') continue
        const b = ws.data.battery
        if (this.sourceFresh(ws.data.source, now) && b && !b.charging && b.level < 0.35) {
          if (this.batteryStandDown.has(ws.data.source)) continue
          this.batteryStandDown.set(ws.data.source, now)
          log(`dual-up: standby ${ws.data.source} battery low (${Math.round(b.level * 100)}%); tolerating the spare hold (its anchor re-grabs any release; app-side disarm pending)`)
          break
        }
      }
      return
    }
    if (this.wasDual) {
      log('dual-up: lost a leg (single holder again)')
      this.wasDual = false
      this.pushRole('primary')
      // Grace period before any re-dual attempt. Losing a leg is often the
      // START of a walk-out (mac BLE drops while home wifi still lingers);
      // releasing the surviving sole holder in that window would hole the
      // feed for nothing. By the time the cooldown elapses, a walk-out has
      // flipped transport to cellular (ineligible) and a home blip is
      // genuinely ready to re-dual.
      this.lastDualAttemptAt = now
    }

    // A window in flight: wait for it to close before judging the attempt.
    if (this.dualWindowUntil > 0) {
      if (now < this.dualWindowUntil) return
      this.dualWindowUntil = 0
      const holder = this.primarySource(now)
      log(`dual-up: window closed, single holder (${holder ?? 'none'}); attempt ${this.dualAttempts}/${this.timing.dualUpMaxAttempts}`)
      return
    }

    if (this.state.sessionActive() || this.probing) return
    if (now - this.lastDualAttemptAt < this.timing.dualUpCooldownMs) return
    // Sticky strikeout backoff: deliberately NOT cleared by hello/transport
    // churn (a wifi-edge flap or reconnect storm must never re-arm a 3-min
    // release cadence against the live holder). Natural races and app-opens
    // still form dual for free during the backoff.
    if (now < this.dualExhaustedUntil) return
    if (this.dualAttempts >= this.timing.dualUpMaxAttempts) this.dualAttempts = 0

    const mac = [...this.relayers].find((r) => r.data.source === 'mac')
    const phone = [...this.relayers].find(
      (r) => r.data.source !== 'mac' && r.data.source !== 'unknown' && this.dualEligible(r),
    )
    if (!mac || !phone) return

    // Reachability gate: a release only pays off if the OTHER leg can
    // actually reach the band, and transport is a lying proxy for that (gym
    // wifi reads exactly like home wifi). bandSeen is the ground truth:
    // unless the non-holding leg delivered band frames recently, releasing
    // the holder just punches a hole in the live feed and hands the band
    // back to the same leg seconds later. This is what let the daemon
    // release the sole phone holder mid-warmup at the gym, four times.
    const bandNear = (source: string) =>
      now - (this.bandSeen.get(source) ?? 0) <= this.timing.dualUpPeerRecentMs

    // Who holds the band decides who must let go; the other side's anchor is
    // standing (phone: pending connect always armed; mac: scanning loop).
    let released: string | null = null
    if (macFresh && !this.sourceFresh(phone.data.source, now)) {
      if (!mac.data.caps.includes('release')) return // old mac relayer build
      if (!bandNear(phone.data.source)) return // band demonstrably not with the phone
      this.push(mac, { type: 'release' })
      released = 'mac'
    } else if (!macFresh && this.sourceFresh(phone.data.source, now)) {
      if (!bandNear('mac')) return // not home: the mac has not seen the band lately
      this.push(phone, { type: 'release' })
      released = phone.data.source
    } else {
      return // nobody fresh: the band is off-wrist/away; nothing to race for
    }
    this.dualAttempts++
    this.lastDualAttemptAt = now
    this.dualWindowUntil = now + this.timing.dualUpWindowMs
    if (this.dualAttempts >= this.timing.dualUpMaxAttempts) {
      this.dualExhaustedUntil = now + this.timing.dualUpExhaustedMs
      log(`dual-up: attempts exhausted after this one, backing off ${Math.round(this.timing.dualUpExhaustedMs / 60000)}m`)
    }
    log(`dual-up: released ${released}, racing both anchors (attempt ${this.dualAttempts}/${this.timing.dualUpMaxAttempts})`)
  }

  // ── Yield (surrender the band to an external receiver) ──────────

  yielded(now = Date.now()): boolean {
    return this.yieldUntil > now
  }

  /**
   * Disarm every leg so the band starts advertising and an external receiver
   * (Strava) can pair it. Returns which connected legs were told and which of
   * those lack the 'disarm' cap (old builds that will ignore it): the caller
   * surfaces both, plus a warning for legs that are not connected at all (a
   * suspended phone with an armed pending connect will grab the freed band
   * and cannot be reached until its socket returns; the hello-during-yield
   * and frame-repush paths self-heal it the moment it does).
   */
  yieldBand(durationMs: number, now = Date.now()): {
    until: string
    disarmed: string[]
    capless: string[]
  } {
    // durationMs <= 0 = INDEFINITE: no expiry exists; only an explicit
    // reclaim ends it. This is the strongest non-interference mode: nothing
    // time-based can ever re-arm a leg while an external app has the band.
    this.yieldUntil = durationMs > 0 ? now + durationMs : YIELD_FOREVER_MS
    this.yieldSince = now
    this.lastYieldReminder = 0
    this.yieldRepush.clear()
    this.yieldBreachSource = null
    // A probe or dual-up window in flight is abandoned; its bookkeeping must
    // not fire resume/release pushes after reclaim on stale state.
    this.probing = null
    this.dualWindowUntil = 0
    // A session open at yield time ends NOW with an honest reason; the
    // feed-drop timer reporting "broadcast stopped" mid-yield would read as
    // a fault the user caused on purpose.
    try {
      this.state.yieldInterrupt(now)
    } catch (err) {
      log(`yield session close failed: ${err}`)
    }
    const disarmed: string[] = []
    const capless: string[] = []
    for (const ws of this.relayers) {
      this.push(ws, { type: 'disarm', until: this.yieldUntil })
      // mode reflects what the leg will actually DO: an old build without the
      // cap ignores the push and keeps hunting; stamping it 'disarmed' would
      // make status lie about exactly the leg most likely to breach.
      if (ws.data.caps.includes('disarm')) {
        ws.data.mode = 'disarmed'
        disarmed.push(ws.data.source)
      } else {
        capless.push(ws.data.source)
      }
    }
    const untilIso = new Date(this.yieldUntil).toISOString()
    try {
      this.opts.onYieldChange?.(untilIso, undefined, new Date(this.yieldSince).toISOString())
    } catch (err) {
      log(`yield persist failed: ${err}`)
    }
    log(`yield: band surrendered until ${untilIso} (disarmed: ${disarmed.join(',') || 'none'}${capless.length ? `; no disarm cap: ${capless.join(',')}` : ''})`)
    return { until: untilIso, disarmed, capless }
  }

  /** Yield over: re-arm every leg. Idempotent; a leg that misses this push
   *  self-heals on reconnect (relayers treat a hello 'ok' as ensure-armed). */
  reclaim(reason: YieldReclaimReason, now = Date.now()): void {
    if (this.yieldUntil === 0) return
    this.yieldUntil = 0
    this.yieldSince = 0
    this.yieldRepush.clear()
    this.yieldBreachSource = null
    // A yield is deliberate silence: the no-band clock restarts here, or a
    // long Strava ride would read as a dead broadcast the moment it ends.
    this.lastReclaimAt = now
    for (const ws of this.relayers) {
      this.push(ws, { type: 'rearm' })
      ws.data.mode = 'active'
    }
    // Fresh dual-up epoch, but with the standard grace: both anchors are
    // racing for the freed band already; a release on top would punch a hole.
    this.dualAttempts = 0
    this.lastDualAttemptAt = now
    try {
      this.opts.onYieldChange?.(null, reason)
    } catch (err) {
      log(`yield persist failed: ${err}`)
    }
    log(`yield: reclaimed (${reason}), all legs re-armed`)
  }

  /** Boot re-apply of a persisted yield (daemon restarted mid-yield). No legs
   *  are connected yet; hello-during-yield disarms each as it returns. */
  restoreYield(untilMs: number, sinceMs?: number, now = Date.now()): void {
    if (untilMs <= now) {
      // It expired while the daemon was down: the silence before it was a
      // yield, not an outage, so the no-band clock starts at its end.
      this.lastReclaimAt = Math.max(this.lastReclaimAt, untilMs)
      return
    }
    this.yieldUntil = untilMs
    // Preserve the ORIGINAL start: the indefinite-yield daily reminder keys
    // off it, and a daemon that restarts daily would otherwise never nag.
    this.yieldSince = sinceMs != null && Number.isFinite(sinceMs) && sinceMs < now ? sinceMs : now
    log(`yield: restored from persistence, until ${new Date(untilMs).toISOString()}`)
  }

  /** A frame arrived from `source` while yielded: it missed its disarm.
   *  Re-push (throttled) and surface a breach if it keeps streaming. */
  private yieldFrameSeen(ws: RelayerWs, now: number): void {
    const last = this.yieldRepush.get(ws.data.source)
    if (last != null && now - last < this.timing.yieldRepushMs) return
    this.yieldRepush.set(ws.data.source, now)
    this.push(ws, { type: 'disarm', until: this.yieldUntil })
    if (ws.data.caps.includes('disarm')) ws.data.mode = 'disarmed'
    log(`yield: ${ws.data.source} is still streaming while yielded, disarm re-pushed`)
    // Second re-push = it survived a full throttle window still holding the
    // band: that is a breach worth telling the user about (Strava cannot see
    // a held band). Once per yield.
    if (last != null && this.yieldBreachSource == null) {
      this.yieldBreachSource = ws.data.source
      try {
        this.opts.onYieldBreach?.(ws.data.source)
      } catch (err) {
        log(`yield breach surface failed: ${err}`)
      }
    }
  }

  // ── Band pin + no-band alert ─────────────────────────────────────

  private readPin(): string | null {
    try {
      return resolveBandPin(this.opts.getBandPin?.() ?? null)
    } catch (err) {
      log(`band pin read failed: ${err}`)
      return this.bandPin
    }
  }

  /** The pin as it rides on hello replies: omitted when unpinned. */
  private pinField(): { band?: string } {
    return this.bandPin ? { band: this.bandPin } : {}
  }

  /** Re-read the pin; on a change tell every leg and re-judge every hold. */
  private refreshPin(): void {
    const pin = this.readPin()
    if (pin === this.bandPin) return
    this.bandPin = pin
    log(pin ? `band pin set: ${pin}` : 'band pin cleared (any WHOOP band again)')
    for (const ws of this.relayers) {
      this.push(ws, { type: 'band', name: pin })
      // The broadcast above already told this leg the pin: judge silently
      // except for the one log line a newly foreign hold earns.
      this.judgeBand(ws, false)
    }
  }

  /** Mark a leg foreign (or not) from its reported band under the pin. A
   *  newly foreign hold logs once and, when pushPin, is told the pin. */
  private judgeBand(ws: RelayerWs, pushPin: boolean): void {
    const foreign = !!(this.bandPin && ws.data.band && !bandMatchesPin(ws.data.band, this.bandPin))
    if (foreign && !ws.data.foreign) {
      log(`ignoring band ${ws.data.band} from ${ws.data.source} (not your band ${this.bandPin})`)
      if (pushPin) this.push(ws, { type: 'band', name: this.bandPin })
    } else if (!foreign && ws.data.foreign) {
      log(`${ws.data.source} band guard lifted${ws.data.band ? ` (${ws.data.band})` : ''}`)
    }
    ws.data.foreign = foreign
  }

  /** Persist the exact last-frame instant, throttled. Called per frame AND per
   *  tick, so the final frame before an outage lands within a throttle window
   *  (the dedupe key after a restart must match the one before it). */
  private flushLastFrame(now: number, force = false): void {
    if (this.lastFrameEver <= this.lastFramePersisted) return
    if (!force && now - this.lastFramePersistWrite < this.timing.frameSeenThrottleMs) return
    this.lastFramePersistWrite = now
    this.lastFramePersisted = this.lastFrameEver
    try {
      this.opts.onFrameSeen?.(new Date(this.lastFrameEver).toISOString())
    } catch (err) {
      log(`last-frame persist failed: ${err}`)
    }
  }

  /** A frame reached the daemon (any leg, pin-checked): re-arm the alert. */
  private noBandFrame(now: number): void {
    if (this.noBandAlerted) {
      const h = this.lastFrameEver ? (now - this.lastFrameEver) / 3_600_000 : 0
      log(`live HR back after ${h.toFixed(1)} h`)
      this.noBandAlerted = false
    }
    this.lastFrameEver = now
    this.flushLastFrame(now)
  }

  private noBandTick(now: number): void {
    if (this.noBandAlerted || this.yielded(now)) return
    // Boot / wake grace: a Mac that slept 8 h must not alert before its
    // relays have had a chance to rescan and send a frame.
    if (now - Math.max(this.bootAt, this.lastWakeAt) < this.timing.noBandGraceMs) return
    // Silence counts from the last frame, but never from before boot (no
    // record) or before the last reclaim (a yield is not an outage).
    // Silence only counts while the daemon is up and awake: a Mac that was off
    // or asleep for hours knows nothing about the band then, and its relays
    // may take a while to reconnect (the alert text still names the real
    // hours since the last frame).
    const anchor = Math.max(this.lastFrameEver, this.bootAt, this.lastWakeAt, this.lastReclaimAt)
    if (now - anchor < this.timing.noBandAlertMs) return
    // Alive gate: with every relayer down there is no "band" question to ask
    // (the Mac relay dead, the phone off), and the phone signing watchdog
    // owns a long-silent phone.
    const alive =
      this.relayers.size > 0 ||
      (this.phoneSeenAt > 0 && now - this.phoneSeenAt <= this.timing.noBandPhoneRecentMs)
    if (!alive) return
    this.noBandAlerted = true
    this.flushLastFrame(now, true)
    const lastIso = this.lastFrameEver ? new Date(this.lastFrameEver).toISOString() : null
    const hours = Math.floor((now - (this.lastFrameEver || this.bootAt)) / 3_600_000)
    log(`no band: no hr frame from any leg for ${hours} h (last frame ${lastIso ?? 'none since boot'})`)
    try {
      this.opts.onNoBand?.(lastIso, hours)
    } catch (err) {
      log(`no-band alert failed: ${err}`)
    }
  }

  /** Role display truth for the phone UI: standby = the mac holds the pen
   *  and the phone's stream is the shadowed hot spare. */
  private pushRole(role: 'standby' | 'primary'): void {
    for (const ws of this.relayers) {
      if (ws.data.source === 'mac' || ws.data.source === 'unknown') continue
      this.push(ws, { type: 'role', role })
    }
  }

  /** Legacy blind probe for wifi phones without dual caps. Kept verbatim
   *  from the pre-dual build; dual-capable phones never reach it. */
  private legacyProbeTick(now: number, macFresh: boolean): void {
    if (macFresh || this.probing || this.state.sessionActive()) return
    if (now - this.lastProbeAt < this.timing.probeIntervalMs) return
    const macConnected = [...this.relayers].some((r) => r.data.source === 'mac')
    if (!macConnected) return
    for (const ws of this.relayers) {
      if (ws.data.source === 'mac' || ws.data.source === 'unknown') continue
      if (ws.data.transport !== 'wifi') continue
      if (this.dualEligible(ws)) continue // dual-up owns this phone
      if (ws.data.mode === 'active' && this.sourceFresh(ws.data.source, now)) {
        ws.data.mode = 'paused'
        this.probing = ws
        this.probeStartedAt = now
        this.lastProbeAt = now
        this.push(ws, { type: 'pause', seconds: this.timing.pauseMs / 1000 })
        log(`probing: paused ${ws.data.source} so the mac can try the band`)
        break
      }
    }
  }

  // ── Inbound messages ─────────────────────────────────────────────

  private onMessage(ws: RelayerWs, text: string): void {
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(text) as Record<string, unknown>
    } catch {
      this.countParseError('bad json')
      return
    }
    switch (msg.type) {
      case 'hello': {
        ws.data.source = String(msg.source ?? 'unknown')
        ws.data.device = msg.device ? String(msg.device) : null
        // The hello names the band a relayer already holds (after a daemon
        // restart nothing else will: relayers resend status only on a band
        // change). Placeholders ('iphone', old Mac 'unknown') are not bands.
        {
          const d = typeof msg.device === 'string' ? msg.device.trim() : ''
          if (d && !['iphone', 'unknown', 'unnamed'].includes(d.toLowerCase())) ws.data.band = d.slice(0, 64)
        }
        ws.data.transport = parseTransport(msg.transport)
        ws.data.caps = Array.isArray(msg.caps)
          ? msg.caps.filter((c): c is string => typeof c === 'string').slice(0, 16)
          : []
        ws.data.app = {
          version: typeof msg.app_version === 'string' ? msg.app_version.slice(0, 32) : null,
          signed_until: parseSignedUntil(msg.signed_until),
        }
        // A relayer reconnect changes the topology: give dual-up a new epoch.
        this.dualAttempts = 0
        // And a new battery episode: an app restart can race its old socket's
        // close (new ws first), which would skip the close-handler reset and
        // mute the fresh episode's one log line.
        this.batteryStandDown.delete(ws.data.source)
        log(
          `hello from ${ws.data.source}${ws.data.device ? ` (${ws.data.device})` : ''}${ws.data.transport !== 'unknown' ? ` via ${ws.data.transport}` : ''}${ws.data.caps.length ? ` caps=[${ws.data.caps.join(',')}]` : ''}`,
        )
        if (ws.data.source !== 'mac' && ws.data.source !== 'unknown') {
          this.phoneSeen(true)
          try {
            this.opts.onPhoneApp?.({
              version: ws.data.app.version,
              signedUntil: ws.data.app.signed_until,
            })
          } catch (err) {
            log(`phone-app persist failed: ${err}`)
          }
        }
        // Yield outranks every hello verdict: a leg reconnecting mid-yield
        // (reopened app, relay restart) must not re-arm its anchor. This is
        // also half of the rearm self-heal: when NOT yielded, the ok/standdown
        // replies below double as ensure-armed for a leg that missed the
        // one-shot rearm (relayers clear their disarmed state on either).
        // Fresh pin read: a config edit lands on the very next hello, not
        // only at the next arb tick.
        this.refreshPin()
        // The reply below carries the pin, so no separate push here.
        this.judgeBand(ws, false)
        if (this.yielded()) {
          if (ws.data.caps.includes('disarm')) ws.data.mode = 'disarmed'
          ws.send(JSON.stringify({ type: 'disarm', until: this.yieldUntil, ...this.pinField() }))
          log(`${ws.data.source} disarmed at hello (yield active)`)
          break
        }
        if (ws.data.source !== 'mac' && ws.data.source !== 'unknown' && this.sourceFresh('mac')) {
          ws.data.mode = 'standdown'
          ws.send(JSON.stringify({ type: 'standdown', ...this.pinField() }))
          log(`${ws.data.source} standing down at hello (mac feed live)`)
          break
        }
        ws.data.mode = 'active'
        ws.send(JSON.stringify({ type: 'ok', ...this.pinField() }))
        break
      }
      case 'hr': {
        const ts = typeof msg.ts === 'number' ? msg.ts : Date.parse(String(msg.ts ?? ''))
        const sample = typeof msg.raw === 'string' ? parseBase64Frame(msg.raw) : null
        if (!Number.isFinite(ts) || !sample) {
          this.countParseError(`bad hr frame from ${ws.data.source}`)
          return
        }
        // Daemon clock is authoritative: one ahead-of-clock frame (phone
        // clock skew) would otherwise starve the monotonic-ts guard until
        // a daemon restart.
        if (ts > Date.now() + 60_000) {
          this.countParseError(`future-ts frame from ${ws.data.source}`)
          return
        }
        // Pin guard: a stranger's band never stamps freshness (it would win
        // arbitration), never feeds LiveState, never re-arms the no-band
        // alert. Counted so status shows the guard working.
        if (ws.data.foreign) {
          this.foreignFrames++
          // The leg itself is alive (the no-band gate's question), even if
          // what it streams is not his band.
          if (ws.data.source !== 'mac' && ws.data.source !== 'unknown') this.phoneSeen()
          // Yield still outranks the guard: a leg streaming anything mid-yield
          // missed its disarm and gets it re-pushed (and the breach surfaced).
          if (this.yielded()) this.yieldFrameSeen(ws, Date.now())
          return
        }
        this.frames++
        this.lastFrameAt = Date.now()
        this.frameArrival.set(ws.data.source, this.lastFrameAt)
        this.bandSeen.set(ws.data.source, this.lastFrameAt)
        ws.data.held = true
        this.noBandFrame(this.lastFrameAt)
        // Streaming while yielded = this leg missed its disarm (socket was
        // down at push time). Heal it and STOP: the frame must not reach
        // LiveState (addSample emits live.session/zone/rest, and the yield
        // contract promises live.* is dark for the window). Freshness and
        // band_seen were stamped above so status stays truthful about the
        // breach; yieldFrameSeen owns the re-push and the breach surface.
        if (this.yielded()) {
          this.yieldFrameSeen(ws, this.lastFrameAt)
          if (ws.data.source !== 'mac' && ws.data.source !== 'unknown') this.phoneSeen()
          return
        }
        // Single-writer gate: during a dual hold, only the primary source
        // feeds the live math (a second receiver's interleaved copies would
        // double the sample rate and poison RR/HRV). Freshness was stamped
        // above, so a returning mac promotes itself with this very frame,
        // and a stale mac hands the pen to the phone with zero gap.
        if (ws.data.source !== this.primarySource()) {
          if (ws.data.source !== 'mac' && ws.data.source !== 'unknown') this.phoneSeen()
          return
        }
        if (ws.data.source !== 'mac' && ws.data.source !== 'unknown') this.phoneSeen()
        const rejected = this.state.addSample(ts, sample)
        if (rejected) this.logRejected(rejected, sample.bpm, String(msg.raw))
        break
      }
      case 'status': {
        const connected = Boolean(msg.connected)
        ws.data.held = connected
        if (connected) {
          // A connected:true without a name keeps what this leg said before.
          if (msg.device) ws.data.band = String(msg.device).slice(0, 64)
          this.lastHolder = ws
          this.judgeBand(ws, true)
        } else {
          ws.data.band = null
          if (ws.data.foreign) log(`${ws.data.source} band guard lifted (disconnected)`)
          ws.data.foreign = false
          if (this.lastHolder === ws) this.lastHolder = null
        }
        if (msg.transport != null) ws.data.transport = parseTransport(msg.transport)
        // A relayer's own "I dropped the band" clears its freshness NOW
        // instead of letting it coast on macFreshMs. This is what makes
        // failover actually zero-gap (the standby's next frame takes the pen
        // immediately), keeps isDual/role truthful after a release, and
        // stops a just-released mac from shadowing the phone's real frames.
        // Unclean deaths (no status) still age out via macFreshMs/close.
        if (msg.connected === false) {
          const wasFresh = this.sourceFresh(ws.data.source)
          this.frameArrival.delete(ws.data.source)
          // A live feed vanishing may be the START of a walk-out; stamp the
          // dual-up grace HERE, not only on a tick-observed dual loss (a
          // short-lived dual can die between arb ticks and would otherwise
          // release the surviving sole holder into the exit).
          if (wasFresh) this.lastDualAttemptAt = Date.now()
        }
        log(
          `band ${connected ? 'connected' : 'disconnected'} via ${ws.data.source}${connected && ws.data.band ? ` (${ws.data.band})` : ''} at ${new Date().toISOString()}`,
        )
        break
      }
      case 'transport': {
        ws.data.transport = parseTransport(msg.transport)
        this.dualAttempts = 0 // topology change: fresh dual-up epoch
        log(`${ws.data.source} transport: ${ws.data.transport}`)
        break
      }
      case 'battery': {
        const level = typeof msg.level === 'number' ? msg.level : Number.NaN
        if (Number.isFinite(level) && level >= 0 && level <= 1) {
          ws.data.battery = { level, charging: Boolean(msg.charging) }
          // Recovery ends the episode. LEVEL-only, at the dual-entry bar
          // (0.4 vs the 0.35 trip line = hysteresis): clearing on `charging`
          // would end the episode on every cable fiddle at a low level and
          // re-log it on unplug.
          if (this.batteryStandDown.has(ws.data.source) && level >= 0.4) {
            this.batteryStandDown.delete(ws.data.source)
            log(`dual-up: ${ws.data.source} battery recovered (${Math.round(level * 100)}%), standby episode over`)
          }
        }
        break
      }
      case 'steps': {
        const clean = this.validateSteps(msg.samples)
        const deleted = this.validateUuids(msg.deleted)
        if (clean == null || deleted == null) {
          this.countParseError(`bad steps payload from ${ws.data.source}`)
          return
        }
        let added = 0
        let removed = 0
        try {
          const res = this.opts.onSteps?.(clean, deleted)
          added = res?.added ?? 0
          removed = res?.deleted ?? 0
        } catch (err) {
          log(`steps persist failed: ${err}`)
        }
        if (ws.data.source !== 'mac' && ws.data.source !== 'unknown') this.phoneSeen()
        // The ack is what lets the phone advance its HealthKit anchor, so it
        // must be sent for every well-formed batch (even an all-deletes one).
        // `batch` is echoed so the phone commits ONLY the ack for the batch it
        // is waiting on (a buffered older frame can be delivered late).
        this.push(ws, { type: 'steps_ack', received: clean.length, added, deleted: removed, ...batchEcho(msg.batch) })
        if (clean.length > 0 || deleted.length > 0)
          log(`steps: ${clean.length} samples (${added} new) + ${deleted.length} deletions (${removed} removed) from ${ws.data.source}`)
        break
      }
      case 'body_mass': {
        let res: { received: number; added: number; deleted: number } | null = null
        try {
          res = this.opts.onBodyMass?.(msg.samples, msg.deleted) ?? null
        } catch (err) {
          log(`body mass persist failed: ${err}`)
          return // no ack: the phone keeps its anchor and re-sends
        }
        if (res == null) {
          this.countParseError(`bad body_mass payload from ${ws.data.source}`)
          return
        }
        if (ws.data.source !== 'mac' && ws.data.source !== 'unknown') this.phoneSeen()
        // Ack-gated like steps: the phone advances its HealthKit anchor on this.
        this.push(ws, { type: 'body_mass_ack', ...res, ...batchEcho(msg.batch) })
        if (res.added > 0 || res.deleted > 0)
          log(`body mass: ${res.received} samples (${res.added} new, ${res.deleted} removed) from ${ws.data.source}`)
        break
      }
      case 'yield_request': {
        // The phone's one-tap toggle: same yield as the RPC, requested over
        // the relayer socket (the user is standing there with Strava open).
        // The disarm push that yieldBand sends to every leg IS the app's
        // state change; the ack is just tap feedback. minutes 0 (the app's
        // default) = INDEFINITE: a physical switch, off only by hand.
        const minutes = parseYieldMinutes(msg.minutes, 0)
        const res = this.yieldBand(minutes * 60_000)
        log(`yield requested by ${ws.data.source} (${minutes === 0 ? 'until reclaimed' : `${minutes}m`})`)
        this.push(ws, { type: 'yield_ack', until: new Date(res.until).getTime() })
        break
      }
      case 'notify_ack': {
        const id = typeof msg.id === 'string' ? msg.id.trim() : ''
        if (!id || id.length > 200) {
          this.countParseError(`bad notify_ack from ${ws.data.source}`)
          return
        }
        try {
          const reason = typeof msg.reason === 'string' && msg.reason ? msg.reason.slice(0, 32) : null
          this.opts.onNotifyAck?.(id, msg.shown === true, reason)
        } catch (err) {
          log(`notify_ack failed: ${err}`)
        }
        break
      }
      case 'reclaim_request': {
        this.reclaim('manual')
        log(`reclaim requested by ${ws.data.source}`)
        this.push(ws, { type: 'reclaim_ack' })
        break
      }
      case 'intent': {
        const activity = typeof msg.activity === 'string' ? msg.activity.trim().slice(0, 80) : ''
        if (!activity) {
          this.countParseError(`empty intent from ${ws.data.source}`)
          return
        }
        let surfaced = false
        try {
          surfaced = this.opts.onIntent?.(activity) ?? false
        } catch (err) {
          log(`intent failed: ${err}`)
        }
        log(`workout intent from ${ws.data.source}: ${activity} (surfaced=${surfaced})`)
        this.push(ws, { type: 'intent_ack', activity, surfaced })
        break
      }
      default:
        this.countParseError(`unknown message type ${String(msg.type)}`)
    }
  }

  /** Steps samples arrive from the phone; trust nothing about their shape. */
  private validateSteps(raw: unknown): StepsSample[] | null {
    if (!Array.isArray(raw) || raw.length > 5000) return null
    const clean: StepsSample[] = []
    for (const s of raw) {
      if (typeof s !== 'object' || s == null) continue
      const r = s as Record<string, unknown>
      const uuid = typeof r.uuid === 'string' && r.uuid.length >= 8 && r.uuid.length <= 64 ? r.uuid : null
      const start = typeof r.start === 'string' ? Date.parse(r.start) : NaN
      const end = typeof r.end === 'string' ? Date.parse(r.end) : NaN
      const count =
        typeof r.count === 'number' && Number.isFinite(r.count) && r.count >= 0 && r.count <= 100_000
          ? Math.round(r.count)
          : null
      if (!uuid || !Number.isFinite(start) || !Number.isFinite(end) || count == null) continue
      if (end < start || end > Date.now() + 86_400_000) continue // skew junk
      clean.push({
        uuid,
        start: new Date(start).toISOString(),
        end: new Date(end).toISOString(),
        count,
      })
    }
    return clean
  }

  /** Deleted-UUID list from the phone; absent = empty, malformed = reject. */
  private validateUuids(raw: unknown): string[] | null {
    if (raw == null) return []
    if (!Array.isArray(raw) || raw.length > 5000) return null
    const out: string[] = []
    for (const u of raw) {
      if (typeof u === 'string' && u.length >= 8 && u.length <= 64) out.push(u)
    }
    return out
  }

  private phoneSeen(force = false): void {
    const now = Date.now()
    this.phoneSeenAt = now
    if (!force && now - this.lastPhoneSeenWrite < this.timing.phoneSeenThrottleMs) return
    this.lastPhoneSeenWrite = now
    try {
      this.opts.onPhoneSeen?.(new Date(now).toISOString())
    } catch (err) {
      log(`phone-seen persist failed: ${err}`)
    }
  }

  // ── Plan delivery (the /gym session plan, authored by Claude) ────

  private servePlan(): Response {
    const path = this.opts.getPlanPath?.() ?? ''
    if (!path) return Response.json({ error: 'plan delivery disabled' }, { status: 404 })
    try {
      const text = readFileSync(path, 'utf8')
      JSON.parse(text) // refuse to serve a half-written or malformed file
      return new Response(text, { headers: { 'content-type': 'application/json' } })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return Response.json({ error: 'no plan yet' }, { status: 404 })
      }
      return Response.json({ error: 'plan file malformed' }, { status: 503 })
    }
  }

  /** GET /route?file=<name>.gpx: one file out of the routes dir, by bare
   *  name only. Anything with a path separator, a dot-segment, or the wrong
   *  extension is refused before the filesystem is touched, so the token
   *  holder can read routes and nothing else. */
  private serveRoute(file: string): Response {
    const dir = this.opts.getRoutesDir?.() ?? ''
    if (!dir) return Response.json({ error: 'route delivery disabled' }, { status: 404 })
    if (!/^[A-Za-z0-9._ -]{1,120}\.gpx$/i.test(file) || file.includes('..') || basename(file) !== file) {
      return Response.json({ error: 'bad route name' }, { status: 400 })
    }
    try {
      const data = readFileSync(join(dir, file))
      return new Response(data, { headers: { 'content-type': 'application/gpx+xml' } })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return Response.json({ error: 'no such route' }, { status: 404 })
      }
      return Response.json({ error: 'route unreadable' }, { status: 503 })
    }
  }

  private planMtime(path: string): number {
    try {
      return statSync(path).mtimeMs
    } catch {
      return 0
    }
  }

  private startPlanWatch(): void {
    const path = this.opts.getPlanPath?.() ?? ''
    if (!path) return
    // Watch the DIRECTORY: atomic writes (tmp + rename) replace the file's
    // inode, which silently kills a watcher pointed at the file itself, and
    // macOS reports the rename under the SOURCE name, so filename filtering
    // misses it. The dir is also the runtime dir (SQLite WAL churn), so every
    // event just triggers an mtime check on the plan file itself.
    let lastMtime = this.planMtime(path)
    try {
      this.planWatcher = watch(dirname(path), () => {
        if (this.planDebounce) clearTimeout(this.planDebounce)
        this.planDebounce = setTimeout(() => {
          this.planDebounce = null
          const mtime = this.planMtime(path)
          if (mtime === lastMtime) return
          lastMtime = mtime
          const pushed = this.broadcast({ type: 'plan_updated' })
          if (pushed > 0) log(`plan changed, notified ${pushed} relayer(s)`)
        }, this.timing.planDebounceMs)
      })
    } catch (err) {
      log(`plan watch unavailable (${err}); phones will still fetch on open`)
    }
  }

  // ── Bookkeeping ──────────────────────────────────────────────────

  private countParseError(what: string): void {
    this.parseErrors++
    if (Date.now() - this.lastParseErrorLog > 60_000) {
      this.lastParseErrorLog = Date.now()
      log(`dropped frame: ${what} (${this.parseErrors} total)`)
    }
  }

  // Artifact-gate rejections are counted in LiveState; this surfaces them in
  // the log with the raw frame bytes, so the next phantom spike is
  // forensically pinned without per-sample persistence. Rate-limited: a
  // sustained harmonic lock must not flood the log.
  private logRejected(reason: RejectReason, bpm: number, raw: string): void {
    if (Date.now() - this.lastRejectLog < 60_000) return
    this.lastRejectLog = Date.now()
    log(`rejected hr sample: ${reason} bpm=${bpm} raw=${raw} (${this.state.rejectedSamples()} total)`)
  }

  status(): LiveFeedStatus {
    const now = Date.now()
    // The writer, not merely the freshest: during a dual hold the freshest
    // source alternates frame-by-frame, but the pen stays with the primary.
    const active = this.primarySource(now)
    const first = this.relayers.values().next().value as RelayerWs | undefined
    return {
      relayer_connected: this.relayers.size > 0,
      relayer_source: active ?? first?.data.source ?? null,
      relayers: [...this.relayers].map((r) => ({
        source: r.data.source,
        device: r.data.device,
        mode: r.data.mode,
        transport: r.data.transport,
        battery: r.data.battery,
        // How long since this leg last delivered a band frame (long memory,
        // survives reconnects): the dual-up reachability gate made visible.
        band_seen_ago_s: this.bandSeen.has(r.data.source)
          ? Math.round((now - (this.bandSeen.get(r.data.source) as number)) / 1000)
          : null,
        band: r.data.held ? r.data.band : null,
        band_foreign: r.data.foreign,
        app_version: r.data.app.version,
        signed_until: r.data.app.signed_until,
      })),
      active_source: active,
      dual: this.isDual(now),
      band_connected: [...this.relayers].some((r) => r.data.held && !r.data.foreign),
      band_device: this.bandDevice(active),
      band_pin: this.bandPin,
      foreign_frames: this.foreignFrames,
      no_band_alerted: this.noBandAlerted,
      last_frame_at: this.lastFrameAt ? new Date(this.lastFrameAt).toISOString() : null,
      frames: this.frames,
      parse_errors: this.parseErrors,
      rejected_samples: this.state.rejectedSamples(),
      yield: {
        active: this.yieldUntil > now,
        indefinite: this.yieldUntil === YIELD_FOREVER_MS,
        since: this.yieldSince ? new Date(this.yieldSince).toISOString() : null,
        until:
          this.yieldUntil && this.yieldUntil !== YIELD_FOREVER_MS
            ? new Date(this.yieldUntil).toISOString()
            : null,
        breach_source: this.yieldBreachSource,
      },
    }
  }

  /** The band the WRITER holds; else the leg that last reported connected;
   *  else any named holder; null when no leg holds a band. Computed from
   *  live per-socket holds, so it can never outlive the hold it names. A
   *  foreign hold is only named when nothing else is (status still shows it
   *  per relayer with band_foreign). */
  private bandDevice(active: string | null): string | null {
    const holders = [...this.relayers].filter((r) => r.data.held && r.data.band)
    if (holders.length === 0) return null
    const own = holders.filter((r) => !r.data.foreign)
    const pool = own.length ? own : holders
    const pick =
      pool.find((r) => r.data.source === active) ??
      (this.lastHolder && pool.includes(this.lastHolder) ? this.lastHolder : null) ??
      pool[0]
    return pick.data.band
  }

  stop(): void {
    if (this.arbTimer) clearInterval(this.arbTimer)
    if (this.planDebounce) clearTimeout(this.planDebounce)
    this.planWatcher?.close()
    this.server?.stop(true)
    this.stopTailnet()
  }
}

/**
 * A chunked (no Content-Length) body on a non-clip route, read with the old
 * 128 MiB ceiling: the listener's maxRequestBodySize is raised to 4 GiB for
 * clips, and the Content-Length gate cannot see a chunked body, so without
 * this a JSON route would buffer up to 4 GiB. A declared length was already
 * gated; a body-less request passes as is. Over the ceiling = 413.
 */
export async function boundedBody(req: Request, cap = NON_CLIP_MAX_BODY): Promise<Request | Response> {
  if (req.headers.has('content-length') || !req.body) return req
  const chunks: Uint8Array[] = []
  let n = 0
  for await (const chunk of req.body) {
    n += chunk.byteLength
    if (n > cap) return new Response('payload too large', { status: 413 })
    chunks.push(chunk)
  }
  return new Request(req.url, { method: req.method, headers: req.headers, body: Buffer.concat(chunks) })
}
