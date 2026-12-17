import CoreLocation
import XCTest
@testable import MaxHelmet

private final class CountingLocationManager: CLLocationManager {
    var starts = 0
    var stops = 0
    override var authorizationStatus: CLAuthorizationStatus { .authorizedWhenInUse }
    override var location: CLLocation? { nil }
    override func startUpdatingLocation() { starts += 1 }
    override func stopUpdatingLocation() { stops += 1 }
    override func requestWhenInUseAuthorization() {}
}

/// The one-shot lookup behind the crash alert's position.
@MainActor
final class LocationProviderTests: XCTestCase {
    private func fresh(latitude: Double = 31.23) -> CLLocation {
        CLLocation(coordinate: .init(latitude: latitude, longitude: 121.47), altitude: 0,
                   horizontalAccuracy: 10, verticalAccuracy: 10, timestamp: Date())
    }

    func testTheWeatherLookupAcceptsACoarseOlderFixOnlyWhenAskedTo() {
        let coarse = CLLocation(coordinate: .init(latitude: 31.23, longitude: 121.47), altitude: 0,
                                horizontalAccuracy: 5_000, verticalAccuracy: 5_000, timestamp: Date().addingTimeInterval(-120))
        XCTAssertFalse(LocationProvider.isFresh(coarse))
        XCTAssertTrue(LocationProvider.isFresh(coarse, accuracyLimit: 25_000, maximumAge: 600))
    }

    func testLocationUnknownKeepsWaitingAndARealFailureEndsTheLookup() {
        let manager = CountingLocationManager()
        let provider = LocationProvider(manager: manager)
        var results: [CLLocationCoordinate2D?] = []
        provider.resolve { results.append($0) }
        XCTAssertEqual(manager.starts, 1)

        // Core Location keeps trying after "location unknown": the lookup is not over.
        provider.locationManager(manager, didFailWithError: CLError(.locationUnknown))
        XCTAssertTrue(results.isEmpty)
        provider.locationManager(manager, didUpdateLocations: [fresh()])
        XCTAssertEqual(results.count, 1)
        XCTAssertEqual(results.first??.latitude, 31.23, "a fix after locationUnknown still answers")

        // Any other failure ends a lookup at once, with no position.
        provider.resolve { results.append($0) }
        provider.locationManager(manager, didFailWithError: CLError(.network))
        XCTAssertEqual(results.count, 2)
        XCTAssertNil(results[1])
    }

    func testAOneShotLookupStopsLocationUpdatesHoweverItEnds() {
        let manager = CountingLocationManager()
        let provider = LocationProvider(manager: manager)
        var results: [CLLocationCoordinate2D?] = []

        provider.resolveOnce { results.append($0) }
        provider.locationManager(manager, didUpdateLocations: [fresh()])
        XCTAssertEqual(results.count, 1)
        XCTAssertEqual(manager.stops, 1, "a fix ends the lookup and the updates with it")

        provider.resolveOnce { results.append($0) }
        XCTAssertEqual(manager.starts, 2, "the next lookup starts the updates again")
        provider.locationManager(manager, didFailWithError: CLError(.locationUnknown))
        XCTAssertEqual(manager.stops, 1, "still looking")
        provider.locationManager(manager, didFailWithError: CLError(.denied))
        XCTAssertEqual(results.count, 2)
        XCTAssertEqual(manager.stops, 2, "a failure ends the updates too")

        // Fixes after the lookup ended reach nobody.
        provider.locationManager(manager, didUpdateLocations: [fresh(latitude: 40)])
        XCTAssertEqual(results.count, 2)
    }

    func testAOneShotLookupThatTimesOutStopsTheUpdates() {
        let manager = CountingLocationManager()
        let provider = LocationProvider(manager: manager)
        let ended = expectation(description: "the 2.5 s timeout ends the lookup")
        provider.resolveOnce { coordinate in
            XCTAssertNil(coordinate)
            ended.fulfill()
        }
        wait(for: [ended], timeout: 10)
        XCTAssertEqual(manager.stops, 1)
    }
}
