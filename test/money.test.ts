import { describe, expect, test } from 'bun:test'
import { Store } from '../src/store.js'
import { MoneyService, isNoise, looksLikeOtp, matchMute, muteRuleFrom, muteTarget, parseIdr, parseIndoDateTime, parseMoney, parseUsd, sameMuteTarget } from '../src/money.js'
import type { MoneyMuteRule } from '../src/types.js'

function harness(now = Date.parse('2026-11-16T03:00:00Z')) {
  const store = new Store(':memory:')
  const events: Array<{ key: string; content: string; meta: Record<string, string> }> = []
  const money = new MoneyService({
    db: store.db,
    emit: (key, p) => {
      events.push({ key, ...p })
      return true
    },
    now: () => now,
  })
  return { store, money, events, count: () => (store.db.query('SELECT COUNT(*) AS n FROM money_notifs').get() as { n: number }).n }
}

// The formats below are his real lock-screen notifications (amounts/merchants as sent).
describe('parsers: real formats', () => {
  test('SeaBank QRIS', () => {
    const p = parseMoney('SeaBank', 'Pembayaran QRIS berhasil', 'Pembayaran QRIS untuk APOSTLE KOFFIE & EATERY sebesar 110.000 telah berhasil.')
    expect(p).toMatchObject({ parser: 'seabank.qris', kind: 'payment', amount: 110000, currency: 'IDR', merchant: 'APOSTLE KOFFIE & EATERY' })
  })

  test('SeaBank Bayar Instan carries its own time', () => {
    const p = parseMoney('SeaBank', 'SeaBank', 'SeaBank Bayar Instan: Pembayaran QRIS ShopeePay kamu sebesar Rp 57.800 pada 15 Nov 2026 18:05 WIB berhasil. Cek detail di aplikasi.')
    expect(p).toMatchObject({ parser: 'seabank.bayar_instan', kind: 'payment', amount: 57800, currency: 'IDR', merchant: 'ShopeePay' })
    expect(p.occurred_at).toBe('2026-11-15T11:05:00.000Z')
  })

  test('Plasma paid in IDR with USD equivalent and balance after', () => {
    const p = parseMoney('Plasma One', 'Tokopedia', 'Paid 186,400 IDR ($10.43) at Tokopedia\nBalance: $9.83')
    expect(p).toMatchObject({
      parser: 'plasma.paid', kind: 'payment', amount: 186400, currency: 'IDR',
      amount_alt: 10.43, alt_currency: 'USD', merchant: 'Tokopedia', balance_after: 9.83, balance_currency: 'USD',
    })
  })

  test('Plasma received', () => {
    const p = parseMoney('Plasma One', 'Received', 'Received $120.00 From: 0x5e0...aCd1. Balance: $414.31')
    expect(p).toMatchObject({ parser: 'plasma.received', kind: 'incoming', amount: 120, currency: 'USD', counterparty: '0x5e0...aCd1', balance_after: 414.31 })
  })

  test('generic rule for unseen formats, flagged as generic', () => {
    expect(parseMoney('GoPay', 'Pembayaran berhasil', 'Pembayaran Rp25.000 ke Kopi Kenangan berhasil.')).toMatchObject({
      parser: 'generic.gopay', kind: 'payment', amount: 25000, currency: 'IDR', merchant: 'Kopi Kenangan',
    })
    // An exchange order is a trade, and the price is never taken as a merchant.
    expect(parseMoney('Pintu', 'Order filled', 'Your buy order of 0.001 BTC for Rp 1.500.000 has been filled')).toMatchObject({
      kind: 'trade', amount: 1500000, merchant: null,
    })
  })

  test('amount and date helpers', () => {
    expect(parseIdr('57.800,00')).toBe(57800)
    expect(parseIdr('Rp 1.500.000')).toBe(1500000)
    expect(parseIdr('186,400')).toBe(186400)
    expect(parseUsd('$1,234.56')).toBe(1234.56)
    expect(parseIndoDateTime('3 Des 2026 07:30 WITA')).toBe('2026-12-02T23:30:00.000Z')
  })
})

describe('privacy gate', () => {
  test('OTP / verification codes are recognised in both languages', () => {
    expect(looksLikeOtp('Kode OTP', 'Kode OTP SeaBank kamu 482913. JANGAN berikan kode ini ke siapapun.')).toBe(true)
    expect(looksLikeOtp('GoPay', 'Kode verifikasi GoPay: 1234. Berlaku 5 menit.')).toBe(true)
    expect(looksLikeOtp('Pintu', 'Your verification code is 991234')).toBe(true)
    expect(looksLikeOtp('Pintu', 'Use 447120 as your login code')).toBe(true)
    expect(looksLikeOtp('SeaBank', 'Pembayaran QRIS untuk X sebesar 110.000 telah berhasil.')).toBe(false)
  })

  test('an OTP notification stores NOTHING and raises nothing', () => {
    const { money, events, count } = harness()
    const r = money.ingest({ app: 'SeaBank', title: 'Kode OTP', body: 'Kode OTP kamu 482913. Jangan berikan ke siapapun.' }, 'shortcut')
    expect(r).toEqual({ status: 'dropped', reason: 'otp' })
    expect(count()).toBe(0)
    expect(events).toHaveLength(0)
  })

  test('balance warnings are ignored, not stored', () => {
    const { money, count } = harness()
    expect(isNoise('Plasma', 'Your balance is running low')).toBe(true)
    expect(money.ingest({ app: 'Plasma One', title: 'Plasma', body: 'Your balance is running low' }, 'shortcut').status).toBe('ignored')
    expect(count()).toBe(0)
  })
})

describe('ingest', () => {
  const qris = { app: 'SeaBank', title: 'Pembayaran QRIS berhasil', body: 'Pembayaran QRIS untuk APOSTLE KOFFIE & EATERY sebesar 110.000 telah berhasil.' }

  test('stores raw + parsed, raises one money.notif', () => {
    const { money, events, store } = harness()
    const r = money.ingest({ ...qris, ts: '2026-11-16T03:00:10Z' }, 'shortcut')
    expect(r).toMatchObject({ status: 'stored', kind: 'payment', amount: 110000, currency: 'IDR' })
    const row = store.db.query('SELECT * FROM money_notifs').get() as Record<string, unknown>
    expect(row).toMatchObject({ app: 'SeaBank', body: qris.body, merchant: 'APOSTLE KOFFIE & EATERY', via: 'shortcut' })
    expect(events).toHaveLength(1)
    expect(events[0].meta).toMatchObject({ class: 'money.notif', kind: 'payment', amount: '110000', currency: 'IDR', merchant: 'APOSTLE KOFFIE & EATERY' })
    expect(events[0].content).toContain('paid Rp 110.000 at APOSTLE KOFFIE & EATERY')
    expect(events[0].content).toContain('/budget')
  })

  test('a repeated shortcut run in the same minute is one record', () => {
    const { money, events, count } = harness()
    money.ingest({ ...qris, ts: '2026-11-16T03:00:10Z' }, 'shortcut')
    expect(money.ingest({ ...qris, ts: '2026-11-16T03:00:40Z' }, 'shortcut').status).toBe('duplicate')
    expect(count()).toBe(1)
    expect(events).toHaveLength(1)
    // The same text a minute later is a new payment.
    expect(money.ingest({ ...qris, ts: '2026-11-16T03:01:05Z' }, 'shortcut').status).toBe('stored')
  })

  test('the app path dedupes on its client id across retries', () => {
    const { money, count } = harness()
    money.ingest({ ...qris, client_id: 'cid-1234-5678', ts: '2026-11-16T03:00:10Z' }, 'app')
    expect(money.ingest({ ...qris, client_id: 'cid-1234-5678', ts: '2026-11-16T03:09:00Z' }, 'app').status).toBe('duplicate')
    expect(count()).toBe(1)
  })

  test('generic parses say so in the event', () => {
    const { money, events } = harness()
    money.ingest({ app: 'ShopeePay', title: 'Transaksi Berhasil', body: 'Pembayaran sebesar Rp57.800 di Indomaret berhasil' }, 'shortcut')
    expect(events[0].content).toContain('generic rule')
    expect(events[0].meta.parser).toBe('generic.shopeepay')
  })

  test('recent + last-by-app', () => {
    const { money } = harness()
    money.ingest({ ...qris }, 'shortcut')
    money.ingest({ app: 'Plasma One', title: 'Tokopedia', body: 'Paid 186,400 IDR ($10.43) at Tokopedia\nBalance: $9.83' }, 'shortcut')
    const r = money.recent(7)
    expect(r.notifs).toHaveLength(2)
    expect(r.last_by_app.map((a) => a.app).sort()).toEqual(['Plasma One', 'SeaBank'])
  })
})

describe('HTTP', () => {
  const post = (money: MoneyService, body: unknown) =>
    money.handleHttp(
      new Request('http://x/money-notif', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
      new URL('http://x/money-notif'),
    )

  test('valid, invalid, and other paths', async () => {
    const { money } = harness()
    const ok = await post(money, { app: 'SeaBank', title: 't', body: 'Pembayaran QRIS untuk X sebesar 10.000 telah berhasil.' })
    expect(ok!.status).toBe(200)
    expect(((await ok!.json()) as { status: string }).status).toBe('stored')
    expect((await post(money, { title: 'no app or body' }))!.status).toBe(400)
    expect((await post(money, [1, 2]))!.status).toBe(400)
    expect(await money.handleHttp(new Request('http://x/other'), new URL('http://x/other'))).toBeNull()
    const get = await money.handleHttp(new Request('http://x/money-notif'), new URL('http://x/money-notif'))
    expect(get!.status).toBe(405)
  })
})

describe('review regressions (v0.15.0)', () => {
  test('a sentence-final period never eats the amount', () => {
    expect(parseMoney('Plasma One', 'Received', 'Received $120.00. Balance: $414.31')).toMatchObject({ amount: 120, balance_after: 414.31 })
    expect(parseMoney('GoPay', 'GoPay', 'Kamu membayar $5.00.')).toMatchObject({ amount: 5, currency: 'USD' })
    expect(parseMoney('SeaBank', 't', 'Pembayaran QRIS untuk X sebesar 110.000.')).toMatchObject({ amount: 110000 })
  })

  test('a same-line Balance is not part of the merchant', () => {
    expect(parseMoney('Plasma One', 'Tokopedia', 'Paid $10.43 at Tokopedia. Balance: $9.83')).toMatchObject({ merchant: 'Tokopedia', balance_after: 9.83 })
    expect(parseMoney('Plasma One', 'Tokopedia', 'Paid 186,400 IDR ($10.43) at Tokopedia Balance: $9.83').merchant).toBe('Tokopedia')
  })

  test('incoming transfer: counterparty stops at "pada", the date is parsed', () => {
    expect(parseMoney('SeaBank', 'Saldo masuk', 'Saldo masuk Rp 250.000 dari JOHN pada 15 Nov 2026 18:05 WIB.')).toMatchObject({
      kind: 'incoming', amount: 250000, counterparty: 'JOHN', occurred_at: '2026-11-15T11:05:00.000Z',
    })
    expect(parseMoney('SeaBank', 'Saldo masuk', 'Saldo masuk Rp 1.000.000 dari PT. ABC JAYA. Cek aplikasi.').counterparty).toBe('PT. ABC JAYA')
  })

  test('real payments mentioning a code are kept with the code redacted; bare codes still drop', () => {
    const { money, store, events } = harness()
    const pln = money.ingest({ app: 'SeaBank', title: 'Pembelian berhasil', body: 'Pembelian Token Listrik PLN Rp 50.000 berhasil. Token: 1234 5678 9012 3456 7890' }, 'shortcut')
    expect(pln).toMatchObject({ status: 'stored', amount: 50000 })
    const row = store.db.query('SELECT body FROM money_notifs').get() as { body: string }
    expect(row.body).toContain('Token: [redacted]')
    expect(row.body).not.toContain('1234')
    expect(events[0].content).not.toContain('1234')
    expect(money.ingest({ app: 'SeaBank', title: 'Transfer', body: 'Pembayaran Rp 75.000 pada 15 Nov 2026 berhasil. Kode ref 88812345' }, 'shortcut').status).toBe('stored')
    expect(money.ingest({ app: 'X', title: 'Pembayaran', body: 'Pembayaran one-time kamu Rp 50.000 berhasil' }, 'shortcut').status).toBe('stored')
    // Bare codes and strong OTP language still never land.
    expect(money.ingest({ app: 'GoPay', title: 'GoPay', body: 'Kode kamu 4821. Berlaku 5 menit.' }, 'shortcut').status).toBe('dropped')
    expect(money.ingest({ app: 'SeaBank', title: 'OTP', body: 'OTP Rp 50.000 transfer: 482913. Jangan berikan ke siapapun.' }, 'shortcut').status).toBe('dropped')
    // Drops are visible as a count, with no text.
    const r = money.recent(7)
    expect(r.withheld_codes.map((d) => `${d.app}:${d.n}`).sort()).toEqual(['GoPay:1', 'SeaBank:1'])
  })

  test('a promo word does not hide a real payment across the title/body break', () => {
    expect(isNoise('Pembayaran berhasil', 'Pakai promo! Rp 25.000 dibayar di X')).toBe(false)
    expect(isNoise('Promo', 'Diskon 50% untuk kamu! Pakai voucher sekarang')).toBe(true)
  })

  test('recent() survives a non-numeric days value', () => {
    const { money } = harness()
    expect(() => money.recent('week')).not.toThrow()
    expect(money.recent(undefined).notifs).toEqual([])
  })

  test('ts window is judged against the injected clock, not the wall clock', () => {
    const { money, store } = harness(Date.parse('2030-01-01T00:00:00Z'))
    money.ingest({ app: 'SeaBank', title: 't', body: 'Pembayaran QRIS untuk X sebesar 10.000 telah berhasil.', ts: '2030-01-01T00:00:30Z' }, 'shortcut')
    const row = store.db.query('SELECT posted_at FROM money_notifs').get() as { posted_at: string }
    expect(row.posted_at).toBe('2030-01-01T00:00:30.000Z')
  })
})

describe('v0.17.0: every money app', () => {
  const { appClass, moneyEvent, crypto, parseCryptoAmount } = require('../src/money.js') as typeof import('../src/money.js')

  test('app classes', () => {
    expect(['Tokopedia', 'Shopee', 'Gojek', 'GoPay', 'Grab'].map(appClass)).toEqual(Array(5).fill('marketplace'))
    expect(appClass('Tangem')).toBe('crypto')
    expect(['SeaBank', 'BCA mobile', 'Jenius', 'Plasma One', 'RedotPay', 'Pintu'].map(appClass)).toEqual(Array(6).fill('bank'))
  })

  test('marketplace marketing is dropped, counted, never stored', () => {
    const { money, events, count } = harness()
    const promos = [
      { app: 'Gojek', title: 'Cara nikmatin weekend', body: 'Cara nikmatin weekend tanpa macet? OTW pakai GoCar, diskon 30% buat kamu!' },
      { app: 'Shopee', title: 'Flash Sale 11.11', body: 'Kejar Flash Sale jam 12! Gratis ongkir + cashback hingga 50%' },
      { app: 'Tokopedia', title: 'Barang di keranjangmu', body: 'Barang di keranjangmu hampir habis, checkout sekarang yuk' },
      { app: 'Shopee', title: 'SPayLater', body: 'Aktifkan SPayLater dan nikmati cicilan 0%! Top up sekarang, cashback 50%' },
    ]
    for (const p of promos) expect(money.ingest(p, 'app').status).toBe('ignored')
    expect(count()).toBe(0)
    expect(events).toHaveLength(0)
    expect(money.recent(7).ignored_noise.map((n) => `${n.app}:${n.n}`).sort()).toEqual(['Gojek:1', 'Shopee:2', 'Tokopedia:1'])
  })

  test('marketplace money events survive, with the right kind', () => {
    const { money } = harness()
    const keep: Array<[Record<string, string>, string]> = [
      [{ app: 'GoPay', title: 'Pembayaran berhasil', body: 'Pembayaran Rp25.000 ke Kopi Kenangan berhasil.' }, 'payment'],
      [{ app: 'Tokopedia', title: 'Pembayaran berhasil', body: 'Pembayaran untuk pesanan INV/20261116/MPL/123 sebesar Rp 1.250.000 berhasil diverifikasi.' }, 'payment'],
      [{ app: 'Shopee', title: 'Pengembalian Dana', body: 'Pengembalian dana Rp89.000 untuk pesanan 2611ABC sudah masuk ke ShopeePay.' }, 'refund'],
      [{ app: 'Gojek', title: 'Top up berhasil', body: 'Top up GoPay Rp200.000 berhasil.' }, 'topup'],
      [{ app: 'Shopee', title: 'Tagihan SPayLater', body: 'Tagihan SPayLater kamu Rp 1.250.000 jatuh tempo 25 Nov 2026.' }, 'bill'],
      [{ app: 'Tokopedia', title: 'Pembayaran tagihan', body: 'Pembayaran tagihan PLN Rp 150.000 berhasil.' }, 'payment'],
      [{ app: 'GoPay', title: 'Transfer', body: 'Kamu menerima uang Rp50.000 dari BUDI.' }, 'incoming'],
    ]
    for (const [n, kind] of keep) {
      const r = money.ingest(n, 'app')
      expect(r.status).toBe('stored')
      expect((r as { kind: string }).kind).toBe(kind)
    }
  })

  test('decline alerts (dead card) are kept as declined', () => {
    const { money, events } = harness()
    const r = money.ingest({ app: 'RedotPay', title: 'Transaction declined', body: 'Your card transaction of $12.50 at NETFLIX.COM was declined: insufficient balance.' }, 'app')
    expect(r).toMatchObject({ status: 'stored', kind: 'declined', amount: 12.5, currency: 'USD' })
    expect(events[0].content).toContain('DECLINED')
    expect(moneyEvent('Pembayaran gagal, saldo tidak cukup')).toBe('declined')
  })

  test('crypto amounts in both notations', () => {
    expect(parseCryptoAmount('0.0001')).toBe(0.0001)
    expect(parseCryptoAmount('0,25')).toBe(0.25)
    expect(parseCryptoAmount('1,250.5')).toBe(1250.5)
    expect(parseCryptoAmount('1,000')).toBe(1000)
    expect(parseCryptoAmount('+5')).toBe(5)
  })

  test('Tangem: real income, sends, and address poisoning', () => {
    expect(crypto('Tangem', 'Incoming transaction', 'You received 120 USDT from 0x5e0...aCd1')).toMatchObject({
      kind: 'incoming', amount: 120, currency: 'USDT', counterparty: '0x5e0...aCd1', flag: null,
    })
    expect(crypto('Tangem', 'Outgoing transaction', 'Sent 0.5 SOL to 7xKX...gAsU')).toMatchObject({ kind: 'transfer_out', amount: 0.5, currency: 'SOL', counterparty: '7xKX...gAsU' })
    expect(crypto('Tangem', 'Incoming transaction', 'You received 0 USDT from 0x5e0...aCd2')!.flag).toBe('address_poisoning')
    expect(crypto('Tangem', 'Incoming transaction', 'You received 0.01 USDC from 0x5e0...aCd2')!.flag).toBe('address_poisoning')
    expect(crypto('Tangem', 'Incoming', '+0.00001 ETH received from 0xA1b2...c3D4')!.flag).toBe('address_poisoning')
    expect(crypto('Tangem', 'Incoming', 'You received 5000 ELONAI from 0xdead...beef')!.flag).toBe('unknown_token')
    expect(crypto('Tangem', 'Incoming', 'You received 0.2 ETH from 0xA1b2...c3D4')!.flag).toBe(null)
  })

  test('poisoning is stored + flagged, and the event says not income', () => {
    const { money, events, store } = harness()
    const r = money.ingest({ app: 'Tangem', title: 'Incoming transaction', body: 'You received 0 USDT from 0x5e0...aCd2' }, 'app')
    expect(r).toMatchObject({ status: 'stored', kind: 'incoming' })
    expect((store.db.query('SELECT flag FROM money_notifs').get() as { flag: string }).flag).toBe('address_poisoning')
    expect(events[0].meta.flag).toBe('address_poisoning')
    expect(events[0].content).toContain('ADDRESS POISONING')
    expect(events[0].content).toContain('Not income')
  })

  test('a crypto "token" amount is not mistaken for an OTP code', () => {
    const { money } = harness()
    expect(money.ingest({ app: 'Tangem', title: 'Incoming', body: 'You received 5000 TOKEN from 0xdead...beef' }, 'app').status).toBe('stored')
    // ...while real OTP language still drops in a wallet too.
    expect(money.ingest({ app: 'Tangem', title: 'Verification', body: 'Your verification code is 123456' }, 'app').status).toBe('dropped')
  })

  test('the flag column migrates onto an archive that predates it', () => {
    const { Database } = require('bun:sqlite')
    const db = new Database(':memory:')
    db.run(`CREATE TABLE money_notifs (id INTEGER PRIMARY KEY AUTOINCREMENT, dedupe TEXT NOT NULL UNIQUE, app TEXT NOT NULL,
      title TEXT, body TEXT NOT NULL, posted_at TEXT NOT NULL, received_at TEXT NOT NULL, via TEXT NOT NULL, kind TEXT NOT NULL,
      amount REAL, currency TEXT, amount_alt REAL, alt_currency TEXT, merchant TEXT, counterparty TEXT, balance_after REAL,
      balance_currency TEXT, occurred_at TEXT, parser TEXT NOT NULL)`)
    const { MoneyBook } = require('../src/money.js')
    MoneyBook.ensureSchema(db)
    MoneyBook.ensureSchema(db) // idempotent
    const cols = (db.query('PRAGMA table_info(money_notifs)').all() as Array<{ name: string }>).map((c) => c.name)
    expect(cols).toContain('flag')
  })
})

describe('review regressions (v0.17.0)', () => {
  const { crypto, moneyEvent, parseCryptoAmount, hasAmount } = require('../src/money.js') as typeof import('../src/money.js')

  test('"Transfer masuk" is incoming, not outgoing', () => {
    expect(parseMoney('myBCA', 'Transfer Masuk', 'Transfer masuk Rp 500.000 dari BUDI').kind).toBe('incoming')
    expect(parseMoney('Jago', 'Dana masuk', 'Dana masuk ke Kantong Utama Rp 1.000.000').kind).toBe('incoming')
  })

  test('upper-case currency prefixes count as amounts; RB/JT shorthand is not a ticker', () => {
    expect(hasAmount('Pembayaran IDR 50.000 berhasil')).toBe(true)
    expect(isNoise('Shopee', 'Pembayaran IDR 50.000 berhasil, cashback 5%', 'marketplace')).toBe(false)
    expect(hasAmount('Top up min 50RB')).toBe(false)
  })

  test('a promo that names an amount is still a promo unless something happened', () => {
    expect(isNoise('GoPay', 'Top up saldo GoPay sekarang dan dapatkan cashback Rp5.000!', 'marketplace')).toBe(true)
    expect(isNoise('GoPay', 'Top up min 50RB, cashback 10RB', 'marketplace')).toBe(true)
    expect(isNoise('GoPay', 'Top up GoPay Rp200.000 berhasil. Ada promo cashback buat kamu!', 'marketplace')).toBe(false)
  })

  test('"Transaksi ... berhasil" with words in between is a payment', () => {
    expect(isNoise('GoPay', 'Transaksi GoPay kamu di Kopi Kenangan sebesar Rp25.000 berhasil', 'marketplace')).toBe(false)
    expect(moneyEvent('Transaksi GoPay kamu di Kopi Kenangan sebesar Rp25.000 berhasil')).toBe('payment')
  })

  test('a failure DISCLAIMER does not make a payment declined; change is not a refund', () => {
    expect(moneyEvent('Pembayaran Rp25.000 berhasil. Jika transaksi gagal, dana dikembalikan otomatis.')).toBe('payment')
    expect(moneyEvent('Pembayaran Rp30.000 berhasil. Uang kembali Rp 5.000')).toBe('payment')
    expect(moneyEvent('Pembayaran Rp30.000 gagal')).toBe('declined')
  })

  test('crypto: addresses and timestamps are not amounts', () => {
    expect(crypto('Tangem', 'Incoming', 'Incoming from 0x9F3E...1a2b: +100 USDT')).toMatchObject({ amount: 100, currency: 'USDT', flag: null, kind: 'incoming' })
    expect(crypto('Tangem', 'Incoming', '16 Nov 2026 18:05 WIB received 100 USDT')).toMatchObject({ amount: 100, currency: 'USDT', flag: null })
  })

  test('crypto: first direction word wins; signs and both separator styles', () => {
    expect(crypto('Tangem', 'Sent', 'Sent 1 ETH. It will be received shortly')!.kind).toBe('transfer_out')
    expect(crypto('Tangem', 'Outgoing', '-0.5 SOL to 7xKX...gAsU')).toMatchObject({ kind: 'transfer_out', amount: 0.5 })
    expect(parseCryptoAmount('1.250,5')).toBe(1250.5)
    expect(parseCryptoAmount('1,250.5')).toBe(1250.5)
  })
})

// Transcribed from his iPhone Notification Center, Nov 16 2026 (Plasma One stack).
describe('real Plasma One samples', () => {
  test('card payments, comma thousands, 7 digits', () => {
    expect(parseMoney('Plasma One', 'Tokopedia', 'Paid 7,176,600 IDR ($401.97) at Tokopedia\nBalance: $12.34')).toMatchObject({
      parser: 'plasma.paid', kind: 'payment', amount: 7176600, currency: 'IDR', amount_alt: 401.97, merchant: 'Tokopedia', balance_after: 12.34,
    })
    expect(parseMoney('Plasma One', 'Gojek', 'Paid 20,000 IDR ($1.11) at Gojek\nBalance: $11.23')).toMatchObject({
      amount: 20000, amount_alt: 1.11, merchant: 'Gojek', balance_after: 11.23,
    })
  })

  test('the low-balance warning is never a second payment', () => {
    const { money, events, count } = harness()
    const r = money.ingest({ app: 'Plasma One', title: '⚠️ Your balance is running low', body: 'You have $9.83 available. Add funds if you plan to keep spending.' }, 'app')
    expect(r.status).toBe('ignored')
    expect(count()).toBe(0)
    expect(events).toHaveLength(0)
  })

  test('a deposit with the title hidden: the balance is NOT the amount', () => {
    for (const title of [null, 'Received', 'Deposit']) {
      expect(parseMoney('Plasma One', title, 'From: 0x5e0...aCd1. Balance: $414.31.')).toMatchObject({
        parser: 'plasma.deposit', kind: 'incoming', amount: null, currency: null, counterparty: '0x5e0...aCd1', balance_after: 414.31,
      })
    }
    expect(parseMoney('Plasma One', 'Received $120.00', 'From: 0x5e0...aCd1. Balance: $414.31.').amount).toBe(120)
  })

  test('any app: a "Balance:" / "Saldo:" figure is never taken as the amount', () => {
    expect(parseMoney('Jago', 'Info', 'Pembayaran berhasil. Saldo: Rp 1.250.000').amount).toBeNull()
    expect(parseMoney('Jago', 'Info', 'Pembayaran Rp 50.000 berhasil. Saldo: Rp 1.250.000').amount).toBe(50000)
  })
})

describe('review regressions (v0.17.2)', () => {
  test('insufficient-funds lines stay declined, with the payment amount, not the balance', () => {
    expect(parseMoney('GoPay', null, 'Insufficient balance $3.20 for your $15.99 Netflix payment')).toMatchObject({ kind: 'declined', amount: 15.99 })
    expect(parseMoney('Jago', null, 'Saldo Rp 3.000 tidak cukup untuk pembayaran Rp 15.000')).toMatchObject({ amount: 15000 })
  })

  test('a bare "saldo Rp X" that is being MOVED keeps its amount and kind', () => {
    expect(parseMoney('DANA', null, 'Kamu menerima saldo Rp50.000 dari Budi')).toMatchObject({ kind: 'incoming', amount: 50000 })
    expect(parseMoney('GoPay', 'Top up berhasil', 'Isi saldo Rp 100.000 berhasil')).toMatchObject({ kind: 'topup', amount: 100000 })
    expect(parseMoney('GoPay', 'Top up', 'Top up saldo Rp 50.000 berhasil. Saldo: Rp 150.000')).toMatchObject({ kind: 'topup', amount: 50000 })
  })

  test('Plasma "From: X. Balance:" reads a token amount and the title direction', () => {
    expect(parseMoney('Plasma One', 'Received 25 USDT', 'From: 0xabc...def. Balance: $414.31.')).toMatchObject({ kind: 'incoming', amount: 25, currency: 'USDT' })
    expect(parseMoney('Plasma One', 'Sent $50.00', 'From: Card. Balance: $10.00.')).toMatchObject({ kind: 'transfer_out', amount: 50 })
    expect(parseMoney('Plasma One', null, 'From: 0x5e0...aCd1. Balance: $414.31.')).toMatchObject({ amount: null, currency: null, balance_after: 414.31 })
  })
})

describe('amountless generic guesses (v0.17.3)', () => {
  // Real notif #3, Nov 16 2026: a Jenius promo that the lenient bank rule let through as a payment.
  const TITLE = 'Bayar Apa Lagi, ya? 🤔'
  const BODY = 'Makin rajin bayar pakai Jenius, makin besar kesempatan menangkan 10 iPhone Duo & 100 emas 👉'

  test('the Jenius promo is noise, never a payment', () => {
    expect(isNoise(TITLE, BODY, 'bank')).toBe(true)
    const { money, events, count } = harness()
    expect(money.ingest({ app: 'Jenius', title: TITLE, body: BODY }, 'app').status).toBe('ignored')
    expect(count()).toBe(0)
    expect(events).toHaveLength(0)
  })

  test('a generic parse with no amount is noise even without promo words; declines are kept', () => {
    const { money, count } = harness()
    expect(money.ingest({ app: 'Jago', title: 'Info', body: 'Pembayaran kamu sedang diproses' }, 'app')).toMatchObject({ status: 'ignored', reason: 'no amount' })
    expect(count()).toBe(0)
    expect(money.ingest({ app: 'Jago', title: 'Transaksi ditolak', body: 'Transaksi kartu debit kamu ditolak' }, 'app').status).toBe('stored')
    expect(money.ingest({ app: 'Jago', title: 'Pembayaran', body: 'Pembayaran Rp 25.000 berhasil' }, 'app').status).toBe('stored')
    expect(count()).toBe(2)
  })
})

describe('review regressions (v0.17.3)', () => {
  test('real money events without a readable amount are still stored', () => {
    const { money, count } = harness()
    const keep: Array<[string, string]> = [
      ['Flip', 'Transfer kamu ke BUDI sebesar 150.000 berhasil'],
      ['myBCA', 'Anda menerima transfer 50.000 dari ANDI'],
      ['Tokopedia', 'Pesanan kamu sudah dibayar'],
      ['Shopee', 'Refund kamu sudah dikembalikan ke ShopeePay'],
      ['Kredivo', 'Tagihan kamu akan jatuh tempo 3 hari lagi'],
      ['Jago', 'Hadiah referral 10.000 sudah masuk ke saldo kamu'],
    ]
    for (const [app, body] of keep) expect(money.ingest({ app, title: null, body }, 'app').status).toBe('stored')
    expect(count()).toBe(keep.length)
  })
})

describe('loan / credit marketing (v0.18.2, Jago Dana Cepat)', () => {
  test('a loan push with an amount is noise; a real bill reminder that says cicilan survives', () => {
    expect(isNoise('Rp7.000.000 lgsg cair, cicilan cuma 1 jt-an/bln! 😍', 'Cek Jago Dana Cepat-mu sekarang ✨', 'bank')).toBe(true)
    expect(isNoise('Pinjaman hingga Rp50 juta', 'Ajukan sekarang, langsung cair!', 'bank')).toBe(true)
    expect(isNoise('Tagihan', 'Tagihan cicilan Rp 1.000.000 jatuh tempo 3 hari lagi', 'bank')).toBe(false)
    expect(isNoise('Pembayaran berhasil', 'Pembayaran cicilan Rp 1.000.000 berhasil', 'bank')).toBe(false)
  })
})

describe('contest / giveaway marketing (v0.18.2, Pintu BTC Game)', () => {
  test('a contest push with a token amount is noise; a real trade or deposit is not', () => {
    expect(isNoise('Win Your Share of 500 USDT in BTC Game! 🎮', 'Join the BTC Game on Pintu and grab your share of the 500 USDT prize pool 🏆 See how 👉 T&C apply.', 'bank')).toBe(true)
    expect(isNoise('Giveaway', 'Ikuti giveaway dan menangkan hadiah 1 BTC', 'bank')).toBe(true)
    expect(isNoise('Order filled', 'Your buy order for 0.001 BTC has been filled', 'bank')).toBe(false)
    expect(isNoise('Deposit berhasil', 'Deposit Rp 500.000 berhasil masuk ke akun Pintu kamu', 'bank')).toBe(false)
  })
})

describe('review regressions + new formats (energy release)', () => {
  test('marketing rules never drop something that HAPPENED (review finding)', () => {
    for (const [t, b] of [
      ['Tagihan', 'Pembayaran cicilan Rp1.500.000 telah didebit dari rekening kamu'],
      ['Pinjaman', 'Pinjaman Rp5.000.000 sudah cair ke rekening kamu'],
      ['Cashback', 'Cashback promo Rp10.000 berhasil ditambahkan ke saldo kamu'],
      ['Hadiah', 'Hadiah Rp25.000 dari undian bulan ini berhasil dikirim ke rekeningmu'],
    ]) expect(isNoise(t, b, 'bank')).toBe(false)
    // ...while the pitches still go.
    expect(isNoise('Rp7.000.000 lgsg cair, cicilan cuma 1 jt-an/bln! 😍', 'Cek Jago Dana Cepat-mu sekarang ✨', 'bank')).toBe(true)
  })

  test('amountless ad naming a transaction word is noise; a real withdrawal is not', () => {
    expect(isNoise('GRATIS tarik tunai di 🏧 terdekat!', 'Pakai Kartu Jago, bebas tarik tunai di ATM mana aja.', 'bank')).toBe(true)
    expect(isNoise('Tarik tunai', 'Tarik tunai Rp500.000 berhasil di ATM terdekat', 'bank')).toBe(false)
  })

  test('Jago pocket move = internal, never spending', () => {
    const p = parseMoney('Jago', 'Jago', 'Jago: Rp50.000 has been moved from your Main Pocket Pocket to your Test Card Pocket.')
    expect(p).toMatchObject({ parser: 'jago.pocket_move', kind: 'internal', amount: 50000, currency: 'IDR', counterparty: 'Main Pocket -> Test Card Pocket' })
  })

  test('Jago incoming: own name = internal, anyone else = incoming', () => {
    const body = 'Jago: BUDI SANTOSO TESTER has sent Rp100.000 to you. Need help? Contact Tanya Jago at 1500 746.'
    expect(parseMoney('Jago', 'Jago', body, { ownNames: ['Budi Santoso Tester'] })).toMatchObject({
      parser: 'jago.incoming', kind: 'internal', amount: 100000, counterparty: 'BUDI SANTOSO TESTER',
    })
    expect(parseMoney('Jago', 'Jago', body, { ownNames: ['Someone Else'] })).toMatchObject({ kind: 'incoming', amount: 100000 })
  })

  test('Jago card authorization request = auth_request, survives the OTP gate', () => {
    const h = harness()
    const body = 'Jago: SHOPEE.CO.ID is requesting IDR 1,000. Please confirm or reject if you didn’t do this transaction. Need help? Contact Tanya Jago at 1500 746.'
    const r = h.money.ingest({ app: 'Jago', title: 'Jago', body }, 'shortcut')
    expect(r).toMatchObject({ status: 'stored', kind: 'auth_request', amount: 1000 })
    expect(h.events.at(-1)!.content).toContain('pending, not spending')
  })

  test('SeaBank realtime transfer = transfer_out with its own timestamp', () => {
    const p = parseMoney('SeaBank', 'Realtime Transfer', 'Realtime Transfer: Kamu baru melakukan transfer real-time senilai Rp100.000 pada 16 Nov 2026 15:16. Jika kamu tidak melakukan ini, segera hubungi 1500130.')
    expect(p).toMatchObject({ parser: 'seabank.realtime_transfer', kind: 'transfer_out', amount: 100000 })
    expect(p.occurred_at).toBe(parseIndoDateTime('16 Nov 2026 15:16'))
  })
})

describe('price digests (Pintu gold/silver prices)', () => {
  test('a multi-ticker price digest is noise; a real gold buy is not', () => {
    expect(isNoise("Today's Gold & Silver Prices", 'PAXG Rp2,246,012/gram | -0.57% 📉\nXAUT Rp2,244,136/gram | -0.64% 📉\nSLVON Rp25,082/gram | -1.13% 📉', 'bank')).toBe(true)
    expect(isNoise('Pembelian berhasil', 'Pembelian 0,1 gram PAXG senilai Rp224.600 berhasil', 'bank')).toBe(false)
    expect(isNoise('Harga emas naik', 'Harga emas hari ini Rp1.300.000/gram, naik 1,2% 📈', 'bank')).toBe(true)
  })
})

describe('price digest rule never drops a completed trade (review finding)', () => {
  test('fills, buys and sells that quote a per-unit price are kept', () => {
    expect(isNoise('Order filled', 'Your buy order for PAXG at price Rp2,246,012/gram has been filled', 'bank')).toBe(false)
    expect(isNoise('Pembelian emas', 'Kamu membeli 0.1 gram emas di harga Rp2.246.012/gram', 'bank')).toBe(false)
    expect(isNoise('Trade executed', 'Bought 0.5 PAXG at price $2,400/oz', 'bank')).toBe(false)
    expect(isNoise('Penjualan', 'Emas 0,2 gram terjual di harga Rp1.300.000/gram', 'bank')).toBe(false)
    expect(isNoise('Pesanan', 'Pesanan berhasil: 1 gram emas di harga Rp1.300.000/gram', 'bank')).toBe(false)
    // the quote list itself is still noise
    expect(isNoise("Today's Gold & Silver Prices", 'PAXG Rp2,246,012/gram | -0.57% 📉\nXAUT Rp2,244,136/gram | -0.64% 📉', 'bank')).toBe(true)
  })
})

describe('market news headlines (Pintu News)', () => {
  test('a price headline is noise; a real sell is not', () => {
    expect(isNoise('BTC Briefly Fell Below $62K', 'Lowest since July, then recovered to about $65,000 on Sunday night. Read on Pintu News.', 'bank')).toBe(true)
    expect(isNoise('ETH surged 8%', 'Ether rallied past $4,000 overnight. Read more in the app.', 'bank')).toBe(true)
    expect(isNoise('Order filled', 'Your sell order for 0.01 BTC at $64,000 has been filled', 'bank')).toBe(false)
  })
})

// Nov 17 2026 rows his app logged as money that were marketing (texts as sent).
describe('Nov 17 marketing leaks (SeaBank deposito, Jago 11.11, Jenius referral, Pintu alerts)', () => {
  test('SeaBank deposito pitch: no amount, "jatuh tempo" inside a promo, never a bill', () => {
    expect(isNoise('Semakin Untung🤑', 'Nikmati cashback setara bunga hingga 8,25% p.a. langsung cair setelah buka Deposito, tanpa tunggu jatuh tempo👉🏻', 'bank')).toBe(true)
  })
  test('Jago 11.11 top-up promo with no amount is noise', () => {
    expect(isNoise('✨ Special 11.11 bonus', 'Top up OVO min. 100K with Jago & get up to 10K cashback!', 'bank')).toBe(true)
  })
  test('Jenius referral pitch is noise even with a per-referral amount', () => {
    expect(isNoise('Udah Lindungi Circle Terdekatmu? ☂️', 'Ajak Teman Mengenal Asuransi, share $Cashtag-mu, cashback Rp25 rb/referral. Makin banyak ajak teman, makin banyak cashback💰', 'bank')).toBe(true)
  })
  test('Pintu top gainers and price alerts are noise', () => {
    expect(isNoise("🚀 Today's Top Gainers", 'BLESS Rp347.2 | +107.04% 📈\nRAIN Rp109.9 | +72.28% 📈\nHUMA Rp185.3 | +58.11% 📈', 'bank')).toBe(true)
    expect(isNoise("🚀 Today's Top Gainers", 'BREV Rp2.1K | +101.96% 📈\nMMT Rp2.5K | +25.21% 📈\nFIS Rp28.11 | +19.72% 📈', 'bank')).toBe(true)
    expect(isNoise('📉 ETH Drops to Rp32.500.000', 'Check prices & trade on Pintu now!', 'bank')).toBe(true)
    expect(isNoise('📈 ETH Rises to Rp32.500.000', 'Check prices & trade on Pintu now!', 'bank')).toBe(true)
  })
  test('the real money of the same day is still kept', () => {
    expect(isNoise('Topup e-wallet', 'Kamu berhasil melakukan Top Up e-Wallet senilai Rp220.000 ke GOPAY Mxxxxxxx. Jika kamu tidak melakukan ini, segera hubungi 1500 130.', 'bank')).toBe(false)
    expect(isNoise('Pembayaran Berhasil', 'SeaBank Bayar Instan: Pembayaran Shopee kamu sebesar Rp 90.800 pada 16 Nov 2026 23:22 WIB berhasil.', 'bank')).toBe(false)
    expect(isNoise('Gojek', 'Paid 74,600 IDR ($4.16) at Gojek\nBalance: $0.79', 'bank')).toBe(false)
    // an amountless bill reminder with no promo words survives
    expect(isNoise('Tagihan kartu kredit', 'Tagihan kartu kredit kamu akan jatuh tempo besok, yuk bayar sebelum terlambat', 'bank')).toBe(false)
    // a credited cashback happened: keep it
    expect(isNoise('Cashback masuk', 'Cashback Rp10.000 sudah masuk ke saldo kamu', 'bank')).toBe(false)
    // a filled order that "drops to" nothing is still a trade
    expect(isNoise('Order filled', 'Your sell order for 0.01 ETH at Rp32.500.000 has been filled', 'bank')).toBe(false)
  })
})

describe('referral cue with a spaced slash (review finding)', () => {
  test('"Rp25.000 / referral" is noise like "Rp25 rb/referral"', () => {
    expect(isNoise('Ajak Kawan', 'Dapatkan cashback Rp25.000 / referral untuk setiap teman', 'bank')).toBe(true)
  })
})

describe('Nov 22: promo kind, shorthand amounts, mute rules', () => {
  // The real leaks of Nov 19-22 (texts as received).
  const LEAKS: Array<[string, string, string]> = [
    ['ShopeePay', 'Isi saldo ShopeePay-mu', 'Pastikan saldomu cukup untuk pembayaran yang aman dan tepat waktu ke Layanan Terhubung. Klik di sini untuk isi saldo'],
    ['Pintu', 'Anthropic stock target: US$150 (Needham)', 'ANTon, tokenized Anthropic, lands on Pintu 20 Nov, 00.50 WIB.'],
    ['Jenius', '✋Stop ✋ Jangan Di-skip! ', 'Kupon hingga 7,05% p.a., return-nya rutin, plus cashback s.d. Rp15 jt. Beli sekarang!'],
    ['Jenius', 'Jajan Chatime & Merchant Lainnya Dapat Cashback🧋', 'Kumpulkan Yay Stickers dari jajan di merchant F&B ID dapat cashback Rp35.000 buat jajan lagi 👉'],
    ['Tangem', '🟥 Bitcoin is below $59K', 'Down 6.5% in 24h. Ethereum –8% to $1,635. Follow rates in Tangem →'],
    ['Gojek', 'Undangan belum diterima 📲', 'Ada undangan akun keluarga yang menunggu. Gabung dan mulai nikmati manfaatnya 👉'],
    ['Shopee', 'Shopee Video >>', '📩 Pesan masuk dari gumaisyah, dapet sabun refill gratis!'],
    ['Pintu', 'Try Futures With 50 USDT Balance!', 'Learn to trade Futures with 50 USDT demo balance. Start practicing now! 👉'],
    ['Jago', '🚀 Your next payment comes with a bonus!', 'Use QRIS Jago and earn a Rp10,000 bonus.'],
    ['Gojek', 'HORE! Promo 20RB diterima 🎁', 'Klik di sini untuk klaim promo trip GoCar berikutnya 👉'],
  ]

  test('every leak is stored as kind=promo and raised at info priority with no budget flow', () => {
    const { money, events } = harness()
    const prio: Array<string | undefined> = []
    ;(money as unknown as { deps: { emit: (k: string, p: { content: string; meta: Record<string, string> }, pr?: string) => boolean } }).deps.emit = (key, p, pr) => {
      events.push({ key, ...p })
      prio.push(pr)
      return true
    }
    for (const [app, title, body] of LEAKS) {
      expect(money.ingest({ app, title, body }, 'app')).toMatchObject({ status: 'stored', kind: 'promo' })
    }
    expect(events).toHaveLength(LEAKS.length)
    expect(prio.every((p) => p === 'info')).toBe(true)
    for (const e of events) {
      expect(e.meta.kind).toBe('promo')
      expect(e.content).not.toContain('/budget')
      expect(e.content).toContain('No budget action')
    }
  })

  test('real money of the same week is never a promo', () => {
    const { money } = harness()
    const real: Array<[string, string, string, string]> = [
      ['Pintu', '🎁 You received USDC', 'Hi Muhammad, you have received USDC 128 from 0xB923...109D! Check now 👉', 'incoming'],
      ['Pintu', 'USDC Successfully Sold', 'You have successfully sold USDC 128,000014 worth Rp 2.339.208.', 'trade'],
      ['Pintu', 'Rupiah Withdrawal Successful', 'You have successfully withdrawn Rp 2.329.796 to SEABANK MUHAMMAD 901527378583. Thank you', 'transfer_out'],
      ['Plasma One', 'You converted: $10.09', 'Balance: $10.88', 'trade'],
      ['Shopee', 'Pembayaran ke Astro berhasil', 'Pembayaran sebesar Rp183.828 telah dibayarkan ke Astro. Klik di sini untuk informasi lebih lanjut.', 'payment'],
      ['Jago', 'Jago', "You've transferred Rp50.000 to 6281399244520. Need help? Contact Tanya Jago at 1500 746.", 'transfer_out'],
      ['Kredivo', 'Tagihan', 'Tagihan kamu akan jatuh tempo 3 hari lagi', 'bill'],
      ['Jago', 'Cashback masuk', 'Cashback Rp10.000 sudah masuk ke saldo kamu', 'incoming'],
    ]
    for (const [app, title, body, kind] of real) {
      expect(money.ingest({ app, title, body }, 'app')).toMatchObject({ status: 'stored', kind })
    }
  })

  test('Indonesian shorthand amounts: "Rp15 jt", "Rp3 juta", "Rp25 rb", "Rp1,5 jt"', () => {
    expect(parseMoney('Jenius', null, 'cashback s.d. Rp15 jt').amount).toBe(15_000_000)
    expect(parseMoney('Jenius', null, 'potongan s.d. Rp3 juta!').amount).toBe(3_000_000)
    expect(parseMoney('Jenius', null, 'cashback Rp25 rb').amount).toBe(25_000)
    expect(parseMoney('Jenius', null, 'limit Rp1,5 jt').amount).toBe(1_500_000)
    expect(parseMoney('Jenius', null, 'Pembayaran Rp 25.000 berhasil').amount).toBe(25_000)
  })

  test('mute rules: drop stores nothing, silent stores without an event, OTP gate still first', () => {
    const rules: MoneyMuteRule[] = [
      { app: 'pintu', keyword: 'futures', mode: 'drop' },
      { app: 'Tangem', mode: 'silent' },
    ]
    const store = new Store(':memory:')
    const events: unknown[] = []
    const money = new MoneyService({ db: store.db, emit: (_k, p) => (events.push(p), true), muteRules: () => rules, now: () => Date.parse('2026-11-22T03:00:00Z') })
    expect(money.ingest({ app: 'Pintu', title: 'Try Futures With 50 USDT Balance!', body: 'Learn to trade Futures.' }, 'app')).toEqual({ status: 'ignored', reason: 'muted' })
    // Same app, other phrase: not muted.
    expect(money.ingest({ app: 'Pintu', title: 'USDC Successfully Sold', body: 'You have successfully sold USDC 1 worth Rp 18.000.' }, 'app').status).toBe('stored')
    const silent = money.ingest({ app: 'Tangem', title: 'Received', body: 'Received 100 USDT from 0x1234567890abcdef' }, 'app')
    expect(silent).toMatchObject({ status: 'stored', silent: true })
    expect(events).toHaveLength(1)
    expect(money.ingest({ app: 'Tangem', title: 'Kode verifikasi', body: 'Kode OTP kamu 123456, jangan berikan' }, 'app')).toEqual({ status: 'dropped', reason: 'otp' })
    expect(money.recent(7).mute_rules).toEqual(rules)
    expect(money.recent(7).ignored_noise.find((n) => n.app === 'Pintu')!.n).toBe(1)
  })

  test('mute rule helpers: validation, matching, same target', () => {
    expect(() => muteRuleFrom({})).toThrow(/app and\/or keyword/)
    expect(() => muteRuleFrom({ keyword: 'ab' })).toThrow(/3 characters/)
    expect(() => muteRuleFrom({ app: 'Pintu', mode: 'loud' })).toThrow(/mode/)
    expect(muteRuleFrom({ app: ' Pintu ' })).toEqual({ app: 'Pintu', mode: 'silent' })
    expect(matchMute([{ keyword: 'Futures', mode: 'drop' }], 'Pintu', 'x', 'trade FUTURES now')).not.toBeNull()
    expect(matchMute([{ app: 'Pintu', mode: 'drop' }], 'Pintu Pro', null, 'x')).toBeNull()
    expect(sameMuteTarget({ app: 'Pintu', mode: 'drop' }, { app: 'pintu' })).toBe(true)
    expect(sameMuteTarget({ app: 'Pintu', keyword: 'x y z', mode: 'drop' }, { app: 'pintu' })).toBe(false)
  })

  test('an info-priority money event waits out quiet hours; a real one pierces', async () => {
    const { piercesQuietHours } = await import('../src/types.js')
    expect(piercesQuietHours({ class: 'money.notif', priority: 'info', dedupe_key: 'money.notif:1' })).toBe(false)
    expect(piercesQuietHours({ class: 'money.notif', priority: 'notable', dedupe_key: 'money.notif:2' })).toBe(true)
  })
})

describe('Nov 22 review findings', () => {
  test('a bill reminder with a rate or "bayar sekarang" stays a bill, never a promo', () => {
    const { money } = harness()
    expect(money.ingest({ app: 'GoPay', title: 'Tagihan GoPayLater', body: 'Tagihan GoPayLater Rp 300.000 jatuh tempo besok, bunga 2,5%' }, 'app')).toMatchObject({ kind: 'bill' })
    expect(money.ingest({ app: 'Kredivo', title: 'Tagihan', body: 'Tagihan Rp 1.200.000 jatuh tempo 25 Nov. Bayar sekarang, denda 4% jika telat' }, 'app')).toMatchObject({ kind: 'bill' })
  })

  test('"sold out" bond pitches are promos, never trades; a real sell is a trade', () => {
    const { money } = harness()
    expect(money.ingest({ app: 'Jenius', title: 'SBR014', body: 'SBR014 hampir sold out! Investasi mulai Rp1 jt' }, 'app')).toMatchObject({ kind: 'promo' })
    expect(money.ingest({ app: 'Bibit', title: 'ORI027', body: 'ORI027 sudah sold out 80%, pesan sekarang mulai Rp 1.000.000' }, 'app')).toMatchObject({ kind: 'promo' })
    expect(money.ingest({ app: 'Pintu', title: 'Sold', body: 'You sold 0.01 ETH for Rp 325.000' }, 'app')).toMatchObject({ kind: 'trade' })
  })

  test('shorthand with dot thousands: "Rp 1.500 rb" is 1,500,000; "Rp 1.5 jt" is 1,500,000', () => {
    expect(parseMoney('BRImo', 'Notif', 'Rp 1.500 rb debit').amount).toBe(1_500_000)
    expect(parseMoney('BRImo', 'Notif', 'Rp 1.250 jt').amount).toBe(1_250_000_000)
    expect(parseMoney('BRImo', 'Notif', 'Rp 1.5 jt').amount).toBe(1_500_000)
  })

  test('the stored-rule loader uses the same validator as the tool (keyword capped at 80)', async () => {
    const long = 'k'.repeat(100)
    expect(muteRuleFrom({ keyword: long }).keyword).toHaveLength(80)
    expect(sameMuteTarget(muteRuleFrom({ keyword: long }), muteTarget({ keyword: long }))).toBe(true)
  })
})

describe('Plasma balance gap (Nov 30 2026: a payment push iOS never delivered)', () => {
  // Synthetic amounts, his real Plasma formats.
  const post = (money: MoneyService, title: string, body: string, ts: string) =>
    money.ingest({ app: 'Plasma One', title, body, ts, client_id: `cid-${ts.replace(/\D/g, '')}` }, 'app')

  test('a missed payment shows up on the next notification as a gap; a consistent chain says nothing', () => {
    const h = harness(Date.parse('2026-11-30T12:00:00Z'))
    post(h.money, 'Received $136.00', 'From: 0x000...588b. Balance: $138.18.', '2026-11-28T12:23:00Z')
    post(h.money, 'Tokopedia', 'Paid 2,398,500 IDR ($133.45) at Tokopedia.\nBalance: $4.73.', '2026-11-29T08:08:05Z')
    expect(h.events.at(-1)!.content).not.toContain('BALANCE GAP')
    expect(h.events.at(-1)!.meta.balance_gap_usd).toBeUndefined()
    // The $0.57 tip at 15:26 never arrived; the next payment's balance gives it away.
    post(h.money, 'Gojek', 'Paid 20,000 IDR ($1.12) at Gojek. Balance: $3.04.', '2026-11-30T05:00:00Z')
    const e = h.events.at(-1)!
    expect(e.meta.balance_gap_usd).toBe('0.57')
    expect(e.content).toContain('BALANCE GAP: $0.57 less than the notifications since Tokopedia')
    expect(e.content).toContain('a payment notification was probably missed')
  })

  test('more money than explained = a missed deposit; an unknown movement in between = no verdict', () => {
    const h = harness(Date.parse('2026-11-30T12:00:00Z'))
    post(h.money, 'Tokopedia', 'Paid 100,000 IDR ($5.60) at Tokopedia. Balance: $10.00.', '2026-11-29T08:00:00Z')
    post(h.money, 'GoPay', 'Paid 50,000 IDR ($2.80) at GoPay. Balance: $27.20.', '2026-11-29T09:00:00Z')
    expect(h.events.at(-1)!.meta.balance_gap_usd).toBe('-20.00')
    expect(h.events.at(-1)!.content).toContain('a deposit or refund notification was probably missed')
    // A conversion (amount direction unknown) between two balances: no verdict.
    post(h.money, 'You converted: $10.09', 'Balance: $37.29', '2026-11-29T10:00:00Z')
    post(h.money, 'GoPay', 'Paid 50,000 IDR ($2.80) at GoPay. Balance: $34.49.', '2026-11-29T11:00:00Z')
    expect(h.events.at(-1)!.meta.balance_gap_usd).toBeUndefined()
  })

  test('cent rounding is not a gap', () => {
    const h = harness(Date.parse('2026-11-30T12:00:00Z'))
    post(h.money, 'Tokopedia', 'Paid 100,000 IDR ($5.60) at Tokopedia. Balance: $10.00.', '2026-11-29T08:00:00Z')
    post(h.money, 'GoPay', 'Paid 50,000 IDR ($2.80) at GoPay. Balance: $7.21.', '2026-11-29T09:00:00Z')
    expect(h.events.at(-1)!.meta.balance_gap_usd).toBeUndefined()
  })
})
