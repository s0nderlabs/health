// The food outbox never freezes on "sending…" (Nov 30 2026): every send has a
// hard deadline, a late answer after a timeout is ignored, Send now cuts a
// stuck request off and sends again, and one failing entry never blocks the
// rest. Hosted unit tests, simulator only, no network (a fake transport).

import XCTest
@testable import HealthRelay

final class FoodOutboxTests: XCTestCase {
    /// Records every send; the test answers (or never answers) each one.
    final class FakeTransport {
        final class Call: FoodCancellable {
            let request: URLRequest
            let done: (Data?, URLResponse?, Error?) -> Void
            var cancelled = false
            init(_ r: URLRequest, _ d: @escaping (Data?, URLResponse?, Error?) -> Void) { request = r; done = d }
            func cancel() { cancelled = true }
            func answer(_ status: Int) {
                done(Data("{}".utf8), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil), nil)
            }
            var clientId: String? {
                (request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any])?["client_id"] as? String
            }
        }
        var calls: [Call] = []
        func send(_ r: URLRequest, _ deadline: TimeInterval, _ done: @escaping (Data?, URLResponse?, Error?) -> Void) -> FoodCancellable {
            let c = Call(r, done)
            calls.append(c)
            return c
        }
    }

    private var fake = FakeTransport()

    private func store(deadline: TimeInterval = 0.3) -> FoodStore {
        let s = FoodStore(persistent: false) // never the app's real outbox file
        s.outbox = []
        s.transport = fake.send
        s.isConfigured = { true }
        s.urlFor = { URL(string: "https://mac.test\($0)") }
        s.deadline = { _ in deadline }
        s.backoff = 60
        return s
    }

    private func entry(_ id: String, note: String = "es teh") -> OutboxEntry {
        OutboxEntry(id: id, kind: .meal, createdAt: Date(), note: note)
    }

    /// Run the main queue until `cond` holds (or fail after `timeout`).
    private func wait(_ timeout: TimeInterval = 8, _ cond: () -> Bool, file: StaticString = #filePath, line: UInt = #line) {
        let end = Date().addingTimeInterval(timeout)
        while !cond() && Date() < end { RunLoop.main.run(until: Date().addingTimeInterval(0.02)) }
        XCTAssertTrue(cond(), "condition not met in \(timeout) s", file: file, line: line)
    }

    func testAHungSendEndsAsFailedAndKeepsTheEntry() {
        let s = store()
        s.outbox = [entry("hung-1")]
        s.flush()
        XCTAssertEqual(s.inFlight, "hung-1")
        XCTAssertEqual(fake.calls.count, 1)
        // Never answered: the watchdog (deadline + 5 s) ends it.
        wait(8) { s.inFlight == nil }
        XCTAssertTrue(fake.calls[0].cancelled, "the stuck request is cut off")
        let e = try! XCTUnwrap(s.outbox.first { $0.id == "hung-1" }, "the capture is kept, never lost")
        XCTAssertEqual(e.attempts, 1)
        XCTAssertEqual(e.lastError, "timed out")
        XCTAssertEqual(s.queueState(e), .failed("timed out"))
        // Its late 200 after the abort changes nothing (the token moved on).
        fake.calls[0].answer(200)
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        XCTAssertNotNil(s.outbox.first { $0.id == "hung-1" })
    }

    func testSendNowCutsAStuckSendOffAndSendsTheSameIdAgain() {
        let s = store(deadline: 120)
        s.outbox = [entry("stuck-1")]
        s.flush()
        XCTAssertEqual(fake.calls.count, 1)
        s.sendNow("stuck-1")
        XCTAssertTrue(fake.calls[0].cancelled)
        XCTAssertEqual(fake.calls.count, 2, "sent again at once")
        XCTAssertEqual(fake.calls[1].clientId, "stuck-1", "same client_id: the daemon dedupes, never a double log")
        fake.calls[1].answer(200)
        wait { s.outbox.isEmpty && s.inFlight == nil }
    }

    func testAFailedEntryNeverBlocksTheOnesBehindIt() {
        let s = store(deadline: 120)
        s.outbox = [entry("first"), entry("second")]
        s.flush()
        XCTAssertEqual(fake.calls.last?.clientId, "first")
        fake.calls[0].answer(503)
        wait { fake.calls.count == 2 }
        XCTAssertEqual(fake.calls[1].clientId, "second", "the next one goes while the first backs off")
        fake.calls[1].answer(200)
        wait { s.outbox.map(\.id) == ["first"] }
        let first = s.outbox[0]
        XCTAssertEqual(first.attempts, 1)
        XCTAssertNotNil(first.nextTry, "the failed one waits out its backoff")
        // A foreground lifts the backoff and sends it now.
        s.retryAll()
        wait { fake.calls.count == 3 }
        XCTAssertEqual(fake.calls[2].clientId, "first")
    }

    func testDiscardOnTheWireCutsTheRequestOffAndTheQueueGoesOn() {
        let s = store(deadline: 120)
        s.outbox = [entry("gone"), entry("next")]
        s.flush()
        s.discard("gone")
        XCTAssertTrue(fake.calls[0].cancelled)
        XCTAssertEqual(fake.calls.count, 2, "the next one goes at once")
        XCTAssertEqual(fake.calls[1].clientId, "next")
        XCTAssertEqual(s.inFlight, "next")
        XCTAssertEqual(s.outbox.map(\.id), ["next"])
    }

    func testFixesForOneMealStayInOrder() {
        let s = store(deadline: 120)
        var a = OutboxEntry(id: "fix-a", kind: .fix, createdAt: Date(), note: "half portion")
        a.mealId = 12
        var b = OutboxEntry(id: "fix-b", kind: .fix, createdAt: Date(), note: "no rice")
        b.mealId = 12
        s.outbox = [a, b, entry("other-meal")]
        s.flush()
        fake.calls[0].answer(503) // fix A fails and backs off
        wait { fake.calls.count == 2 }
        // Fix B never overtakes A (the daemon keeps the LAST fix); an
        // unrelated capture still goes.
        let body = (fake.calls[1].request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]) ?? [:]
        XCTAssertNil(body["text"], "not fix B")
        XCTAssertEqual(fake.calls[1].clientId, "other-meal")
    }

    func testSendNowJumpsAheadOfTheSendOnTheWireWithoutCountingAFailure() {
        let s = store(deadline: 120)
        var failed = entry("failed")
        failed.attempts = 1
        failed.lastError = "timed out"
        failed.nextTry = Date().addingTimeInterval(60)
        s.outbox = [entry("busy"), failed]
        s.flush()
        XCTAssertEqual(s.inFlight, "busy")
        s.sendNow("failed") // tapped on the failed row while "busy" is on the wire
        XCTAssertTrue(fake.calls[0].cancelled)
        XCTAssertEqual(fake.calls.count, 2)
        XCTAssertEqual(fake.calls[1].clientId, "failed", "the tapped one goes at once")
        XCTAssertEqual(s.outbox.first { $0.id == "busy" }?.attempts, 0, "cut off by hand is not a failed attempt")
        fake.calls[1].answer(200)
        wait { fake.calls.count == 3 }
        XCTAssertEqual(fake.calls[2].clientId, "busy", "the interrupted one goes right after")
    }

    func testRowWording() {
        XCTAssertEqual(QueuedRow.plain("timed out"), "Mac took too long")
        XCTAssertEqual(QueuedRow.plain("interrupted (the app went to the background)"), "app closed mid-send")
        XCTAssertEqual(QueuedRow.plain("HTTP 503"), "Mac answered 503")
    }
}
