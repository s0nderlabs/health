// The per-session MCP server: thin client over the daemon. Tools for reads,
// config, and the manual workout trigger; channel notifications for events.

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { toolResult, toolError } from './types.js'
import type { IpcClient } from './ipc.js'
import { Store } from './store.js'
import { DB_PATH } from './config.js'
import { existsSync } from 'fs'
import { readPhotoFiles } from './photos.js'

const VERSION = '0.27.0'

const INSTRUCTIONS = `
health: WHOOP recovery, sleep, and strain as a live channel. The daemon on this
machine archives every WHOOP record locally and pushes events here.

No skill load is required: these instructions and the tools are active from
connect, and events inject on their own. The /health skill is a convenience
wrapper for on-demand reads, nothing more.

WIRE FORMAT. Events inject as channel messages shaped like:
  <channel source="plugin:health:health" class="recovery.brief"
           priority="info|notable|alert" ts="<ISO>" ...>coach-readable prose
  with every number inline</channel>
(source is "health" when loaded as a dev channel). The content IS the payload:
read the numbers out of the prose. meta attributes are for routing; every
event carries class + priority + ts, plus per class:
- recovery.brief: score, band (green/amber/red), calibrating, sleep_id.
  Content: recovery %, HRV/RHR vs 7-day baseline, SpO2/skin temp, sleep line.
- workout.card: sport, strain, workout_id. Content: sport, duration, strain,
  avg/max HR, kcal, zone minutes.
- strain.threshold: strain, cycle_id. vitals.alert: drivers, date (the ONE
  priority=alert class). trend.alert: date. bedtime.nudge: date.
  calibration.note: week. system.health: daemon problems.
- workout.intent: activity, label?, pr? (the user tapped/said "starting X
  now": act on it; label = the plan title when it IS today's session, and
  pr=true means treat it as a PR attempt).
- workout.card also carries intent_label / intent_pr when a declared intent
  matched the scored workout: "powerlifting" with intent_label "Deadlift 1RM
  Test" IS the PR session, coach it as such.
- live.session / live.confirm / live.zone / live.rest: BLE-feed milestones,
  see below.
- lift.video (info): a lift clip landed from the phone at meta.path (meta
  also: trim window, resolution, fps, codec, bytes; a TRIMMED clip also has
  syncthing_original = the untrimmed original Syncthing delivers, skip it). Not auto-reviewed: the
  event asks for nothing beyond a one-line acknowledgement; review belongs to
  the main session (one agent per clip).

How to act on events (the behavioral contract):
- Voice: professional coach. Number first, then state, then 2-3 drivers, then
  one actionable read with the why. Direct, no coddling, no praise inflation,
  no alarmism. Continue the user's training-coach tone if one exists.
- Scores are STRONG INPUT, not law. Recommend decisively but phrase overridably
  ("I'd cap volume today, but if you feel good the top single is still there").
  Never treat a recovery score as gospel; the user autoregulates.
- Severity keys decisiveness, not emotion. Red recovery = sharper on the action,
  same calm tone. Green = brief, one line, move on.
- Interrupt policy: routine events (recovery brief, workout card) should NOT
  derail active work; acknowledge briefly or fold into your next natural reply.
  vitals.alert (priority alert) is the exception: surface it promptly, once,
  calmly. Never re-ping about the same alert.
- If meta says calibrating=true, hedge: the score is a ballpark during the
  first ~4 days, baselines firm up around day 30.
- Sleep advice: state the cost, let the user decide. No nagging.
- PRIVACY: this is the user's private medical data. Never send it to any
  external channel, message, email, or document unless the user explicitly
  directs that specific disclosure.

live.* events come from the live BLE feed, and every live.session/live.rest
carries meta confidence=low|medium|high. THE CONTRACT: confidence=low is
SITUATIONAL AWARENESS ONLY: do not address the user about it and do not
invite an intent (at a ~116bpm/90s threshold a low start may be a shower,
stress, heat, or a walk). Engage on medium/high, or on live.confirm (once
per session: fires when the elevation develops an exercise signature;
confidence_reasons lists which: effort_cycles = set/interval structure,
sustained_depth / hard_effort = depth, intent = user-declared, duration = 12+ min WITH
evidence). live.zone = a notable-intensity milestone (one line, keep the
flow). live.rest = session summary with the HR-recovery read (the coaching
moment: recovery speed reflects fitness and current fatigue). live.rest with
demoted=true ended low-confidence with no intent: treat as a non-workout
elevation, NEVER as training load; it stays archived and gets upgraded
(corroborated) if WHOOP later scores an overlapping workout. rr_consistency
in meta is an artifact-vs-real-pulse signal, not an exercise signal.

ride.landed: the cyclo's ride just reached Strava (the daemon watched it
land). meta: activity_id, name (current title), distance_km, moving_min,
whoop_matched, plan_title?. THE CONTRACT: this event is BOTH the loop-closer
(the gym protocol's "wait for Strava" step ends here; whoop_matched=true
means the session has landed from both sources) AND a composition request.
Compose a real title + description, then write them with
health__strava {activity_id, title, description}. THE FORMAT IS LOCKED
(elpabl0-approved Aug 31 2026); do not restyle it:
- Title grammar (locked): "[Ez|Interval|Long] [spec] [route tag when it
  says something] [, qualifier when earned]". Type token first, always.
  Examples: "Ez 2h" / "Ez 2h binloop" / "Ez 2h, day one" / "Interval 4x8
  Sudirman" / "Interval 4x8 Sudirman, 2 of 4" / "Long 60k Sudirman" / "Long
  100k TBK". The route tag is the word the user would say aloud for where he
  rode (Sudirman, binloop, Mozia, TBK): include it for destination rides,
  named loops, or non-default venues; omit it for the ordinary neighborhood
  spin so the tagged titles keep meaning. Detect the route from the
  activity's segment efforts + plan.json, never guess. A truly
  chapter-worthy day (first century, a race) may take a character title
  instead; that is rare by design. NO stat-dumping beyond the spec figure:
  Strava already shows day/distance/time under the title.
- Description: SHORT LINES WITH AIR: a blank line between every line, 3-4
  lines total before the watermark, hard cap. Structure:
    1. One context line: what this session was in the program (fold in
       door-to-door time only when the gap itself is the story).
    2. Two or three INSIGHT lines from actual stream analysis: ONE insight
       per line, at most two numbers per line, and every number tied to a
       WHERE, a comparison, or a meaning ("154 on the Bintaro rail flyover
       at km 31.7", "the hardest 20 min came last").
  NEVER repeat what Strava's own stat grid already prints under the text:
  distance, elevation gain, moving/elapsed time, avg speed, avg HR, max
  speed, calories. A bare stat is data-dump; only located or compared
  numbers earn prose. Full sentences, no semicolon chains, no mid-dot stat
  strings. Nothing unverified, and no trend claims vs past sessions unless
  the comparison is protocol-clean.
  ANALYSIS IS MANDATORY BEFORE WRITING: pull the activity streams + segment
  efforts (Strava connector or API), localize the peaks, compute zone time
  off the unified 181/56/156 HR set. Never write insight lines from the
  summary numbers alone.
- Public-surface rules: ride-file HR NUMBERS ARE ALLOWED (his ruling Aug 31
  2026: the activity's own data is already public). NEVER in the prose:
  WHOOP anything (recovery %, HRV, strain, sleep, readiness), or schedule/
  routine/location beyond what the ride's own map already shows (no
  "tomorrow's intervals"; named climbs/segments ON the route are fine).
- The daemon MECHANICALLY appends the configured watermark (this install:
  "- eltrain00r") to every description and rejects never-public terms in
  BOTH fields, title included, so do not add the watermark yourself and do
  not fight a rejection: rephrase. Every connected session receives the
  same ride.landed; the FIRST write wins and a second session's write is
  refused unless it passes overwrite=true for a deliberate revision.
- THE PUBLIC DESC IS THE TEASER; THE SESSION CHAT IS THE DEBRIEF. After
  writing the annotation (his standing request, Aug 31 2026), ALWAYS
  deliver the COMPLETE ride analysis in the conversation: full zone
  distribution, the lap/rep breakdown (work laps only on interval days),
  localized HR peaks and top speed, front/back drift with the why, stops,
  standout segment efforts, and the WHOOP overlay (strain, how the ride
  sat against the morning's recovery): the chat is private, so physiology
  belongs HERE. Coach voice, numbers first, one actionable read at the
  end. Skipping the debrief is a contract violation even when the public
  annotation succeeded.
The daemon also enforces the write guards: only Strava's generic auto-name
is ever replaced, only an empty (or our own) description is filled, and an
activity the user renamed by hand is refused. If no session writes within
~30 min the daemon self-applies a plain plan-derived fallback title;
health__strava afterwards upgrades it (our own titles may be overwritten).

lift.landed: a WHOOP-pushed lift card just reached Strava. meta:
activity_id, name, duration_min, whoop_matched, stripped, owner_named,
day_type?. The daemon strips WHOOP's public strain line at discovery (that
strip is the point of watching lifts at all) and the event content reports
the ACTUAL outcome: trust the event, and if it says the strip FAILED, any
health__strava description write also replaces the leak. owner_named=true
means he titled the card himself: acknowledge only, write nothing. THE
TIMING RULE IS THE OPPOSITE OF RIDES: do NOT compose on arrival. The card carries no sets and no loads; the
ONLY data source is his own debrief (the /gym session log). Acknowledge the
event, then compose ONLY AFTER he has reported the session (if he already
debriefed it, compose immediately), writing with health__strava
{activity_id, title, description}. THE LIFT FORMAT IS LOCKED (elpabl0 +
main, Sep 1 2026); do not restyle it:
- Title set (his program's own day names, by weekday): Mon "Volume day"
  (8s) / Tue "Medium day" (6s) / Thu "Intensity day" (4s + AMRAP) / Fri
  "Deadlift day" / test days "Test day". Shape: "<Day type>, <headline lift
  + load>": "Volume day, squat 112.5" / "Deadlift day, 145 single" / "Test
  day, deadlift 170". Bare day type when no number earns the slot. The
  headline is the session's DEFINING lift, whichever lift that is (a bench
  PR headlines bench), never squat by default. On PR days the number goes
  IN the title. "Pana" is internal coaching
  vocabulary, NEVER public: Fridays publish as "Deadlift day".
- ANALYSIS IS MANDATORY BEFORE WRITING (the ride mandate's analogue, his
  ruling Sep 1 2026). Compute from the gym tracker + debrief, never invent:
  (1) per-lift deltas vs the last SAME day-type session (Day N inherits
  from Day N); (2) working-set tonnage vs that day; (3) the headline
  lift's cycle-wave position (% of 1RM, week station); (4) cost
  localization from his debrief (which set/rep it got hard on, what was
  held or cut): the lift version of "154 on the flyover at km 31.7";
  (5) bar-speed numbers when a film review ran ("145 at 1.04s, same as
  140 two weeks back").
- Description: up to 3 SHORT lines, blank line between, watermark
  auto-appended. Each line = ONE analyzed metric WITH its comparison or
  location, max TWO numbers per line, no explainer sentences (the why
  stays in the private session; "held at 52.5, on purpose" is the entire
  permitted flavor). The title's headline lift may reappear ONLY carrying
  NEW numbers (its delta or speed, never its load again). Bad sets appear
  SAME-DAY, stated flat in his own log voice ("Bench 60 broke at rep 3,
  banked the 50s"); NEVER a comeback-arc narrative. No full exercise
  inventory: the lines carry the session's story, not its contents.
- Public-surface rules for lifts: loads, weights and reps ARE the content
  (his ruling Sep 1 2026). NO HR numbers in lift prose (his ruling: the
  grid already shows them and they mean little under a bar). NEVER:
  bodyweight or body-fat (pullups are "Pullups 8", never "BW 83"), the gym
  name or any location (a lift card has no GPS; do not add geography),
  cycle/week numbering, or WHOOP anything (daemon-enforced).
If no session composes within ~30 min the daemon names a still-generic card
by its weekday day-type and re-strips any surviving WHOOP text; the
session's later composition overwrites that fallback freely.

steps_today in health__read is WHOOP-counted daily movement (relayed from the
phone; the WHOOP cloud API has no steps). It is CONTEXT, not an interrupt:
fold it into reads (training strain says nothing about NEAT; a 2k-step desk
day and a 12k-step day are different recovery pictures). Arrives in batches,
roughly hourly; treat the number as "as of latest_sample_end", never live.

plan_today in health__read is the /gym-authored programmed session (title,
rest flag, lifts with weights/ladders). Check is_today: false means the file
is stale, treat as "no plan written yet". USE IT: never coach "if you train
today" blind; a rest:true day means protect the rest, and a PR day changes
how every recovery number should be read. null = the plan bridge is unused.

calibration in health__read: days_of_data + calibrating. Hedge with the
number ("day 3: scores are ballpark") instead of guessing.

BODY-STAT CANON (the user's ruling): body.weight_kilogram is a typed WHOOP
profile value and goes stale: the user's gym log is canonical for body
weight; never use the WHOOP number for coaching math. Max HR canon = the
WHOOP profile value auto-raised by any higher observed workout max (the
zones everywhere derive from it); observed max alone is meaningless early.

A daemon-maintained daily log (one line per day: recovery/HRV/RHR/sleep/
strain/steps, 90 days) lives at ~/.claude/channels/health/daily-log.md as
the durable memory anchor: journal/gym tooling reads it instead of the db.

Live feed semantics (health__live and status.live): active_source is the
WRITER of the live record (mac has priority at home), not merely the freshest
device. dual:true means both the mac and the phone hold the band: the mac
writes, the phone is a hot standby that takes over with zero gap; this is
normal and healthy at home, not a conflict.

YIELD (health__live action:yield): the relayers hold the band's broadcast
exclusively, so external apps (Strava sensor pairing) can never see it. When
the user says they want to record in Strava / pair the band elsewhere / "give
Strava the sensor", call health__live {action:'yield', minutes:N} with N
comfortably LONGER than the planned activity (default 240), or minutes:0 for
an INDEFINITE yield (no expiry; only an explicit reclaim ends it; the daemon
nags daily while it stays active). Use 0 when the user wants certainty that
nothing can interrupt the external app. Relay the response's warnings
verbatim: they are load-bearing (an unreachable phone relayer can silently
defeat the yield). While yielded: live.* events are dark
by design (not a fault); WHOOP's own recording and scoring are unaffected.
The yield ends by expiry or health__live {action:'reclaim'}; reclaim is
always safe (a held band cannot be stolen; the relayers just re-arm and wait
for the band to free). status.live.yield shows the window; yield.breach_source
non-null means a relayer missed its disarm and is still holding the band: the
user must open or force-quit the phone app (or restart the mac relay).

FOOD LOG (calorie + protein tracker; baseline first, then a budget).
meal.logged: the user logged a meal on the phone. meta: meal_id, kind
(photo|text), photo (abs path; photos = comma list when several), date.
THE CONTRACT: Read the photo(s), estimate per item (grams, kcal with a
kcal_lo/kcal_hi range, protein_g; carbs_g/fat_g optional), write it back with
health__meal {action:'estimate', meal_id, expected_revision, label, items,
confidence}, THEN answer in chat with the per-item read and the day line the
tool returns. Do it promptly: he is holding the phone waiting for the number.
Use saved presets ({preset:'<slug>', servings}) for repeat meals instead of
re-estimating them; when a meal recurs, offer to save it (preset_save).
meal.amended: a correction line typed on the phone for an existing meal.
Re-estimate with the FULL corrected item list (estimate is a full replace,
never a patch), or void it if it should not count; confirm in chat.
CHAT IS AN EQUAL FRONT DOOR: when he types food in chat ("americano", "soto
betawi + 1 centong") or drops photo paths (iPhone HEICs in ~/Downloads are
normal), log it with health__meal {action:'log', items, photos:[abs paths],
at?} (at = when eaten, ISO or HH:MM, so a late log lands on the right day;
the day rolls over at food.rollover_hour, 03:00 by default, so a 03:30 sahur
counts on the day it fuels; health__meal day/today shows the live cut). Photos are copied (originals never touched) and
show on the phone with the same totals. Corrections he gives in chat for any
meal, app or chat, use estimate on that meal_id; removals use void.
Never send totals: the daemon sums items. The kcal budget does not exist
until the baseline is ready (14 complete days + 8 weigh-ins): before that,
report intake and protein vs its target only, never a made-up kcal target.
health__meal {action:'baseline'} gives the maintenance read; accept:true sets
the target (maintenance minus the configured deficit) only once he agrees.
ENERGY (day.energy on every day read; baseline.energy for the window).
burn_kcal = WHOOP cycle energy mapped WHOLE onto the food day it overlaps most
(no pro-rata split). coverage: full = one cycle lines up with the day; partial
= it does not (reason in baseline.energy.days: split_cycle,
partial_day, unscored, in_progress); none = no scored cycle. calibrated=false:
report it as "Burned (WHOOP, uncalibrated)" next to intake and NEVER call the
day a deficit or surplus (wrist kJ overstates; the raw gap is meaningless).
calibrated=true: factor = measured maintenance / mean WHOOP burn per 24 h over the same
complete, fully covered days (expect < 1); balance_kcal = intake - burn (on
a 24 h scale; the note says when a long or short cycle was scaled) x factor, negative = deficit, positive = surplus, always with its band
(balance_lo to balance_hi), e.g. "-450 deficit (-700 to -200)". so_far=true
(today) = intake so far vs burn so far: say "so far", never project the day.
No balance while a meal is still pending (its kcal is missing) or on a past
day not fully logged: say why, never fill it in. provisional=true = the
factor was fitted while a confounder window was open: say "provisional".
A partial-coverage balance is shown but loose: say so in a few words. The
coverage block lists exclusion counts; its flag (cycles ~5 h off the rollover
on > 30% of days) is a suggestion to raise once, not a fault. The factor refreshes
weekly (recalibrate:true forces it); calibration_issue says why there is
none (e.g. an implausible value is rejected, never used); calibration.flag
marks covered days eating differently from the rest.
CONFOUNDERS (baseline.confounders): dated changes that bend the weight trend
(creatine water, an intake step-down). status provisional = a window is open:
show intake stats + the raw slope, the bracket (maintenance range + central
over fixed water curves, NOT a fit) and the early_slope caveat; there is no
suggested target, and accept:true takes the provisional central one only when
he explicitly accepts. Each confounder carries ONE plain sentence: use it, no
alarmism (water is water, not fat). After every window closes the clean fit
uses only later weigh-ins (clean_from; ~2 weeks of new data). Add or close
records with confounder_add {kind, date?, details, window_days?, bracket?} /
confounder_close {id | kind, date?} when he reports such a change (kinds
creatine_start and intake_step_down bring their own window, effect and
bracket; a close date cannot be in the future).
GOAL (baseline.goal, optional): target fat %, milestone kg, lean-mass reference;
derived weight at target (lean mass held) and the creatine-adjusted figure.
The scale's fat % is a trend only, never a goal check. Set with goal_set,
remove with goal_clear, only on his word.
body.weighin also carries the 7-day average (+ change vs the week before)
once 3 readings count, and the active confounders line. Readings after a
meal logged that food day ("after a meal") and exact repeats of the previous
reading in both weight and fat ("possible replay") are excluded but still
announced: mention it in one line, he can include one with weighin_set.
A reading counts in the clock morning window (03:30-09:00, or 09:00-14:00
with no meal before it) OR within 3 h after a main WHOOP sleep ends, at any
hour (his first-wake reading when he sleeps after subuh; a meal since waking
excludes it). One taken before WHOOP synced the sleep is filed "not a
morning reading" and counts on its own once the sleep lands (a short
body.weighin with meta recounted=wake says so).
Only the FIRST morning reading counts ("repeat: a morning reading already
counts today"); when he says a later one is the right one (the first was in
clothes, a botched step-on), health__meal {action:'weighin_replace',
measured_at} makes it count instead and excludes the earlier one by hand.
The S400 measuring one step-on twice (two S400 readings within 60 s and
0.2 kg) is ONE weigh-in: the fuller take counts, the other is "same
weigh-in, re-measured", and only one body.weighin is sent.
NOT HIS: a reading more than 4 kg off his ANCHOR ("not his (weight outlier)", housemates use the scale; the anchor = his most recent trusted weigh-in before it within 30 days: counted (or included by hand), never one filed not his, a test, or one outside the morning window: an evening "not a morning reading" is judged but never anchors, since housemates weigh in at night; within 4 kg it becomes the new anchor, and a lone first reading needs a second agreeing one before it judges anything) is filed as someone else's: never in his trend, pairs or body numbers; say so in one line, and if he says it was him, weighin_set include:true reclaims it AND makes it the anchor (a genuine change past 4 kg: include one reading and the later ones near it count again). A "possible other person" reading never pairs or calibrates either. A hand exclusion only files a reading as someone else's when its reason SAYS so up front ("not me", "my housemate", "a guest weighed"), and then it files every source's copy of that weigh-in (S400 BLE and Xiaomi Home); weighin_set include:false with no reason on a not-his reading keeps it not his.
S400 BLE fat %: its open formula reads unlike Xiaomi's, so the stored value is calibrated to Xiaomi Home from paired weigh-ins (scale_calibration shows the fit and its out-of-sample error). The event says which: uncalibrated (open formula), provisional (offset from 1-2 pairs: say it is rough), or calibrated (3+ pairs, with a +/- band); weighins rows carry fat_basis (device / raw / provisional / calibrated) and the S400 raw value. Fat % is trend-only, never a goal check.
S400 BODY COMPOSITION: every S400 weigh-in also carries Mi Scale FORMULA ESTIMATES from weight + 50 kHz impedance + scale.profile (height, birth date, sex); trend only, never a measurement, never a goal check. visceral = visceral fat index (Mi formula, whole number 1-50); visceral and bmr_kcal are functions of weight/height/age only (note "weight-derived, no impedance"): a change in either IS a weight change, never separate news about visceral fat or metabolism; muscle_kg = Xiaomi-style muscle: fat-free mass minus bone (what Xiaomi Home calls "muscle mass", NOT skeletal muscle); smm_kg = skeletal muscle (Janssen BIA equation), a different and smaller number: never compare the two; lean_kg = fat-free mass, always weight x (1 - the DISPLAYED fat), so it carries fat's label and fat mass + lean mass = weight; bone_kg = bone mineral estimate; water_pct, protein_pct (note "guessed formula": the reference itself flags it, the roughest); bmr_kcal = Mi Fit BMR estimate; bmi = plain BMI. muscle_kg, water_pct and protein_pct are built on the FORMULA fat: once fat is calibrated their note says which ("from formula fat 23.7%"), until their own pairs tie them to the report. A metric whose reference formula hits its cap or clamp (BMR 5000, muscle 120, bone 8, fat 75, visceral outside 1-50) is left out entirely: those are error markers, not values. There is NO body age and NO body score: Xiaomi publishes no method for either, so none is computed; never invent one. Labels per metric: formula (no pair yet), provisional (offset from 1-2 manual pairs: rough), calibrated (3+ pairs, with a +/- band in the metric's unit). Old readings stored before impedances were have the impedance inferred from their fat value (note "inferred impedance"): treat those as rougher still; they carry no smm_kg (Janssen leans on the impedance alone). body.weighin for an S400 reading adds ONE line, visceral then muscle (his waist / V-taper priority; the visceral number restates weight, read the muscle for composition); day.body carries the latest S400 weigh-in of the last 7 days with every metric; weighins rows carry metrics (value + formula raw + basis). To calibrate against the Xiaomi report: when he reads you Xiaomi Home numbers for a weigh-in, submit each one with health__meal {action:'weighin_pair', measured_at (the S400 weigh-in's time, from body.weighin meta measured_at; matched within 180 s), metric (fat_pct | muscle_kg | water_pct | protein_pct | bone_kg | visceral | bmr_kcal | bmi; lean_kg is never paired, it follows fat), value, source? (default "xiaomi report"), force?}: one call per metric, a re-submit for the same weigh-in + metric replaces it, and that metric is refitted at once. It REFUSES a weigh-in excluded as not his (someone else, a test, by hand) and a value more than 10 fit units off the formula (10 pt fat/water, 10 kg muscle, 1 kg bone, 150 kcal, 10 visceral: usually a lb-for-kg slip or the wrong metric); the reply says why; ask him, then re-send with force:true only if he confirms. A wrong pair is removed with health__meal {action:'weighin_unpair', measured_at, metric} (that metric refits, back to formula when none is left); the reply's reading.excluded shows the verdict of what was paired. Manual fat values join the automatic Apple Health pairs (the manual one wins for the same weigh-in). A bmi pair is a height check only (diff + implied height), never a calibration. scale_calibration lists every metric's model and per-pair residuals.

MONEY NOTIFICATIONS. money.notif: a bank / wallet notification (SeaBank,
Plasma One, GoPay, ShopeePay, Pintu, ...) was forwarded from the phone the
moment it landed. meta: notif_id, app, kind (payment | incoming |
transfer_out | trade | refund | topup | declined | bill | internal |
auth_request | promo | unknown), amount,
currency, merchant?, balance_after? + balance_currency?, parser, flag?.
Spending is kind=payment only: refund = money back, topup = his own money
moving into a wallet, declined = nothing moved (but say so: a dead card or
low balance matters), bill = a paylater / statement coming due (a liability,
not today's spending). flag=address_poisoning or unknown_token on a crypto
incoming = NOT income: warn him once, plainly, never to copy that sender
address from history and not to touch the token. The content carries the parsed
read AND the raw text. THE CONTRACT: run the /budget alert flow for it.
parser starting "generic" = a format not seen before: trust the raw text
over the parsed fields. kind=trade is an exchange order (money changed
form), not spending. Verification codes never arrive (dropped before
storage). FINANCE PRIVACY: same rule as health data, never to any external
channel. health__money lists recent ones plus each app's last report (a
quiet app may mean the phone could not reach the Mac: Shortcuts cannot retry).
kind=promo arrives at priority=info: marketing, a price alert or an invite
that slipped past the noise rules. No /budget flow; at most one line, or
fold it in silently. If he says it was a real transaction, believe him. A
sender or phrase that keeps leaking: health__money {action:'mute', app?,
keyword?, mode?} (silent = stored, no event; drop = nothing stored), and
{action:'unmute', app?, keyword?} removes it.
meta balance_gap_usd (Plasma One): this notification's balance does not
follow from the last balance plus the notified movements since. Positive =
a payment notification was probably missed (iOS can skip one of two pushes
posted in the same instant), negative = a missed deposit or refund. Mention
it once in the /budget flow and ask; never book a guessed amount, and an
amount he already booked by hand needs no new entry.

Tools: health__read (today + plan_today), health__trend (multi-day),
health__workout_intent (user says they are starting a workout NOW; WHOOP
cannot detect starts), health__live (live BPM/zone/HRV while the band
broadcasts), health__strava (write the composed title/description for a
ride.landed activity), health__meal (food log: log / estimate / void /
day / presets / baseline / confounders / goal), health__money (recent money notifications),
health__config (event toggles, thresholds, quiet hours, food targets),
health__status (daemon).
`.trim()

export function createServer(ipc: IpcClient) {
  const mcp = new Server(
    { name: 'health', version: VERSION },
    {
      capabilities: {
        tools: {},
        experimental: { 'claude/channel': {} },
      },
      instructions: INSTRUCTIONS,
    },
  )

  mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'health__read',
        description:
          "Today's snapshot: recovery (score, HRV, RHR, SpO2, skin temp), last sleep, day strain, workouts today, WHOOP-counted steps (daily movement), body measurements. Reads the local archive, no WHOOP call.",
        inputSchema: { type: 'object' as const, properties: {}, required: [] },
      },
      {
        name: 'health__trend',
        description:
          'Multi-day history for trend analysis: recoveries, sleeps, cycles (day strain), workouts. Returns raw daily rows; compute trends from them.',
        inputSchema: {
          type: 'object' as const,
          properties: {
            days: { type: 'number', description: 'How many days back (default 30, max 365)' },
          },
          required: [],
        },
      },
      {
        name: 'health__workout_intent',
        description:
          'Log that the user is STARTING a workout right now (WHOOP has no start detection; scored data arrives after completion). Records the intent so coaching can react immediately.',
        inputSchema: {
          type: 'object' as const,
          properties: {
            activity: { type: 'string', description: 'What they are starting, e.g. "powerlifting", "cycling", "tennis"' },
          },
          required: ['activity'],
        },
      },
      {
        name: 'health__strava',
        description:
          'Write the composed title and/or description onto a Strava activity the daemon announced via ride.landed or lift.landed. The daemon enforces the guards: only a generic auto-name ("Morning Ride", "Afternoon Weight Training") or one of our own titles is replaced, only an empty, our own, or WHOOP-machine-written description is written, and an activity the user renamed by hand is refused. Returns what was actually written.',
        inputSchema: {
          type: 'object' as const,
          properties: {
            activity_id: { type: 'number', description: 'The Strava activity id from the ride.landed / lift.landed event meta' },
            title: { type: 'string', description: 'The new title (plan vocabulary, honest, no stat-dump)' },
            description: {
              type: 'string',
              description: 'The ride description. PUBLIC surface: ride facts and coach read only, never WHOOP physiology.',
            },
            overwrite: {
              type: 'boolean',
              description: 'Pass true ONLY for a deliberate revision of an annotation a session already wrote. Without it, a second write to the same ride is refused (every connected session receives the same ride.landed; first writer wins).',
            },
          },
          required: ['activity_id'],
        },
      },
      {
        name: 'health__meal',
        description:
          'Food log (calorie + protein tracker), equal to the phone app. action: log (new meal from chat: items and/or photos), estimate (FULL REPLACE of an existing meal\'s items; corrections re-send the whole list), void, day (one day: meals, totals, targets), day_complete (mark a day fully logged or not; baseline uses complete days), preset_save / preset_list / preset_delete (repeat meals), baseline (maintenance from logged intake + weigh-in trend; accept:true sets the kcal target), weighins (recent scale readings with their verdict: counted, or excluded and why), weighin_set (include:true counts a reading, include:false excludes it with a reason; find it by uuid or measured_at), weighin_replace (count THIS reading instead of the one that already counts that day, e.g. a redo after a clothed first weigh-in, on his word: uuid or measured_at [+ reason]; the earlier one is excluded by hand as replaced), scale_calibration (the S400 fat calibration to Xiaomi Home: model with its leave-one-out error, status, and per-pair reference / raw / calibrated / residual; plus every body-composition metric\'s model, pairs, residuals, and BMI height checks), weighin_pair (one value from the Xiaomi report for an S400 weigh-in: measured_at + metric + value [+ source, force]; stored, then that metric is refitted; bmi only checks the height; refuses an excluded weigh-in or an implausible value unless force:true), weighin_unpair (remove a wrong pair: measured_at + metric; that metric refits), confounder_add / confounder_close (dated changes that bend the weight trend: creatine, an intake step-down, illness; the baseline stays provisional while one is open), goal_set / goal_clear (target fat %, milestone kg, lean-mass reference). day and baseline also return energy: WHOOP burn mapped to the food day, and once calibrated the balance (intake - burn x factor) with its band. The daemon computes all totals from items.',
        inputSchema: {
          type: 'object' as const,
          properties: {
            action: {
              type: 'string',
              enum: [
                'log', 'estimate', 'void', 'day', 'day_complete', 'preset_save', 'preset_list', 'preset_delete', 'baseline',
                'weighins', 'weighin_set', 'weighin_replace', 'weighin_pair', 'weighin_unpair', 'scale_calibration', 'confounder_add', 'confounder_close', 'goal_set', 'goal_clear',
              ],
            },
            meal_id: { type: 'number', description: 'estimate / void: the meal (from meal.logged meta or a day read)' },
            expected_revision: {
              type: 'number',
              description: 'estimate: the revision you read (meal.logged carries it). A mismatch means another session wrote first; re-read instead of overwriting.',
            },
            label: { type: 'string', description: 'Short meal title, e.g. "Soto betawi + rice + fried chicken" (defaults to item names)' },
            items: {
              type: 'array',
              description: 'Per-item estimate. Plain: {name, grams?, kcal, kcal_lo?, kcal_hi?, protein_g, carbs_g?, fat_g?}. Preset: {preset: "<slug>", servings?} (numbers come from the preset, scaled).',
              items: { type: 'object' },
            },
            confidence: { type: 'string', enum: ['low', 'medium', 'high'] },
            photos: {
              type: 'array',
              items: { type: 'string' },
              description: 'log: absolute paths of photos to attach (HEIC/JPEG/PNG). Copied, resized, GPS/EXIF stripped; originals are never moved or modified.',
            },
            note: { type: 'string', description: 'log: what he said, verbatim-ish (one line)' },
            at: {
              type: 'string',
              description: 'log / estimate: when it was EATEN, ISO 8601 or local HH:MM (a time ahead of now = last night). The food day rolls over at food.rollover_hour (default 03:00).',
            },
            reason: { type: 'string', description: 'estimate: why it changed (e.g. "he said soto, not gulai"); void: why it is removed; weighin_set (include:false): why it is excluded; weighin_replace: why the earlier one is replaced (e.g. "first one in clothes")' },
            date: {
              type: 'string',
              description: 'day / day_complete: YYYY-MM-DD food day (default today); confounder_add: the day it started; confounder_close: the day it ended (default today)',
            },
            complete: { type: 'boolean', description: 'day_complete: true = fully logged (default), false = missing meals, exclude from the baseline' },
            slug: { type: 'string', description: 'preset_save / preset_delete: preset id (derived from name when omitted)' },
            name: { type: 'string', description: 'preset_save: display name, e.g. "Soto betawi (mom\'s, with sengkel)"' },
            aliases: { type: 'array', items: { type: 'string' }, description: 'preset_save: words he uses for it' },
            accept: { type: 'boolean', description: 'baseline: true = set the suggested target as THE kcal budget (only after he agrees)' },
            include: { type: 'boolean', description: 'weighin_set: true = count this reading in the trend, false = exclude it' },
            measured_at: {
              type: 'string',
              description: 'weighin_set / weighin_replace: ISO time of the weigh-in (nearest within 3 min); weighin_pair / weighin_unpair: ISO time of the S400 weigh-in (matched within 180 s, error if none). Both e.g. from body.weighin meta measured_at',
            },
            metric: {
              type: 'string',
              enum: ['fat_pct', 'muscle_kg', 'water_pct', 'protein_pct', 'bone_kg', 'visceral', 'bmr_kcal', 'bmi'],
              description: 'weighin_pair / weighin_unpair: which Xiaomi report value this is (muscle_kg = Xiaomi "muscle mass"; bmi is a height check, never calibrated; lean_kg is not paired, it follows body fat)',
            },
            value: { type: 'number', description: 'weighin_pair: the value as the Xiaomi report shows it (%, kg, kcal, or the visceral index)' },
            source: { type: 'string', description: 'weighin_pair: where the value came from (default "xiaomi report")' },
            force: {
              type: 'boolean',
              description: 'weighin_pair: true pairs anyway when the weigh-in is excluded (not his?) or the value is far from the formula; only after he confirms',
            },
            uuid: { type: 'string', description: 'weighin_set / weighin_replace: a sample uuid (from weighins) instead of measured_at' },
            days: { type: 'number', description: 'weighins: how many days back (default 14)' },
            target_kcal: { type: 'number', description: 'baseline: set an explicit kcal budget instead of the suggestion' },
            recalibrate: { type: 'boolean', description: 'baseline: recompute the WHOOP calibration factor now (it otherwise refreshes weekly)' },
            kind: { type: 'string', description: 'confounder_add: short kind, e.g. "creatine_start", "illness", "travel"; confounder_close: close the open one of this kind' },
            details: {
              type: ['object', 'string'],
              description: 'confounder_add: what happened. A string, or {summary, effect (what it does to the scale), label (provisional label, "{to}" = window end)}',
            },
            window_days: { type: 'number', description: 'confounder_add: how long it bends the trend (default 14, max 120)' },
            bracket: {
              type: 'object',
              description: 'confounder_add (optional): fixed offset curve for the bracket, {sign: 1 adds scale weight | -1 removes it, kg: [low, central, high], tau_days}',
            },
            id: { type: 'number', description: 'confounder_close: the record id (from baseline.confounders)' },
            target_bf_pct: { type: 'number', description: 'goal_set: target body fat %' },
            milestone_kg: { type: 'number', description: 'goal_set: next scale milestone (kg)' },
            lean_mass_ref_kg: { type: 'number', description: 'goal_set: lean mass reference (kg) from a body-composition scan' },
            lean_mass_ref_source: { type: 'string', description: 'goal_set: where the lean mass figure came from, e.g. the scan and its date' },
          },
          required: ['action'],
        },
      },
      {
        name: 'health__money',
        description:
          'Money notifications forwarded from the phone (bank / wallet alerts). action list (default): recent ones parsed (app, kind, amount, currency, merchant, balance after, raw text), each app\'s last report time, ignored-noise counts, and the mute rules. action mute: add (or re-mode) a rule by app and/or keyword; mode silent (default) = stored, no event; drop = stored nothing, only counted. action unmute: remove the rule with that app / keyword. Mute on his word or for repeat promo senders; the OTP gate always runs first. Local archive only.',
        inputSchema: {
          type: 'object' as const,
          properties: {
            action: { type: 'string', enum: ['list', 'mute', 'unmute'], description: 'list (default), mute, or unmute' },
            days: { type: 'number', description: 'list: how many days back (default 7, max 90)' },
            app: { type: 'string', description: 'mute / unmute: the notifying app name, exact match ignoring case (e.g. "Pintu")' },
            keyword: { type: 'string', description: 'mute / unmute: a phrase in the title or body, 3+ chars, ignoring case (e.g. "Futures"); with app, both must match' },
            mode: { type: 'string', enum: ['silent', 'drop'], description: 'mute: silent (default) stores it with no event; drop stores nothing' },
          },
          required: [],
        },
      },
      {
        name: 'health__config',
        description:
          'View or update health settings: event class toggles, thresholds, quiet hours, daily event budget, poll interval.',
        inputSchema: {
          type: 'object' as const,
          properties: {
            action: { type: 'string', enum: ['get', 'set'], description: 'get current config or set values' },
            events: { type: 'object', description: 'Event class toggles, e.g. {"bedtime.nudge": false}' },
            thresholds: { type: 'object', description: 'Threshold overrides, e.g. {"strain_notable": 16}' },
            quiet_hours: {
              type: ['object', 'null'],
              description: 'e.g. {"start": "23:00", "end": "06:00"}, or null to disable',
            },
            daily_budget: { type: 'number', description: 'Max non-alert events delivered per day' },
            poll_interval_minutes: { type: 'number' },
            food: {
              type: 'object',
              description: 'Food log settings, e.g. {"protein_target_g": 165, "rollover_hour": 3, "deficit_kcal": 400}',
            },
            lift_video: {
              type: 'object',
              description:
                'Lift clips from the phone, partial patch merged, e.g. {"tailnet_listener": false}. Fields: root ("" = ~/Pictures/lift; never under Desktop/Documents/Downloads), tailnet_listener (the plain-HTTP listener on the Mac\'s tailnet IP, port 8791; a change needs a daemon restart).',
            },
            resign: {
              type: 'object',
              description:
                'Automatic weekly phone app re-sign, partial patch merged, e.g. {"enabled": true} or {"device_udid": "<hardware UDID>"}. Fields: enabled, device_udid, window_hours (72), build_hours ([2,5]), install_hours ([7,23]), install_on_hello, critical_hours (12). Enabling is refused while system.health events are off.',
            },
          },
          required: ['action'],
        },
      },
      {
        name: 'health__status',
        description: 'Daemon health: pid, last poll, last webhook, record counts, subscriber state.',
        inputSchema: { type: 'object' as const, properties: {}, required: [] },
      },
      {
        name: 'health__live',
        description:
          'Live heart-rate feed: snapshot (default) returns current BPM, zone, 5-min HRV (rMSSD), session state, feed health. action "yield" surrenders the band so an external app (Strava sensor pairing) can take the broadcast; action "reclaim" ends a yield early and re-arms the relayers.',
        inputSchema: {
          type: 'object' as const,
          properties: {
            action: {
              type: 'string',
              enum: ['snapshot', 'yield', 'reclaim'],
              description: 'Default snapshot. yield = disarm the relayers so Strava can pair the band (live coaching goes dark). reclaim = end the yield now.',
            },
            minutes: {
              type: 'number',
              description: 'Yield window in minutes (default 240, clamp 5-720). Pick LONGER than the planned activity: expiry mid-ride re-arms the relayers. 0 = INDEFINITE: no expiry, only an explicit reclaim ends it (the ironclad mode; a daily reminder fires while active).',
            },
          },
          required: [],
        },
      },
    ],
  }))

  mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
    const args = (req.params.arguments ?? {}) as Record<string, unknown>
    try {
      switch (req.params.name) {
        case 'health__read':
          return toolResult(await viaDaemonOrStore('read', {}))
        case 'health__trend':
          return toolResult(await viaDaemonOrStore('trend', { days: args.days ?? 30 }))
        case 'health__workout_intent': {
          const data = (await ipc.rpc('intent', { activity: args.activity })) as {
            activity: string
            surfaced: boolean
          }
          if (data.surfaced) {
            return toolResult(`Intent logged: ${data.activity}. Coaching can react now; WHOOP scores it after completion.`)
          }
          return toolResult(`Recorded ${data.activity}, but it was not surfaced as an event (the workout.intent class is toggled off in config). Coaching still has it via this call.`)
        }
        case 'health__strava': {
          // 60s: the write path makes two Strava calls and the first call on
          // a cold daemon has been observed to blow the 10s default once.
          const result = await ipc.rpc(
            'strava_annotate',
            {
              activity_id: args.activity_id,
              title: args.title,
              description: args.description,
              overwrite: args.overwrite,
            },
            60_000,
          )
          return toolResult(JSON.stringify(result, null, 2))
        }
        case 'health__meal': {
          // Photo paths are read HERE, inside the user's session (which holds
          // the terminal's file permissions), and travel as bytes: the launchd
          // daemon opening ~/Downloads would hang on an unseen privacy prompt.
          const rpcArgs: Record<string, unknown> = { ...args }
          if (args.photos != null) {
            rpcArgs.photo_data = await readPhotoFiles(args.photos)
            delete rpcArgs.photos
          }
          // 120s: a log with several HEIC photos runs sips per photo.
          const result = (await ipc.rpc('meal', rpcArgs, 120_000)) as Record<string, unknown>
          const { summary, ...rest } = result
          return toolResult(`${summary ? `${summary}\n\n` : ''}${JSON.stringify(rest, null, 2)}`)
        }
        case 'health__money':
          return toolResult(JSON.stringify(await ipc.rpc('money', { ...args, days: args.days ?? 7 }), null, 2))
        case 'health__config': {
          if (args.action === 'get') {
            return toolResult(JSON.stringify(await ipc.rpc('config_get'), null, 2))
          }
          const { action: _a, ...patch } = args
          return toolResult(JSON.stringify(await ipc.rpc('config_set', patch), null, 2))
        }
        case 'health__status': {
          const status = (await ipc.rpc('status')) as Record<string, unknown>
          return toolResult(
            JSON.stringify({ ...status, this_session_receives_events: ipc.eventsEnabled }, null, 2),
          )
        }
        case 'health__live': {
          if (args.action === 'yield') {
            return toolResult(JSON.stringify(await ipc.rpc('live_yield', { minutes: args.minutes }), null, 2))
          }
          if (args.action === 'reclaim') {
            return toolResult(JSON.stringify(await ipc.rpc('live_reclaim', {}), null, 2))
          }
          return toolResult(JSON.stringify(await ipc.rpc('live'), null, 2))
        }
        default:
          return toolError(`Unknown tool: ${req.params.name}`)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return toolError(`${req.params.name} failed: ${msg}`)
    }
  })

  // Read tools stay usable when the daemon is down: fall back to a read-only
  // open of the archive itself.
  async function viaDaemonOrStore(method: 'read' | 'trend', params: Record<string, unknown>): Promise<string> {
    if (ipc.connected) {
      return JSON.stringify(await ipc.rpc(method, params), null, 2)
    }
    if (!existsSync(DB_PATH)) {
      throw new Error('daemon is not running and no local archive exists yet; run setup / start healthd')
    }
    const store = new Store(DB_PATH, true)
    try {
      if (method === 'read') {
        return JSON.stringify(
          {
            daemon: 'DOWN (read served from archive directly; restart: launchctl kickstart -k gui/$UID/com.s0nderlabs.health)',
            recovery: store.latestRecovery(),
            sleep: store.latestSleep(),
            cycle: store.latestCycle(),
            workouts_today: store.recentWorkouts(1),
            steps_today: store.stepsToday(),
          },
          null,
          2,
        )
      }
      const days = Math.min(Number(params.days ?? 30), 365)
      return JSON.stringify(
        {
          daemon: 'DOWN (read served from archive directly)',
          recoveries: store.recentRecoveries(days),
          sleeps: store.recentSleeps(days),
          cycles: store.recentCycles(days),
          workouts: store.recentWorkouts(days),
        },
        null,
        2,
      )
    } finally {
      store.close()
    }
  }

  return mcp
}

export async function connectMcp(ipc: IpcClient): Promise<Server> {
  const transport = new StdioServerTransport()
  const mcp = createServer(ipc)
  await mcp.connect(transport)
  return mcp
}

export function notifyChannel(mcp: Server, content: string, meta: Record<string, string>): Promise<void> {
  return mcp
    .notification({
      method: 'notifications/claude/channel',
      params: {
        content,
        meta: { ...meta, ts: meta.ts ?? new Date().toISOString() },
      },
    })
    .catch((err) => {
      process.stderr.write(`health: failed to deliver notification: ${err}\n`)
      throw err
    })
}
