import Foundation

/// SwiftUI builds a view's accessibility elements only while something is
/// listening for them: VoiceOver, the Accessibility Inspector or UI-test
/// automation. A unit test that finds what a rider sees by walking
/// `accessibilityElements` turns that listening on first, the way UI-test
/// tools such as KIF do, so it finds the same tree on any simulator.
enum AccessibilityTree {
    private static let enabled: Void = {
        guard let library = dlopen("/usr/lib/libAccessibility.dylib", RTLD_NOW),
              let symbol = dlsym(library, "_AXSSetAutomationEnabled") else { return }
        typealias SetEnabled = @convention(c) (Int32) -> Void
        unsafeBitCast(symbol, to: SetEnabled.self)(1)
    }()

    /// Turns the simulator's accessibility automation on, once per test run.
    static func enable() { _ = enabled }
}
