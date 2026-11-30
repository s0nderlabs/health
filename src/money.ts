// Money notifications: the phone forwards a bank / wallet notification the
// moment it lands (iOS Shortcuts "notification received" automation, through
// the HealthRelay app intent or a direct POST), the daemon parses it into
// structured fields, stores it locally, and raises money.notif so the user's
// session can run its budget alert.
//
// Finance privacy: the raw text and the parsed fields live in health.db on
// this machine only. OTP / verification-code notifications are dropped BEFORE
// anything is stored: not the text, not a hash, nothing.
//
// Idempotency: the app intent sends a client_id (its outbox retries reuse it);
// a direct Shortcuts POST has none, so the key falls back to a hash of
// app + title + body + the minute it was posted. Two genuinely identical
// payments to the same merchant inside the same minute would collapse into
// one; that is the accepted cost of a retry-safe key with no client id.

import type { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { BadRequest, cleanText, jsonBody } from './http.js'
import type { MoneyMuteRule } from './types.js'

export const MONEY_SCHEMA = `
CREATE TABLE IF NOT EXISTS money_notifs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupe TEXT NOT NULL UNIQUE,
  app TEXT NOT NULL,
  title TEXT,
  body TEXT NOT NULL,
  posted_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  via TEXT NOT NULL,
  kind TEXT NOT NULL,
  amount REAL,
  currency TEXT,
  amount_alt REAL,
  alt_currency TEXT,
  merchant TEXT,
  counterparty TEXT,
  balance_after REAL,
  balance_currency TEXT,
  occurred_at TEXT,
  parser TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_money_posted ON money_notifs (posted_at);
CREATE TABLE IF NOT EXISTS money_drops (
  app TEXT PRIMARY KEY,
  n INTEGER NOT NULL,
  last_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS money_noise (
  app TEXT PRIMARY KEY,
  n INTEGER NOT NULL,
  last_at TEXT NOT NULL
);
`

// trade    = a buy/sell on an exchange (Pintu): money changed form, it was not spent.
// refund   = money back from a merchant.   topup = moving money INTO a wallet.
// declined = an attempt that failed: no money moved, but it matters (dead card, low balance).
// bill     = a paylater / statement reminder: a liability coming due, not spending today.
export type MoneyKind =
  | 'payment' | 'incoming' | 'transfer_out' | 'trade' | 'refund' | 'topup' | 'declined' | 'bill'
  | 'internal' | 'auth_request' | 'promo' | 'unknown'
// internal     = a move between his OWN pockets or accounts: never spending, never income.
// auth_request = a card authorization waiting for his confirm/reject: pending, not spending.
// promo        = marketing / a price alert / an invite that slipped past the noise rules:
//                stored for the record, raised at info priority, never a budget event.

/** How strict the noise rule is for an app. Marketplaces and super-apps send
 *  far more marketing than money, so they are allowlisted: only a money event
 *  survives. Crypto wallets get the wallet parser. Everything else (banks,
 *  e-money) keeps the lenient rule. */
export type AppClass = 'marketplace' | 'crypto' | 'bank'

export function appClass(app: string): AppClass {
  const a = app.toLowerCase()
  if (/tokopedia|shopee|spaylater|gojek|gopay|grab|ovo|traveloka|lazada|blibli|tiktok|bukalapak/.test(a)) return 'marketplace'
  if (/tangem|metamask|trust ?wallet|phantom|rabby|ledger|trezor|okx wallet|bitget wallet|coinbase wallet/.test(a)) return 'crypto'
  return 'bank'
}

/** Suspicion flags on an incoming crypto transfer (never counted as income). */
export type MoneyFlag = 'address_poisoning' | 'unknown_token'

export interface MoneyParse {
  kind: MoneyKind
  amount: number | null
  currency: string | null
  amount_alt: number | null
  alt_currency: string | null
  merchant: string | null
  counterparty: string | null
  balance_after: number | null
  balance_currency: string | null
  occurred_at: string | null // ISO, when the text itself carries a time
  parser: string // which rule matched (debuggable, and 'generic' flags low trust)
  flag: MoneyFlag | null
}

// ── privacy gate ──────────────────────────────────────────────────

// STRONG: language that only verification messages use. Always dropped.
const OTP_WORDS =
  /\b(otp|one[- ]?time (?:password|code|pin)|verification|verifikasi|kode\s+(rahasia|aktivasi|masuk|keamanan|unik)|security code|passcode|login code|sign[- ]?in code|auth(entication)? code|jangan\s+(berikan|bagikan|sebarkan)|do not share|don'?t share|never share|rahasiakan)\b/i
// WEAK: a code word next to a short number. Alone it reads like an OTP; on a
// real transaction it is a PLN token, a reference, a year. So: weak + no
// transaction = drop; weak + transaction = keep, with those digits redacted.
const CODE_NEAR_DIGITS = /\b(kode|code|pin|token)\b[^\n]{0,40}\b\d{4,8}\b|\b\d{4,8}\b[^\n]{0,40}\b(kode|code|pin|token)\b/i
const CODE_DIGITS = /\b(kode|code|pin|token|ref(?:erence)?)\b(\s*[:#]?\s*)([\d][\d\s-]{3,}\d)/gi

/** A currency amount: "Rp 50.000", "IDR 50.000", "$5", "50.000 IDR", "10 USDT".
 *  Indonesian shorthand ("50RB", "1JT", "10K") is not a ticker. */
export function hasAmount(t: string): boolean {
  if (/(?:rp\.?|idr|usd[ct]?|\$)\s*\d/i.test(t) || /\d[\d.,]*\s*(?:idr|rupiah|usd[ct]?)\b/i.test(t)) return true
  const m = /\d[\d.,]*\s*([A-Z]{2,6})\b/.exec(t)
  return !!m && !/^(RB|JT|K|M|WIB|WITA|WIT|PM|AM)$/.test(m[1])
}

/** A transaction signal: a currency amount AND a money verb, anywhere in the text. */
export function hasTransaction(text: string): boolean {
  // Currency amounts only (never a bare ticker): this feeds the OTP gate, and
  // "123456 GOPAY" must not pass for money.
  const amount = /(?:rp\.?|idr|usd[ct]?|\$)\s*\d|\d[\d.,]*\s*(?:idr|rupiah|usd[ct]?)\b/i.test(text)
  const verb = /\b(paid|pay(?:ment)?|received|purchase|bought|pembayaran|bayar|dibayar|membayar|pembelian|beli|transfer|diterima|masuk|terima|berhasil|order)\b/i.test(text)
  return amount && verb
}

/**
 * The privacy gate. 'drop': store nothing (an OTP). 'redact': a real
 * transaction that mentions a code; store it with those digits masked.
 * 'clean': nothing code-like. Errs toward dropping a bare code.
 */
export function otpVerdict(...texts: Array<string | null | undefined>): 'drop' | 'redact' | 'clean' {
  return otpVerdictFor('bank', ...texts)
}

/** Same gate, app-aware: in a crypto wallet "token" next to a number is the
 *  normal shape of a transfer ("received 5000 TOKEN"), so only the strong
 *  OTP language applies there. */
export function otpVerdictFor(cls: AppClass, ...texts: Array<string | null | undefined>): 'drop' | 'redact' | 'clean' {
  const t = texts.filter(Boolean).join('\n')
  if (OTP_WORDS.test(t)) return 'drop'
  if (cls !== 'crypto' && CODE_NEAR_DIGITS.test(t)) return hasTransaction(t) ? 'redact' : 'drop'
  return 'clean'
}

/** True for anything that looks like an OTP / verification code. */
export function looksLikeOtp(...texts: Array<string | null | undefined>): boolean {
  return otpVerdict(...texts) === 'drop'
}

/** Mask digit runs that follow a code word ("Token: 1234 5678" -> "Token: [redacted]"). */
export function redactCodes(s: string): string {
  return s.replace(CODE_DIGITS, (_m, word, sep) => `${word}${sep}[redacted]`)
}

// A money EVENT: something happened to his money (or failed to). The
// marketplace allowlist keeps a notification only if one of these matches.
// ORDER MATTERS: a failure beats everything; a paid bill is a payment, so
// payment is checked before the bill REMINDER pattern.
const MONEY_EVENT: Array<[MoneyKind, RegExp]> = [
  ['declined', /\b(declined|ditolak)\b|\b(transaksi|pembayaran|payment|transaction|top[\s-]?up|transfer|purchase|pembelian)\b(?:[^\n.]|\.(?=\d)){0,40}\b(gagal|failed|tidak berhasil|unsuccessful)\b|\binsufficient (balance|funds)\b|\bsaldo (tidak|nggak|gak) cukup\b/i],
  ['refund', /\b(refund(ed)?|pengembalian dana|dana (telah |sudah )?(dikembalikan|kembali))\b/i],
  ['topup', /\btop[\s-]?up\b|\bisi saldo\b/i],
  ['payment', /\b(pembayaran|payment|pembelian|purchase|transaksi|transaction)\b[^\n]{0,80}\b(berhasil|sukses|successful|confirmed|selesai|diterima|completed)\b|\bberhasil\s+(dibayar|membayar|bayar)\b|\b(kamu|anda)\s+(telah\s+|sudah\s+)?(bayar|membayar)\b|\b(sudah|telah)\s+(dibayar|lunas)\b|\bpaid\b|\bpesanan\b[^\n]{0,60}\b(dibayar|lunas)\b|\border\b[^\n]{0,60}\bpaid\b/i],
  ['bill', /\b(jatuh tempo|due date|due on|due in|pengingat tagihan|reminder)\b|\btagihan\b[^\n]{0,60}\b(akan|sebesar|bulan ini|belum dibayar)\b|\bcicilan (ke|bulan)\b/i],
  ['incoming', /\b(received|diterima|saldo masuk|uang masuk|menerima (uang|saldo|transfer|dana))\b|\b(transfer|dana|kiriman|uang)\s+masuk\b|\bmasuk\s+(ke|dari)\b/i],
  ['transfer_out', /\b(transfer(red)?|kirim (uang|saldo)|withdraw(al)?|tarik tunai)\b/i],
]

// Conditional clauses ("Jika transaksi gagal, dana dikembalikan otomatis")
// describe what WOULD happen, not what did: removed before classifying.
const CONDITIONAL = /\b(jika|apabila|bila|kalau|if)\b[^.\n]*[.\n]?/gi

// A completed money event, as opposed to an invitation to make one.
const COMPLETED = /\b(berhasil|sukses|successful|paid|dibayar|lunas|diterima|received|masuk|refund(ed)?|dikembalikan|ditolak|declined|gagal|failed|jatuh tempo|due|completed|selesai|confirmed)\b/i

// Marketing tells. A money event that ALSO reads like marketing and carries no
// amount ("Top up sekarang, cashback 50%!") is still marketing.
const PROMO = /\b(promo|diskon|discount|voucher|cashback|gratis|free|hemat|flash sale|kejar|yuk|ayo|cek sekarang|jangan lewatkan|nikmatin|nikmati|spesial|special offer|limited|kesempatan|undian|menangkan|selamat! kamu|hingga \d+%)\b|%/i

/** Which money event a text describes, or null when it describes none. */
export function moneyEvent(text: string): MoneyKind | null {
  const t = text.replace(CONDITIONAL, ' ')
  for (const [kind, re] of MONEY_EVENT) if (re.test(t)) return kind
  return null
}

/** A generic-rule parse with no amount whose text describes no actual money
 *  event: its kind came only from a loose word like "bayar" in marketing copy.
 *  A real transfer / refund / bill with an amount the generic rule could not
 *  read is NOT this (moneyEvent names it), and neither is a decline. */
// Something HAPPENED (a completed or posted verb): the guard every marketing
// rule respects, so an auto-debited instalment, a disbursed loan or a credited
// reward is never dropped as an ad ("Pinjaman Rp5.000.000 sudah cair ke
// rekening kamu" happened; "Rp7.000.000 lgsg cair" is a pitch). Trade
// completions count too ("Your buy order ... at price Rp2,246,012/gram has
// been filled", "Kamu membeli 0.1 gram emas"): a fill quotes a per-unit price
// and must never read as a price digest. ("Order / pesanan berhasil|selesai"
// is already covered by the bare berhasil / selesai.)
const HAPPENED =
  /\b(?:berhasil|sukses|successful|paid|dibayar|lunas|diterima|received|masuk|refund(?:ed)?|dikembalikan|ditolak|declined|gagal|failed|completed|selesai|confirmed|didebit|dipotong|dikirim|terkirim|ditambahkan|dicairkan|filled|executed|bought|purchased|sold|membeli|dibeli|terbeli|menjual|dijual|terjual)\b|\b(?:telah|sudah)\s+(?:di\w+|cair|masuk|terkirim)\b/i

// Pure ads with NO amount that still name a transaction word ("GRATIS tarik
// tunai di ATM terdekat!: Pakai Kartu Jago, bebas tarik tunai di ATM mana aja"),
// and strong marketing words ("Nikmati cashback setara bunga hingga 8,25% p.a.
// ... tanpa tunggu jatuh tempo", "Top up OVO min. 100K & get up to 10K
// cashback!"): a pitch even when it names a bill or top-up word. Softer cues
// ("yuk", "ayo") stay out: a real bill reminder may use them.
const AD_CUES =
  /\b(?:gratis|pakai kartu|terdekat|mana aja|promo|diskon|discount|voucher|cashback|bonus|flash sale|special|spesial|nikmati|nikmatin)\b|\bbebas\s+\w+(?:\s+\w+)?\s+di\b|\bp\.a\.?(?!\w)|\bhingga \d/i

// Price headlines and alerts ("📉 ETH Drops to Rp32.500.000: Check prices &
// trade on Pintu now!"): a quote crossing a level is never money that moved.
const MARKET_NEWS =
  /\b(?:read on \w+ news|\w+ news\b|read more|baca selengkapnya|fell below|dropped below|surged|rallied|plunged|soared|(?:lowest|highest) since|all[- ]time high|ATH\b|turun ke bawah|naik ke atas|(?:rises|drops|falls|climbs|jumps|dips|tumbles) (?:to|above|below|past)\b|check prices?\b)/i

/** A price quote list: "per unit" prices, a "Prices"/"Harga" headline, or
 *  several % changes with trend arrows. Two of those signals = a digest. */
function isPriceDigest(t: string): boolean {
  const perUnit = (t.match(/(?:rp\.?|idr|\$)\s*\d[\d.,]*\s*\/\s*(?:gram|gr|g|oz|unit|coin|lembar)\b/gi) ?? []).length
  const pctMoves = (t.match(/[+-]?\d+(?:[.,]\d+)?\s*%\s*(?:📉|📈|🔻|🔺|▲|▼)?/g) ?? []).length
  const headline = /\b(?:prices?|harga|kurs|market update|update harga|top (?:gainers|losers)|gainers|losers)\b/i.test(t)
  const signals = (perUnit >= 1 ? 1 : 0) + (pctMoves >= 2 ? 1 : 0) + (headline ? 1 : 0)
  return signals >= 2
}

export function amountlessGuess(p: MoneyParse, text: string): boolean {
  return p.parser.startsWith('generic') && p.amount == null && p.kind !== 'declined' && moneyEvent(text) == null
}

// Something DEFINITELY happened to his money: the guard that keeps a real
// event out of kind=promo. Stricter than HAPPENED on purpose: a loose
// "diterima" / "masuk" is also the shape of marketing ("Promo 20RB diterima",
// "Undangan belum diterima", "Pesan masuk dari ..."), so only completed
// verbs, "telah / sudah + verb", and "you have received / kamu menerima"
// count. Conditional clauses are removed first ("Jika transaksi gagal ...").
const PROMO_DONE = new RegExp(
  String.raw`\b(?:berhasil|sukses|successful(?:ly)?|completed|confirmed|selesai|lunas|dibayar\w*|paid|refund(?:ed)?|dikembalikan|ditolak|declined|gagal|failed` +
    String.raw`|filled|executed|withdrawn|purchased|terjual|terbeli|dicairkan|didebit|dipotong|terkirim|transferred)\b` +
    String.raw`|\b(?:telah|sudah)\s+(?:di\w+|cair|masuk|terkirim)\b` +
    String.raw`|\b(?:you(?:'ve| have)|kamu|anda)\s+(?:telah\s+|sudah\s+|baru\s+)?(?:received|sent|paid|bought|sold|converted|menerima|membayar|mengirim|melakukan|membeli|menjual)\b` +
    String.raw`|\bhas (?:sent|been)\b|\b(?:transfer|uang|dana|saldo) masuk\b`,
  'i',
)

// Strong marketing tells (the leaks of Nov 19-22: bond and cashback pitches,
// a stock listing, a demo-balance futures ad, BTC price alerts, a family
// invite, a Shopee Video chat bait, a QRIS bonus). "yuk" / "ayo" stay out: a
// real bill reminder uses them.
const PROMO_CUES = new RegExp(
  String.raw`\b(?:promo|diskon|discount|voucher|kupon|coupon|cashback|bonus|gratis|free|hemat|flash sale|potongan|nikmati|nikmatin|spesial|special` +
    String.raw`|undangan|invite|invitation|klaim|claim|beli sekarang|buy now|start practicing|demo|try|learn|follow rates|lands on|stock target` +
    String.raw`|pesan masuk dari|jangan di-?skip|jangan lewatkan|earn)\b` +
    String.raw`|\bp\.a\.?(?!\w)|\bs\.d\.|\bhingga \d|\bup to \d|\b(?:below|above|under|over) \$\d|\d\s*%`,
  'i',
)

/**
 * A generic-rule parse that is marketing, not money: (a) no amount and no
 * completed event (a bill reminder or a decline is never this), (b) a strong
 * marketing tell and no completed event, or (c) a kind the generic rule could
 * not name and no completed event. Specific parsers (SeaBank, Jago, Plasma, a
 * crypto wallet's transfer) are trusted and never re-labelled.
 */
export function isPromo(p: MoneyParse, text: string): boolean {
  // A bill reminder carries its own rates and urgency ("bunga 2,5%", "denda
  // 4%", "bayar sekarang"): never a promo. Bill-shaped pitches are the noise
  // rules' job (AD_CUES), before this runs.
  if (!p.parser.startsWith('generic') || p.kind === 'declined' || p.kind === 'bill') return false
  const t = text.replace(CONDITIONAL, ' ')
  if (PROMO_DONE.test(t)) return false
  if (p.amount == null) return true
  return PROMO_CUES.test(t) || p.kind === 'unknown'
}

/** The first mute rule matching a notification, or null. */
export function matchMute(rules: readonly MoneyMuteRule[] | undefined, app: string, title: string | null, body: string): MoneyMuteRule | null {
  if (!rules?.length) return null
  const a = app.trim().toLowerCase()
  const t = `${title ?? ''}\n${body}`.toLowerCase()
  for (const r of rules) {
    const appOk = r.app == null || r.app.trim().toLowerCase() === a
    const kwOk = r.keyword == null || t.includes(r.keyword.toLowerCase())
    if ((r.app != null || r.keyword != null) && appOk && kwOk) return r
  }
  return null
}

/** The most mute rules the config keeps. */
export const MAX_MUTE_RULES = 50

/** The app / keyword a rule (or an unmute) targets, trimmed and capped the
 *  one way both paths store and compare them. */
export function muteTarget(p: Record<string, unknown>): { app?: string; keyword?: string } {
  const app = typeof p.app === 'string' && p.app.trim() ? p.app.trim().slice(0, 60) : undefined
  const keyword = typeof p.keyword === 'string' && p.keyword.trim() ? p.keyword.trim().slice(0, 80) : undefined
  return { ...(app ? { app } : {}), ...(keyword ? { keyword } : {}) }
}

/** Validate and normalise one mute rule (a tool call, or a stored one). */
export function muteRuleFrom(p: Record<string, unknown>): MoneyMuteRule {
  const { app, keyword } = muteTarget(p)
  if (!app && !keyword) throw new BadRequest('a mute rule needs app and/or keyword')
  if (keyword && keyword.length < 3) throw new BadRequest('keyword must be at least 3 characters')
  const mode = p.mode == null ? 'silent' : p.mode
  if (mode !== 'drop' && mode !== 'silent') throw new BadRequest("mode must be 'drop' (store nothing) or 'silent' (store, no event)")
  return { ...(app ? { app } : {}), ...(keyword ? { keyword } : {}), mode }
}

/** Same rule target (app + keyword, case-folded), whatever the mode. */
export function sameMuteTarget(a: MoneyMuteRule, b: { app?: string; keyword?: string }): boolean {
  const f = (s: string | undefined) => (s ?? '').trim().toLowerCase()
  return f(a.app) === f(b.app) && f(a.keyword) === f(b.keyword)
}

/**
 * Notifications that carry no money event. Marketplace / super-app class:
 * ALLOWLIST (only a money event survives, and not one dressed as a promo
 * with no amount). Other apps: the lenient rule (only obvious balance
 * warnings and promos are noise).
 */
// Marketing cues: loans / credit, and contests / giveaways. Only ever applied
// together with "no money event at all" (see isNoise).
const LOAN_PROMO = new RegExp(
  String.raw`\b(?:cicilan|(?:lgsg|langsung) cair|pinjaman|dana cepat|kredit tanpa|limit (?:kredit|pinjaman)|ajukan sekarang|cek\b.{0,40}\bsekarang` +
    String.raw`|win (?:your|a|up to)\b|prize pool|giveaway|lucky draw|contest|competition|\bgame\b|t&c apply|see how|join (?:the|now)` +
    String.raw`|menangkan|hadiah|undian|promo` +
    // Referral pitches ("Ajak Teman ..., cashback Rp25 rb/referral"); the
    // slash form sits outside the leading \b ("Rp25.000 / referral").
    String.raw`|ajak teman|per referral)|\/\s*referral\b`,
  'i',
)

export function isNoise(title: string | null, body: string, cls: AppClass = 'bank'): boolean {
  const t = `${title ?? ''}\n${body}`
  if (cls === 'marketplace') {
    if (!moneyEvent(t)) return true
    // Marketing that names a money word and even an amount ("Top up sekarang,
    // cashback Rp5.000!") is still marketing unless something HAPPENED.
    return PROMO.test(t) && !COMPLETED.test(t.replace(CONDITIONAL, ' '))
  }
  // Loan / credit / contest marketing ("Rp7.000.000 lgsg cair, cicilan cuma
  // 1 jt-an/bln! Cek Jago Dana Cepat-mu sekarang", "Win Your Share of 500 USDT
  // in BTC Game! ... T&C apply"): cues AND no money event at all. A real
  // bill reminder ("tagihan cicilan ... jatuh tempo") names a bill event and
  // survives; this only drops texts that describe nothing that happened.
  if (LOAN_PROMO.test(t) && moneyEvent(t) == null && !HAPPENED.test(t)) return true
  // A real payment, top-up or bill always carries an amount or a completed verb.
  if (!hasAmount(t) && AD_CUES.test(t) && !HAPPENED.test(t)) return true
  // Market price digests ("Today's Gold & Silver Prices: PAXG Rp2,246,012/gram
  // | -0.57% 📉 XAUT ..."): quotes, not money that moved.
  if (isPriceDigest(t) && !HAPPENED.test(t)) return true
  // Market NEWS ("BTC Briefly Fell Below $62K: Lowest since July ... Read on
  // Pintu News"): a headline about prices is never money that moved.
  if (MARKET_NEWS.test(t) && !HAPPENED.test(t)) return true
  return /running low|saldo (kamu |anda )?(menipis|rendah)|promo|cashback (hingga|up to)|diskon|voucher|undian|selamat! kamu|menangkan|kesempatan|hadiah|makin rajin/i.test(t) &&
    !hasTransaction(t) &&
    // "Hadiah referral 10.000 sudah masuk": something HAPPENED, keep it.
    !(moneyEvent(t) && COMPLETED.test(t.replace(CONDITIONAL, ' ')))
}

// ── amounts ───────────────────────────────────────────────────────

/** Indonesian-or-English rupiah text -> integer rupiah. "110.000", "57.800,00", "186,400". */
export function parseIdr(raw: string): number | null {
  let s = raw.replace(/rp\.?|idr|\s/gi, '')
  // A 2-digit tail after the last separator is cents ("57.800,00", "57,800.00").
  s = s.replace(/[.,](\d{2})$/, (_m, cents) => (cents === '00' ? '' : `.${cents}`))
  const [int, frac] = s.split(/(?=\.\d{2}$)/)
  const n = Number(int.replace(/[.,]/g, '') + (frac ?? ''))
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null
}

/** "$1,234.56" -> 1234.56 */
export function parseUsd(raw: string): number | null {
  const n = Number(raw.replace(/[$\s,]/g, ''))
  return Number.isFinite(n) && n >= 0 ? n : null
}

const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, mei: 4, may: 4, jun: 5, jul: 6, agu: 7, agt: 7, aug: 7, sep: 8, okt: 9, oct: 9, nov: 10, des: 11, dec: 11,
}

/** "15 Nov 2026 18:05 WIB" -> ISO (WIB = UTC+7, WITA +8, WIT +9). */
export function parseIndoDateTime(s: string): string | null {
  const m = /(\d{1,2})\s+([A-Za-z]{3})[a-z]*\s+(\d{4})[,\s]+(\d{1,2})[:.](\d{2})(?:\s*(WIB|WITA|WIT))?/i.exec(s)
  if (!m) return null
  const mon = MONTHS[m[2].toLowerCase()]
  if (mon == null) return null
  const offset = { WIB: 7, WITA: 8, WIT: 9 }[(m[6] ?? 'WIB').toUpperCase() as 'WIB' | 'WITA' | 'WIT']
  const t = Date.UTC(Number(m[3]), mon, Number(m[1]), Number(m[4]) - offset, Number(m[5]))
  return Number.isFinite(t) ? new Date(t).toISOString() : null
}

/** Cut a captured name at the next sentence (". Cek ..."), case-SENSITIVELY,
 *  so an abbreviation like "PT. ABC" survives. */
const cutSentence = (s: string) => s.split(/\.\s+(?=[A-Z][a-z])/)[0]

const tidy = (s: string | null | undefined) => {
  const t = (s ?? '').replace(/\s+/g, ' ').trim().replace(/[.,;:]+$/, '')
  return t ? t.slice(0, 120) : null
}

// ── parsers ───────────────────────────────────────────────────────

function blank(parser: string): MoneyParse {
  return {
    kind: 'unknown', amount: null, currency: null, amount_alt: null, alt_currency: null,
    merchant: null, counterparty: null, balance_after: null, balance_currency: null, occurred_at: null, parser,
    flag: null,
  }
}

function seabank(title: string | null, body: string): MoneyParse | null {
  // "Pembayaran QRIS untuk APOSTLE KOFFIE & EATERY sebesar 110.000 telah berhasil."
  let m = /pembayaran\s+qris\s+untuk\s+(.+?)\s+sebesar\s+(?:rp\.?\s*)?(\d(?:[\d.,]*\d)?)/i.exec(body)
  if (m) return { ...blank('seabank.qris'), kind: 'payment', amount: parseIdr(m[2]), currency: 'IDR', merchant: tidy(m[1]) }
  // "SeaBank Bayar Instan: Pembayaran QRIS ShopeePay kamu sebesar Rp 57.800 pada 15 Nov 2026 18:05 WIB berhasil."
  m = /pembayaran\s+(?:qris\s+)?(.+?)\s+(?:kamu|anda)\s+sebesar\s+(?:rp\.?\s*)?(\d(?:[\d.,]*\d)?)(?:\s+pada\s+(.+?)\s+berhasil)?/i.exec(body)
  if (m) {
    return {
      ...blank('seabank.bayar_instan'), kind: 'payment', amount: parseIdr(m[2]), currency: 'IDR',
      merchant: tidy(m[1]), occurred_at: m[3] ? parseIndoDateTime(m[3]) : null,
    }
  }
  // "Realtime Transfer: Kamu baru melakukan transfer real-time senilai Rp100.000 pada 16 Nov 2026 15:16."
  m = /transfer\s+real-?time\s+senilai\s+(?:rp\.?\s*)?(\d(?:[\d.,]*\d)?)(?:\s+pada\s+(\d{1,2}\s+\w+\s+\d{4}\s+\d{1,2}[:.]\d{2}))?/i.exec(body)
  if (m) {
    return {
      ...blank('seabank.realtime_transfer'), kind: 'transfer_out', amount: parseIdr(m[1]), currency: 'IDR',
      occurred_at: m[2] ? parseIndoDateTime(m[2]) : null,
    }
  }
  // Outgoing / incoming transfers (format seen in the wild, not yet from his phone).
  m = /transfer\s+(?:ke|kepada)\s+(.+?)\s+sebesar\s+(?:rp\.?\s*)?(\d(?:[\d.,]*\d)?)/i.exec(body)
  if (m) return { ...blank('seabank.transfer_out'), kind: 'transfer_out', amount: parseIdr(m[2]), currency: 'IDR', counterparty: tidy(m[1]) }
  m = /(?:menerima|terima|masuk)\s+.*?(?:rp\.?\s*)?(\d[\d.,]{2,}\d)(?:\s+dari\s+([^\n]+?))?(?:\s+pada\s+([^\n]+?))?\s*(?:\n|$)/i.exec(body)
  if (m) {
    return {
      ...blank('seabank.incoming'), kind: 'incoming', amount: parseIdr(m[1]), currency: 'IDR',
      counterparty: m[2] ? tidy(cutSentence(m[2])) : null,
      occurred_at: m[3] ? parseIndoDateTime(m[3]) : null,
    }
  }
  void title
  return null
}

function plasma(title: string | null, body: string): MoneyParse | null {
  const balance = /balance:\s*\$\s*([\d,]+(?:\.\d+)?)/i.exec(body)
  const bal = balance ? { balance_after: parseUsd(balance[1]), balance_currency: 'USD' } : {}
  // "Paid 186,400 IDR ($10.43) at Tokopedia"
  let m = /paid\s+(\d(?:[\d.,]*\d)?)\s*([A-Z]{3})\s*(?:\(\s*\$\s*(\d(?:[\d.,]*\d)?)\s*\))?\s*at\s+(.+?)(?=\.\s|\.$|\s+balance\b|\n|$)/i.exec(body)
  if (m) {
    const cur = m[2].toUpperCase()
    return {
      ...blank('plasma.paid'), ...bal, kind: 'payment',
      amount: cur === 'IDR' ? parseIdr(m[1]) : parseUsd(m[1]), currency: cur,
      amount_alt: m[3] ? parseUsd(m[3]) : null, alt_currency: m[3] ? 'USD' : null,
      merchant: tidy(m[4]) ?? tidy(title),
    }
  }
  // "Paid $10.43 at Tokopedia"
  m = /paid\s+\$\s*(\d(?:[\d.,]*\d)?)\s*at\s+(.+?)(?=\.\s|\.$|\s+balance\b|\n|$)/i.exec(body)
  if (m) return { ...blank('plasma.paid_usd'), ...bal, kind: 'payment', amount: parseUsd(m[1]), currency: 'USD', merchant: tidy(m[2]) ?? tidy(title) }
  // "Received $120.00 From: 0x5e0...aCd1. Balance: $414.31"
  m = /received\s+\$\s*(\d(?:[\d.,]*\d)?)\s*(?:from:?\s*(\S+?))?\.?(?:\s|$)/i.exec(body)
  if (m) return { ...blank('plasma.received'), ...bal, kind: 'incoming', amount: parseUsd(m[1]), currency: 'USD', counterparty: tidy(m[2]) }
  // A deposit whose amount lives in the TITLE (body: "From: 0x5e0...aCd1. Balance: $414.31.").
  // The body's dollar figure is the balance AFTER, never the amount. With no
  // amount in the title it stays unknown: honest null beats a wrong number.
  // The sender address is truncated, so it is information only (no
  // address-poisoning comparison is possible on it).
  m = /^\s*from:?\s*(\S+?)\.?\s+balance:/i.exec(body)
  if (m) {
    // Direction comes from the title when it says so ("Sent $50.00"); a
    // "From:" body with no outward word is a deposit.
    const outward = !!title && /\b(sent|paid|withdraw(n|al)?|outgoing|transfer(red)? out)\b/i.test(title)
    // The amount: "$120.00" or "25 USDT" in the title; otherwise unknown.
    const usd = title ? /\$\s*(\d(?:[\d.,]*\d)?)/.exec(title) : null
    const tok = !usd && title ? /(\d(?:[\d.,]*\d)?)\s*([A-Z]{2,6})\b/.exec(title) : null
    const amount = usd ? parseUsd(usd[1]) : tok ? parseCryptoAmount(tok[1]) : null
    return {
      ...blank('plasma.deposit'), ...bal, kind: outward ? 'transfer_out' : 'incoming',
      amount, currency: usd ? 'USD' : tok ? tok[2] : null, counterparty: tidy(m[1]),
    }
  }
  return null
}

const AMT = String.raw`(?:rp\.?|idr|usd[ct]?|\$)?\s*\d(?:[\d.,]*\d)?`
// Only a LABELLED running balance is stripped: "Saldo: Rp X", "Balance $X"
// right after a label word, "saldo akhir / sisa saldo / available balance X",
// "you have $X available", and the balance quoted inside an insufficient-
// funds line. A bare "saldo Rp X" is often the thing being MOVED ("menerima
// saldo Rp50.000", "isi saldo Rp 100.000") and must survive.
const LABELLED_BALANCE = new RegExp(
  String.raw`\b(?:balance|saldo)\s*(?:akhir|after|now|kamu|anda)?\s*[:=]\s*${AMT}` +
    String.raw`|\b(?:sisa saldo|saldo akhir|saldo tersisa|remaining balance|available balance|current balance)\s*[:=]?\s*${AMT}` +
    String.raw`|\byou have\s+${AMT}\s*(?:usd[ct]?)?\s*available\b` +
    String.raw`|\binsufficient (?:balance|funds)\s*[:(]?\s*${AMT}` +
    String.raw`|\bsaldo\s+${AMT}\s+(?:tidak|nggak|gak) cukup`,
  'gi',
)

/** A running balance is never the transaction amount: strip labelled
 *  balances before looking for an amount (kind is classified on the
 *  UNSTRIPPED text, so "insufficient" / "tidak cukup" still read as declined). */
function withoutBalances(t: string): string {
  return t.replace(LABELLED_BALANCE, ' ')
}

/** The number before a jt / rb shorthand: a comma is the decimal ("1,5
 *  jt"), dots in 3-digit groups are thousands ("1.500 rb" = 1,500,000), a
 *  lone dot elsewhere is a decimal ("1.5 jt"). */
export function shorthandIdr(raw: string, mult: number): number | null {
  let s = raw
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.')
  else if (/^\d{1,3}(?:\.\d{3})+$/.test(s)) s = s.replace(/\./g, '')
  const n = Number(s) * mult
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null
}

/** Best effort for apps whose formats we have not seen yet (GoPay, ShopeePay, Pintu). */
function generic(app: string, title: string | null, body: string): MoneyParse {
  const full = `${title ?? ''}\n${body}`
  const t = withoutBalances(full) // amounts only; kind reads `full`
  const p = blank(`generic.${app.toLowerCase().replace(/[^a-z0-9]+/g, '') || 'app'}`)
  const idr = /(?:rp\.?|idr)\s*(\d(?:[\d.,]*\d)?)(\s*(?:jt|juta|rb|ribu|k)\b)?|(\d[\d.,]{2,}\d)\s*(?:idr|rupiah)/i.exec(t)
  const usd = /\$\s*(\d(?:[\d.,]*\d)?)|(\d(?:[\d.,]*\d)?)\s*usd[ct]?\b/i.exec(t)
  if (idr) {
    // Indonesian shorthand: "Rp15 jt" is 15,000,000, "Rp25 rb" 25,000,
    // "Rp1,5 jt" 1,500,000 (the separator is a decimal there).
    const mult = idr[2] ? (/j/i.test(idr[2]) ? 1_000_000 : 1_000) : 1
    p.amount = mult > 1 ? shorthandIdr(idr[1], mult) : parseIdr(idr[1] ?? idr[3])
    p.currency = 'IDR'
  } else if (usd) {
    p.amount = parseUsd(usd[1] ?? usd[2])
    p.currency = /usdt/i.test(t) ? 'USDT' : /usdc/i.test(t) ? 'USDC' : 'USD'
  }
  if (/\b(buy|sell|beli|jual)\b.*\b(order|filled|terisi|berhasil)\b|\border\b.*\b(filled|terisi)\b|\b(?:successfully|you(?:'ve| have)?)\s+(?:sold|converted|bought)\b/i.test(full)) p.kind = 'trade'
  else p.kind = moneyEvent(full) ?? (/\b(bayar|pembayaran|payment|beli|buy)\b/i.test(full) ? 'payment' : 'unknown')
  const merchant = /\b(?:di|ke|at|to|untuk|for)\s+([A-Z0-9][\w&'.\- ]{1,60}?)(?:\s+(?:sebesar|senilai|berhasil|was|has|is)\b|[.,\n]|$)/.exec(body)
  // An amount is never a merchant ("for Rp 1.500.000" is the price).
  if (merchant && !/^(rp|idr|usd[ct]?|\$|\d)/i.test(merchant[1].trim())) p.merchant = tidy(merchant[1])
  return p
}

// ── crypto wallets (Tangem and friends) ───────────────────────────

const STABLES = new Set(['USDT', 'USDC', 'DAI', 'FDUSD', 'USDE', 'PYUSD', 'BUSD', 'TUSD', 'USDS', 'USD1', 'EURC'])
/** Native / major tokens and the transfer size below which an INCOMING
 *  transfer is dust: the shape of address poisoning (a look-alike sender
 *  plants itself in your history hoping you copy it next time). */
const DUST: Record<string, number> = {
  ETH: 0.0005, WETH: 0.0005, BTC: 0.00002, WBTC: 0.00002, SOL: 0.005, BNB: 0.001, TRX: 1, POL: 0.5, MATIC: 0.5,
  AVAX: 0.01, ARB: 0.5, OP: 0.5, XRP: 1, TON: 0.05, DOGE: 5, LTC: 0.005, ADA: 1, DOT: 0.1, LINK: 0.02, XLM: 2,
}

/** Crypto amounts: "1,250.5", "0.0001", and the Indonesian "0,5". */
export function parseCryptoAmount(raw: string): number | null {
  // The sign is direction, carried separately: the amount is a magnitude.
  let s = raw.replace(/[\s+-]/g, '')
  if (s.includes(',') && s.includes('.')) {
    // Both separators: the LAST one is the decimal ("1,250.5" / "1.250,5").
    s = s.lastIndexOf(',') > s.lastIndexOf('.') ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '')
  } else if (s.includes(',')) {
    const tail = s.split(',').at(-1) ?? ''
    s = tail.length === 3 && !/^0,/.test(s) ? s.replace(/,/g, '') : s.replace(',', '.')
  }
  const n = Number(s)
  return Number.isFinite(n) && n >= 0 ? n : null
}

const ADDRESS = /\b(0x[0-9a-fA-F]{2,}(?:\.{2,3}|\u2026)[0-9a-fA-F]{2,}|0x[0-9a-fA-F]{8,40}|T[1-9A-HJ-NP-Za-km-z]{25,33}|bc1[0-9a-z]{8,}|[13][a-km-zA-HJ-NP-Z1-9]{25,34}|[1-9A-HJ-NP-Za-km-z]{4,}(?:\.{2,3}|\u2026)[1-9A-HJ-NP-Za-km-z]{4,})\b/

export function crypto(app: string, title: string | null, body: string): MoneyParse | null {
  const t = `${title ?? ''}\n${body}`
  // "+0.5 ETH", "100 USDT", "0,25 SOL". The ticker is matched case-SENSITIVELY
  // (tickers are upper case; "received 5 from" must not read "from" as one).
  // Every number+ticker run that is NOT inside an address or a timestamp;
  // a known token wins, else the first plausible one.
  const NOT_TICKER = /^(WIB|WITA|WIT|UTC|GMT|AM|PM|ID|TX|TXID|RB|JT)$/
  const runs = [...t.matchAll(/(?<![0-9A-Za-z.])([+-]?\s?\d(?:[\d.,]*\d)?)\s*([A-Z][A-Z0-9]{1,9})\b/g)]
    .filter((r) => !NOT_TICKER.test(r[2]))
  const m = runs.find((r) => STABLES.has(r[2]) || r[2] in DUST) ?? runs[0]
  if (!m) return null
  const amount = parseCryptoAmount(m[1])
  const token = m[2]
  const p = blank(`crypto.${app.toLowerCase().replace(/[^a-z0-9]+/g, '') || 'wallet'}`)
  p.amount = amount
  p.currency = token
  p.counterparty = ADDRESS.exec(t)?.[1] ?? null
  // Direction: an explicit sign wins; else whichever direction word comes
  // FIRST ("Sent 1 ETH. It will be received shortly" is outgoing).
  const inAt = t.search(/\b(received|incoming|deposit(ed)?|diterima|masuk|menerima)\b/i)
  const outAt = t.search(/\b(sent|outgoing|withdraw(n|al)?|dikirim|terkirim|mengirim|kirim)\b/i)
  if (/^\s*\+/.test(m[1])) p.kind = 'incoming'
  else if (/^\s*-/.test(m[1])) p.kind = 'transfer_out'
  else if (inAt >= 0 && (outAt < 0 || inAt < outAt)) p.kind = 'incoming'
  else if (outAt >= 0) p.kind = 'transfer_out'
  else if (/\b(swap(ped)?|exchanged)\b/i.test(t)) p.kind = 'trade'
  else return null
  if (p.kind === 'incoming') {
    const known = STABLES.has(token) || token in DUST
    if (amount === 0 || (STABLES.has(token) && amount != null && amount < 1) || (token in DUST && amount != null && amount < DUST[token])) {
      p.flag = 'address_poisoning'
    } else if (!known) {
      p.flag = 'unknown_token'
    }
  }
  return p
}

/** Names that are HIM: a transfer from one of them is an internal move. Local
 *  config only (money.own_names), never committed. Case and spacing folded. */
function isOwnName(name: string | null, ownNames: readonly string[]): boolean {
  if (!name) return false
  const fold = (s: string) => s.toUpperCase().replace(/\s+/g, ' ').trim()
  const n = fold(name)
  return ownNames.some((o) => fold(o).length >= 3 && fold(o) === n)
}

const pocket = (s: string) => tidy(s.replace(/(?:\s+pocket)+\s*$/i, '').trim())

function jago(title: string | null, body: string, ownNames: readonly string[]): MoneyParse | null {
  const t = `${body}`.replace(/^\s*jago:\s*/i, '')
  // "Rp50.000 has been moved from your Main Pocket Pocket to your X Pocket."
  let m = /(?:rp\.?|idr)\s*(\d(?:[\d.,]*\d)?)\s+has been moved from your\s+(.+?)\s+to your\s+(.+?)\s*\.?\s*$/im.exec(t)
  if (m) {
    return {
      ...blank('jago.pocket_move'), kind: 'internal', amount: parseIdr(m[1]), currency: 'IDR',
      counterparty: `${pocket(m[2]) ?? 'pocket'} Pocket -> ${pocket(m[3]) ?? 'pocket'} Pocket`,
    }
  }
  // "NAME has sent Rp100.000 to you."
  m = /^\s*(.+?)\s+has sent\s+(?:rp\.?|idr)\s*(\d(?:[\d.,]*\d)?)\s+to you/im.exec(t)
  if (m) {
    const from = tidy(m[1])
    return {
      ...blank('jago.incoming'), kind: isOwnName(from, ownNames) ? 'internal' : 'incoming',
      amount: parseIdr(m[2]), currency: 'IDR', counterparty: from,
    }
  }
  // "SHOPEE.CO.ID is requesting IDR 1,000. Please confirm or reject ..."
  m = /^\s*(.+?)\s+is requesting\s+(?:rp\.?|idr)\s*(\d(?:[\d.,]*\d)?)/im.exec(t)
  if (m) return { ...blank('jago.auth_request'), kind: 'auth_request', amount: parseIdr(m[2]), currency: 'IDR', merchant: tidy(m[1]) }
  return null
}

export function parseMoney(app: string, title: string | null, body: string, opts: { ownNames?: readonly string[] } = {}): MoneyParse {
  const a = app.toLowerCase()
  const specific = a.includes('seabank') || a.includes('sea bank')
    ? seabank(title, body)
    : a.includes('jago')
      ? jago(title, body, opts.ownNames ?? [])
      : a.includes('plasma')
      ? plasma(title, body)
      : appClass(app) === 'crypto'
        ? crypto(app, title, body)
        : null
  return specific ?? generic(app, title, body)
}

export function dedupeKey(app: string, title: string | null, body: string, postedAtMs: number): string {
  const minute = Math.floor(postedAtMs / 60_000)
  return createHash('sha256').update(`${app}\u0000${title ?? ''}\u0000${body}\u0000${minute}`).digest('hex')
}

// ── storage ───────────────────────────────────────────────────────

export interface MoneyRow extends MoneyParse {
  id: number
  app: string
  title: string | null
  body: string
  posted_at: string
  received_at: string
  via: string
}

// ── balance gap (Plasma, Nov 30 2026) ─────────────────────────────

/** A row's signed USD effect on its wallet balance; null = unknown. */
function usdDelta(r: Pick<MoneyRow, 'kind' | 'amount' | 'currency' | 'amount_alt' | 'alt_currency'>): number | null {
  const sign = r.kind === 'payment' || r.kind === 'transfer_out' ? -1 : r.kind === 'incoming' || r.kind === 'refund' ? 1 : null
  if (sign == null) return null
  const usd = r.currency === 'USD' ? r.amount : r.alt_currency === 'USD' ? r.amount_alt : null
  return usd == null ? null : sign * usd
}

/** Kinds that move money in or out of the wallet (a promo, a bill or a
 *  decline moves none). */
const MOVES = new Set(['payment', 'transfer_out', 'incoming', 'refund', 'trade', 'topup', 'internal', 'unknown'])

/** Cent rounding on both sides (the alt-currency amount and the balance) can
 *  leave a cent or two: below this a gap is noise. */
export const BALANCE_GAP_MIN_USD = 0.015

/**
 * A wallet whose notifications carry the balance after (Plasma One): the
 * balance should follow from the last one that carried it, plus or minus
 * every notified movement since. When it does not, a notification was
 * missed (Nov 30 2026: iOS ran the Shortcuts automation once for a payment
 * and a low-balance warning posted in the same instant; the payment never
 * arrived). Positive gap = less money than the notifications explain (a
 * missed payment); negative = more (a missed deposit or refund). Null when
 * it cannot be judged: no earlier balance, or a movement in between (or this
 * one) whose USD amount is unknown.
 * `earlier` = the same app's rows before this one, newest first.
 */
export function balanceGap(cur: MoneyRow, earlier: readonly MoneyRow[]): { gap: number; anchor: MoneyRow } | null {
  if (cur.balance_after == null || cur.balance_currency !== 'USD') return null
  const own = usdDelta(cur)
  if (own == null) return null
  let sum = own
  for (const r of earlier) {
    // The anchor: the latest earlier balance (its own movement is already in it).
    if (r.balance_after != null && r.balance_currency === 'USD') {
      const gap = Math.round((r.balance_after + sum - cur.balance_after) * 100) / 100
      return Math.abs(gap) >= BALANCE_GAP_MIN_USD ? { gap, anchor: r } : null
    }
    if (!MOVES.has(r.kind)) continue
    const d = usdDelta(r)
    if (d == null) return null
    sum += d
  }
  return null
}

export class MoneyBook {
  constructor(private db: Database) {}

  static ensureSchema(db: Database): void {
    db.run(MONEY_SCHEMA)
    // v0.17.0: the suspicion flag. Additive and idempotent on old archives.
    const cols = new Set((db.query('PRAGMA table_info(money_notifs)').all() as Array<{ name: string }>).map((c) => c.name))
    if (!cols.has('flag')) db.run('ALTER TABLE money_notifs ADD COLUMN flag TEXT')
  }

  /** Insert unless the dedupe key exists. Returns the row and whether it was new. */
  insert(r: Omit<MoneyRow, 'id'> & { dedupe: string }): { row: MoneyRow; isNew: boolean } {
    const existing = this.db.query('SELECT * FROM money_notifs WHERE dedupe = ?').get(r.dedupe) as MoneyRow | null
    if (existing) return { row: existing, isNew: false }
    this.db.run(
      `INSERT INTO money_notifs (dedupe, app, title, body, posted_at, received_at, via, kind, amount, currency,
         amount_alt, alt_currency, merchant, counterparty, balance_after, balance_currency, occurred_at, parser, flag)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        r.dedupe, r.app, r.title, r.body, r.posted_at, r.received_at, r.via, r.kind, r.amount, r.currency,
        r.amount_alt, r.alt_currency, r.merchant, r.counterparty, r.balance_after, r.balance_currency, r.occurred_at, r.parser,
        r.flag,
      ],
    )
    const row = this.db.query('SELECT * FROM money_notifs WHERE dedupe = ?').get(r.dedupe) as MoneyRow
    return { row, isNew: true }
  }

  /** The same app's rows before this one (by posted time, then id), newest first. */
  earlierSameApp(r: MoneyRow, limit = 50): MoneyRow[] {
    return this.db
      .query(
        'SELECT * FROM money_notifs WHERE app = ? AND id != ? AND (posted_at < ? OR (posted_at = ? AND id < ?)) ORDER BY posted_at DESC, id DESC LIMIT ?',
      )
      .all(r.app, r.id, r.posted_at, r.posted_at, r.id, limit) as MoneyRow[]
  }

  recent(sinceIso: string): MoneyRow[] {
    return this.db
      .query('SELECT * FROM money_notifs WHERE posted_at >= ? ORDER BY posted_at DESC')
      .all(sinceIso) as MoneyRow[]
  }

  /** Withheld OTPs: per-app count + last time. Never any text. */
  countDrop(app: string, at: string): void {
    this.db.run(
      `INSERT INTO money_drops (app, n, last_at) VALUES (?, 1, ?)
       ON CONFLICT(app) DO UPDATE SET n = n + 1, last_at = excluded.last_at`,
      [app, at],
    )
  }

  /** Marketing / non-money notifications: per-app count + last time, never text. */
  countNoise(app: string, at: string): void {
    this.db.run(
      `INSERT INTO money_noise (app, n, last_at) VALUES (?, 1, ?)
       ON CONFLICT(app) DO UPDATE SET n = n + 1, last_at = excluded.last_at`,
      [app, at],
    )
  }

  noise(): Array<{ app: string; n: number; last_at: string }> {
    return this.db.query('SELECT app, n, last_at FROM money_noise ORDER BY last_at DESC').all() as Array<{
      app: string
      n: number
      last_at: string
    }>
  }

  drops(): Array<{ app: string; n: number; last_at: string }> {
    return this.db.query('SELECT app, n, last_at FROM money_drops ORDER BY last_at DESC').all() as Array<{
      app: string
      n: number
      last_at: string
    }>
  }

  lastByApp(): Array<{ app: string; last: string; n: number }> {
    return this.db
      .query('SELECT app, MAX(posted_at) AS last, COUNT(*) AS n FROM money_notifs GROUP BY app ORDER BY last DESC')
      .all() as Array<{ app: string; last: string; n: number }>
  }
}

// ── service ───────────────────────────────────────────────────────

export interface MoneyDeps {
  db: Database
  /** priority 'info' = a promo: no budget flow, never pierces quiet hours. */
  emit: (key: string, payload: { content: string; meta: Record<string, string> }, priority?: 'info') => boolean
  now?: () => number
  log?: (msg: string) => void
  /** money.own_names from the local config: transfers from these are internal. */
  ownNames?: () => readonly string[]
  /** money.mute from the local config (health__money mute / unmute). */
  muteRules?: () => readonly MoneyMuteRule[]
}

export type IngestResult =
  | { status: 'stored' | 'duplicate'; id: number; kind: MoneyKind; amount: number | null; currency: string | null; silent?: true }
  | { status: 'dropped'; reason: 'otp' }
  | { status: 'ignored'; reason: 'no transaction' | 'no amount' | 'muted' }

const fmtAmount = (n: number | null, cur: string | null) => {
  if (n == null) return 'an unparsed amount'
  if (cur === 'IDR') return `Rp ${Math.round(n).toLocaleString('id-ID')}`
  if (cur === 'USD') return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
  return `${n.toLocaleString('en-US')} ${cur ?? ''}`.trim()
}

export class MoneyService {
  readonly book: MoneyBook
  private now: () => number
  private log: (msg: string) => void

  constructor(private deps: MoneyDeps) {
    this.book = new MoneyBook(deps.db)
    this.now = deps.now ?? Date.now
    this.log = deps.log ?? (() => {})
  }

  /**
   * One forwarded notification. Order matters: the OTP gate runs FIRST, on
   * the raw text, before anything (even a hash) is persisted or logged.
   */
  ingest(body: Record<string, unknown>, via: 'app' | 'shortcut'): IngestResult {
    const app = cleanText(body.app, 60)
    let title = cleanText(body.title, 200)
    let text = cleanText(body.body, 2000, true)
    if (!app) throw new BadRequest('app is required (the notifying app name)')
    if (!text) throw new BadRequest('body is required (the notification text)')

    const cls = appClass(app)
    const verdict = otpVerdictFor(cls, title, text)
    const now = this.now()
    if (verdict === 'drop') {
      // A count, never the text: lets health__money show that something
      // arrived and was withheld, without keeping any of it.
      this.book.countDrop(app, new Date(now).toISOString())
      this.log(`money notif from ${app} dropped (verification code)`)
      return { status: 'dropped', reason: 'otp' }
    }
    const mute = matchMute(this.deps.muteRules?.(), app, title, text)
    if (mute?.mode === 'drop') {
      this.book.countNoise(app, new Date(now).toISOString())
      return { status: 'ignored', reason: 'muted' }
    }
    if (isNoise(title, text, cls)) {
      // Like an OTP drop: a count, never the text, so a real payment the
      // allowlist misjudged is at least visible as a number.
      this.book.countNoise(app, new Date(now).toISOString())
      return { status: 'ignored', reason: 'no transaction' }
    }
    if (verdict === 'redact') {
      title = title && redactCodes(title)
      text = redactCodes(text)
    }

    const postedMs = parseTs(body.ts, now) ?? now
    const clientId = typeof body.client_id === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(body.client_id) ? body.client_id : null
    const dedupe = clientId ? `cid:${clientId}` : dedupeKey(app, title, text, postedMs)
    const parsed = parseMoney(app, title, text, { ownNames: this.deps.ownNames?.() ?? [] })
    if (amountlessGuess(parsed, `${title ?? ''}\n${text}`)) {
      // A real payment always carries an amount. A guess by the generic rule
      // with none is marketing ("makin rajin bayar pakai Jenius..."): noise,
      // counted like any other. Declines are kept: "card declined" matters
      // even without a number.
      this.book.countNoise(app, new Date(now).toISOString())
      return { status: 'ignored', reason: 'no amount' }
    }
    if (isPromo(parsed, `${title ?? ''}\n${text}`)) parsed.kind = 'promo'
    const { row, isNew } = this.book.insert({
      dedupe, app, title, body: text,
      posted_at: new Date(postedMs).toISOString(),
      received_at: new Date(now).toISOString(),
      via, ...parsed,
    })
    // A silent mute stores the record (health__money shows it) and raises
    // nothing; a promo is raised at info priority, never as a budget event.
    if (isNew && !mute) this.deps.emit(`money.notif:${row.id}`, this.event(row), row.kind === 'promo' ? 'info' : undefined)
    return {
      status: isNew ? 'stored' : 'duplicate', id: row.id, kind: row.kind, amount: row.amount, currency: row.currency,
      ...(mute ? { silent: true as const } : {}),
    }
  }

  event(r: MoneyRow): { content: string; meta: Record<string, string> } {
    const when = new Date(r.occurred_at ?? r.posted_at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
    const what =
      r.kind === 'payment'
        ? `paid ${fmtAmount(r.amount, r.currency)}${r.amount_alt != null ? ` (${fmtAmount(r.amount_alt, r.alt_currency)})` : ''}${r.merchant ? ` at ${r.merchant}` : ''}`
        : r.kind === 'incoming'
          ? `received ${fmtAmount(r.amount, r.currency)}${r.counterparty ? ` from ${r.counterparty}` : ''}`
          : r.kind === 'transfer_out'
            ? `sent ${fmtAmount(r.amount, r.currency)}${r.counterparty ? ` to ${r.counterparty}` : ''}`
            : r.kind === 'trade'
              ? `traded ${fmtAmount(r.amount, r.currency)} (exchange order, not spending)`
              : r.kind === 'refund'
                ? `refund of ${fmtAmount(r.amount, r.currency)}${r.merchant ? ` from ${r.merchant}` : ''} (money back, not income)`
                : r.kind === 'topup'
                  ? `topped up ${fmtAmount(r.amount, r.currency)} (moving his own money into a wallet, not spending)`
                  : r.kind === 'declined'
                    ? `DECLINED ${fmtAmount(r.amount, r.currency)}${r.merchant ? ` at ${r.merchant}` : ''} (no money moved)`
                    : r.kind === 'bill'
                      ? `bill / paylater due: ${fmtAmount(r.amount, r.currency)} (a liability coming due, not spending today)`
                      : r.kind === 'internal'
                        ? `moved ${fmtAmount(r.amount, r.currency)} between his own accounts${r.counterparty ? ` (${r.counterparty})` : ''} (internal, not spending, not income)`
                        : r.kind === 'auth_request'
                          ? `card authorization request: ${r.merchant ?? 'a merchant'} is requesting ${fmtAmount(r.amount, r.currency)}, waiting for his confirm or reject (pending, not spending yet)`
                          : r.kind === 'promo'
                            ? `a promo / ad${r.amount != null ? ` mentioning ${fmtAmount(r.amount, r.currency)}` : ''} (marketing, no money moved)`
                      : `a money notification${r.amount != null ? ` mentioning ${fmtAmount(r.amount, r.currency)}` : ''}`
    const balance = r.balance_after != null ? ` Balance after: ${fmtAmount(r.balance_after, r.balance_currency)}.` : ''
    const trust = r.parser.startsWith('generic') ? ' Parsed by the generic rule (format not seen before): check the raw text.' : ''
    const flag =
      r.flag === 'address_poisoning'
        ? ' SUSPECT: zero or dust-sized incoming transfer, the shape of ADDRESS POISONING. Not income. Never copy the sender address from history; always use the saved contact.'
        : r.flag === 'unknown_token'
          ? ' SUSPECT: incoming token not on the known list (likely a spam / scam airdrop). Not income. Do not interact with it or visit links it carries.'
          : ''
    const raw = `Raw: "${r.title ? `${r.title}: ` : ''}${r.body.replace(/\s+/g, ' ')}".`
    const g = r.kind !== 'promo' && /plasma/i.test(r.app) ? balanceGap(r, this.book.earlierSameApp(r)) : null
    const gapNote = g
      ? ` BALANCE GAP: ${fmtAmount(Math.abs(g.gap), 'USD')} ${g.gap > 0 ? 'less' : 'more'} than the notifications since ${g.anchor.merchant ?? g.anchor.counterparty ?? g.anchor.title ?? 'the last one'} ` +
        `(${fmtAmount(g.anchor.balance_after, 'USD')} after it, ${new Date(g.anchor.occurred_at ?? g.anchor.posted_at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}) explain: ` +
        `${g.gap > 0 ? 'a payment' : 'a deposit or refund'} notification was probably missed. Ask him, or check the ${r.app} app; something he already booked by hand needs no new entry.`
      : ''
    if (r.kind === 'promo') {
      return {
        content:
          `${r.app} at ${when}: ${what}. ${raw} No budget action (money notif #${r.id}, stored for the record). ` +
          `If it was a real transaction, say so; to silence this sender or phrase, health__money action:'mute'.`,
        meta: { class: 'money.notif', notif_id: String(r.id), app: r.app, kind: 'promo', parser: r.parser },
      }
    }
    return {
      content:
        `${r.app} at ${when}: ${what}.${balance}${gapNote}${flag}${trust} ${raw} ` +
        `Run the /budget alert flow for this transaction (money notif #${r.id}).`,
      meta: {
        class: 'money.notif',
        notif_id: String(r.id),
        app: r.app,
        kind: r.kind,
        ...(r.amount != null ? { amount: String(r.amount) } : {}),
        ...(r.currency ? { currency: r.currency } : {}),
        ...(r.merchant ? { merchant: r.merchant } : {}),
        ...(r.balance_after != null ? { balance_after: String(r.balance_after), balance_currency: r.balance_currency ?? '' } : {}),
        parser: r.parser,
        ...(r.flag ? { flag: r.flag } : {}),
        ...(g ? { balance_gap_usd: g.gap.toFixed(2) } : {}),
      },
    }
  }

  recent(days: unknown) {
    const n = Number(days)
    const d = Number.isFinite(n) ? Math.min(Math.max(Math.round(n), 1), 90) : 7
    const since = new Date(this.now() - d * 86_400_000).toISOString()
    return {
      notifs: this.book.recent(since),
      last_by_app: this.book.lastByApp(),
      withheld_codes: this.book.drops(),
      ignored_noise: this.book.noise(),
      mute_rules: this.deps.muteRules?.() ?? [],
    }
  }

  async handleHttp(req: Request, url: URL): Promise<Response | null> {
    if (url.pathname !== '/money-notif') return null
    if (req.method !== 'POST') return Response.json({ error: 'POST only' }, { status: 405 })
    try {
      const body = await jsonBody(req, 64 * 1024)
      return Response.json(this.ingest(body, body.via === 'app' ? 'app' : 'shortcut'))
    } catch (err) {
      if (err instanceof BadRequest) return Response.json({ error: err.message }, { status: 400 })
      this.log(`money notif failed: ${err}`)
      return Response.json({ error: 'internal error' }, { status: 500 })
    }
  }
}


/** Shortcuts' "Current Date" arrives as ISO, epoch seconds/ms, or a locale
 *  string. Anything more than 7 days from `now` is a broken clock: ignored. */
function parseTs(v: unknown, now: number): number | null {
  let t: number
  if (typeof v === 'number' && Number.isFinite(v)) t = v > 1e12 ? v : v * 1000
  else if (typeof v === 'string' && /^\d{9,13}$/.test(v.trim())) return parseTs(Number(v.trim()), now)
  else if (typeof v === 'string' && v.trim()) t = Date.parse(v)
  else return null
  return Number.isFinite(t) && Math.abs(t - now) < 7 * 86_400_000 ? t : null
}
