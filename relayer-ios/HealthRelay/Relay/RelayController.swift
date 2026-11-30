// The hub: owns both legs, runs the CLIENT side of the daemon's arbitration
// (the daemon decides who holds the band; this class obeys), publishes state
// for the UI, and carries the phone-only surfaces (intent taps, steps batches,
// plan-updated pushes).
//
// Arbitration contract (daemon -> phone):
//   standdown        release the band but stay ARMED: a pending connect to
//                    the remembered band waits silently (the band only
//                    advertises when the mac loses it), so walking out of the
//                    mac's range hands the feed over without opening the app
//   resume           take the band back (direct reconnect, no scan needed)
//   pause {seconds}  radio truly silent for a probe window; a standdown or
//                    resume verdict follows. The whole window runs inside a
//                    UIKit background task: without it, iOS suspends the
//                    radio-silent app in seconds and the verdict never
//                    arrives (no BLE wake source), orphaning the feed until
//                    the next foreground. If the window expires with no
//                    verdict, we self-resume before suspension.
//   band {name}      the band pin (also "band" on ok/standdown/disarm):
//                    exact-name match from then on; a held or pending band
//                    that fails it is dropped and rescanned. null clears it.

import Foundation
import Combine
import UIKit
import UserNotifications

// Not @MainActor: both legs are pinned to the main queue by construction
// (CBCentralManager queue .main, URLSession delegateQueue .main), so every
// delegate callback and every @Published mutation is already on main.
final class RelayController: ObservableObject, SocketLegDelegate, BleLegDelegate {
    enum ServerMode: Equatable {
        case active
        case standdown
        case paused
        /// Yield: the band is surrendered to an external app (Strava). Radio
        /// fully off, nothing armed, and CRUCIALLY no capture-first fallback:
        /// a dead socket must not re-grab the band mid-recording.
        case disarmed
    }

    @Published var socketConnected = false
    @Published var mode: ServerMode = .active
    @Published var blePhase: BleLeg.Phase = .off
    @Published var bandConnected = false
    @Published var bandName: String?
    @Published var bpm: Int?
    @Published var lastFrameAt: Date?
    @Published var lastAck: String?
    /// Daemon-assigned dual-hold role: "standby" while the mac writes and
    /// this phone shadows as the hot spare; nil/"primary" otherwise.
    @Published var role: String?

    /// Set by the app: fired when the daemon pushes plan_updated OR when the
    /// socket reconnects (a push may have been missed while it was down).
    var onPlanUpdated: (() -> Void)?
    /// Set by StepsCourier: fired when the daemon acks a steps batch.
    /// Steps batch confirmed; carries the echoed batch id (nil from an older daemon).
    var onStepsAck: ((Int?) -> Void)?
    /// The food log changed daemon-side (an estimate landed): refetch the day.
    var onMealsUpdated: (() -> Void)?
    /// Weigh-in batch confirmed: the courier may commit its HealthKit anchors.
    var onBodyMassAck: ((Int?) -> Void)?
    /// The daemon socket went down: couriers release their in-flight batch.
    var onSocketDown: (() -> Void)?
    /// The daemon socket came up: a good moment to drain the food outbox.
    var onSocketUp: (() -> Void)?

    private let socket = SocketLeg()
    private let ble = BleLeg()
    private var pauseSafety: DispatchWorkItem?
    private var pauseTask: UIBackgroundTaskIdentifier = .invalid
    private var frames = 0
    // Tailnet IP learning (learnTailnetIP): the newest lookup's generation,
    // whether one is in flight, when the last one started, and consecutive
    // socket failures since the last connect.
    private var learnGen = 0
    private var learnInFlight = false
    private var lastLearnAt: Date?
    private var socketFailures = 0
    // The first verdict (ok / standdown / disarm) after a connect is the
    // hello reply, which always states the pin: no 'band' there = no pin.
    // Later standdown/disarm pushes may omit it, so only the reply clears.
    private var awaitingHelloReply = false

    init() {
        socket.delegate = self
        ble.delegate = self
        // Power state feeds the daemon's dual-up gate: a hot-standby BLE
        // connection at home is only worth holding on wall power or a
        // comfortable charge.
        UIDevice.current.isBatteryMonitoringEnabled = true
        for name in [UIDevice.batteryLevelDidChangeNotification,
                     UIDevice.batteryStateDidChangeNotification] {
            NotificationCenter.default.addObserver(
                forName: name, object: nil, queue: .main
            ) { [weak self] _ in self?.sendBattery() }
        }
    }

    private func sendBattery() {
        let level = UIDevice.current.batteryLevel
        guard level >= 0 else { return } // -1 = unknown (simulator)
        let state = UIDevice.current.batteryState
        socket.sendJSON([
            "type": "battery",
            "level": Double(level),
            "charging": state == .charging || state == .full,
        ])
    }

    func start() {
        guard Settings.shared.configured else { return }
        socket.start()
        // A persisted yield outranks capture-first: coming up armed here
        // would grab the band Strava is recording from. The hello reply
        // corrects either way (disarm refreshes it; ok/standdown clears it).
        if YieldState.active {
            rlog("start: persisted yield active; staying disarmed until the daemon says otherwise")
            applyMode(.disarmed)
            return
        }
        YieldState.clear() // an expired window must not linger
        // Capture-first: BLE comes up before the daemon's verdict arrives, so
        // a dead tailnet link never costs frames (the socket buffer holds ~10
        // minutes). If the mac owns the band, hello answers standdown and the
        // radio goes right back off.
        applyMode(.active)
    }

    func restart() {
        pauseSafety?.cancel()
        endPauseTask()
        socket.stop()
        ble.reset() // settings may now name a different band
        start()
    }

    /// The daemon route changed under a running app (tailnet IP learned at
    /// boot): redial a down socket now instead of waiting out its backoff.
    /// A live socket keeps running and takes the new route on its next
    /// reconnect. Unlike restart(), the band is never touched.
    func redialDaemon() {
        guard Settings.shared.configured, !socketConnected else { return }
        socket.start()
    }

    /// Fills Settings.tailnetIP from Tailscale's own resolver, verified by a
    /// /healthz probe through the tunnel (Quad100.discover), then redials a
    /// down socket. Runs at boot, on every foreground, after two straight
    /// socket failures and after Save, so a lookup that missed (Tailscale
    /// still connecting) or a stale IP (node re-added) heals without a cold
    /// launch; this app rarely cold-launches. At most once a minute unless
    /// `force`. A typed (or deliberately cleared) value is never touched; no
    /// answer keeps whatever is stored.
    func learnTailnetIP(force: Bool = false) {
        let settings = Settings.shared
        guard !Demo.active, settings.configured, settings.tailnetIPSource != "manual",
              settings.hostName != nil else { return }
        if !force {
            if learnInFlight { return }
            if let last = lastLearnAt, Date().timeIntervalSince(last) < 60 { return }
        }
        learnGen += 1
        let gen = learnGen
        learnInFlight = true
        lastLearnAt = Date()
        let host = settings.host
        Quad100.discover(host: host, known: settings.tailnetIP) { [weak self] ip in
            guard let self = self, gen == self.learnGen else { return } // superseded
            self.learnInFlight = false
            // Settings may have changed while it ran: a typed value or a new
            // host wins over this answer.
            guard let ip = ip, settings.tailnetIPSource != "manual", settings.host == host,
                  ip != settings.tailnetIP else { return }
            settings.tailnetIP = ip
            settings.tailnetIPSource = "auto"
            rlog("tailnet IP learned from Tailscale DNS")
            self.redialDaemon() // its connect refreshes the plan too
        }
    }

    /// Foreground nudge (scenePhase active): give a long-stale pending
    /// connect a chance to trade itself for a fresh scan. Also the reliable
    /// wake for a suspended-through-expiry yield: the daemon's rearm push
    /// lands on a dead socket, so the expiry check must live here.
    func kick() {
        if mode == .disarmed && !YieldState.active {
            rlog("yield window expired while suspended; resuming capture")
            YieldState.clear()
            applyMode(.active)
            return
        }
        ble.kick()
    }

    func sendIntent(_ activity: String) {
        socket.sendJSON(["type": "intent", "activity": activity])
    }

    /// One-tap yield toggle (the "give the band to Strava" button). A
    /// physical switch: minutes 0 = INDEFINITE, on until tapped off, so no
    /// timer can ever re-arm us mid-recording. The daemon's disarm/rearm
    /// pushes drive the actual state change; the ack is tap feedback only.
    func requestYield(minutes: Int = 0) {
        socket.sendJSON(["type": "yield_request", "minutes": minutes])
    }

    func requestReclaim() {
        socket.sendJSON(["type": "reclaim_request"])
    }

    /// The reclaim tap, socket-aware: with the daemon reachable it asks (the
    /// rearm push flips state); without it, reclaim LOCALLY so a yielded
    /// phone away from the tailnet is never stranded dark. If the daemon is
    /// still yielded when the socket returns, its hello verdict re-disarms:
    /// the daemon stays the source of truth.
    func reclaimTapped() {
        if socketConnected {
            requestReclaim()
        } else {
            rlog("reclaim tapped with no daemon; reclaiming locally")
            YieldState.clear()
            applyMode(.active)
            lastAck = "reclaimed locally (daemon unreachable)"
        }
    }

    func sendBodyMass(_ samples: [[String: Any]], deleted: [String] = [], batch: Int) {
        guard !samples.isEmpty || !deleted.isEmpty else { return }
        socket.sendJSON(["type": "body_mass", "samples": samples, "deleted": deleted, "batch": batch])
    }

    func sendSteps(_ samples: [[String: Any]], deleted: [String] = [], batch: Int) {
        guard !samples.isEmpty || !deleted.isEmpty else { return }
        socket.sendJSON(["type": "steps", "samples": samples, "deleted": deleted, "batch": batch])
    }

    private func applyMode(_ newMode: ServerMode) {
        // The one radio chokepoint enforces the yield invariant: NOTHING may
        // arm while a persisted yield is active (a stale pauseSafety timer, a
        // future code path). Callers that intend to arm must clear YieldState
        // first (rearm/ok/local reclaim all do).
        var applied = newMode
        if newMode == .active && YieldState.active {
            rlog("applyMode(.active) vetoed by active yield; staying disarmed")
            applied = .disarmed
        }
        if mode == .paused && applied != .paused { endPauseTask() }
        mode = applied
        guard Settings.shared.configured else {
            ble.apply(.off)
            return
        }
        switch applied {
        case .active:
            ble.apply(.on)
        case .standdown:
            // Parked, not dead: BleLeg keeps a pending connect armed on the
            // remembered band. While the mac holds it the band never
            // advertises, so this sits silent; the moment the band frees
            // (walked out of range, mac relayer died) the connect fires,
            // wakes the app, and capture resumes without a foreground.
            ble.apply(.on)
        case .paused:
            // Truly silent: the probe window is the mac's exclusive shot at
            // the band, so no pending connect either (it would win the race
            // instantly, since the freed band is right on our wrist).
            ble.apply(.off)
        case .disarmed:
            // Yield: same radio-off primitive as pause, but with no
            // self-resume of any kind; only a daemon verdict or the persisted
            // window expiring brings capture back.
            ble.apply(.off)
        }
    }

    // A pause with the screen locked is lethal without this: radio off means
    // no BLE wake source, iOS suspends us in seconds, and the daemon's
    // resume verdict lands on a socket nobody is reading.
    private func beginPauseTask() {
        endPauseTask()
        pauseTask = UIApplication.shared.beginBackgroundTask(withName: "band-pause-probe") { [weak self] in
            guard let self = self else { return }
            if self.mode == .paused {
                rlog("background window expiring mid-pause; self-resuming capture")
                self.pauseSafety?.cancel()
                self.applyMode(.active) // also ends the task
            } else {
                self.endPauseTask()
            }
        }
    }

    private func endPauseTask() {
        guard pauseTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(pauseTask)
        pauseTask = .invalid
    }

    // ── SocketLegDelegate ────────────────────────────────────────────
    // Demo guards: in HR_DEMO the real legs still exist (the simulator's
    // Bluetooth reports dead, the socket can't connect); their callbacks must
    // not stomp the driven state.

    func socketDidConnect() {
        guard !Demo.active else { return }
        socketConnected = true
        socketFailures = 0
        awaitingHelloReply = true
        sendBattery() // hello carries caps; this completes the dual-up gate
        // A plan_updated push only reaches CURRENTLY-connected relayers, so a
        // plan rewritten during a socket blip would be missed while the app
        // stays foregrounded (scenePhase never re-fires). Reconcile on connect.
        onPlanUpdated?()
        onSocketUp?()
    }

    func socketDidDisconnect(reason: String) {
        guard !Demo.active else { return }
        socketConnected = false
        onSocketDown?()
        // Two straight failures: maybe no IP yet or a stale one. One UDP
        // packet, throttled; it never touches the band.
        socketFailures += 1
        if socketFailures >= 2 { learnTailnetIP() }
        // A disarmed leg MUST NOT capture-first: the socket dying is the
        // expected next event after a disarm (radio off -> iOS suspends us),
        // and resuming here would grab the band right out of Strava's hands.
        // The persisted window is the authority; it expiring restores
        // capture-first on the next wake.
        if mode == .disarmed {
            if YieldState.active {
                rlog("socket lost while disarmed (yield active); staying dark")
                return
            }
            rlog("socket lost while disarmed but the yield window has expired; resuming capture")
            YieldState.clear()
            applyMode(.active)
            return
        }
        // No daemon means no arbitration: if we were parked in standdown or
        // paused, the verdict source is gone. Capture-first applies again.
        if mode != .active {
            rlog("socket lost while \(mode == .paused ? "paused" : "standing down"); resuming capture")
            pauseSafety?.cancel()
            applyMode(.active)
        }
    }

    /// Adopt the daemon's band pin (nil clears it) and hold the radio to it:
    /// a held or pending band that no longer matches is dropped and rescanned.
    private func applyBandPin(_ raw: String?) {
        let pin = BandMatch.normalizedPin(raw)
        let settings = Settings.shared
        if pin != settings.bandPin {
            rlog(pin.map { "daemon: band pinned to \($0)" } ?? "daemon: band pin cleared (matching \(settings.deviceFilter))")
            settings.bandPin = pin
        }
        ble.enforceBandRule() // also for a repeat: the daemon saw us on the wrong band
    }

    func socketCommand(_ type: String, payload: [String: Any]) {
        guard !Demo.active else { return }
        if ["ok", "standdown", "disarm"].contains(type) {
            if let band = payload["band"] as? String {
                applyBandPin(band)
            } else if awaitingHelloReply {
                applyBandPin(nil)
            }
            awaitingHelloReply = false
        }
        switch type {
        case "band":
            // Pin changed daemon-side, or our status named a band that is not
            // the pinned one. name null = pin cleared.
            applyBandPin(payload["name"] as? String)
        case "ok":
            // Also the rearm backstop: a hello answered 'ok' means no yield
            // is active, so any persisted disarm is stale.
            YieldState.clear()
            applyMode(.active)
            // A backgrounded phone never sees the foreground kick(): the
            // hello reply is its wake, so a pending connect stuck on a
            // rotated identifier (or a band that stopped broadcasting) trades
            // itself for a fresh scan here without the app being opened.
            ble.kick()
        case "standdown":
            pauseSafety?.cancel()
            YieldState.clear() // daemon verdicts outrank a stale yield
            rlog("daemon: standdown (mac owns the band)")
            applyMode(.standdown)
            role = nil
            LiveActivityController.shared.standby = false
            // Home: the mac streams now; the session (if any) is over.
            LiveActivityController.shared.macTookBand()
            SessionProgress.shared.endSession()
        case "resume":
            pauseSafety?.cancel()
            YieldState.clear()
            rlog("daemon: resume")
            applyMode(.active)
        case "disarm":
            // Yield: the user gave the band to an external app. Persist the
            // window FIRST: if iOS suspends/relaunches us mid-yield, the
            // restoration path and start() must both see it.
            pauseSafety?.cancel()
            if let until = payload["until"] as? Double { YieldState.set(untilMs: until) }
            rlog("daemon: disarm (yield): band surrendered")
            applyMode(.disarmed)
            role = nil
            LiveActivityController.shared.standby = false
            LiveActivityController.shared.bandYielded()
            SessionProgress.shared.endSession()
        case "rearm":
            pauseSafety?.cancel()
            YieldState.clear()
            rlog("daemon: rearm (yield over)")
            applyMode(.active)
        case "release":
            // Dual-up race: let the band go; the anchor re-arms on disconnect
            // and races the mac into the advertising window. Mode is untouched:
            // whoever wins (ideally both) settles through frames + arbitration.
            rlog("daemon: release (dual-up)")
            ble.release()
        case "role":
            let role = (payload["role"] as? String) ?? "primary"
            rlog("daemon: role \(role)")
            self.role = role
            LiveActivityController.shared.standby = role == "standby"
        case "pause":
            let seconds = (payload["seconds"] as? Double) ?? 25
            rlog("daemon: pause \(seconds)s (mac reacquire probe)")
            beginPauseTask() // keep us runnable for the whole probe window
            applyMode(.paused)
            // Safety: if the verdict never lands, capture must come back.
            // Kept inside the ~30s background grant (the daemon's verdict is
            // due at seconds + one arb tick); the task's expiration handler
            // is the harder backstop.
            pauseSafety?.cancel()
            let work = DispatchWorkItem { [weak self] in
                guard let self = self, self.mode == .paused else { return }
                rlog("no verdict after the pause window; resuming capture")
                self.applyMode(.active)
            }
            pauseSafety = work
            DispatchQueue.main.asyncAfter(deadline: .now() + seconds + 8, execute: work)
        case "plan_updated":
            rlog("daemon: plan updated")
            onPlanUpdated?()
        case "steps_ack":
            let added = (payload["added"] as? Int) ?? 0
            let removed = (payload["deleted"] as? Int) ?? 0
            lastAck = removed > 0 ? "steps synced (\(added) new, \(removed) revised)" : "steps synced (\(added) new)"
            onStepsAck?(payload["batch"] as? Int) // commit the anchor + drain any remaining pages

        case "meals_updated":
            onMealsUpdated?()
        case "notify":
            handleNotify(payload)
        case "body_mass_ack":
            let added = (payload["added"] as? Int) ?? 0
            lastAck = "weigh-ins synced (\(added) new)"
            onBodyMassAck?(payload["batch"] as? Int)
        case "intent_ack":
            let activity = (payload["activity"] as? String) ?? ""
            lastAck = "intent logged: \(activity)"
        case "yield_ack":
            lastAck = "band yielded until you reclaim: pair it in Strava now"
        case "reclaim_ack":
            lastAck = "reclaimed: hunting the band"
        default:
            break
        }
    }

    // ── Daemon notify (loud alerts) ──────────────────────────────────
    //
    // daemon -> phone: {"type":"notify","id","title","body","level":"loud"|"critical"}
    // phone -> daemon: {"type":"notify_ack","id","shown":Bool,"reason"?:String}
    //
    // The daemon's loud alerts (the signing clock in its last day, a hard
    // re-sign failure with <=24h left) reach the lock screen through this,
    // on top of the channel event. The notification identifier IS the alert
    // id, so a resend replaces the banner instead of stacking a second one.
    // Every notify is acked, duplicates included; shown=false when iOS would
    // not show it, with a reason: "no_permission" and "empty" are final,
    // "add_failed" is transient and the daemon resends it. This path NEVER
    // asks for permission: the rest timer asks in context, a daemon push is
    // not a context.
    //
    // A clock push (phone-sign-<tier>:<signature>) supersedes every older
    // clock banner (an urgent -> critical escalation replaces instead of
    // stacking) and the local 24h "Sideload clock" ping, which would say the
    // same thing at the same moment. Signing.clearResolvedDaemonAlerts drops
    // the lot once a re-sign lands.

    static let clockNotifyPrefix = "phone-sign-"

    /// Not private: the DEBUG demo (HR_DEMO_NOTIFY) drives this exact path.
    func handleNotify(_ payload: [String: Any]) {
        guard let id = payload["id"] as? String, !id.isEmpty else {
            rlog("notify without an id; dropped (nothing to ack)")
            return
        }
        let title = (payload["title"] as? String) ?? ""
        let body = (payload["body"] as? String) ?? ""
        let level = (payload["level"] as? String) == "critical" ? "critical" : "loud"
        let center = UNUserNotificationCenter.current()
        center.getNotificationSettings { [weak self] settings in
            let allowed = settings.authorizationStatus == .authorized
                || settings.authorizationStatus == .provisional
            guard allowed, !(title.isEmpty && body.isEmpty) else {
                let reason = allowed ? "empty" : "no_permission"
                rlog("notify \(id): not shown (\(reason))")
                DispatchQueue.main.async { self?.ackNotify(id, shown: false, reason: reason) }
                return
            }
            let content = UNMutableNotificationContent()
            let base = title.isEmpty ? "elpabl0s" : title
            // No Time Sensitive entitlement on a free personal team, so the
            // level shows in the words: critical = the phone leg dies within
            // 8h or already has.
            content.title = level == "critical" ? "Urgent: \(base)" : base
            content.body = body
            content.sound = .default
            // .active, never .timeSensitive: a free personal team cannot
            // carry the Time Sensitive entitlement.
            content.interruptionLevel = .active
            content.relevanceScore = level == "critical" ? 1.0 : 0.8
            content.threadIdentifier = "daemon-notify"
            // Marks it for the foreground presenter (banner + sound).
            content.userInfo = ["daemon_notify": level]
            let request = UNNotificationRequest(identifier: id, content: content, trigger: nil)
            center.add(request) { err in
                if let err = err { rlog("notify \(id): add failed: \(err.localizedDescription)") }
                if err == nil, id.hasPrefix(Self.clockNotifyPrefix) {
                    Self.supersedeClockBanners(center: center, keeping: id)
                }
                DispatchQueue.main.async {
                    self?.ackNotify(id, shown: err == nil, reason: err == nil ? nil : "add_failed")
                }
            }
        }
    }

    /// Older clock banners and the local 24h ping go once a clock push landed.
    private static func supersedeClockBanners(center: UNUserNotificationCenter, keeping id: String) {
        center.removePendingNotificationRequests(withIdentifiers: [Signing.dayBeforeNoteId])
        center.getDeliveredNotifications { delivered in
            let stale = delivered.map(\.request.identifier).filter {
                $0 == Signing.dayBeforeNoteId || ($0.hasPrefix(Self.clockNotifyPrefix) && $0 != id)
            }
            if !stale.isEmpty { center.removeDeliveredNotifications(withIdentifiers: stale) }
        }
    }

    private func ackNotify(_ id: String, shown: Bool, reason: String?) {
        var ack: [String: Any] = ["type": "notify_ack", "id": id, "shown": shown]
        if let reason = reason { ack["reason"] = reason }
        socket.sendJSON(ack)
    }

    // ── BleLegDelegate ───────────────────────────────────────────────

    /// iOS relaunched us for a BLE event (state restoration): boot() never
    /// runs on a background relaunch, so bring the socket up here. During a
    /// yield this is load-bearing: the hello reaches the daemon inside the
    /// wake window and its disarm verdict keeps the radio dark.
    func bleDidRestore() {
        guard !Demo.active, Settings.shared.configured else { return }
        if YieldState.active && mode != .disarmed { applyMode(.disarmed) }
        socket.start()
    }

    func bleFrame(_ raw: Data) {
        // A frame while parked means the standdown anchor fired: the band
        // left the mac and this phone caught it. Promote locally, capture-
        // first; the daemon confirms with a resume on its next tick.
        if mode == .standdown {
            rlog("parked anchor fired; capture resumed")
            mode = .active
        }
        socket.sendJSON([
            "type": "hr",
            "ts": Int(Date().timeIntervalSince1970 * 1000),
            "raw": raw.base64EncodedString(),
        ])
        frames += 1
        if let parsed = HrLocal.parse(raw), parsed.contact != false {
            bpm = parsed.bpm
            lastFrameAt = Date()
            LiveActivityController.shared.update(bpm: parsed.bpm)
        }
    }

    func bleStatus(connected: Bool, device: String?) {
        guard !Demo.active else { return }
        bandConnected = connected
        if connected { bandName = device }
        if !connected {
            bpm = nil
            LiveActivityController.shared.update(bpm: nil)
        }
        socket.setDevice(device)
        var status: [String: Any] = ["type": "status", "connected": connected]
        if let device = device { status["device"] = device }
        socket.sendJSON(status)
    }

    func blePhase(_ phase: BleLeg.Phase) {
        guard !Demo.active else { return }
        blePhase = phase
    }
}
