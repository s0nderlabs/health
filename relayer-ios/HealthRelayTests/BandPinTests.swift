// Pins the phone side of the band match rule (Nov 30 2026): with a pin, only
// the exact advertised name (trimmed, case-insensitive) matches, so a
// stranger's WHOOP at the gym is never adopted; with no pin, the old
// substring filter. Synthetic band names only, no Bluetooth.

import XCTest
@testable import HealthRelay

final class BandPinTests: XCTestCase {
    private let pin = "WHOOP 4A00000001"

    func testPinMatchesOnlyTheExactName() {
        XCTAssertTrue(BandMatch.matches("WHOOP 4A00000001", pin: pin, filter: "WHOOP"))
        XCTAssertFalse(BandMatch.matches("WHOOP 4A00000002", pin: pin, filter: "WHOOP"))
        // A longer name that merely contains the pin is someone else's band.
        XCTAssertFalse(BandMatch.matches("WHOOP 4A000000012", pin: pin, filter: "WHOOP"))
        XCTAssertFalse(BandMatch.matches("WHOOP", pin: pin, filter: "WHOOP"))
    }

    func testPinIsTrimmedAndCaseInsensitive() {
        XCTAssertTrue(BandMatch.matches("  whoop 4a00000001 ", pin: pin, filter: "WHOOP"))
        XCTAssertTrue(BandMatch.matches("WHOOP 4A00000001", pin: "  whoop 4a00000001\n", filter: "WHOOP"))
    }

    func testPinNeverMatchesAnUnnamedPeripheral() {
        XCTAssertFalse(BandMatch.matches(nil, pin: pin, filter: "WHOOP"))
        XCTAssertFalse(BandMatch.matches("", pin: pin, filter: "WHOOP"))
    }

    func testNoPinKeepsTheSubstringFilter() {
        for none in [nil, "", "   "] as [String?] {
            XCTAssertTrue(BandMatch.matches("WHOOP 4A00000001", pin: none, filter: "WHOOP"))
            XCTAssertTrue(BandMatch.matches("whoop 4a00000002", pin: none, filter: "WHOOP"))
            XCTAssertFalse(BandMatch.matches("Polar H10", pin: none, filter: "WHOOP"))
            XCTAssertFalse(BandMatch.matches(nil, pin: none, filter: "WHOOP"))
        }
    }

    func testNormalizedPin() {
        XCTAssertNil(BandMatch.normalizedPin(nil))
        XCTAssertNil(BandMatch.normalizedPin(" \n"))
        XCTAssertEqual(BandMatch.normalizedPin(" WHOOP 4A00000001 "), "WHOOP 4A00000001")
    }
}
