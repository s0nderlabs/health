// Pins the phone's food-day guess (Dec 1 2026): the day starts at the
// daemon's food.rollover_hour, 03:00 until one arrives, so a 03:30 sahur sits
// on the day it fuels. The daemon's `today` stays authoritative; this guess
// only keys the cache and the "Yesterday" label.

import XCTest
@testable import HealthRelay

final class FoodRolloverTests: XCTestCase {
    private var saved: Any?

    override func setUp() {
        saved = UserDefaults.standard.object(forKey: FoodStore.rolloverKey)
        UserDefaults.standard.removeObject(forKey: FoodStore.rolloverKey)
    }

    override func tearDown() {
        if let s = saved { UserDefaults.standard.set(s, forKey: FoodStore.rolloverKey) }
        else { UserDefaults.standard.removeObject(forKey: FoodStore.rolloverKey) }
    }

    private func at(_ h: Int, _ m: Int) -> Date {
        Calendar.current.date(from: DateComponents(year: 2026, month: 12, day: 3, hour: h, minute: m))!
    }

    func testDefaultIsThree() {
        XCTAssertEqual(FoodStore.rolloverHour, 3)
        XCTAssertEqual(FoodStore.localFoodDay(at(3, 30)), "2026-12-03")
        XCTAssertEqual(FoodStore.localFoodDay(at(2, 59)), "2026-12-02")
    }

    func testFollowsTheDaemonsHour() {
        FoodStore.noteRollover(4)
        XCTAssertEqual(FoodStore.localFoodDay(at(3, 30)), "2026-12-02")
        FoodStore.noteRollover(nil) // an older daemon sends none: keep the last one
        XCTAssertEqual(FoodStore.rolloverHour, 4)
        FoodStore.noteRollover(40) // insane: ignored
        XCTAssertEqual(FoodStore.rolloverHour, 4)
        FoodStore.noteRollover(3)
        XCTAssertEqual(FoodStore.localFoodDay(at(3, 30)), "2026-12-03")
    }
}
