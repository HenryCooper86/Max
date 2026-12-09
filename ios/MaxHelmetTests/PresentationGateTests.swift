import PhotosUI
import SwiftUI
import UIKit
import XCTest
@testable import MaxHelmet

/// From a crash check-in to its resolution nothing covers the crash screen:
/// whatever was presented closes, nothing opens, and nothing comes back.
@MainActor
final class PresentationGateTests: XCTestCase {
    private var window: UIWindow!
    private var controller: UIViewController!

    override func setUp() {
        super.setUp()
        PresentationGate.shared.setIncidentShowing(false)
        window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 844))
    }

    override func tearDown() {
        window.rootViewController?.dismiss(animated: false)
        window.isHidden = true
        window = nil
        PresentationGate.shared.setIncidentShowing(false)
        super.tearDown()
    }

    /// Swift source with comments and string literals blanked out (each
    /// replaced by spaces, so line numbers hold): a "https://" in a string
    /// hides nothing, and a presentation in a comment counts for nothing.
    static func codeOnly(_ source: String) -> String {
        let chars = Array(source)
        var out = [Character]()
        out.reserveCapacity(chars.count)
        var i = 0
        var blockDepth = 0
        // Each string literal open at this point: its closing delimiter, whether
        // it is raw (no escapes), and the parenthesis depth of the `\(...)`
        // being read inside it (nil while reading the literal's text).
        var strings: [(close: [Character], raw: Bool, interpolation: Int?)] = []
        func blank(_ c: Character) -> Character { c == "\n" ? "\n" : " " }
        func at(_ s: [Character]) -> Bool { i + s.count <= chars.count && Array(chars[i..<(i + s.count)]) == s }
        while i < chars.count {
            let c = chars[i]
            if blockDepth > 0 {
                if at(["/", "*"]) { blockDepth += 1; out += [" ", " "]; i += 2 }
                else if at(["*", "/"]) { blockDepth -= 1; out += [" ", " "]; i += 2 }
                else { out.append(blank(c)); i += 1 }
                continue
            }
            if let top = strings.last, top.interpolation == nil {
                if at(top.close) { out += top.close; i += top.close.count; strings.removeLast(); continue }
                if c == "\\" && !top.raw {
                    if i + 1 < chars.count && chars[i + 1] == "(" {
                        out += [" ", "("]; i += 2
                        strings[strings.count - 1].interpolation = 0
                        continue
                    }
                    out += [" ", blank(i + 1 < chars.count ? chars[i + 1] : " ")]; i += 2; continue
                }
                if top.close.filter({ $0 == "\"" }).count == 1 && c == "\n" { strings.removeLast(); out.append("\n"); i += 1; continue }
                out.append(blank(c)); i += 1; continue
            }
            // Code: at the top level, or inside an interpolation.
            if at(["/", "/"]) {
                while i < chars.count && chars[i] != "\n" { out.append(" "); i += 1 }
                continue
            }
            if at(["/", "*"]) { blockDepth = 1; out += [" ", " "]; i += 2; continue }
            var hashes = 0
            while i + hashes < chars.count && chars[i + hashes] == "#" { hashes += 1 }
            if i + hashes < chars.count && chars[i + hashes] == "\"" {
                let start = i + hashes
                let triple = start + 2 < chars.count && chars[start + 1] == "\"" && chars[start + 2] == "\""
                let quotes: [Character] = triple ? ["\"", "\"", "\""] : ["\""]
                let pounds = [Character](repeating: "#", count: hashes)
                out += pounds + quotes; i = start + quotes.count
                strings.append((quotes + pounds, hashes > 0, nil))
                continue
            }
            if let depth = strings.last?.interpolation {
                if c == "(" { strings[strings.count - 1].interpolation = depth + 1 }
                if c == ")" {
                    strings[strings.count - 1].interpolation = depth == 0 ? nil : depth - 1
                }
            }
            out.append(c); i += 1
        }
        return String(out)
    }

    func testTheScanSeesPastCommentsAndStrings() {
        let code = Self.codeOnly("let u = \"https://x\"; view.sheet(isPresented: $a) // .alert(\n/* .popover( */ x")
        XCTAssertTrue(code.contains(".sheet("), "code after a // inside a string is still code")
        XCTAssertFalse(code.contains(".alert("), "a comment is not")
        XCTAssertFalse(code.contains(".popover("))
        XCTAssertFalse(code.contains("https"))

        let interpolated = Self.codeOnly(#"let t = "a \(L("b.sheet(")) c"; x.alert(isPresented: $b)"#)
        XCTAssertFalse(interpolated.contains("b.sheet("), "a literal inside an interpolation is text")
        XCTAssertTrue(interpolated.contains("L("), "the interpolation itself is code")
        XCTAssertTrue(interpolated.contains(".alert("), "and the string ends where it does")
        let raw = Self.codeOnly(##"let r = #"\ .sheet( "# ; y.popover(isPresented: $c)"##)
        XCTAssertFalse(raw.contains(".sheet("))
        XCTAssertTrue(raw.contains(".popover("))
        let multi = Self.codeOnly("let m = \"\"\"\n.sheet(\n\"\"\"\nz.inspector(isPresented: $d)")
        XCTAssertFalse(multi.contains(".sheet("))
        XCTAssertTrue(multi.contains(".inspector("))
    }

    /// The app target's source folders, as the project lists them: every
    /// file-system-synchronised group but the tests'.
    private func appSourceFolders(iosRoot: URL) throws -> [String] {
        let project = try String(contentsOf: iosRoot.appendingPathComponent("MaxHelmet.xcodeproj/project.pbxproj"), encoding: .utf8)
        var folders: [String] = []
        var inSynced = false
        for line in project.components(separatedBy: "\n") {
            if line.contains("isa = PBXFileSystemSynchronizedRootGroup") { inSynced = true; continue }
            if inSynced, let range = line.range(of: "path = ") {
                let path = line[range.upperBound...].trimmingCharacters(in: CharacterSet(charactersIn: " ;\""))
                folders.append(path)
                inSynced = false
            }
        }
        return folders.filter { $0 != "MaxHelmetTests" }
    }

    /// What a source file presents outside the gate, from its lexed code
    /// (comments and string literals blanked), so a presentation split over
    /// lines or qualified by its module is seen and one in a comment is not.
    static func presentationOffenders(in source: String, name: String) throws -> [String] {
        let code = codeOnly(source)
        let ns = code as NSString
        let range = NSRange(location: 0, length: ns.length)
        func line(at location: Int) -> Int {
            ns.substring(to: location).components(separatedBy: "\n").count
        }
        var offenders: [String] = []
        let presenters = [
            "sheet", "fullScreenCover", "alert", "actionSheet", "confirmationDialog", "popover", "inspector",
            "fileImporter", "fileExporter", "photosPicker", "quickLookPreview", "contextMenu",
        ]
        // A modifier, with or without its dot, its parenthesis or brace on the next line.
        let modifier = try NSRegularExpression(pattern: #"(?<![A-Za-z0-9_])\.?("# + presenters.joined(separator: "|") + #")\s*[({]"#)
        // Views that present or leave the app, bare or module-qualified.
        let views = try NSRegularExpression(
            pattern: #"(?<![A-Za-z0-9_.])(?:(?:SwiftUI|PhotosUI|QuickLook)\s*\.\s*)?(PhotosPicker|ShareLink|Menu|Picker|DatePicker|ColorPicker|Link|QLPreviewController)\s*[({]"#
        )
        for regex in [modifier, views] {
            for match in regex.matches(in: code, range: range) {
                let text = ns.substring(with: match.range).replacingOccurrences(of: "\n", with: " ")
                offenders.append("\(name):\(line(at: match.range.location)): \(text)")
            }
        }
        // UIKit: nothing calls present / show / showDetailViewController with
        // a controller itself. What the gate admits is presented by the
        // admission (`admitted.present(from:)`, a labelled first argument), so
        // an ungated presentation cannot be written: a call whose first
        // argument is unlabelled is UIKit's, whatever the argument holds.
        let uikit = try NSRegularExpression(
            pattern: #"(?<![A-Za-z0-9_])(?<!func\s)(present|show)\s*\(\s*(?![A-Za-z_][A-Za-z0-9_]*\s*:(?!:))|(?<![A-Za-z0-9_])showDetailViewController\s*\("#
        )
        for match in uikit.matches(in: code, range: range) {
            offenders.append("\(name):\(line(at: match.range.location)): presents through UIKit, not through PresentationGate.admit")
        }
        return offenders
    }

    /// Every presentation in the app goes through the gate: a new `.sheet`,
    /// `.alert`, picker, menu, link or UIKit presentation written outside it
    /// would sit over a crash, or take the rider out of the app during one.
    func testEveryPresentationInTheAppGoesThroughTheGate() throws {
        let iosRoot = URL(fileURLWithPath: String(#filePath)).deletingLastPathComponent().deletingLastPathComponent()
        let folders = try appSourceFolders(iosRoot: iosRoot)
        XCTAssertEqual(folders, ["MaxHelmet"], "a new app source folder: add it to this scan")

        // Swift outside the known folders would be app code the scan misses.
        let skipped: Set<String> = ["MaxHelmetTests", "Pods", "build", "DerivedData", ".build"]
        var stray: [String] = []
        let all = try XCTUnwrap(FileManager.default.enumerator(at: iosRoot, includingPropertiesForKeys: nil))
        for case let url as URL in all {
            let relative = url.path.replacingOccurrences(of: iosRoot.path + "/", with: "")
            let top = relative.components(separatedBy: "/").first ?? ""
            if skipped.contains(top) || top.hasSuffix(".xcodeproj") || top.hasSuffix(".xcworkspace") {
                all.skipDescendants(); continue
            }
            if url.pathExtension == "swift", !folders.contains(top) { stray.append(relative) }
        }
        XCTAssertEqual(stray, [], "Swift under ios/ outside the scanned folders")

        var offenders: [String] = []
        for folder in folders {
            let files = try XCTUnwrap(FileManager.default.enumerator(at: iosRoot.appendingPathComponent(folder), includingPropertiesForKeys: nil))
            for case let url as URL in files where url.pathExtension == "swift" {
                let name = url.lastPathComponent
                guard name != "PresentationGate.swift" else { continue }
                offenders += try Self.presentationOffenders(in: String(contentsOf: url, encoding: .utf8), name: name)
            }
        }
        XCTAssertEqual(offenders, [], "use gatedSheet / gatedAlert / gatedConfirmationDialog / gatedPhotosPicker / GatedLink, or PresentationGate.admit")
    }

    func testTheScanCatchesEveryFormItLooksFor() throws {
        let caught = [
            "PhotosPicker(selection: $p) { }", "x.quickLookPreview($url)", "sheet(isPresented: $a) { }",
            "Menu { Button(\"a\") {} }", "ShareLink(item: url)", "v.contextMenu { Button(\"a\") {} }",
            "Picker(\"a\", selection: $s) { }", "DatePicker(\"a\", selection: $d)", "ColorPicker(\"a\", selection: $c)",
            "v.actionSheet(isPresented: $a) { ActionSheet(title: Text(\"a\")) }", "SwiftUI.Menu { }",
            "PhotosUI.PhotosPicker(selection: $p) { }", "v.sheet\n    (isPresented: $a) { }",
            "Link(\"a\", destination: url)",
            "func f() { vc.present(other, animated: true) }",
            "func f() { show(vc, sender: nil) }", "func f() { showDetailViewController(vc, sender: nil) }",
            // A first argument with parentheses of its own.
            "func f() { root.present(UIActivityViewController(activityItems: [x], applicationActivities: nil), animated: true) }",
            // Admitting one controller does not let another be presented.
            "func f(gate: PresentationGate) { _ = gate.admit(a); root.present(b, animated: true) }",
            // Presenting, even with the gate admitting it, other than through the admission.
            "func f(gate: PresentationGate) { guard gate.admit(vc) != nil else { return }; root.present(vc, animated: true) }",
            // Outside a function: a computed property, an initialiser.
            "func a(gate: PresentationGate) { guard gate.admit(v) != nil else { return } }\nvar b: Int { root.present(x, animated: true); return 0 }",
            "init() { root.present(x, animated: false) }",
        ]
        for sample in caught {
            XCTAssertFalse(try Self.presentationOffenders(in: sample, name: "s").isEmpty, sample)
        }
        let clean = [
            "// v.sheet(isPresented: $a)", "let u = \"https://x\" // Menu {", "VisualizerPicker(selected: x) { }",
            "struct GatedLinkView {}",
            "func f(gate: PresentationGate) { guard let admitted = gate.admit(vc) else { return }; admitted.present(from: root) }",
            "func present(number: String?, body: String) async -> Bool", "view.show(still: true)",
        ]
        for sample in clean {
            XCTAssertEqual(try Self.presentationOffenders(in: sample, name: "s"), [], sample)
        }
        // A second, ungated presentation in a file that gates another is caught.
        let mixed = """
        func gated(gate: PresentationGate) { guard let admitted = gate.admit(vc) else { return }; admitted.present(from: root) }
        // gate.admit( in a comment does not count
        func ungated() { root.present(other, animated: true) }
        """
        XCTAssertEqual(try Self.presentationOffenders(in: mixed, name: "s").count, 1)
    }

    /// Nothing of the app's that leaves it is tappable during an incident: the
    /// link to QQ Music under the check-in banner, the map provider's policy.
    func testALinkOutOfTheAppIsGoneDuringAnIncident() throws {
        let gate = PresentationGate()
        gate.dismissKeyboard = {}
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        show(GatedLink(title: "QQ", destination: URL(string: "https://y.qq.com/")!, gate: gate))
        func linkShown() -> Bool { element(labelled: "QQ", in: controller.view) != nil }
        spin("the link is there with the gate open") { linkShown() }
        gate.setIncidentShowing(true)
        spin("and gone during an incident") { !linkShown() }
        gate.setIncidentShowing(false)
        spin("and back after it") { linkShown() }
    }

    private func element(labelled label: String, in root: NSObject) -> NSObject? {
        AccessibilityTree.enable()
        if root.accessibilityLabel == label { return root }
        if let elements = root.accessibilityElements as? [NSObject] {
            for element in elements { if let found = self.element(labelled: label, in: element) { return found } }
        }
        let count = root.accessibilityElementCount()
        if count != NSNotFound, count > 0 {
            for index in 0..<count {
                if let child = root.accessibilityElement(at: index) as? NSObject,
                   let found = element(labelled: label, in: child) { return found }
            }
        }
        if let view = root as? UIView {
            for subview in view.subviews { if let found = element(labelled: label, in: subview) { return found } }
        }
        return nil
    }

    func testAnIncidentClosesTheKeyboardOnce() {
        let gate = PresentationGate()
        var dismissals = 0
        gate.dismissKeyboard = { dismissals += 1 }
        gate.setIncidentShowing(true)
        gate.setIncidentShowing(true)
        XCTAssertEqual(dismissals, 1)
        gate.setIncidentShowing(false)
        XCTAssertEqual(dismissals, 1, "nothing on the way out")
    }

    func testAFieldAskedToFocusDuringAnIncidentStaysUnfocused() throws {
        let gate = PresentationGate()
        gate.dismissKeyboard = {}   // only the focus rule is under test here
        let request = FocusRequest()
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        show(FocusedField(request: request, gate: gate))
        func field() -> UITextField? {
            func find(_ view: UIView) -> UITextField? {
                if let field = view as? UITextField { return field }
                for subview in view.subviews { if let found = find(subview) { return found } }
                return nil
            }
            return find(controller.view)
        }
        spin("the field is there") { field() != nil }
        request.focus = true
        spin("focus works with the gate open") { field()?.isFirstResponder == true }

        gate.setIncidentShowing(true)
        spin("closing the gate takes the focus away") { field()?.isFirstResponder == false }
        request.focus = false
        request.focus = true
        let deadline = Date().addingTimeInterval(0.5)
        while Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.05)) }
        XCTAssertEqual(field()?.isFirstResponder, false, "asked again during the incident: refused")
    }

    func testThePhotoPickerClosesForAnIncidentAndDoesNotOpenDuringIt() throws {
        let gate = PresentationGate()
        gate.dismissKeyboard = {}
        let picking = PickerRequest()
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        show(PickerHost(request: picking, gate: gate))
        picking.shown = true
        spin("the picker opens with the gate open") { controller.presentedViewController != nil }

        gate.setIncidentShowing(true)
        spin("and closes when an incident starts") { controller.presentedViewController == nil }
        XCTAssertFalse(picking.shown)
        picking.shown = true
        let deadline = Date().addingTimeInterval(0.8)
        while Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.05)) }
        XCTAssertNil(controller.presentedViewController, "asked for during the incident: nothing opens")
    }

    private func show(_ screen: some View) {
        let host = UIHostingController(rootView: screen)
        window.rootViewController = host
        window.makeKeyAndVisible()
        host.view.frame = window.bounds
        controller = host
    }

    private func spin(_ message: String, until condition: () -> Bool) {
        let deadline = Date().addingTimeInterval(5)
        while !condition(), Date() < deadline {
            controller.view.layoutIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        }
        XCTAssertTrue(condition(), message)
    }

    private func settle() {
        RunLoop.main.run(until: Date().addingTimeInterval(0.6))
    }

    private var presented: UIViewController? { controller.presentedViewController }

    private func bannerIsVisible() -> Bool {
        guard let banner = accessibilityElement(labelPrefix: L("crash.banner.a11y", ("n", "")).prefix(8), in: controller.view) else {
            return false
        }
        let frame = banner.accessibilityFrame
        return !frame.isEmpty && window.bounds.contains(CGPoint(x: frame.midX, y: frame.midY))
    }

    func testACheckInClosesSettingsAndNothingOpensUntilItIsOverOrAfter() {
        let session = AgentSession()
        let model = MainViewModel()
        show(AgentScreen(viewModel: model, session: session))
        model.showPreferences = true
        spin("the settings sheet is up") { presented != nil }

        let crash = session.crashController
        crash.arm()
        defer { crash.disarm() }
        crash.handleSimulate()
        spin("the check-in closes it") { presented == nil }
        XCTAssertFalse(model.showPreferences)
        spin("the banner shows") { bannerIsVisible() }

        // Asked for during the incident: the gallery and the settings stay shut.
        model.showGallery = true
        model.showPreferences = true
        settle()
        XCTAssertNil(presented)
        XCTAssertFalse(model.showGallery)
        XCTAssertFalse(model.showPreferences)

        // Over: nothing comes back by itself.
        crash.riderTapCancelled()
        XCTAssertEqual(session.state.crashPhase, .hidden)
        settle()
        XCTAssertNil(presented, "nothing is restored")

        // What the rider opens now opens.
        model.showGallery = true
        spin("the gallery opens again once it is over") { presented != nil }
    }

    func testACheckInClosesTheRouteDetailsAndTheGallery() {
        let session = AgentSession()
        let model = MainViewModel()
        show(AgentScreen(viewModel: model, session: session))
        session.installAMapDeviceValidationGuidance(guidance)
        spin("a route opens its details sheet") { presented != nil }

        let crash = session.crashController
        crash.arm()
        defer { crash.disarm() }
        crash.handleSimulate()
        spin("the check-in closes it") { presented == nil }
        spin("the banner shows") { bannerIsVisible() }

        // A new route during the incident: its details sheet does not open.
        session.installAMapDeviceValidationGuidance(GuidanceState(
            destinationName: "外滩", polyline: guidance.polyline, currentLocation: nil, maneuverInstruction: "左转",
            distanceToManeuverMeters: 50, remainingDistanceMeters: 900, remainingSeconds: 120, offRoute: false
        ))
        settle()
        XCTAssertNil(presented)
        crash.riderTapCancelled()
        settle()
        XCTAssertNil(presented, "the details sheet is not brought back")

        model.showGallery = true
        spin("the gallery is up") { presented != nil }
        crash.arm()
        crash.handleSimulate()
        spin("a second check-in closes the gallery") { presented == nil }
        XCTAssertFalse(model.showGallery)
    }

    func testAUIKitSheetIsClosedByAnIncidentAndRefusedDuringOne() async {
        let host = UIViewController()
        window.rootViewController = host
        window.makeKeyAndVisible()
        controller = host
        let gate = PresentationGate()
        let sheet = UIViewController()
        let shown = await SystemMessagePresenter.presentSheet(sheet, from: host, gate: gate)
        XCTAssertTrue(shown)
        XCTAssertNotNil(host.presentedViewController)

        gate.setIncidentShowing(true)
        let deadline = Date().addingTimeInterval(3)
        while host.presentedViewController != nil, Date() < deadline {
            try? await Task.sleep(nanoseconds: 20_000_000)
        }
        XCTAssertNil(host.presentedViewController, "the incident closed it")

        let refused = await SystemMessagePresenter.presentSheet(UIViewController(), from: host, timeout: 0.1, gate: gate)
        XCTAssertFalse(refused)
        XCTAssertNil(host.presentedViewController)
    }

    private let guidance = GuidanceState(
        destinationName: "人民广场",
        polyline: [.init(latitude: 31.23, longitude: 121.47), .init(latitude: 31.24, longitude: 121.48)],
        currentLocation: nil, maneuverInstruction: "直行", distanceToManeuverMeters: 100,
        remainingDistanceMeters: 500, remainingSeconds: 60, offRoute: false
    )

    private func accessibilityElement(labelPrefix: Substring, in root: NSObject) -> NSObject? {
        AccessibilityTree.enable()
        if let label = root.accessibilityLabel, label.hasPrefix(labelPrefix) { return root }
        if let elements = root.accessibilityElements as? [NSObject] {
            for element in elements {
                if let found = accessibilityElement(labelPrefix: labelPrefix, in: element) { return found }
            }
        }
        let count = root.accessibilityElementCount()
        if count != NSNotFound, count > 0 {
            for index in 0..<count {
                if let element = root.accessibilityElement(at: index) as? NSObject,
                   let found = accessibilityElement(labelPrefix: labelPrefix, in: element) { return found }
            }
        }
        if let view = root as? UIView {
            for subview in view.subviews {
                if let found = accessibilityElement(labelPrefix: labelPrefix, in: subview) { return found }
            }
        }
        return nil
    }
}

private final class FocusRequest: ObservableObject {
    @Published var focus = false
}

private struct FocusedField: View {
    @ObservedObject var request: FocusRequest
    let gate: PresentationGate
    @State private var text = ""
    @FocusState private var focused: Bool

    var body: some View {
        TextField("field", text: $text)
            .focused($focused)
            .gatedFocus($focused, gate: gate)
            .onChange(of: request.focus) { _, wanted in focused = wanted }
    }
}

private final class PickerRequest: ObservableObject {
    @Published var shown = false
}

private struct PickerHost: View {
    @ObservedObject var request: PickerRequest
    let gate: PresentationGate
    @State private var picked: PhotosPickerItem?

    var body: some View {
        Color.clear
            .gatedPhotosPicker(isPresented: $request.shown, selection: $picked, matching: .images, gate: gate)
    }
}

extension PresentationGateTests {
    /// The "contact may not know" notice is closed only by its labelled close
    /// button: nothing else in it (a tap on its text, a swipe) dismisses it.
    func testTheCrashCancelNoticeIsDismissedOnlyByItsButton() throws {
        let iosRoot = URL(fileURLWithPath: String(#filePath)).deletingLastPathComponent().deletingLastPathComponent()
        let source = try String(contentsOf: iosRoot.appendingPathComponent("MaxHelmet/UI/AgentScreen.swift"), encoding: .utf8)
        let start = try XCTUnwrap(source.range(of: "struct CrashCancelNotice: View {"))
        let rest = source[start.upperBound...]
        let end = try XCTUnwrap(rest.range(of: "\n}\n"))
        let body = String(rest[..<end.lowerBound])
        XCTAssertEqual(body.components(separatedBy: "onDismiss").count - 1, 2, "declared once, used once")
        XCTAssertTrue(body.contains("Button(action: onDismiss)"))
        XCTAssertTrue(body.contains(".accessibilityLabel(L(\"crash.cancel.notice.dismiss\"))"))
        XCTAssertTrue(body.contains("Text(L(\"crash.cancel.notice.dismiss\"))"), "the close control shows its text label")
        for gesture in ["onTapGesture", ".gesture(", "simultaneousGesture", "highPriorityGesture", "swipeActions", "onLongPressGesture"] {
            XCTAssertFalse(body.contains(gesture), gesture)
        }
    }
}

