import SwiftUI
import UIKit
import XCTest
@testable import MaxHelmet

@MainActor
final class AMapConsentStoreTests: XCTestCase {
    private var suiteName: String!
    private var defaults: UserDefaults!

    override func setUp() {
        super.setUp()
        suiteName = "AMapConsentStoreTests.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suiteName)!
    }

    override func tearDown() {
        defaults.removePersistentDomain(forName: suiteName)
        defaults = nil
        suiteName = nil
        super.tearDown()
    }

    func testUnknownPromptsExactlyWhenRequested() {
        let store = AMapConsentStore(defaults: defaults)
        XCTAssertEqual(store.decision, .unknown)
        XCTAssertFalse(store.isPromptPresented)
        store.requestIfNeeded()
        XCTAssertTrue(store.isPromptPresented)
    }

    func testAcceptanceAndDeclinePersistWithoutAutomaticReprompt() {
        let accepted = AMapConsentStore(defaults: defaults)
        accepted.accept()
        let acceptedRelaunched = AMapConsentStore(defaults: defaults)
        XCTAssertEqual(acceptedRelaunched.decision, .accepted)
        acceptedRelaunched.requestIfNeeded()
        XCTAssertFalse(acceptedRelaunched.isPromptPresented)

        let secondSuiteName = "AMapConsentStoreTests.\(UUID().uuidString)"
        let secondDefaults = UserDefaults(suiteName: secondSuiteName)!
        defer { secondDefaults.removePersistentDomain(forName: secondSuiteName) }
        let declined = AMapConsentStore(defaults: secondDefaults)
        declined.decline()
        let relaunched = AMapConsentStore(defaults: secondDefaults)
        relaunched.requestIfNeeded()
        XCTAssertEqual(relaunched.decision, .declined)
        XCTAssertFalse(relaunched.isPromptPresented)
    }

    func testDeclinedRiderCanExplicitlyReconsiderAndAccept() {
        let store = AMapConsentStore(defaults: defaults)
        store.decline()
        store.reconsider()
        XCTAssertTrue(store.isPromptPresented)
        store.accept()
        XCTAssertEqual(store.decision, .accepted)
        XCTAssertFalse(store.isPromptPresented)
    }

    func testAcceptedStoreDoesNotPromptAgainOnLaterRoutes() {
        let store = AMapConsentStore(defaults: defaults)
        store.accept()
        store.requestIfNeeded()
        XCTAssertFalse(store.isPromptPresented)
    }

    func testTheCardAndTheDetailsSheetShareOneDecisionAndOnePrompt() {
        let store = AMapConsentStore(defaults: defaults)
        let card = UUID()
        let details = UUID()

        handleGuidanceMapHostLifecycle(.appeared, consent: store, host: card)
        XCTAssertEqual(store.promptOwner, card, "the card asked, so the card shows the prompt")
        handleGuidanceMapHostLifecycle(.appeared, consent: store, host: details)
        XCTAssertEqual(store.promptOwner, details, "the one prompt moves to the host on top, never a second one")

        store.promptDismissed(by: card)
        XCTAssertEqual(store.promptOwner, details, "only the host showing the prompt can dismiss it")
        store.accept()
        XCTAssertNil(store.promptOwner)

        // The details sheet opens after the rider agreed in the card's prompt.
        handleGuidanceMapHostLifecycle(.appeared, consent: store, host: details)
        XCTAssertFalse(store.isPromptPresented, "agreeing once is seen by every host")
        XCTAssertEqual(store.decision, .accepted)
    }

    func testADismissedPromptLeavesTheDecisionUnknownAndCanAskAgain() {
        let store = AMapConsentStore(defaults: defaults)
        let host = UUID()
        store.requestIfNeeded(owner: host)
        store.promptDismissed(by: host)
        XCTAssertFalse(store.isPromptPresented)
        XCTAssertEqual(store.decision, .unknown)
        store.requestIfNeeded(owner: host)
        XCTAssertEqual(store.promptOwner, host)
    }

    func testAPromptWhoseHostWentAwayUnansweredIsOfferedToTheNextHost() {
        let store = AMapConsentStore(defaults: defaults)
        let card = UUID()
        let details = UUID()
        handleGuidanceMapHostLifecycle(.appeared, consent: store, host: card)
        XCTAssertEqual(store.promptOwner, card)

        // Navigation ended with the prompt up: SwiftUI removed the card.
        handleGuidanceMapHostLifecycle(.disappeared, consent: store, host: card)
        XCTAssertNil(store.promptOwner, "no host is left to show it")
        handleGuidanceMapHostLifecycle(.appeared, consent: store, host: details)
        XCTAssertEqual(store.promptOwner, details, "the next host gets the prompt instead of \"waiting\" forever")
        XCTAssertEqual(store.decision, .unknown)

        // A host that goes away without owning the prompt leaves it alone.
        handleGuidanceMapHostLifecycle(.disappeared, consent: store, host: card)
        XCTAssertEqual(store.promptOwner, details)
    }

    /// The details sheet opens over the route card and takes the prompt; when
    /// it closes, the prompt goes back to the card the rider sees again.
    func testThePromptFollowsTheHostTheRiderIsLookingAt() {
        let store = AMapConsentStore(defaults: defaults)
        let card = UUID()
        let details = UUID()
        handleGuidanceMapHostLifecycle(.appeared, consent: store, host: card)
        handleGuidanceMapHostLifecycle(.appeared, consent: store, host: details)
        XCTAssertEqual(store.promptOwner, details)

        handleGuidanceMapHostLifecycle(.disappeared, consent: store, host: details)
        XCTAssertEqual(store.promptOwner, card, "back to the card, not \"waiting\" with no way to answer")

        store.decline()
        handleGuidanceMapHostLifecycle(.appeared, consent: store, host: details)
        handleGuidanceMapHostLifecycle(.disappeared, consent: store, host: details)
        XCTAssertNil(store.promptOwner, "a decision made is not asked again")
    }
}

/// Map hosts as SwiftUI shows them, on the one shared store.
@MainActor
final class GuidanceMapHostConsentRenderingTests: XCTestCase {
    private var savedDecision: String?
    private var window: UIWindow!

    override func setUp() {
        super.setUp()
        savedDecision = UserDefaults.standard.string(forKey: AMapConsentStore.defaultsKey)
        UserDefaults.standard.removeObject(forKey: AMapConsentStore.defaultsKey)
        AMapConsentStore.shared.reload()
        PresentationGate.shared.setIncidentShowing(false)
        window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 844))
    }

    override func tearDown() {
        window.isHidden = true
        window = nil
        if let savedDecision {
            UserDefaults.standard.set(savedDecision, forKey: AMapConsentStore.defaultsKey)
        } else {
            UserDefaults.standard.removeObject(forKey: AMapConsentStore.defaultsKey)
        }
        AMapConsentStore.shared.reload()
        super.tearDown()
    }

    private let guidance = GuidanceState(
        destinationName: "人民广场",
        polyline: [.init(latitude: 31.23, longitude: 121.47), .init(latitude: 31.24, longitude: 121.48)],
        currentLocation: nil, maneuverInstruction: "直行", distanceToManeuverMeters: 100,
        remainingDistanceMeters: 500, remainingSeconds: 60, offRoute: false
    )

    private func show<V: View>(_ view: V) {
        let controller = UIHostingController(rootView: view)
        window.rootViewController = controller
        window.makeKeyAndVisible()
        controller.view.frame = window.bounds
        controller.view.layoutIfNeeded()
    }

    private func spin(until condition: () -> Bool) {
        let deadline = Date().addingTimeInterval(3)
        while !condition(), Date() < deadline {
            RunLoop.main.run(until: Date().addingTimeInterval(0.02))
        }
    }

    func testEveryMapHostAsksTheOneSharedStoreAndTheNewestShowsThePrompt() {
        let store = AMapConsentStore.shared
        // The card's host on its own.
        show(GuidanceMapHost(guidance: guidance).frame(height: 200))
        spin { store.promptOwner != nil }
        let first = store.promptOwner
        XCTAssertNotNil(first, "the host asked the shared store")

        // A second host (the details sheet's) comes on top: it takes the prompt.
        show(VStack {
            GuidanceMapHost(guidance: guidance).frame(height: 200)
            GuidanceMapHost(guidance: guidance, interactive: true).frame(height: 200)
        })
        spin { store.promptOwner != nil && store.promptOwner != first }
        XCTAssertNotNil(store.promptOwner)
        XCTAssertNotEqual(store.promptOwner, first, "the newest host shows it")

        // Answering in it is seen by every host: nothing asks again.
        store.accept()
        show(GuidanceMapHost(guidance: guidance).frame(height: 200))
        RunLoop.main.run(until: Date().addingTimeInterval(0.3))
        XCTAssertNil(store.promptOwner)
    }
}
