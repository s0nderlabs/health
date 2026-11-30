// The Food tab's state: today's meals from the daemon, plus a PERSISTED
// outbox so a capture is never lost. A meal photo or a quick-text item goes
// to disk first, then POSTs to the daemon (POST /meal, idempotent on the
// client id); it leaves the outbox only on a 200. No tailnet at the hawker
// stall, app killed mid-upload, daemon restarting: the entry waits and goes
// out on the next connect, still stamped with when it was eaten.
//
// Estimation happens in Claude's session (the daemon raises meal.logged); the
// daemon pushes meals_updated when an estimate lands and this store refetches.
// Photos are rendered through UIGraphicsImageRenderer before upload: that
// bakes the orientation into the pixels and carries NO metadata (no GPS, no
// device, no timestamp), and the daemon strips again on its side anyway.

import Foundation
import ImageIO
import SwiftUI
import UIKit
import UserNotifications

// ── wire types (GET /meals) ───────────────────────────────────────

struct FoodDay: Codable, Equatable {
    let date: String
    let today: String
    let meals: [FoodMeal]
    let totals: FoodTotals
    let complete: Bool?
    let targets: FoodTargets
    let baseline: FoodBaseline
    let weight: FoodWeight?
    /// WHOOP burn and, once calibrated, the energy balance. Optional on the
    /// wire: older daemons send none and the tab simply shows no energy row.
    /// Decoded LOSSY (see init(from:) below): a malformed energy object drops
    /// only the energy row, never the whole day.
    var energy: FoodEnergy? = nil
    /// The daemon's food.rollover_hour (local hour the food day starts).
    /// Optional: older daemons do not send it.
    var rollover_hour: Int? = nil
}

extension FoodDay {
    /// Every field as synthesized, except energy: a present-but-malformed
    /// object (a missing key, a type drift in a future daemon) becomes nil.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        date = try c.decode(String.self, forKey: .date)
        today = try c.decode(String.self, forKey: .today)
        meals = try c.decode([FoodMeal].self, forKey: .meals)
        totals = try c.decode(FoodTotals.self, forKey: .totals)
        complete = try c.decodeIfPresent(Bool.self, forKey: .complete)
        targets = try c.decode(FoodTargets.self, forKey: .targets)
        baseline = try c.decode(FoodBaseline.self, forKey: .baseline)
        weight = try c.decodeIfPresent(FoodWeight.self, forKey: .weight)
        energy = (try? c.decodeIfPresent(FoodEnergy.self, forKey: .energy)) ?? nil
        rollover_hour = (try? c.decodeIfPresent(Int.self, forKey: .rollover_hour)) ?? nil
    }
}

struct FoodMeal: Codable, Equatable, Identifiable {
    let id: Int
    let source: String // app | chat
    let status: String // pending | estimated
    let eaten_at: String
    let label: String?
    let note: String?
    let confidence: String?
    let revision: Int
    let kcal: Double?
    let kcal_lo: Double?
    let kcal_hi: Double?
    let protein_g: Double?
    let fix_text: String?
    let items: [FoodItem]
    let photos: [FoodPhoto]

    var pending: Bool { status == "pending" }
    var title: String { label ?? note ?? "Meal" }
}

struct FoodItem: Codable, Equatable {
    let name: String
    let grams: Double?
    let kcal: Double
    let kcal_lo: Double
    let kcal_hi: Double
    let protein_g: Double
    let preset_slug: String?
}

struct FoodPhoto: Codable, Equatable {
    let n: Int
    let url: String?
    let thumb_url: String?
}

struct FoodTotals: Codable, Equatable {
    let kcal: Double
    let kcal_lo: Double
    let kcal_hi: Double
    let protein_g: Double
    let estimated: Int
    let pending: Int
}

struct FoodTargets: Codable, Equatable {
    let protein_g: Double
    let kcal: Double?
    /// The budget was accepted while the baseline was provisional (a
    /// confounder window open). Optional: older daemons omit it.
    var kcal_provisional: Bool? = nil
}

struct FoodBaseline: Codable, Equatable {
    let ready: Bool
    let complete_days: Int
    let days_needed: Int
    let weigh_ins: Int
    let weigh_ins_needed: Int
    /// provisional (a confounder window is open: no budget suggested) |
    /// collecting | ready. Optional: older daemons omit it.
    var status: String? = nil
    /// While provisional: the binding window's last day (YYYY-MM-DD).
    var provisional_until: String? = nil
}

struct FoodWeight: Codable, Equatable {
    let kg: Double
    let at: String
    let fat_pct: Double?
}

/// day.energy (daemon contract). balance = intake - burn * factor, so a
/// negative balance is a deficit. balance_* are null while uncalibrated or
/// with no burn; so_far marks today's in-progress cycle (never projected).
struct FoodEnergy: Codable, Equatable {
    let burn_kcal: Double?
    let calibrated: Bool
    let factor: Double?
    let balance_kcal: Double?
    let balance_lo: Double?
    let balance_hi: Double?
    let so_far: Bool
    let coverage: String // full | partial | none (kept as a string: unknown values never break decoding)
    let note: String?
    /// The factor was fitted while a confounder window was open. Additive to
    /// the contract: older daemons omit it.
    var provisional: Bool? = nil
}

/// One past day in GET /meals/history (newest first, only days with a meal).
struct FoodHistoryDay: Codable, Equatable, Identifiable {
    let date: String
    let kcal: Double?
    let kcal_target: Double?
    let protein_g: Double?
    let protein_target_g: Double?
    let meals: Int
    let photos: Int
    let cover_thumb_url: String?
    let complete: Bool

    var id: String { date }
}

struct FoodHistory: Codable { let days: [FoodHistoryDay] }

// ── outbox ────────────────────────────────────────────────────────

struct OutboxEntry: Codable, Identifiable, Equatable {
    /// meal: a new capture; fix: a correction line; photos: more photos for
    /// an already-logged meal (POST /meal/photos, idempotent on the id).
    enum Kind: String, Codable { case meal, fix, photos }
    let id: String // = client_id: the daemon dedupes retries on it
    let kind: Kind
    let createdAt: Date
    var note: String?
    /// 0.20.1 and older: ONE photo. Still decoded and sent, so an entry
    /// queued before the update goes out after it; new entries never set it.
    var photoFile: String?
    /// File names under the outbox dir, in the order he picked them (the
    /// first is the meal's cover). Up to FoodStore.maxPhotos.
    var photoFiles: [String]?
    var mealId: Int? // fix and photos only
    var attempts = 0
    var lastError: String?
    /// A capture whose photos are still being written (this many): its slot
    /// in the outbox is taken at the tap, so captures keep their order and
    /// their tap time, but flush() skips it until the files are on disk.
    var staging: Int? = nil
    /// After a failed send: not retried by the timer before this (a
    /// foreground, a reconnect or Send now go at once). Others in the queue
    /// still go meanwhile: one failing entry never blocks the rest.
    var nextTry: Date? = nil

    /// Every staged photo, an old single-photo entry included.
    var files: [String] { photoFiles ?? photoFile.map { [$0] } ?? [] }
}

/// Something in flight that can be cut off (a URLSessionTask in the app).
protocol FoodCancellable { func cancel() }
extension URLSessionTask: FoodCancellable {}

/// What a queued row shows (FoodStore.queueState).
enum FoodQueueState: Equatable {
    case preparing // photos still being written
    /// A request is on the wire; past `stuckAfter` it reads as stuck (Send again).
    case sending(since: Date, stuckAfter: TimeInterval)
    /// Not sent yet (another one is going first).
    case waiting
    /// Tried, not sent: why; retried on its own or by Send now.
    case failed(String)
}

final class FoodStore: ObservableObject {
    @Published var day: FoodDay?
    @Published var outbox: [OutboxEntry] = []
    @Published var error: String?
    @Published var loading = false
    @Published var fetchedAt: Date?
    /// Past days, newest first (GET /meals/history); nil until loaded.
    @Published var history: [FoodHistoryDay]?
    @Published var historyError: String?

    /// The entry whose request is on the wire, and since when. A hard
    /// deadline (watchdog) ends every send, so this can never stay set: a
    /// request that hangs (the app suspended mid-upload, the in-app tunnel's
    /// sockets reclaimed) used to freeze the whole outbox on "sending…".
    @Published private(set) var inFlight: String?
    @Published private(set) var inFlightSince: Date?
    private var current: (id: String, token: UUID, task: FoodCancellable?)?
    private var watchdog: DispatchWorkItem?
    /// Send now: this entry goes next.
    private var preferred: String?
    private var retry: DispatchWorkItem?
    /// The network leg, swappable in tests: (request, deadline, completion).
    var transport: (URLRequest, TimeInterval, @escaping (Data?, URLResponse?, Error?) -> Void) -> FoodCancellable = FoodStore.liveTransport
    var isConfigured: () -> Bool = { Settings.shared.configured }
    var urlFor: (String) -> URL? = { Settings.shared.foodURL(path: $0) }
    /// The whole-send deadline for an entry with this many photos.
    var deadline: (Int) -> TimeInterval = { photos in min(90 + 30 * Double(photos), 270) }
    /// A failed send waits this long before the timer retries it.
    var backoff: TimeInterval = 20
    /// meal id -> last seen revision, to spot an estimate landing.
    private var seenRevisions: [Int: Int] = [:]
    /// Decoded photos by daemon path. NSCache evicts under memory pressure
    /// and caps the total, so a relay that lives in the background for days
    /// never hoards full-size bitmaps.
    private let images: NSCache<NSString, UIImage> = {
        let c = NSCache<NSString, UIImage>()
        c.totalCostLimit = 48 * 1024 * 1024
        return c
    }()
    private var imageWaiters: [String: [(UIImage?) -> Void]] = [:]

    private static let cacheKey = "food_day_cache_v1"
    private static let maxEdge: CGFloat = 1568
    /// The daemon's cap (src/photos.ts PHOTO_MAX_PER_MEAL).
    static let maxPhotos = 6

    static var dir: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return base.appendingPathComponent("food", isDirectory: true)
    }

    private static var outboxFile: URL { dir.appendingPathComponent("outbox.json") }
    static func photoURL(_ name: String) -> URL { dir.appendingPathComponent(name) }

    /// Tests pass persistent:false: nothing read from or written to the
    /// app's real outbox file (a test entry must never reach his food log).
    private let persistent: Bool

    init(persistent: Bool = true) {
        self.persistent = persistent
        try? FileManager.default.createDirectory(at: Self.dir, withIntermediateDirectories: true)
        if persistent, let data = try? Data(contentsOf: Self.outboxFile),
           let saved = try? JSONDecoder().decode([OutboxEntry].self, from: data) {
            outbox = saved.compactMap(Self.recovered)
        }
        // Cached day only if it is still today: yesterday's ring at 08:00 is a lie.
        if let data = UserDefaults.standard.data(forKey: Self.cacheKey),
           let cached = try? JSONDecoder().decode(FoodDay.self, from: data),
           cached.date == Self.localFoodDay() {
            day = cached
            for m in cached.meals { seenRevisions[m.id] = m.revision }
        }
    }

    /// The phone's guess at the food day, only for the cache check and day
    /// labels; the daemon's `today` is authoritative once fetched. The hour is
    /// the daemon's last sent rollover_hour (03:00 until one arrives).
    static func localFoodDay(_ date: Date = Date()) -> String {
        FoodFormat.dayParser.string(from: date.addingTimeInterval(-Double(rolloverHour) * 3600))
    }

    static let rolloverKey = "food.rolloverHour"
    static let defaultRolloverHour = 3
    /// The daemon's accepted range (food.rollover_hour 0-12).
    static let validRollover = 0...12
    static var rolloverHour: Int {
        let h = UserDefaults.standard.object(forKey: rolloverKey) as? Int
        return h.flatMap { validRollover.contains($0) ? $0 : nil } ?? defaultRolloverHour
    }

    /// Remember the daemon's hour (only a sane one; nil = an older daemon).
    static func noteRollover(_ hour: Int?) {
        guard let h = hour, validRollover.contains(h) else { return }
        UserDefaults.standard.set(h, forKey: rolloverKey)
    }

    /// Today's food day: the daemon's once fetched, else the phone's guess.
    var today: String { day?.today ?? Self.localFoodDay() }

    /// An entry the app was killed while staging: whatever photos made it to
    /// disk (each write is atomic, so a file is whole or absent) go with it;
    /// nothing at all (no note, no photo) drops it.
    private static func recovered(_ saved: OutboxEntry) -> OutboxEntry? {
        guard let n = saved.staging else { return saved }
        var e = saved
        let names = (0..<n).map { stagedName(e.id, $0) }
            .filter { FileManager.default.fileExists(atPath: photoURL($0).path) }
        e.staging = nil
        e.photoFiles = names.isEmpty ? nil : names
        return e.note != nil || !names.isEmpty ? e : nil
    }

    // ── reads ───────────────────────────────────────────────────────

    func refresh() {
        guard !Demo.active, let url = Settings.shared.foodURL(path: "/meals") else { return }
        loading = true
        Settings.shared.fetch(url) { [weak self] data, response, err in
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.loading = false
                if let err = err {
                    self.error = "Food log unreachable: \(err.localizedDescription)"
                    return
                }
                let status = (response as? HTTPURLResponse)?.statusCode ?? 0
                guard status == 200, let data = data,
                      let decoded = try? JSONDecoder().decode(FoodDay.self, from: data) else {
                    self.error = status == 404
                        ? "This daemon has no food log yet (update the health plugin)."
                        : "Food log read failed (\(status))."
                    return
                }
                Self.noteRollover(decoded.rollover_hour)
                self.noticeEstimates(decoded)
                self.day = decoded
                self.fetchedAt = Date()
                self.error = nil
                UserDefaults.standard.set(data, forKey: Self.cacheKey)
            }
        }
    }

    /// An estimate landed (a meal's revision went up) while the app is in the
    /// background: one local notification with the number, so he does not
    /// have to reopen the app to see it.
    private func noticeEstimates(_ fresh: FoodDay) {
        defer { for m in fresh.meals { seenRevisions[m.id] = m.revision } }
        guard UIApplication.shared.applicationState != .active else { return }
        for m in fresh.meals where !m.pending {
            guard let before = seenRevisions[m.id], m.revision > before else { continue }
            let content = UNMutableNotificationContent()
            content.title = m.title
            content.body = "\(FoodFormat.kcalLine(m.kcal, m.kcal_lo, m.kcal_hi)) · \(FoodFormat.grams(m.protein_g)) protein"
            content.sound = nil
            let req = UNNotificationRequest(identifier: "meal-\(m.id)-\(m.revision)", content: content, trigger: nil)
            UNUserNotificationCenter.current().add(req)
        }
    }

    /// A meal photo (thumb or full), fetched through the tunnel once and kept
    /// in memory. Daemon photo URLs are immutable per (meal, n), so no expiry.
    func image(for path: String, completion: @escaping (UIImage?) -> Void) {
        if let hit = images.object(forKey: path as NSString) {
            completion(hit)
            return
        }
        if Demo.active {
            completion(DemoFood.image(path))
            return
        }
        if imageWaiters[path] != nil {
            imageWaiters[path]?.append(completion)
            return
        }
        imageWaiters[path] = [completion]
        guard let url = Settings.shared.foodURL(path: path) else {
            finishImage(path, nil)
            return
        }
        Settings.shared.fetch(url) { [weak self] data, response, _ in
            let ok = (response as? HTTPURLResponse)?.statusCode == 200
            let img = ok ? data.flatMap { UIImage(data: $0) } : nil
            DispatchQueue.main.async { self?.finishImage(path, img) }
        }
    }

    private func finishImage(_ path: String, _ img: UIImage?) {
        if let img = img {
            let cost = Int(img.size.width * img.size.height * img.scale * img.scale * 4)
            images.setObject(img, forKey: path as NSString, cost: cost)
        }
        let waiters = imageWaiters.removeValue(forKey: path) ?? []
        waiters.forEach { $0(img) }
    }

    // ── writes (via the outbox) ─────────────────────────────────────

    /// A capture: up to six photos (in order, the first is the cover) and/or
    /// one-line note. The entry takes its outbox slot AT THE TAP (its id and
    /// createdAt are the tap's, so captures keep their order however long
    /// their photos take); the photos are redrawn and written off the main
    /// thread (six at once would stall Send), then the entry is flushed.
    func log(photos: [UIImage], note: String?) {
        let trimmed = note?.trimmingCharacters(in: .whitespacesAndNewlines)
        let note = (trimmed?.isEmpty ?? true) ? nil : trimmed
        let shots = Array(photos.prefix(Self.maxPhotos))
        guard note != nil || !shots.isEmpty else { return }
        var entry = OutboxEntry(id: UUID().uuidString, kind: .meal, createdAt: Date())
        entry.note = note
        entry.staging = shots.isEmpty ? nil : shots.count
        outbox.append(entry)
        persistOutbox()
        Self.askNotificationsOnce()
        guard !shots.isEmpty else { return flush() }
        let id = entry.id
        DispatchQueue.global(qos: .userInitiated).async {
            let staged = Self.stage(photos: shots, id: id)
            DispatchQueue.main.async { self.staged(id, staged, of: shots.count) }
        }
    }

    /// A capture's photos are on disk (or some failed): fill its slot and send.
    private func staged(_ id: String, _ s: Staged, of total: Int) {
        guard let i = outbox.firstIndex(where: { $0.id == id }) else {
            // Discarded while its photos were being written: drop them too.
            for f in s.names { try? FileManager.default.removeItem(at: Self.photoURL(f)) }
            return
        }
        let hasNote = outbox[i].note != nil
        if s.failed > 0 {
            // Never lose a capture silently: say so (the rest still goes).
            rlog("food: could not stage \(s.failed) of \(total) photos: \(s.reason)")
            let these = total == 1 ? "that photo" : "those photos"
            if s.failed < total {
                error = "Couldn't save \(s.failed) of \(total) photos on the phone; the rest went."
            } else if hasNote {
                error = "Couldn't save \(these) on the phone (\(s.reason)); your note was sent without \(total == 1 ? "it" : "them")."
            } else {
                error = "Couldn't save \(these) on the phone (\(s.reason)). Try again, or type what you had."
            }
        }
        outbox[i].staging = nil
        outbox[i].photoFiles = s.names.isEmpty ? nil : s.names
        if !hasNote && s.names.isEmpty { outbox.remove(at: i) }
        persistOutbox()
        flush()
    }

    /// Photos for a meal already logged (from its detail): staged like a
    /// capture, queued as ONE entry whose id is the client_id the daemon
    /// dedupes on (a retry reuses it), sent as POST /meal/photos.
    func addPhotos(mealId: Int, photos: [UIImage]) {
        let id = UUID().uuidString
        let shots = Array(photos.prefix(Self.maxPhotos))
        guard !shots.isEmpty else { return }
        DispatchQueue.global(qos: .userInitiated).async {
            let s = Self.stage(photos: shots, id: id)
            DispatchQueue.main.async {
                if s.failed > 0 {
                    rlog("food: could not stage \(s.failed) of \(shots.count) added photos: \(s.reason)")
                    self.error = "Couldn't save \(s.failed) of \(shots.count) photos on the phone"
                        + (s.names.isEmpty ? " (\(s.reason))." : "; the rest went.")
                }
                guard !s.names.isEmpty else { return }
                var entry = OutboxEntry(id: id, kind: .photos, createdAt: Date())
                entry.mealId = mealId
                entry.photoFiles = s.names
                self.outbox.append(entry)
                self.persistOutbox()
                self.flush()
            }
        }
    }

    private typealias Staged = (names: [String], failed: Int, reason: String)

    private static func stagedName(_ id: String, _ i: Int) -> String { "\(id)-\(i).jpg" }

    /// Every photo prepared and written under the outbox dir as <id>-<i>.jpg,
    /// in order. Off the main thread. Returns what landed and what did not.
    private static func stage(photos: [UIImage], id: String) -> Staged {
        var names: [String] = []
        var failed = 0
        var reason = ""
        for (i, photo) in photos.enumerated() {
            let name = stagedName(id, i)
            do {
                guard let jpeg = prepare(photo) else { throw CocoaError(.fileWriteUnknown) }
                try jpeg.write(to: photoURL(name), options: .atomic)
                names.append(name)
            } catch {
                failed += 1
                reason = error.localizedDescription
            }
        }
        return (names, failed, reason)
    }

    /// Photos still on their way to a logged meal (the outbox's adds).
    func sendingPhotos(for mealId: Int) -> Int {
        outbox.filter { $0.kind == .photos && $0.mealId == mealId }.reduce(0) { $0 + $1.files.count }
    }

    /// Past days with at least one meal, newest first.
    /// Past days only (the daemon sends days before today; an older daemon
    /// also sent today, which must never open read-only).
    func loadHistory(days: Int = 60) {
        if Demo.active {
            history = DemoFood.history().filter { $0.date != today }
            return
        }
        guard let url = Settings.shared.foodURL(path: "/meals/history?days=\(days)") else {
            historyError = "Not configured."
            return
        }
        Settings.shared.fetch(url) { [weak self] data, response, err in
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            let decoded = status == 200 ? data.flatMap { try? JSONDecoder().decode(FoodHistory.self, from: $0) } : nil
            DispatchQueue.main.async {
                guard let self = self else { return }
                if let d = decoded {
                    self.history = d.days.filter { $0.date != self.today }
                    self.historyError = nil
                } else {
                    self.historyError = err != nil ? "History unreachable: \(err!.localizedDescription)"
                        : status == 404 ? "This daemon has no meal history yet (update the health plugin)."
                        : "History read failed (\(status))."
                }
            }
        }
    }

    /// One past day's meals (GET /meals?date=), read-only.
    func loadDay(_ date: String, done: @escaping (FoodDay?, String?) -> Void) {
        if Demo.active {
            done(DemoFood.pastDay(date), nil)
            return
        }
        guard let url = Settings.shared.foodURL(path: "/meals?date=\(date)") else { return done(nil, "Not configured.") }
        Settings.shared.fetch(url) { data, response, err in
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            let day = status == 200 ? data.flatMap { try? JSONDecoder().decode(FoodDay.self, from: $0) } : nil
            DispatchQueue.main.async {
                done(day, day != nil ? nil : err.map { "Unreachable: \($0.localizedDescription)" } ?? "Read failed (\(status)).")
            }
        }
    }

    /// A correction line for an existing meal (raises meal.amended daemon-side).
    func fix(mealId: Int, text: String) {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return }
        var entry = OutboxEntry(id: UUID().uuidString, kind: .fix, createdAt: Date())
        entry.mealId = mealId
        entry.note = t
        outbox.append(entry)
        persistOutbox()
        flush()
    }

    /// Drop an entry by hand (behind a confirm in the list). One on the wire
    /// is cut off first, so its late answer can never act on a gone entry.
    func discard(_ id: String) {
        var cut = false
        if let c = current, c.id == id {
            cancelByHand(c.token)
            cut = true
        }
        if let e = outbox.first(where: { $0.id == id }) {
            for f in e.files { try? FileManager.default.removeItem(at: Self.photoURL(f)) }
        }
        outbox.removeAll { $0.id == id }
        persistOutbox()
        if cut { flush() } // the rest of the queue goes on
    }

    /// Send everything queued, oldest first, one at a time, skipping a capture
    /// whose photos are still being written (its staging calls flush again)
    /// and one waiting out its backoff. Safe to call from any trigger
    /// (capture, pull-to-refresh, the retry timer).
    func flush() {
        guard !Demo.active, inFlight == nil, isConfigured() else { return }
        let now = Date()
        // Entries for one logged meal (fixes, photo adds) go strictly in order:
        // the daemon keeps the LAST fix it applies, so a backed-off older fix
        // must never land after a newer one. Unrelated entries never wait.
        var seenMeals = Set<Int>()
        var ready: [OutboxEntry] = []
        for e in outbox {
            let mealId = e.kind == .meal ? nil : e.mealId
            defer { if let m = mealId { seenMeals.insert(m) } }
            if let m = mealId, seenMeals.contains(m) { continue }
            if e.staging == nil, e.nextTry.map({ $0 <= now }) ?? true { ready.append(e) }
        }
        guard let next = ready.first(where: { $0.id == preferred }) ?? ready.first else { return scheduleRetry() }
        preferred = nil
        retry?.cancel()
        let token = UUID()
        current = (next.id, token, nil)
        inFlight = next.id
        inFlightSince = now
        // Finish the upload even if he pockets the phone right after the
        // shot; when iOS ends that grace, cut the request off rather than let
        // it hang across the suspension (it goes again on the next foreground).
        var bg: UIBackgroundTaskIdentifier = .invalid
        bg = UIApplication.shared.beginBackgroundTask(withName: "food-upload") { [weak self] in
            self?.abort(token, "interrupted (the app went to the background)", reflush: false, backoff: false)
            if bg != .invalid {
                UIApplication.shared.endBackgroundTask(bg)
                bg = .invalid
            }
        }
        let limit = deadline(next.files.count)
        let task = send(next, deadline: limit) { [weak self] outcome in
            DispatchQueue.main.async {
                if bg != .invalid {
                    UIApplication.shared.endBackgroundTask(bg)
                    bg = .invalid
                }
                self?.finished(token, outcome)
            }
        }
        if current?.token == token { current?.task = task }
        let w = DispatchWorkItem { [weak self] in self?.abort(token, "timed out") }
        watchdog = w
        DispatchQueue.main.asyncAfter(deadline: .now() + limit + 5, execute: w)
    }

    /// The foreground / reconnect trigger: backoffs are lifted (the network
    /// may be back) and everything queued goes now.
    func retryAll() {
        var changed = false
        for i in outbox.indices where outbox[i].nextTry != nil {
            outbox[i].nextTry = nil
            changed = true
        }
        if changed { persistOutbox() }
        flush()
    }

    /// Send now (the row's button): this entry goes next, at once. Whatever
    /// is on the wire is cut off by hand (no failed attempt counted): this
    /// entry itself is sent again, another one goes right after it. The
    /// daemon dedupes on the entry's id, so a resend never logs twice.
    func sendNow(_ id: String) {
        guard let i = outbox.firstIndex(where: { $0.id == id }), outbox[i].staging == nil else { return }
        outbox[i].nextTry = nil
        persistOutbox()
        preferred = id
        if let c = current { cancelByHand(c.token) }
        flush()
    }

    /// HR_DEMO only: show this entry on the wire since `since`.
    func demoSending(_ id: String, since: Date) {
        inFlight = id
        inFlightSince = since
    }

    /// What the row for this entry shows.
    func queueState(_ e: OutboxEntry) -> FoodQueueState {
        if e.staging != nil { return .preparing }
        if inFlight == e.id { return .sending(since: inFlightSince ?? Date(), stuckAfter: stuckAfter(e)) }
        if e.attempts > 0 { return .failed(e.lastError ?? "not sent") }
        return .waiting
    }

    /// When a send on the wire starts to read as stuck: half its deadline, so
    /// a slow six-photo upload is never cut off while it is still healthy.
    func stuckAfter(_ e: OutboxEntry) -> TimeInterval { deadline(e.files.count) / 2 }

    /// A hand action (Send again, Discard) cuts the send off: not a failure,
    /// so no attempt is counted and nothing is written; the caller goes on.
    private func cancelByHand(_ token: UUID) {
        guard let c = current, c.token == token else { return }
        rlog("food: send \(c.id.prefix(8)) cut off by hand")
        current = nil
        watchdog?.cancel()
        watchdog = nil
        inFlight = nil
        inFlightSince = nil
        c.task?.cancel()
    }

    /// End the send `token` as failed without waiting for its answer, then
    /// cut the request off (its late completion finds a newer token and is
    /// ignored).
    private func abort(_ token: UUID, _ why: String, reflush: Bool = true, backoff: Bool = true) {
        guard let c = current, c.token == token else { return }
        rlog("food: send \(c.id.prefix(8)) \(why)")
        finished(token, .failed(why), reflush: reflush, backoff: backoff)
        c.task?.cancel()
    }

    /// One send's outcome, applied once (a watchdog abort and the real answer
    /// can race: the first one wins).
    private func finished(_ token: UUID, _ outcome: Outcome, reflush: Bool = true, backoff: Bool = true) {
        guard let c = current, c.token == token else { return }
        current = nil
        watchdog?.cancel()
        watchdog = nil
        inFlight = nil
        inFlightSince = nil
        let entry = outbox.first(where: { $0.id == c.id })
        switch outcome {
        case .sent:
            discard(c.id)
            refresh()
        case .rejected(let why):
            // The daemon refused the entry itself (400): retrying can never
            // succeed, so drop it and say why.
            let kind = entry?.kind
            error = "A queued \(kind == .fix ? "fix" : kind == .photos ? "photo add" : "meal") was refused: \(why)"
            discard(c.id)
        case .failed(let why):
            if let i = outbox.firstIndex(where: { $0.id == c.id }) {
                outbox[i].attempts += 1
                outbox[i].lastError = why
                outbox[i].nextTry = backoff ? Date().addingTimeInterval(self.backoff) : nil
                persistOutbox()
            }
        }
        if reflush { flush() }
    }

    /// Wake for the earliest backoff still pending (none: nothing to do).
    private func scheduleRetry() {
        retry?.cancel()
        guard let due = outbox.filter({ $0.staging == nil }).compactMap(\.nextTry).min() else { return }
        let work = DispatchWorkItem { [weak self] in self?.flush() }
        retry = work
        DispatchQueue.main.asyncAfter(deadline: .now() + max(1, due.timeIntervalSinceNow), execute: work)
    }

    private enum Outcome { case sent, rejected(String), failed(String) }

    /// The live network leg: the current route's session, with this send's
    /// own limits (never the WebSocket's year-long resource timeout).
    static func liveTransport(_ req: URLRequest, _ deadline: TimeInterval,
                              _ done: @escaping (Data?, URLResponse?, Error?) -> Void) -> FoodCancellable {
        let cfg = Settings.shared.sessionConfiguration()
        cfg.timeoutIntervalForRequest = 60
        cfg.timeoutIntervalForResource = deadline
        return TailnetTunnel.send(req, configuration: cfg, completion: done)
    }

    @discardableResult
    private func send(_ e: OutboxEntry, deadline: TimeInterval, done: @escaping (Outcome) -> Void) -> FoodCancellable? {
        let path = e.kind == .fix ? "/meal/fix" : e.kind == .photos ? "/meal/photos" : "/meal"
        guard let url = urlFor(path) else {
            done(.failed("not configured"))
            return nil
        }
        var body: [String: Any] = [:]
        switch e.kind {
        case .meal:
            body["client_id"] = e.id
            body["captured_at"] = ISO8601DateFormatter().string(from: e.createdAt)
            if let note = e.note { body["note"] = note }
            // Always the array form, in his order (the daemon takes body.photos
            // or the old body.photo; an old single-photo entry goes as [one]).
            guard let photos = Self.encodedPhotos(e) else {
                done(.rejected("photo file missing"))
                return nil
            }
            if !photos.isEmpty { body["photos"] = photos }
        case .fix:
            body["meal_id"] = e.mealId ?? 0
            body["text"] = e.note ?? ""
        case .photos:
            body["meal_id"] = e.mealId ?? 0
            body["client_id"] = e.id
            guard let photos = Self.encodedPhotos(e) else {
                done(.rejected("photo file missing"))
                return nil
            }
            body["photos"] = photos
        }
        var req = URLRequest(url: url, timeoutInterval: 60)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "content-type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        return transport(req, deadline) { data, response, err in
            if let err = err {
                done(.failed(err.localizedDescription))
                return
            }
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            switch status {
            case 200: done(.sent)
            case 400:
                let msg = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }?["error"] as? String
                done(.rejected(msg ?? "bad request"))
            default: done(.failed("HTTP \(status)"))
            }
        }
    }

    /// An entry's staged photos as base64, in order; nil if a file is gone.
    private static func encodedPhotos(_ e: OutboxEntry) -> [String]? {
        var out: [String] = []
        for f in e.files {
            guard let data = try? Data(contentsOf: photoURL(f)) else { return nil }
            out.append(data.base64EncodedString())
        }
        return out
    }

    private func persistOutbox() {
        guard persistent else { return }
        if let data = try? JSONEncoder().encode(outbox) {
            try? data.write(to: Self.outboxFile, options: .atomic)
        }
    }

    /// Marks a UIImage that came out of render(_:), so staging can skip a
    /// second redraw (the mark lives only on that object, never in a file).
    private static var renderedKey: UInt8 = 0

    /// Long edge capped at the daemon's 1568, orientation baked into the
    /// pixels, ZERO metadata: a fresh bitmap carries no GPS, device or
    /// timestamp, so jpegData of it is clean.
    static func render(_ image: UIImage) -> UIImage {
        let size = image.size
        let scale = min(1, maxEdge / max(size.width, size.height))
        let target = CGSize(width: (size.width * scale).rounded(), height: (size.height * scale).rounded())
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        let rendered = UIGraphicsImageRenderer(size: target, format: format).image { _ in
            image.draw(in: CGRect(origin: .zero, size: target))
        }
        objc_setAssociatedObject(rendered, &renderedKey, true, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        return rendered
    }

    /// The upload's JPEG. An image render(_:) already produced at the upload
    /// size is encoded as is (no second redraw); anything else is rendered.
    static func prepare(_ image: UIImage) -> Data? {
        let rendered = objc_getAssociatedObject(image, &renderedKey) as? Bool == true
            && max(image.size.width, image.size.height) <= maxEdge && image.scale == 1
        return (rendered ? image : render(image)).jpegData(compressionQuality: 0.72)
    }

    /// A picked photo, decoded straight to at most the upload's long edge
    /// (ImageIO thumbnails never decode the full 12 MP frame), orientation
    /// applied: six photos in the compose sheet stay a few MB, not hundreds.
    static func downscaled(_ data: Data) -> UIImage? {
        guard let src = CGImageSourceCreateWithData(data as CFData, nil) else { return UIImage(data: data) }
        let opts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxEdge,
        ]
        guard let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, opts as CFDictionary) else { return UIImage(data: data) }
        return UIImage(cgImage: cg)
    }

    /// A camera shot brought down to the upload's long edge (same reason),
    /// through render(_:): staging then encodes it without drawing it again.
    static func downscaled(_ image: UIImage) -> UIImage { render(image) }

    private static func askNotificationsOnce() {
        let key = "food_notif_asked_v1"
        guard !UserDefaults.standard.bool(forKey: key) else { return }
        UserDefaults.standard.set(true, forKey: key)
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
    }
}

// ── formatting (shared by the views and notifications) ─────────────

enum FoodFormat {
    // Built once: formatters are expensive and these run on every render.
    private static let number: NumberFormatter = {
        let f = NumberFormatter()
        f.numberStyle = .decimal
        f.maximumFractionDigits = 0
        // One grouping everywhere: "1,335 kcal" here, in chat, and in the
        // daemon's text. A device-locale "1.090" reads as one-point-oh-nine.
        f.locale = Locale(identifier: "en_US_POSIX")
        f.usesGroupingSeparator = true
        f.groupingSeparator = ","
        f.groupingSize = 3
        return f
    }()

    private static let isoFractional: ISO8601DateFormatter = {
        let p = ISO8601DateFormatter()
        p.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return p
    }()

    private static let isoPlain = ISO8601DateFormatter()

    private static let clock: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "HH:mm"
        return f
    }()

    static func int(_ v: Double?) -> String {
        guard let v = v else { return "?" }
        return number.string(from: NSNumber(value: v.rounded())) ?? "\(Int(v))"
    }

    static func grams(_ v: Double?) -> String { "\(int(v)) g" }

    /// "2026-12-13" -> "Dec 13" (nil for anything else).
    static func monthDay(_ day: String) -> String? {
        let p = day.split(separator: "-").compactMap { Int($0) }
        guard p.count == 3, (1...12).contains(p[1]), (1...31).contains(p[2]) else { return nil }
        let months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
        return "\(months[p[1] - 1]) \(p[2])"
    }

    /// The sign of a nonzero value: a true minus (U+2212) or "+".
    static func sign(_ v: Double) -> String { v < 0 ? "\u{2212}" : "+" }

    /// "−450" / "+200" / "0": a signed kcal balance with a true minus (U+2212).
    static func signed(_ v: Double) -> String {
        let r = v.rounded()
        if r == 0 { return "0" }
        return sign(r) + int(abs(r))
    }

    /// The balance band: "±180" when lo/hi sit symmetric around the balance
    /// (within 10 kcal), else the honest span "−630 to −270".
    static func band(_ v: Double, _ lo: Double?, _ hi: Double?) -> String? {
        guard let lo = lo, let hi = hi, hi.rounded() != lo.rounded() else { return nil }
        if abs((hi - v) - (v - lo)) <= 10 { return "\u{00B1}" + int((hi - lo) / 2) }
        return "\(signed(lo)) to \(signed(hi))"
    }

    static func kcalLine(_ k: Double?, _ lo: Double?, _ hi: Double?) -> String {
        guard let k = k else { return "? kcal" }
        if let lo = lo, let hi = hi, lo.rounded() != hi.rounded() {
            return "\(int(k)) kcal (\(int(lo))–\(int(hi)))"
        }
        return "\(int(k)) kcal"
    }

    static func range(_ lo: Double?, _ hi: Double?) -> String? {
        guard let lo = lo, let hi = hi, lo.rounded() != hi.rounded() else { return nil }
        return "\(int(lo))–\(int(hi))"
    }

    /// The daemon's ISO timestamp (with or without fractional seconds).
    static func date(_ iso: String) -> Date? {
        isoFractional.date(from: iso) ?? isoPlain.date(from: iso)
    }

    /// "23:30" from the daemon's ISO timestamp, in the phone's zone.
    static func time(_ iso: String) -> String {
        guard let d = date(iso) else { return "" }
        return time(d)
    }

    /// "23:30" for a date, in the phone's zone.
    static func time(_ date: Date) -> String { clock.string(from: date) }
}
