# Changelog

## 0.27.0 - 2026-12-01 (app 0.25.0)

### Changed

- **The food day starts at 03:00, not 04:00.** A sahur eaten 03:00 to 03:59
  now counts on the day it fuels instead of the eat day before it, so the
  fast-day / eat-day split stops skewing. `food.rollover_hour` still sets
  it (default 3); late dinners up to 02:59 stay on the previous day.
- **A rollover change re-stamps past meals.** At boot and on a
  `food.rollover_hour` change through config_set, the daemon re-files every
  meal under the new hour, except meals eaten in the last 24 h, which keep
  the day they were logged on (a meal planned around the old rule stays
  put). It records the hour it applied, so the pass runs once per change.
  The weigh-in rules re-decide on the new cut. A hand edit of config.json
  takes effect for past meals at the next daemon start.
- **The WHOOP calibration follows the hour.** A stored factor records the
  rollover it was fitted on and is recomputed when the hour changes; the
  coverage flag names the live cut ("~5 h off the 03:00 food day").
- **The app follows the daemon's hour.** Its food-day guess (cache check,
  "Yesterday" label) uses the `rollover_hour` the daemon sends, 03:00 until
  one arrives.

## 0.26.0 - 2026-12-01 (app 0.24.0, mac relay rebuilt)

### Added

- **No-band alert.** When no heart rate reaches either relay for 4 h while
  the system is up (not during a yield, and never counting time the daemon
  itself was down or asleep), the daemon raises one `system.health` alert
  per outage: the band's broadcast can stop while the WHOOP app still shows
  the toggle on, and rebooting the band brings it back. Logs "live HR back
  after N h" when frames return. The last-frame instant survives restarts.
- **Band pin.** A new `live.band` setting (the band's exact advertised name)
  is handed to both relays in every hello reply and in a `band` push when it
  changes. Pinned relays bind only that band (trimmed, case-insensitive
  equality) and drop a held or pending band that does not match. The daemon
  guards too, even for older relays: frames from a leg holding a different
  band are dropped and counted (`foreign_frames`), never fed to live
  coaching. A config file that does not parse keeps the last good pin.

### Fixed

- **"band connected" means heart rate is flowing.** Both relays report a
  band only once the Heart Rate notify is subscribed, report a disconnect
  without a name, and never re-announce a band they no longer hold. Band log
  lines now name the leg and the time, and the status `band_device` follows
  what each leg actually holds (also learned from the hello after a daemon
  restart) instead of a sticky last name.
- **The phone heals itself in the background.** A hello reply runs the same
  stale-connect check as opening the app, and pin and stale-connect rescans
  start at once instead of on a timer a suspended app may never run. A
  connect that completes for an attempt already dropped is cut off instead
  of left holding a stranger's band. The phone also matches the band's
  advertised name, as the Mac relay does.

## 0.25.0 - 2026-11-30 (app 0.23.0)

### Fixed

- **A meal photo can no longer get stuck on "sending…".** Every upload from
  the phone now has a hard deadline (90 s plus 30 s per photo, at most
  270 s); a send that never answers ends as "not sent" with the photo kept.
  When iOS ends the app's background time mid-upload, the send is cut off
  and goes again on the next foreground, instead of hanging across the
  suspension. Food sends no longer inherit the live socket's year-long
  timeout.
- **Money notifications queued in a flush's last moment send at once.** The
  phone's money outbox released its lock after checking the queue, so an
  entry that landed in between waited for the next reconnect.

### Added

- **Send now on a queued capture.** The row says what is happening
  ("sending…", "still sending…", "not sent: Mac took too long", "waiting to
  send") and offers Send now, or Send again once a send has run past half
  its deadline. It goes at once (whatever is on the wire is paused and goes
  right after, no failed attempt counted); the daemon dedupes on the
  capture's id, so a resend never logs twice. A failed capture no longer
  holds up the ones behind it; fixes and photo adds for one meal still go in
  order. Discard now asks first ("The photos are not on the Mac yet").
- **Plasma balance gap.** A Plasma One notification's balance must follow
  from the last one plus the notified movements since; when it does not,
  the event says so (`balance_gap_usd`): a payment (or deposit) notification
  was probably missed. iOS can skip one of two pushes posted in the same
  instant.

## 0.24.0 - 2026-11-30

### Added

- **First-wake weigh-in window.** A reading now counts at any clock hour when
  it falls within 3 h after a main WHOOP sleep ends (naps left out), so a
  noon wake-up after sleeping past dawn weighs in like a morning. The clock
  windows (03:30-09:00, and 09:00-14:00 with no meal before it) still count
  and cover a missing sleep record. The fasted check for a first-wake
  reading starts at the wake: a meal before sleep never excludes it, one
  since waking does. Repeat, outlier, replay and same-instant rules are
  unchanged.
- **Late-synced sleeps re-count.** WHOOP syncs the sleep after he is up, so a
  reading taken on waking can arrive first: its event says it counts once
  the sleep lands, and when it does the rules re-run and one short
  `body.weighin` (meta `recounted=wake`) says it now counts.

### Changed

- **Friend-rule anchor.** A first-wake reading outside the clock windows
  anchors only when it is the first step-on after that wake, so a
  housemate weighing in later that afternoon never becomes the anchor.

## 0.23.1 - 2026-11-30

### Changed

- **Late sleep no longer drops a day from the WHOOP calibration.** A WHOOP
  cycle already runs from one sleep to the next and lands on the food day it
  overlaps most, so sleep after 04:00 only shifts the window. The separate
  30-minute gate (`sleep_after_0400`) is gone; a cycle more than about 5 h
  off the food day is still `partial_day`.
- **Calibration burn is per 24 h of cycle.** The factor's mean burn is total
  kcal over total cycle hours x 24, so a 28 h cycle after a later night and
  the 20 h one after it count as two normal days. The day balance applies the
  factor on the same scale (the displayed burn stays the raw cycle kcal, and
  the note says when a cycle ran 2 h or more off 24), and the baseline's
  `energy.burn_kcal` uses it too. A factor stored by the old method is
  recomputed on the next read instead of reused for up to a week. The MCP
  instructions describe the 24 h scale.

## 0.23.0 - 2026-11-22

### Added

- **Money: a promo kind.** Marketing that slips past the noise rules (cashback
  and bond pitches, price alerts, demo-balance ads, invites, chat bait) is now
  stored as `kind=promo` and raised at info priority: no budget flow, and it
  waits out quiet hours. Only the generic parser's guesses are re-labelled; a
  completed event (received, successfully sold, withdrawn, paid), a bill
  reminder and a decline never are.
- **Money: mute rules.** `health__money` gains `action: mute | unmute` by app
  and/or keyword. `silent` stores the notification with no event, `drop`
  stores nothing (counted with the ignored noise). The OTP gate always runs
  first; rules live in the local config (`money.mute`).
- **Weigh-ins: count this reading instead.** `health__meal` gains
  `weighin_replace`: a later reading replaces the one that counts for its
  day (a redo after a clothed or botched first step-on). The earlier one is
  excluded by hand as "replaced by the HH:MM reading" and stays excluded.

### Fixed

- **The friend rule no longer anchors on evening readings.** Only readings in
  the morning window or the late fasted band (plus the date rule's day-one
  tests) can become the reference weight or back up a look-ahead. A
  housemate's evening reading within 4 kg had become the reference and filed
  the owner's next fasted reading as someone else's.
- **Indonesian shorthand amounts.** "Rp15 jt" reads as 15,000,000 (was 15),
  "Rp 1.500 rb" as 1,500,000, "Rp1,5 jt" as 1,500,000.
- **Completed sells and conversions are trades** ("You have successfully
  sold", "You converted"), while "sold out" in a pitch is not.
- **A partial `money` config patch keeps `own_names`.** `config_set` now
  merges the `money` block field by field.
- **Re-sign runner test no longer depends on the wall clock** (the held-lock
  case read as pid reuse once the real date passed its fixed test time).

## 0.22.1 - 2026-11-18

### Fixed

- **Lift clips card on a ride day.** The Plan tab's ride face now shows the
  Lift clips card under the ride card, so clips can be sent from every Plan
  state (one card, kept across a double day's face switch).
- **Background upload test runs one path at a time.** The Tailscale host
  goes first, then the tailnet IP once it settles, so the timings compare
  fairly (run together they shared the uplink). The second path only ever
  starts with the app open (a background start is deferred by iOS); its row
  says when it is waiting for the app. "Keeps sending with the phone locked"
  now needs a run that actually went to the background mid-upload.

### Added

- **Mac-side upload log.** The daemon logs each clip's first byte and its end
  (network time and rate, or the failure and after how long) and every test
  upload, with the route it came in on (tailnet IP or Tailscale host).

## 0.22.0 - 2026-11-18

### Added

- **Lift clips: phone to Mac, trimmed, full quality.** A Lift clips card on
  the Plan tab. The video picker asks Photos for the original file (never a
  transcoded copy); each clip opens in our own trim view (filmstrip, start
  and end handles, a preview that follows the handle, the selected length,
  one-tap "Use full clip"); the cut is a passthrough export (no re-encode:
  full resolution, frame rate and HDR; the original stays in Photos). Clips
  upload through a background session that survives the phone locking, with
  per-clip progress, retry, a stalled-route hint and a persisted queue.
- **Daemon: `POST /lift-video`.** Token-gated, streamed to disk (never
  buffered, 4 GiB cap, 120 s idle timeout) into
  `~/Pictures/lift/<date>/Video/` beside the Syncthing copies: never
  overwrites a file, a full clip Syncthing already delivered is not written
  again, a retry is answered without a second file (the newest attempt
  replaces a dying one), half-written files are swept at start. Each new clip
  raises a `lift.video` event (trim window, original length, fps,
  resolution, codec, size; a trimmed clip names the Syncthing original to
  skip). Not wired to any review.
- **Background upload test.** Settings > Diagnostics (five taps on the
  version) sends 50 MB to the Mac by two routes, the Tailscale host and the
  Mac's tailnet IP, and keeps each route's result after the phone locks;
  clips use the route that passed. `POST /lift-video/probe` on both listeners,
  and a plain-HTTP listener bound only to the Mac's tailnet address (port
  8791, same token, the upload routes only; `lift_video.tailnet_listener`).

### Changed

- The live listener's body limit is raised for clips; every other route
  keeps a 128 MiB cap, chunked bodies included.

## 0.21.0 - 2026-11-18

### Added

- **Food: photos from the gallery, several per meal.** The capture row has
  a camera button and a gallery button, both one tap (the system picker,
  out of process: no photo-library permission). The new meal sheet holds up
  to 6 photos: a strip with the first marked as the cover, remove on each,
  an add tile (camera or library) and a large preview of the selected one.
  Each photo is redrawn on the phone before upload (no metadata) and sent in
  order; meals queued by an older build still send.
- **Add photos to a logged meal.** Meal detail pages through every photo,
  opens a full-screen viewer, and adds more (camera or library) up to 6 in
  total. New `POST /meal/photos` (idempotent on the phone's client id, the
  cap counts the photos already there, a half-ingested batch is undone);
  Claude gets a `meal.amended` event with the new photos to re-estimate.
- **Meal history.** A calendar button on the Food tab lists past days
  (today excluded) with kcal and protein against today's targets, meal and
  photo counts, the day's first photo and a mark when the day was logged in
  full; a day opens its meals read-only. New `GET /meals/history?days=N`.

## 0.20.1 - 2026-11-18

### Changed

- **Body figure: fat is the outer layer.** Fat is now a coral shell around
  the whole silhouette (head, arms, legs, feet), with mineral, protein and
  water filling the lean body inside. The shell is drawn true by area: the
  inner outline is the same body shrunk toward each part's own axis by one
  factor, solved so the coral's share of the silhouette equals fat's share
  of the weight. Thin limbs keep a proportionate rim instead of turning
  coral. A 1.25 pt minimum keeps a low reading visible (the total stays
  exact; below about 9% fat the sheet says the shell is drawn slightly
  thick). Tap the shell for Fat. The dashed goal outline is now the lean
  body wearing the goal's thinner shell: coral outside the dashes is the fat
  to lose.

### Fixed

- **Weigh-ins: a late fasted first reading counts.** A reading between
  09:00 and 14:00 counts as the day's weigh-in when no meal came before it
  (back to sleep after fajr); a meal logged before it, even later, files it
  "after a meal". Readings in that band stored earlier as "not a morning
  reading" (on or after the date rule) are re-judged.
- **Money: more marketing kept out.** No amount plus strong promo words
  (cashback, bonus, p.a., special, nikmati) is a pitch even when it names a
  bill or top-up word; referral pitches, price alerts ("ETH Drops to Rp...",
  "Check prices") and "Top Gainers" lists are noise.

## 0.20.0 - 2026-11-16

### Added

- **Body tab** (fourth tab in the phone app). In order: the latest weigh-in
  with its 7-day average and trend; a body-composition figure (an athletic
  front silhouette filled bottom-up with mineral, protein, water and fat by
  mass, the unassigned remainder shown honestly, a dashed outline of the
  15% goal at today's lean mass, tap a band for its kg, share and 7-day
  trend); the body metrics; goal progress with the scan-based goal as a
  labelled reference; active confounders; and a 30-day weigh-in history
  with both sources of one weigh-in grouped and excluded readings labelled
  (someone else's values hidden). Explanations live behind (i) sheets.
  Served by a new `GET /body` route with the same token as the food log.
- **Protein left** on the Food tab ("52 g protein left", then "target met"
  or "+12 g over"). No calorie-left figure until the baseline sets a target.
- **Someone else on the scale.** A reading more than 4 kg from his most
  recent trusted weigh-in (within 30 days) is filed "not his (weight
  outlier)" before it is announced, never counts, pairs or calibrates, and
  is reclaimed with one `weighin_set include:true` (also the escape for a
  genuine large change). A hand "not his" covers every source's copy.
- **One step-on, one weigh-in.** S400 readings within 60 s and 0.2 kg of each
  other are the same weigh-in; the more complete one counts.
- Weigh-in rules re-decide each other: when a reading is filed as someone
  else's later, his own reading that day stops being a "repeat"; a hand
  exclusion worded like an automatic one is always kept as a hand verdict.
- **Scale diagnostics.** The listener and the daemon each log one line per
  weigh-in frame (counter and outcome, never a value).

### Changed

- App version 0.20.0 (10).

## 0.19.1 - 2026-11-16

### Fixed

- **Live sessions now end after outdoor activity.** A session used to end
  only on 5 minutes sustained below the cool line, which everyday heart rate
  after a ride or tennis keeps grazing, so sessions stayed open for hours
  and their summaries counted daily life as work. A new idle end closes a
  session after 30 minutes without effort (an 8-second streak at the start
  line, or a minute averaging at the Z1 floor, or RR proving such a pulse
  under cadence lock), with the summary snapped at the last real effort.
  Time with no feed never counts as idle. A lift with long rests and a
  20-minute break stays one session (regression-tested).
- **A weigh-in can no longer be lost to a late key.** The scale key loads at
  daemon start and is retried every minute, and the listener re-posts a
  frame the daemon refused only for lack of a key.

### Added

- **S400 fat % calibrated to Xiaomi Home.** Every BLE weigh-in's raw values
  (weight, both impedances, heart rate, scale timestamp, open-formula fat)
  are stored. A BLE reading and a Xiaomi Home reading of the same weigh-in
  (within 3 minutes and 0.2 kg) form a pair; a robust fit over the pairs
  (an offset until the raw readings spread, then a shrunk slope) corrects
  the S400 value, labelled provisional or calibrated with its error, and the
  raw value is always kept. Same-instant copies of one weigh-in from two
  sources count once.
- **Body composition from the scale.** Visceral fat, muscle (Xiaomi-style:
  fat-free mass minus bone), skeletal muscle (Janssen), water, protein,
  bone, lean mass and BMR, from published open-source formulas, each
  labelled formula / provisional / calibrated; visceral fat and BMR are
  marked weight-derived (no impedance). No body age or score (no published
  method). `health__meal weighin_pair` records a reference value from the
  Xiaomi report and calibrates that metric; `scale_calibration` reports
  every model and residual. The weigh-in event carries a short visceral and
  muscle line.
- **Money noise rules:** market price digests and market-news headlines
  (never parsed as an amount) are dropped; trade completions (filled,
  bought, sold, membeli, terjual, ...) always survive every marketing rule.

## 0.19.0 - 2026-11-16

### Added

- **Energy balance.** WHOOP's daily burn (kJ / 4.184) is mapped onto each
  food day: a scored cycle claims the day it overlaps most, and a day counts
  as fully covered only when one cycle covers it cleanly (no pro-rata split).
  Days that do not line up (late sleep, split or unscored cycles, partial
  days, the cycle in progress) are shown and labelled, and the baseline
  reports the exclusion rate by reason, with a plain flag when late or
  early sleep keeps too many days out. Before calibration the Food tab
  shows "Burned (WHOOP, uncalibrated)" and makes no deficit or surplus
  claim. Once the intake-and-weight baseline exists, a calibration factor
  (measured maintenance / mean WHOOP burn, bounded 0.6 to 1.1) turns burn
  into a balance with an error band; today reads "so far", never
  projected, and a day with a pending or missing meal gets no balance.
- **Confounders.** Records for anything that moves the scale without
  changing fat (a creatine start, an intake step-down, travel, illness),
  added and closed through `health__meal`. While one is open the baseline
  is provisional: it reports maintenance as the range across a fixed 3x3
  bracket of water-shift curves rather than one number, offers a target
  only on explicit acceptance, and flags the earliest slope as the least
  trustworthy. Personal records live in the local database, never in code.
- **Goal record.** Target body-fat %, a milestone weight and a lean-mass
  reference, with the weight that target implies at constant lean mass.
- **Weigh-in upgrades.** A 7-day average and its change, the active
  confounders line, an "after a meal" exclusion (a meal logged earlier that
  food day), and a "possible replay" exclusion for a reading identical to
  the previous one. The rules re-run when the start date changes, at
  daemon start, and after meal edits, and only the rules' own exclusions
  are ever lifted automatically.
- **Zero-tap S400 scale.** A passive Mac Bluetooth listener
  (`relayer/scale-listen.swift`, never connects to anything) forwards the
  scale's encrypted MiBeacon frames to the daemon, which decrypts them with
  the scale's bindkey (macOS Keychain only), collapses one weigh-in's
  repeats into one reading, derives body fat from impedance, and files it
  as source "S400 BLE" through the same weigh-in path. Unencrypted and
  replayed frames are rejected. `scripts/scale-bindkey.ts` fetches the
  bindkey once through a QR-code login to the Xiaomi cloud (no password;
  the session lives only in memory and only the key is kept).
- **Money: more exact formats.** Jago pocket moves and transfers from your
  own names (`money.own_names`, local config) are a new `internal` kind
  (never spending, never income); Jago card authorization requests are
  `auth_request` (pending, not spending); SeaBank real-time transfers carry
  their own timestamp.

### Changed

- **Money marketing filter.** Loan, credit, contest and giveaway pushes,
  and amountless ads that merely mention a transaction word, are dropped as
  noise, but never a text saying something happened (an auto-debited
  instalment, a disbursed loan, a credited reward).
- **The phone app is now displayed as "elpabl0s"** (home screen, Settings,
  its notifications, re-sign alerts). Cosmetic only: bundle identifier,
  intents, plugin and tool names are unchanged.
- The Food tab shows the energy row (uncalibrated burn, provisional or
  calibrated balance, so-far, coverage notes) and survives a malformed
  energy payload. App version 0.19.0 (9).

## 0.18.1 - 2026-11-16

### Added

- **Loud re-sign alerts reach the phone and the Mac, not just the
  session.** When the phone app's signature is under 24 h with no renewal,
  or a re-sign fails inside that window, the daemon pushes a local
  notification (with sound) to the phone over the relay socket, resent
  until the phone acks it and replacing rather than stacking, plus one
  native macOS notification per alert. Quieter cases (the 48 h tier, a
  failed night with days to spare) stay channel-only. A pending alert goes
  out the moment the phone says hello; resolved alerts clear themselves;
  notifications switched off for the app raise one daily system.health
  line. The phone app handles the new `notify` message and acks it.
- **`body.weighin`: a channel event per scale weigh-in.** Mass and body fat
  are merged into one line ("Weigh-in 05:02 WIB: 83.1 kg, 23.6% fat
  (Xiaomi Home). Previous: ... (-0.4 kg)."), informational, queued through
  quiet hours. Every reading is stored and announced; readings that do not
  count say why and are excluded from the baseline: before
  `food.weighins_from` (test), outside 03:30-09:00 (not a morning reading),
  far from the last counted reading (possible other person; two agreeing
  days are accepted as a real shift), or a second morning reading
  (repeat). Only recent readings announce, so a first history sync never
  floods the channel.
- `health__meal` actions `weighins` (recent readings with their verdict)
  and `weighin_set` (count or exclude one, by uuid or measured time; a
  manual include is never undone by the rules).

### Changed

- The phone's built-in 24 h / 3 h signature pings and the Settings footer
  now describe the automatic re-sign instead of a cable reinstall.
- App version 0.18.1 (8).

## 0.18.0 - 2026-11-16

### Added

- **Automatic weekly re-sign of the phone app.** A free-team sideload dies
  seven days after its profile was minted; it is now renewed unattended. A
  LaunchAgent (`com.s0nderlabs.health.resign`, every 15 min) runs a bun
  orchestrator (`bun run resign`) that, inside the last 72 h of the
  signature, mints fresh profiles and builds the EXACT code that is on the
  phone (a source snapshot kept outside protected folders, seeded by
  `scripts/build-phone.sh install` or `bun run resign seed --ref <commit>`),
  verifies both embedded profiles and the bundle, installs over Wi-Fi with
  devicectl, relaunches the app and confirms the new date from the phone's
  own hello. Builds land 02:00-05:00, installs 07:00-23:00 or within ~90 s
  of the phone saying hello at home; under 12 h left both windows open.
- Guards: never installs over an open live session, a recent workout
  intent or a fresh session end; a dual hold where the Mac writes does not
  block. Every external command has a wall timeout and a PID-tree kill; a
  run lock with stale takeover; quarantined profiles are backed up with a
  manifest and restored on any failure; a confirmed-but-unacknowledged
  install is never reinstalled in a loop.
- The daemon is the only alerter: `system.health` events per hard failure
  (once per episode, with the exact fix) and clock tiers at 48 / 24 / 8 h
  (critical pierces quiet hours). The legacy 48 h nag stays as the
  backstop whenever the automation is off, dry, or its heartbeat is stale.
- `resign_preflight` RPC, a `resign` block in status, and a `resign`
  section in `health__config` (`enabled`, `device_udid`, windows).
  Disabled by default.

### Fixed

- Before shipping, the first live re-sign installed a bundle without its
  App Intents metadata (an incremental Debug build relinks only the stub
  executable, so the extractor skipped), which made the "Log Money
  Notification" Shortcuts action vanish. Every re-sign build is now clean,
  a bundle missing `Metadata.appintents` while the source uses AppIntents
  is refused (`build_incomplete`), staged builds are re-checked and tied to
  their source snapshot, and `build-phone.sh` refuses the same gap.
- devicectl's `passcodeRequired` is not treated as a lock signal (it read
  true for ten minutes straight on a real phone); the runner attempts the
  install and a locked phone's error (CoreDevice 4016) is a quiet skip.

## 0.17.4 - 2026-11-16

### Fixed

- **The phone app's New meal sheet no longer runs off the screen.** A photo
  wider than its box made the whole sheet wider than the screen, so the
  note field's leading edge (and Cancel / Send) went off screen, the header
  slid under the top inset and the hint hid under the keyboard. The photo
  now fills a fixed, clipped box (a shared `PhotoBox`, also used by the meal
  detail) whose overflow can never swallow taps. The sheet scrolls, the
  photo shrinks while typing so the field and hint stay above the keyboard,
  and a stray swipe can no longer discard the photo and note (Cancel is the
  way out).

### Added

- `HealthRelayUITests`: a simulator-only XCUITest target pinning the New
  meal sheet's geometry with landscape, portrait and very wide photos
  (field inset, header and buttons on screen and tappable, field and hint
  above the keyboard). `xcodebuild test -scheme HealthRelay` on a simulator.
- App version 0.17.4 (7).

## 0.17.3 - 2026-11-16

### Fixed

- **Bank-app marketing no longer lands in the money log as a payment.** A
  Jenius promo ("Makin rajin bayar pakai Jenius, makin besar kesempatan
  menangkan 10 iPhone...") came through as a payment with no amount,
  because the loose word "bayar" was the only signal. Now a generic-rule
  parse with no amount whose text describes no actual money event is
  counted as noise. Real transfers, refunds and bills whose amount the
  generic rule cannot read ("sebesar 150.000", "Pesanan kamu sudah
  dibayar", "Tagihan ... jatuh tempo") are still stored, and declines are
  always kept.
- Bank promo words added: "menangkan", "kesempatan", "hadiah", "makin
  rajin". They never override a completed money event ("Hadiah referral
  10.000 sudah masuk ke saldo kamu" is still stored).

## 0.17.2 - 2026-11-16

### Fixed

- **A Plasma One deposit no longer reports the balance as the amount.**
  When the deposit's title is hidden, the body only says "From: 0x5e0...
  Balance: $414.31."; that figure is the balance AFTER, so the parser now
  records an incoming transfer with the amount taken from the title (a
  "$120.00" or a "25 USDT"), or honestly unknown, and the balance as
  balance-after. A title that says the money went out ("Sent $50.00") is
  read as outgoing. The sender address is shown truncated, so it is
  information only.
- For every app, a labelled running balance ("Saldo: Rp X", "Balance: $X",
  "sisa saldo", "available balance", "You have $X available", the balance
  quoted in an insufficient-funds line) is never taken as the transaction
  amount. A bare "saldo Rp X" that is the money being moved ("menerima
  saldo", "isi saldo") keeps its amount, and the kind is always read from
  the full text, so an insufficient-funds line stays declined.
- His real Plasma One notification formats are pinned as tests.

## 0.17.1 - 2026-11-16

### Fixed

- **Steps and weigh-ins can no longer stall after a dropped connection.**
  A batch sent just before the socket died could leave the phone waiting
  forever for an ack, so steps stopped syncing until the app was
  relaunched. Now a batch is released the moment the socket goes down,
  nothing is queried while it is down (the samples wait safely in
  HealthKit, since the anchor never moved), and every reconnect and
  foreground re-syncs through one shared path.
- Acks are matched to batches: the phone tags each steps / weigh-in batch
  and the daemon echoes the id on `steps_ack` / `body_mass_ack`. A late ack
  for a released batch (its frame can still be delivered from the socket's
  buffer after a reconnect) never commits a newer batch's anchor. Older
  apps that send no id keep the old behaviour.
- A denied Health permission is no longer overwritten by a misleading "no
  WHOOP steps" state on reconnect.
- App version 0.17.1 (6).

## 0.17.0 - 2026-11-16

### Added

- **Every money app, not just banks.** Apps are classed by name.
  Marketplaces and super-apps (Tokopedia, Shopee, ShopeePay, Gojek, GoPay,
  Grab, OVO, ...) are ALLOWLISTED: a notification is kept only when it
  describes a money event that actually happened (payment or paid order,
  refund, top-up, transfer, decline, paylater bill). Marketing, even
  marketing that names an amount ("Top up sekarang, cashback Rp5.000!"), is
  dropped before storage with only a per-app count kept, so a misjudged
  real payment still shows up as a number. Banks (SeaBank, Jago, Jenius,
  myBCA, ...) keep the lenient rule.
- New kinds: `refund`, `topup`, `declined` (nothing moved, but a dead card
  or a low balance matters) and `bill` (a paylater or statement coming
  due). Only `payment` is spending; the event says so for each kind.
  Conditional clauses ("Jika transaksi gagal, dana dikembalikan") are
  ignored when classifying, so a disclaimer never turns a payment into a
  decline.
- **Crypto wallets (Tangem and other self-custody apps).** Received / sent
  transfers are parsed (amount, token, address prefix; signs, either
  decimal notation, addresses and timestamps never mistaken for amounts).
  An incoming zero or dust-sized transfer is flagged `address_poisoning`,
  and an incoming token off the known list `unknown_token`: stored, but
  never counted as income, and the event warns never to copy that sender
  address or touch the token. New `flag` column, migrated in place.
- `health__money` also lists the per-app counts of ignored marketing.

### Changed

- The weak "code word next to digits" OTP signal no longer applies to
  crypto wallets (on the daemon and in the phone's outbox), where "received
  5000 TOKEN" is a transfer; strong OTP language still drops everywhere.
- Incoming bank transfers worded "transfer / dana masuk" are read as
  incoming.
- App version 0.17.0 (5).

## 0.16.0 - 2026-11-16

### Added

- **Food tab in the iPhone app.** The day at a glance: a ring with protein
  against its target (from day one) and, once a budget exists, kcal against
  it with the estimate range as a faint band; the kcal number with its range
  before that. Today's meals with thumbnails, time, source (chat logs show
  too) and per-meal kcal + protein, or "waiting on Claude" while an estimate
  is pending. A Photo button (long-press for the library) and a quick-text
  field ("americano") capture a meal; a compose sheet adds an optional
  one-line note. Tapping a meal opens its photo, the per-item breakdown, the
  total with its range, and a fix line that sends a correction.
- A persisted capture outbox: every photo or note is written to the phone
  first and leaves only when the daemon confirms it, so a meal logged with
  no signal, or with the app killed mid-upload, goes out on the next
  connection stamped with when it was eaten. Photos are re-rendered before
  upload, which bakes the orientation and carries no metadata.
- A local notification with the number when an estimate lands while the
  app is in the background.
- Weigh-ins from Apple Health: body mass and body fat % (from a smart scale
  syncing to Health) go to the daemon with the same ack-gated anchors as
  steps. WHOOP's own entries are excluded so a typed-in profile weight
  cannot flatten the trend.
- **"Log Money Notification" Shortcuts action.** A notification-triggered
  personal automation hands a bank or wallet notification to the app, which
  forwards it to the daemon through its own tailnet tunnel (works with
  iCloud Private Relay on, no token inside the shortcut) and keeps it in an
  outbox until the daemon confirms. One-time codes are dropped on the phone
  before anything is written.
- Requests with a body (POST) through the in-app tailnet tunnel.
- App version 0.16.0 (4).

## 0.15.0 - 2026-11-16

### Added

- **Money notifications.** `POST /money-notif` (same tailnet token as the
  live feed) takes a bank or wallet notification forwarded from the phone,
  by an iOS Shortcuts "notification received" automation or the HealthRelay
  app. The daemon parses amount, currency, merchant or counterparty, the
  balance after, and the transaction time when the text carries one, keeps
  the raw text, and raises `money.notif` so the session can run its budget
  flow. Kinds: payment, incoming, transfer out, trade (an exchange order,
  not spending), unknown.
- Parsers for SeaBank (QRIS, Bayar Instan, transfers in and out) and Plasma
  One (paid with USD equivalent, received, balance after); every other app
  goes through a generic rule that is flagged in the event so the session
  trusts the raw text over the parsed fields.
- Privacy gate before storage: notifications in OTP / verification
  language are dropped with nothing kept (only a per-app count, no text).
  A real transaction that merely mentions a code (a PLN token, a reference)
  is kept with those digits redacted. Balance warnings and promos with no
  transaction are ignored.
- Idempotent: the app sends a client id; a Shortcuts post dedupes on app +
  title + body + the minute it was posted.
- `health__money` lists recent notifications, each app's last report (gaps
  show up: Shortcuts cannot retry), and the withheld-code counts.
- `guides/money-notifications.md`: per-app iOS 27 Shortcuts setup, the
  direct-POST path with the bearer token, the Private Relay caveat, and the
  gap behaviour.

### Changed

- `money.notif` is notable, never dropped by cooldown or the daily budget,
  not counted against it, and delivered inside quiet hours.
- The phone-facing routes share one request-body parser and text cleaner.

## 0.14.1 - 2026-11-16

### Fixed

- **Logging a meal with photos from chat no longer hangs.** The daemon runs
  under launchd, and when it opened a photo in `~/Downloads` macOS privacy
  control (TCC) parked the open behind a consent prompt nobody could see, so
  the request never returned. `health__meal` now reads the photos inside
  your own session (which already has your terminal's file access) and
  sends the bytes; the daemon never opens files in your folders and refuses
  raw paths with a clear error.
- Photo count, per-file size and a whole-meal size budget are checked
  before a single byte is read, so an oversized batch fails fast instead of
  being read, encoded and shipped only to be rejected.
- The daemon's IPC line reader is now linear in frame size. It used to
  rescan the whole growing buffer on every chunk, which turned a multi-photo
  frame of tens of MB into seconds of blocked event loop (live heart rate
  and event delivery stalled with it).

Upgrading: update the plugin and reload the health MCP server in each
session; the old server still sends paths, which the daemon now refuses
(text-only logs, estimates, voids and reads are unaffected either way).

## 0.14.0 - 2026-11-16

### Added

- **Food log: a calorie and protein tracker, baseline first.** Meals come
  in from two equal front doors. The phone posts a photo and/or a one-line
  note (`POST /meal`, idempotent on a client id so a retried upload is the
  same meal), and the daemon raises `meal.logged` so the session estimates
  it. Chat logs directly with the new `health__meal` tool, typed items
  and/or photo paths. Both count in the same totals and show on the phone.
- `health__meal` actions: `log`, `estimate` (a FULL replace of a meal's
  items with a revision guard, so two sessions cannot silently overwrite
  each other; every revision is kept), `void`, `day`, `day_complete`,
  `preset_save` / `preset_list` / `preset_delete` (repeat meals expand
  from a saved preset instead of being re-estimated), and `baseline`. The
  daemon computes every total from the items; callers never send totals.
- Corrections from the phone: `POST /meal/fix` raises `meal.amended` with
  the current estimate attached.
- The food day rolls over at 04:00 local (a 00:30 dinner counts toward the
  previous day). A meal logged late carries an `at` time (ISO or HH:MM) and
  lands on the day it was eaten.
- Photo pipeline: HEIC, JPEG or PNG in, one clean JPEG out. sips converts
  and caps the long edge at 1568 px. The EXIF orientation is baked into
  the pixels, then every metadata segment except JFIF, ICC and Adobe is
  dropped (sips alone carries the GPS block through a HEIC conversion).
  A thumbnail is cut for the phone. Originals are only ever read.
- Weigh-ins: a `body_mass` relayer message (body mass and body fat % from
  HealthKit), ack-gated like steps and deduped by sample UUID.
- Baseline math: maintenance = mean intake on complete days minus the
  weight trend x 7,700 kcal/kg, with the trend fitted by least squares
  over daily mean weigh-ins. No kcal target exists until 14 complete days
  and 8 weigh-ins spanning 14+ days; protein has a configurable target from
  day one (`food.protein_target_g`). WHOOP energy is shown as a cross-check
  only. `baseline {accept: true}` sets the target once the user agrees.
- `GET /meals` and `GET /meal-photo` for the phone, plus a `meals_updated`
  push whenever the log changes. `health__read` gains `food_today`.

### Changed

- `meal.*` events are notable, never dropped by cooldown or the daily
  budget, and never counted against it. Like `live.*`, they are delivered
  inside quiet hours (a meal logged at 23:30 gets estimated that night).
  Which classes pierce quiet hours is now a declared policy
  (`piercesQuietHours`) instead of a chain of special cases.
- The Strava and food events share one notable "act on this" entry point.

### Fixed

- The steps store tests no longer fail between 00:00 and 07:00 WIB: they
  anchored "today" on JS local time, which bun test runs in UTC, while
  SQLite's `localtime` stays in the system zone.

## 0.13.0 - 2026-09-27

### Fixed

- **The iPhone app reaches the daemon with iCloud Private Relay on.**
  With Private Relay on, iOS resolved the daemon's `ts.net` name outside
  Tailscale's MagicDNS, so the lookup failed or returned the name's public
  Funnel address, and the socket, plan and route fetches never arrived.
  Every daemon request now goes through a tiny in-app HTTP CONNECT tunnel
  on the loopback interface that splices raw TCP to the Mac's tailnet IP.
  URLSession still speaks TLS end to end to the `ts.net` name (same SNI,
  same certificate check, default trust), so nothing resolves the name and
  no resolver can misroute it. Nothing new is exposed: no daemon, serve or
  Funnel change.

### Added

- The Mac's tailnet IP is learned automatically from Tailscale's own
  resolver (100.100.100.100, queried directly), or with a Find button in
  Settings, or typed by hand. A learned IP is stored only after a
  `/healthz` probe through the tunnel passes TLS verification for the
  `ts.net` name, so a spoofed or stale answer is never kept. Learning runs
  at launch, on every foreground (at most once a minute), after two
  straight socket failures and after Save, so a lookup that missed or a
  re-added node heals without a cold launch. Only 100.64.0.0/10 addresses
  are accepted. A typed or deliberately cleared value is never
  overwritten, an auto IP is dropped when the host changes, and an empty
  field falls back to the plain hostname path.
- The socket ignores completion and close callbacks from a cancelled
  earlier attempt, so a redial no longer tears down the attempt that
  replaced it.
- A mistyped host port (such as `:84431`) is rejected instead of crashing
  the app.
- `scripts/build-phone.sh install` picks the reachable physical device by
  the id before its `(UDID)` label: real devices now report ECID-style ids
  that the old UUID-shaped regex missed (it silently targeted a simulator),
  and an offline device reading `unavailable` no longer passes the
  `available` filter.
- Relay log lines for the route each socket attempt takes, and the HTTP
  status of a rejected stream upgrade (a 401 now reads as a bad token).

### Changed

- Daemon sessions raise URLSession's resource timeout from its 7-day
  default, which would otherwise end a long-lived socket at exactly 7 days.

## 0.12.1 - 2026-09-01

### Fixed

- **Live sessions now survive daemon restarts.** A restart wiped the
  in-memory session state, so a declared workout got re-detected as an
  unknown low-confidence elevation with its intent already consumed (two
  mid-workout restarts on Sep 1 produced exactly this). The daemon now
  persists both an intent-claimed open session and the raw declared tap,
  and a boot guard re-arms them honestly: a claimed session only when no
  scored workout covers its start, with a 5-minute fuse so a later passive
  elevation (the post-workout shower) can never inherit the consumed
  intent; an unclaimed tap with its original timestamp so the standard
  30-minute window expires as if the restart never happened. The guard
  runs before live ingest binds, ahead of any buffer replay.
- **`live.confirm` goes silent once WHOOP has scored a workout covering
  the session's start**: a confirmation trailing the scored card was
  noise. Cover-the-start semantics on purpose, so a merely adjacent
  earlier workout cannot silence a genuinely new session.

### Changed

- Lift composition contract v2 in the plugin instructions: a mandatory
  analysis pass (day-type-anchored deltas, tonnage, wave position, cost
  localization, film bar-speed), descriptions of up to 3 short lines each
  carrying one analyzed metric with its comparison (max two numbers per
  line, no explainer sentences), and the title's headline defined as the
  session's defining lift rather than squat by default.

## 0.12.0 - 2026-09-01

### Added

- **WHOOP lift-card watcher.** The Strava watcher now also owns the lift
  cards WHOOP itself pushes (WeightTraining, WHOOP-sourced). Two-stage by
  design: the daemon strips WHOOP's public strain auto-description seconds
  after upload with no session in the loop (the strip is the point: that
  line published his strain score on every lift), then emits a
  `lift.landed` channel event instructing the session to HOLD composition
  until the user's gym debrief, because the card itself carries no sets or
  loads. The strip outcome (stripped / failed / nothing to strip) is
  reported honestly in the event, and a failed strip always retries: via
  the fallback tick, and by riding along any later `health__strava` write.
- **Weekday day-type fallback titles.** A lift card no session composes
  within 30 minutes is named by the program's own day vocabulary (Volume /
  Medium / Intensity / Deadlift day by local weekday); a day with no
  day-type name closes stripped but unnamed. Session compositions
  overwrite the fallback freely.
- **Locked lift composition contract** in the plugin instructions: day-type
  titles with a headline lift + load, data-first descriptions (every line
  opens with load x reps or a delta, at least one comparison, color only as
  a tail), bad sets stated same-day in his own log voice, and
  lift-specific public-surface rules (loads are the content; no HR in lift
  prose; never bodyweight/body-fat, gym name, location, or cycle/week
  numbering).

### Changed

- The WHOOP-machine-written description detector matches only WHOOP's
  exact one-line auto-description shape, never a word list, so a note the
  owner typed by hand in Strava (even one using words like "strain" or
  "sleep") is never misclassified and wiped or overwritten.
- The never-public term filter additionally bans the gym name, its
  location, and internal coaching vocabulary ("Pana") on every public
  write, ride and lift alike.
- Owner-renamed lift cards are announced acknowledge-only (never as a
  composition request the write path would refuse), and the leak strip
  still applies to them before they go hands-off.

## 0.11.0 - 2026-08-31

### Added

- **Strava ride watcher.** The daemon now watches for the head unit's ride
  upload to reach Strava: a webhook subscription (challenge echo + pointer
  events on an unguessable path, riding the existing funnel and port) with a
  15-minute reconcile sweep as the guarantee. Each new ride emits a
  `ride.landed` channel event that closes the "did my ride sync yet" loop,
  correlates the ride with any overlapping scored WHOOP cycling records
  (N:1: outdoor rides fragment), and asks the live session to compose a real
  title and description in place of Strava's generic auto-name.
- **`health__strava` tool + guarded write path.** The session's composed
  title/description are applied by the daemon through strict guards: only
  Strava's generic auto-names are ever replaced, only an empty (or our own)
  description is filled, anything the owner renamed by hand is hands-off
  forever (both fields), WHOOP-pushed and non-ride activities are never
  touched, and the first session to write wins (revisions need an explicit
  `overwrite`). A never-public term filter runs over BOTH fields in code,
  and the configured watermark is appended to descriptions daemon-side. If
  no session composes within 30 minutes, a deterministic plan-derived
  fallback title lands so nothing stays "Morning Ride" overnight.
- **`bun run setup:strava`**: OAuth consent (CSRF state check, scope
  verification) with tokens in the Keychain under their own service, plus
  `--subscribe`/`--unsubscribe` webhook subscription management that
  validates every prerequisite before touching the app's single
  subscription slot.
- Locked composition contract in the plugin instructions: title grammar,
  air-and-subtraction description format, mandatory stream analysis before
  writing, and the mandatory in-session full debrief after every ride.

### Changed

- `health__status` reports the Strava leg (`configured`, `webhook_armed`,
  `webhook_last_rx`); the config surface gains `strava.webhook_path`,
  `strava.verify_token` (both redacted like the live token) and
  `strava.watermark`.

### Fixed

- The first Strava reconcile seeds pre-existing history as hands-off
  instead of announcing and renaming days-old rides; background loops are
  re-entrancy-guarded; a 401 forces a real token refresh; post-retry
  401/403 classify as auth-broken so the daemon nags instead of dying
  silently; deleted activities are closed instead of retried forever.

## 0.10.0 - 2026-08-30

### Added

- **Ride face on the Plan tab.** The phone now renders the `ride` block the
  coach writes into plan.json: kind, slot and duration, a derived "back by"
  line, the session steps in order, the HR readout as words, cues, venue and
  segments. It is a viewer by design: no checkboxes, no Start, no rest timers,
  nothing that opens a session or holds a connection while riding, because
  the head unit pairs with the band on the road and that link is
  contention-sensitive. Double days split behind a Ride / Lift toggle
  (default Ride until an hour after the ride should be over, then Lift; a
  live gym session always wins); ride-only and lift-only days show their one
  face with no toggle; a plan with nothing in it renders as rest, never blank.
- **Route preview and fuelling clock.** When the plan names `ride.route.file`
  the daemon serves that GPX from its `routes/` dir (`GET /route?file=`,
  token-gated, bare `.gpx` file names only, no paths) and the card draws the line, start and
  finish, and the length as its top edge, with a full-screen map on tap; no
  elevation on purpose (planned-route GPX elevation is modelled and missed
  every real wall). `ride.timeline` renders as a time-ordered clock of gels,
  drinks and checkpoints inside the same card. The plan's `route.name` labels
  the map; a named route that has not arrived yet says so instead of
  looking like no route.
- **Sideload clock.** The app reads its own embedded provisioning profile and
  counts down to the free-team signature expiry: a whisper line on the Live
  tab (louder inside two days, accent inside twelve hours), a Settings section
  with version, exact date and ticking countdown, and local notifications
  the day before and three hours out (armed only once notification
  permission already exists, so the rest timer keeps owning the prompt).
  The hello now carries `app_version` and `signed_until`; the daemon
  persists them, `health__status` reports the real expiry and hours left,
  and a daily `system.health` nag fires inside 48 h and for a bounded week
  after death.
- **Structured recovery.** plan.json may carry `recovery: {score, band}`
  next to the prose note; the phone renders the score as a band-coloured
  lead with the coaching sentence after it, and falls back to parsing a note
  that opens with "Recovery NN%, band." when the field is absent.

### Changed

- **One card per face.** The Plan tab lost its stack of same-weight glass
  containers: the recovery note is a base-layer line under the title, the
  warmup is one quiet line inside the session card (or a section above the
  ride on ride-only days), notes and reminders are plain sections below the
  card (rest days keep their reminders), the route map and the clock live
  inside the ride card, and the Live tab's daemon and band chips merged into
  one status capsule.
- Bundle version now comes from `project.yml` (`MARKETING_VERSION` 0.10.0,
  build 2) instead of a hard-coded 1.0 in Info.plist.

### Fixed

- A transient route fetch failure (tailnet not up yet at 05:00) no longer
  disables the map for the rest of the app session: every foreground, plan
  change and pull-to-refresh retries.
- A hello from a build without an embedded profile no longer wipes a
  known-good signature expiry from the daemon.
- The HR_DEMO_SCROLL screenshot hook no longer crashes on an empty value.

## 0.9.3 - 2026-08-16

### Fixed

- **Rotations dodge WHOOP's top-of-hour instability window.** Log forensics
  across all four auth outages (Jul 22 through Aug 16) closed the "why do
  rotation responses keep vanishing" question: the only three 5xx the token
  endpoint ever returned were Cloudflare 502s within the first minute after
  the top of an hour (07:00:16Z, 12:00:37Z, 12:00:25Z), and every one burned
  the single-use refresh token (the rotation was committed server-side while
  the gateway ate the response). WHOOP restarts its auth origin on a
  top-of-hour schedule; nothing client- or account-side causes it. No
  rotation route may now fire inside :58:00-:05:00: the scheduled rotation
  serves the current token through the window (half-life rotation leaves ~30
  minutes of slack, so this is free), a hard-expired token fails the call
  and the poll chain retries after :05 (a failed poll is recoverable, a
  burned rotation is not), and 401 recovery obeys the same refusal. Only
  setup's validation forces through, where the interactive consent fallback
  recovers a burn in the same run.
- **The burn signature is named in the failure.** A refresh rejection
  preceded by a gateway 5xx in the same cycle now says explicitly that the
  rotation was likely processed and the response lost, distinct from the
  no-response case, so the next outage self-diagnoses from the log line.

## 0.9.2 - 2026-07-23

### Changed

- **Setup self-heals a burned token pair: recovery is now one command.**
  `bun run setup` validates stored tokens against WHOOP instead of skipping
  consent on mere existence: a healthy pair is rotated and consent is
  skipped; a dead pair (the lost-rotation burn class) is cleared
  automatically and consent runs again. The delete-the-Keychain-item-first
  step is gone. Wiping is allowlisted to token-level rejections only: a
  wrong client secret (invalid_client) or a transport failure fails safe
  without touching the pair. The daemon now stops before any token use in
  setup (removing a concurrent-refresh hazard window) and restarts at the
  end as before.

## 0.9.1 - 2026-07-23

### Fixed

- **HR zones are now Karvonen, matching WHOOP's bands exactly.** `zoneOf()`
  computes % of heart-rate reserve above resting HR (edges 40/60/70/80/90)
  instead of plain % of max (edges 50/60/70/80/90), which ran up to two zones
  hot at the low end and misled mid-ride pacing on a zone-targeted plan. The
  resting HR input is a rolling 7-day median of scored recoveries, never a
  single night. Session-confidence evidence bars were remapped one zone down
  (depth = Z2+, hard effort = Z3+) so detection behavior is preserved; the
  `confidence_reasons` strings were renamed `sustained_z3` to
  `sustained_depth` and `z4` to `hard_effort`. The iOS Live Activity zone
  mirror uses the same model. Zone milestone events now report % of
  heart-rate reserve, and the live snapshot exposes `rest_hr`.
- **Token-endpoint requests are bounded and observable.** The Jul 22 outage:
  a refresh POST hung unanswered for Bun's default 300s idle timeout while
  WHOOP had already processed the rotation, and the lost response burned the
  single-use refresh token. The token fetch now warns at 30s and aborts at
  240s (long on purpose: a slow rotation response carries the only copy of
  the new token, so aborting early would convert recoverable slowness into a
  burned credential), every no-response attempt is logged, and a 4xx after an
  unanswered attempt names the likely lost rotation in the error. The
  response body read now lives inside the retry loop's failure handling, so
  a body that dies mid-read cannot escape classification. WHOOP API GETs got
  a 60s bound (idempotent, poll-retried).

### Added

- **Cause-agnostic data-freshness watchdog.** If no poll has succeeded for
  90 minutes (or 3x the configured poll interval, whichever is larger), the
  daemon raises a system.health event at alert priority, piercing quiet
  hours, cooldown, and the daily budget, once per broken day. It detects the
  ABSENCE of fresh data rather than any particular cause, so it catches the
  auth-burn class and every future cause of stale cloud data.
- **In-flight rotation marker.** A marker is persisted before each refresh
  POST and cleared on any concluded outcome; a surviving marker means an
  attempt with an unknown outcome, and the next refresh logs it explicitly
  so a lost rotation is diagnosable in one log read.
- **Daily re-nag while auth is broken.** The auth-broken event now re-arms
  each day of an outage (it used to fire once per outage total) and is
  exempt from the class cooldown and daily budget.
- **Earlier rotation.** Tokens refresh at half their lifetime instead of at
  expiry-minus-120s, so a failed rotation is discovered with ~30 minutes of
  valid access token still in hand.

## 0.9.0 - 2026-07-22

### Added

- **Per-set checkmarks: every set is its own rung with its own rest timer.**
  Multi-set schemes ("4x4", "2x10-12", "4x4 + AMRAP") now expand into one
  checkable rung per working set, labeled with its position ("x4 - 2/4");
  back-off blocks expand per set the same way; bodyweight work (weight 0)
  renders as "BW" rungs instead of being dropped, including bodyweight
  back-offs and AMRAP sets. Lifts whose only structure is a 2+ set scheme
  (no ladder, AMRAP, or back-off) now expand too, so no exercise is a single
  all-or-nothing checkbox. Checking any rung starts that set's prescribed
  rest; the lock screen's NEXT pointer names the exact set ("Squat 92.5 x4 -
  2/4"). Unparsed schemes ("top double") keep their single rung, and test-day
  ladders that top out at the working weight still suppress duplicate rungs.
- **Audible rest-over cue on both faces of the phone.** A bundled chime now
  rides the rest-over notification (marked time-sensitive, with the matching
  entitlement, so a workout Focus cannot swallow it), and when the app is
  open the same chime plays through a playback audio session that beats the
  mute switch, ducks any playing music for the moment of the cue, and adds a
  haptic. The two paths never double-fire: the in-app chime only plays for a
  countdown crossing the app actually watched (fresh crossing while the
  scene was active), so reopening the phone right after the notification
  rang stays silent. Locked plus muted degrades to vibration, the platform's
  ceiling without critical-alert approval.
- **Screenshot demo hooks.** `HR_DEMO_ARMED` (session live, nothing checked)
  and `HR_DEMO_SCROLL=<lift index>` (park a lift at the top of the frame)
  join the demo harness so mock reviews can frame any lift in any state.

### Fixed

- Demo session progress was keyed by bare date while the plan view keys by
  date plus generation stamp, so `HR_DEMO_PROGRESS` checkmarks landed under a
  key nobody read and mock screenshots showed a pristine session. The demo
  now uses the composite key and toggles the per-set rung tokens that
  expanded lifts actually render.

## 0.8.0 - 2026-07-17

### Added

- **Band yield: hand the broadcast to another app (Strava) on demand.** The
  relayers hold the band's Broadcast HR exclusively and a held band never
  advertises, so external sensor pairing could never see it. A new yield mode
  disarms every leg on command: a `disarm`/`rearm` protocol pair (with a
  `disarm` hello cap; old builds ignore it safely and are reported), daemon
  yield state that suspends ALL arbitration, and reclaim by explicit command
  or window expiry. Yields survive daemon restarts (persisted window, restored
  at boot; a reconnecting leg is disarmed at hello), a leg that missed its
  disarm is re-pushed and surfaced as a breach event, and frames from a
  breaching leg never reach the live pipeline (live.* is contractually dark
  while yielded; an open session closes immediately with an honest
  "band yielded" reason).
- **Indefinite yield (`minutes: 0`).** No expiry exists; only an explicit
  reclaim re-arms the relayers, so nothing time-based can ever interrupt the
  external app mid-recording. A daily reminder nags while it stays active
  (never an auto-reclaim). Timed windows (5-720 min) remain for the
  `health__live {action:'yield'}` tool; `action:'reclaim'` ends either kind,
  and reclaim is always safe (a held band cannot be stolen).
- **One-tap yield toggle in the iPhone app.** An antenna button in the Live
  header yields indefinitely (a physical-switch model) and reclaims behind a
  confirmation; reclaiming works even with the daemon unreachable (local
  override, re-verified against the daemon on reconnect). The Live tab and
  lock-screen card show an honest "Yielded" face.
- **Yield-proof relayer lifecycles.** The mac relay holds its first scan
  until the daemon's verdict (5s capture-first timeout), persists its
  disarmed state so a restart mid-yield fails closed, and drops a connect
  that raced the disarm. The iOS leg persists the yield window and honors it
  across suspension, relaunch, and BLE state restoration (which now also
  starts the socket on background relaunches so verdicts can land).

### Fixed

- Time-critical yield advisories (expiry, breach, daily reminder) bypass the
  6-hour system.health class cooldown, the daily event budget, and the
  quiet-hours delivery hold; a window that expires while the daemon is down
  emits the advisory at the next boot instead of being cleaned up silently.
- The mac relay binary now runs from `~/.local/bin` (launchd binaries inside
  `~/Documents` hit a TCC-mediated dyld stall after every rebuild).

## 0.7.0 - 2026-07-12

### Added

- **Confidence-tiered live sessions.** Every auto-detected session now carries
  confidence=low|medium|high, computed from an exercise-signature evidence
  model: effort cycles (set/interval oscillation across the hot line, with an
  observed-descent re-arm so threshold noise and feed gaps cannot fake
  structure), sustained Z3+ (5 continuous minutes), or a continuous Z4 minute.
  Duration alone is deliberately not evidence (passive elevations like a hot
  shower or stress run long too); it only upgrades an evidenced session to
  high. A declared workout intent outranks everything and is claimed once per
  tap: at a session's start, or the moment an open session earns evidence.
- **live.confirm event class.** Fires once per session when the elevation
  develops an exercise signature (or was declared), carrying the level and
  reasons. Low-confidence starts get situational-awareness prose only, and
  zone milestones obey the same contract, holding until confidence arrives.
- **Demotion + corroboration.** A session ending low-confidence with no
  intent and no confirm is demoted ("probably not a workout, ignore for
  training load") and archived with confidence, intent, and RR forensics
  (a schema migration adds the columns). WHOOP scoring an overlapping workout
  upgrades the archived row, both forward (on score) and reverse (at insert,
  for workouts that scored mid-session); the overlap check uses 60s slack so
  an adjacent post-workout elevation is never upgraded by mere proximity.
- **RR-vs-bpm artifact signal.** Frames whose RR intervals imply a different
  rate than the bpm field (the cadence-lock signature) cap the session's
  confidence; RR absence stays neutral and junk intervals outside the
  physiological range are ignored. Counters freeze at cooling onset so a
  resting tail cannot dilute the work-window verdict.

### Fixed

- **Dual-up battery release churn.** Releasing a low-battery standby is
  pointless (its pending-connect anchor re-grabs the band within a minute)
  and cycled release/reconnect holes for hours; the daemon now tolerates the
  spare hold, logs once per episode, and clears at the recovery bar. A true
  shed needs an app-side anchor disarm, queued for the next app build.
- **Dev-channel manifest.** The .mcp.json plugin-root wrapper now works in
  both installed and dev scopes and fails loudly on an unexpected root
  instead of silently running another project's start script.

## 0.6.1 - 2026-07-12

### Fixed

- **Live HR artifact gates.** The Jul 12 ride's live summary reported a peak
  of 223 bpm: a physiologically impossible optical double-count (2x a ~111
  true HR) that the band broadcast as a well-formed frame and the pipeline
  accepted raw. Two gates now sit between parse and state: a physiological
  ceiling (reject above max HR + 15, absolute bound 250) and a doubling gate
  (reject a >=1.6x, >=45 bpm step against an accepted sample under 2.5s old;
  held plausible levels are accepted once the window passes, so the gate is a
  quarantine, not a wall). Rejected samples never touch the ring, EMA, zones,
  session max, or streaks, and recover automatically on the next clean frame.
- **Rejection observability.** `rejected_samples` joins the live snapshot and
  feed status; the most recent rejection (bpm, reason, timestamp) is surfaced
  for the ring-buffer horizon; the daemon logs each rejection with the raw
  frame bytes (rate-limited), so the next artifact is forensically pinned
  instead of silently eaten.
- **Artifact storms no longer split a workout.** Rejected frames now count as
  feed-liveness evidence in the session-end tick, so a mid-ride storm cannot
  end the session as a feed drop while the band is still talking; a
  garbage-only stream is bounded at twice the drop window so it can never
  hold a session open indefinitely.

## 0.6.0 - 2026-07-10

### Added

- **In-app session controls.** Ending a session no longer requires the lock
  screen: while a session is armed, the Plan tab's header shows a quiet End
  capsule exactly where Start was, and the Live tab's bottom slot transforms
  from the "Start a session" CTA into a session instrument: pulsing live dot,
  session title, running elapsed timer, and the same quiet End. The controls
  mirror the lock-screen session face in both directions and work even when
  iOS Live Activities are disabled (the in-app session UI tracks the session
  machine, not the card).

## 0.5.1 - 2026-07-10

### Fixed

- **Dual-up no longer attacks the live feed away from home.** The
  release-and-race orchestrator gated "am I home" on the phone reporting
  wifi, and gym wifi passes that test: the daemon repeatedly released the
  SOLE holder of the band mid-warmup to race a Mac that was kilometers away.
  A new long-memory reachability gate (when did each leg last deliver a band
  frame, surviving disconnects) now blocks any release unless the other leg
  demonstrably had the band within the last 10 minutes. Home blips still
  re-dual; away, the holder is never touched. `health__status` exposes the
  signal per relayer as `band_seen_ago_s`.
- **Dead lock-screen cards are reaped instead of adopted.** iOS hard-ends
  every Live Activity at its ~8h cap and the corpse lingers, silently
  swallowing updates: the pulse card froze, the session face never appeared,
  and the corpse's stale state force-disarmed a genuinely armed session on
  every app foreground (the plan kept reverting to a document mid-PR-day).
  The controller now only treats a live activity as current, ends corpses on
  foreground and session start, re-arms a fresh card (wearing the session
  face if a session is armed), and the card can no longer arm or disarm the
  session machine in either direction; the End button keeps its explicit path.
- **Start-button retries no longer double-notify.** A same-activity intent
  within 3 minutes is absorbed as a retry (one log entry, one event, normal
  ack), and the intent dedupe key now includes the activity so same-instant
  intents for different activities can never supersede each other.

## 0.5.0 - 2026-07-09

### Added

- **Coach schedule + calibration awareness.** `health__read` now returns
  `plan_today` (the /gym-authored session with an `is_today` freshness flag)
  and `calibration` (days of data + whether WHOOP still flags calibration),
  so the in-chat coach reads a rest day, a PR day, and an early-days score
  correctly instead of guessing.
- **Workout-intent labels stapled onto scored cards.** A tapped/spoken intent
  is logged with a plan-derived label and a PR flag (detected from the plan
  title), then claimed by the workout it best fits (in-window, closest to
  start, once only) so the scored card reads "Session: Deadlift 1RM Test (PR
  attempt)" and the archive is self-describing. Consume-once keying means a
  cooldown walk or a two-a-day can never wear another session's label, and a
  score revision keeps the label it already earned.
- **Daemon-maintained daily log** at `~/.claude/channels/health/daily-log.md`:
  one line per day (recovery, HRV, RHR, sleep, strain, steps), newest first,
  90 days, regenerated on every scored fact. The durable memory anchor that
  journal and gym tooling read instead of querying the archive.
- **Body-stat canon** documented for the coach: the gym log is canonical for
  body weight (the WHOOP profile value goes stale); max HR = the WHOOP
  profile value auto-raised by any higher observed workout max, and every
  zone derives from it. Zone max synced to 187 on both the daemon and phone.
- **tmux BPM status segment** wired into the status line at a 5s refresh.

## 0.4.0 - 2026-07-09

### Added

- **Dual connections (hot standby).** The band accepts a second BLE central
  when two connects land inside its post-drop advertising window; the daemon
  now maintains that state deliberately. Single-writer ingest: only the
  primary source (mac at home) feeds the live math while the standby's frames
  are shadowed, so a doubled stream can never pollute HR/HRV; a disconnect
  admission from the primary hands the pen to the standby with the very next
  frame (zero-gap failover). Dual-up orchestration: at rest, on wifi, with the
  phone power-eligible (charging or >=40%), the daemon releases the current
  holder so both standing anchors race back in; retries with cooldown, a
  per-epoch attempt cap, and a sticky strikeout backoff that reconnect or
  wifi-edge churn cannot re-arm. Losing a dual leg starts a grace period so a
  walk-out's surviving holder is never released mid-exit. Standbys draining
  below 35% unplugged are released (a spare connection is a wall-power
  luxury). The phone reports its role: the app and lock screen show
  "standby · Mac is live" instead of claiming the band.
- **`release` arbitration message + capability negotiation.** Relayers
  advertise caps in hello (mac: release; phone: release + battery); the
  daemon only orchestrates against clients that opted in. The mac relayer now
  parses inbound commands. Legacy pause-probes remain for cap-less clients.
- **`plan_today` in `health__read`**: the /gym-authored session (title, rest
  flag, lifts) with an `is_today` freshness flag, so the in-chat coach is
  never schedule-blind on rest days or PR days.
- **Documented wire format.** The server instructions now spell out the
  literal channel envelope, per-event-class meta attributes, the plan_today
  contract, and the dual/active_source semantics (active_source = the
  WRITER). No skill load is required for any of it.
- **tmux status segment** (`scripts/tmux-bpm.ts`): zone-colored live BPM off
  the daemon's IPC socket; prints nothing when there is no live feed.

### Fixed

- iOS pending-connect re-arm inside didDisconnect is now deferred ~50ms
  (CoreBluetooth can otherwise wedge in a phantom connecting state with no
  real pending connection).
- A relayer's `status connected:false` clears its feed freshness immediately
  instead of coasting on the staleness window, which also keeps the dual flag
  and the phone's role display truthful after a release.
- `/health` skill allowed-tools now include the installed plugin-scoped tool
  IDs (previously only the dev-channel form, which could permission-prompt).
- Plugin manifest no longer depends on CLAUDE_PLUGIN_ROOT as an environment
  variable (Claude Code stopped exporting it to plugin MCP spawns, which
  killed the server at launch with -32000); the path is now substituted as a
  whole argument, matching attn/inb0x.

## 0.3.1 - 2026-07-09

### Fixed

- **Locked-phone feed loss from reacquire probes.** The daemon's blind
  mac-reacquire probe told the phone to go radio-silent for 25 s; with the
  screen locked, iOS suspended the radio-silent app in seconds and the
  `resume` verdict landed on a socket nobody was reading, killing the live
  feed until the next foreground. Three-part fix: the phone now runs the
  whole pause window inside a UIKit background task and self-resumes before
  suspension if no verdict arrives; every reconnect path uses a no-timeout
  pending `connect()` to the remembered band (survives suspension and wakes
  the app the moment the band advertises) instead of a timer-driven rescan;
  and the daemon only probes phones that affirmatively report being on
  wifi (the phone reports its network path in `hello` and on every change),
  since a phone on cellular is away from home and the mac cannot win the
  probe anyway.
- **Silent walk-out handover.** Standdown now parks with the pending
  connect armed instead of turning the radio fully off, so leaving the
  mac's range hands the band to the phone in the background; previously the
  phone had to be foregrounded once after walking out.

## 0.3.0 - 2026-07-09

### Added

- **iPhone relayer + gym companion** (`relayer-ios/`, SwiftUI, sideloaded via
  `scripts/build-phone.sh install`). The phone is the band's receiver whenever
  the Mac is out of range: same raw-frame WebSocket protocol over a
  tailnet-only `tailscale serve` HTTPS endpoint, mac-priority arbitration
  refereed by the daemon (`standdown` / `resume` / rest-only blind `pause`
  probes; freshness = frame arrival time), capture-first client so a dead link
  never costs frames.
- **HealthKit steps courier**: WHOOP-sourced step samples stream to the daemon
  with an ack-gated anchored query (batch paging, deletion forwarding so a
  revised hour can never double-count) into a new `steps_samples` table;
  `steps_today` joins the `health__read` surface and daily totals join
  `health__trend`.
- **Plan pipeline**: the `/gym` skill writes `plan.json` (atomic rename); the
  daemon watches it (mtime-checked), pushes `plan_updated` to connected
  relayers, and serves token-authed `GET /plan`. The phone renders every plan
  shape through ONE session component: ordered lift rows, tap-to-expand
  ladders (ramp / working / AMRAP / back-off tones, PR rungs in accent,
  conditional rungs outlined), structured `amrap` + `backoff` fields.
- **Workout intent**: one tap on the phone (plan-first sheet: today's session
  title is a single coral button) lands a `workout.intent` event in the live
  Claude session.
- **Lock-screen Live Activity**, two faces: a pulse card (live BPM + zone any
  time the phone holds the band) and a session card (plan title, native
  elapsed timer, BPM, next-set pointer, End button). Updates are serialized
  full-state snapshots from the BLE runloop; the pulse card survives Mac
  handback so BPM can return without a foreground re-arm.
- **Exercise completion + rest timers**: starting today's session arms the
  plan; checking a set off starts its prescribed rest (parsed from the plan's
  own rest strings, ranges resolve to the generous end), mirrored as an in-app
  countdown pill, a lock-screen countdown, and a "rest over" notification that
  also presents in-foreground. Hold a lift to bulk-complete it. Completion is
  keyed to the plan's date + generation so a regenerated plan starts clean.
- **Liquid-glass UI pass**: app icon (coral pulse mark), glass surfaces +
  capsule geometry throughout, ambient warm radials, hidden scroll indicators,
  SF Rounded display voice, true multiplication glyphs in schemes.

### Fixed

- devicectl device-ID extraction in `build-phone.sh` (model names contain
  spaces; extract the UDID by shape).
- Adversarial-review fixes shipped in the same pass: Live Activity
  read-modify-write races (serial snapshot pipeline), same-day plan
  regeneration remapping positional checkmarks, stale auto-expansion leaking
  across plans, and the streaming heart animation freezing at its first
  cadence.

## 0.2.0 - 2026-07-09

### Added

- **Live heart rate.** A bundled macOS BLE relayer (`relayer/health-relay.swift`,
  built via `scripts/build-relayer.sh`) subscribes to the band's Broadcast
  Heart Rate and streams every notification raw into the daemon over a
  token-authenticated loopback WebSocket. The daemon parses the standard
  Heart Rate Measurement format once (`src/hrparse.ts`), runs a live state
  machine (`src/livestate.ts`), and emits three new event classes:
  `live.session` (a sustained-hot heart rate auto-detects the workout start
  WHOOP itself cannot signal), `live.zone` (first sustained entry into Z3-Z5,
  once per zone per session), and `live.rest` (end-of-session summary with
  the 60-second HR-recovery read). Session summaries persist to a new
  `live_sessions` table; summaries describe the work, not the cooldown tail.
- **`health__live` tool + `/health live`**: current BPM, zone, feed health,
  session progress, and a rolling 5-minute resting rMSSD computed from RR
  intervals with artifact rejection (adjacent-beat pairing only, physiological
  range + max-jump filters); reports only when the wearer is still enough to
  trust.
- **Wake release**: WHOOP scores your sleep ~2 minutes after you get up, and
  that event now lifts the quiet-hours hold, so the morning recovery brief
  arrives when you wake instead of at the window boundary. Guarded to the
  final 3 hours of the window (a scored mid-night sleep fragment never flushes
  events at 2:30am) and re-arms every night. Togglable via
  `quiet_hours.wake_release`.
- Live-ingest config block (`live`: port, bind, token, max_hr, hot_bpm); the
  session threshold auto-derives from your resting HR via heart-rate reserve
  when not set.

### Fixed

- Channel detection now walks the ancestor process chain to the NEAREST
  claude process (v0.1.1's single-hop check never subscribed in real sessions
  because the manifest's runner sits between; and an unbounded walk would let
  nested claude sessions ack events into a void).
- `config_set` deep-merges the `live` and `quiet_hours` blocks: a partial
  patch can no longer wipe the relayer token or drop quiet-hours fields (which
  could crash-loop the daemon).
- The daemon never rewrites a malformed config file (repairable by hand)
  and config saves are atomic; the live-ingest token is redacted from
  `config_get`/`config_set` responses so it cannot land in transcripts.
- Live events bypass the quiet-hours hold (a workout proves you are awake)
  and are excluded from the daily budget count so training days cannot starve
  the recovery brief; moment-bound live events expire quickly if undelivered.
- The relayer only ever binds devices matching a name filter (default WHOOP,
  `HEALTH_RELAY_DEVICE` to override), never an arbitrary nearby HR strap; it
  recovers from Bluetooth power cycles, discovery/subscription failures, and
  silent streams, and its reconnect path no longer leaks sessions or ping
  chains.
- A live-listener bind failure or a bad frame degrades to live-HR-off instead
  of taking the whole daemon down; relayer clock skew cannot starve the feed.
- Session detection uses real elapsed time (a lossy sub-1Hz feed no longer
  slows milestone detection 4.5x), and a feed gap longer than the relayer's
  offline buffer is required before a session is declared over.

## 0.1.1

### Changed

- Events now broadcast to every channel-enabled session instead of routing to
  a single configured target (`event_target` removed from config and tools).
  Loading the plugin with the channel IS the subscription; first ack marks an
  event delivered for all.
- Channel-less sessions (a plugin's MCP server auto-loads in every CC session)
  now identify themselves and get tools only: they can no longer receive and
  silently swallow events Claude Code would never render.
- Delivery hardening: per-recipient in-flight tracking (no duplicate injection,
  latecomer sessions get targeted pushes of still-undelivered events, an event
  whose recipients all drop redelivers) plus a 60-second ack TTL so a failed
  handler or suspended session cannot strand an event.
- The plugin manifest is dual-mode: `${CLAUDE_PLUGIN_ROOT:-.}` resolves to the
  plugin cache when installed and to the repo when loaded as a dev channel
  (`claude --dangerously-load-development-channels=server:health` from the repo
  root now works for local development).

## 0.1.0

Initial release. The full loop, local-only:

- `healthd` daemon (launchd, always-on): Keychain-backed token rotator with
  single-flight refresh and persist-before-use rotation handling; typed WHOOP
  v2 client (pagination, 429 via X-RateLimit-Reset); SQLite archive with full
  first-run backfill and idempotent upserts; reconciliation poller; HMAC-verified
  webhook receiver (localhost-only, tunnel-friendly).
- Decision engine, quiet by default: recovery briefs, workout cards, strain
  crossings, multi-day-gated vitals alerts, trend alerts, bedtime nudges,
  calibration notes, daemon health. Class toggles, cooldowns, daily budget,
  quiet hours.
- Channel injection into Claude Code sessions (single target session, offline
  queue with supersede + expiry, ack-based delivery).
- MCP tools: `health__read`, `health__trend`, `health__workout_intent`,
  `health__config`, `health__status`; `/health` skill.
- Guided onboarding: dev-app registration, Keychain, OAuth consent, backfill,
  launchd install.

Hardening in this release (from an adversarial code review): re-scored recoveries
supersede a stale queued brief instead of being suppressed; the poller reconciles
by a fixed occurrence-time window so late edits to older records are caught;
the daemon singleton guard verifies the PID is actually healthd (survives reboot
PID reuse); a partial first backfill no longer replays history as fresh events;
socket writes handle backpressure so large trend frames never truncate; un-acked
events are not re-injected as duplicates; the daily budget counts events queued,
not just delivered; setup stops a running daemon before touching the single-use
refresh token; and a failed OAuth exchange fails setup cleanly instead of hanging.
