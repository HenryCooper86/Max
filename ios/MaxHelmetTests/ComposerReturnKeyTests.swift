import SwiftUI
import UIKit
import XCTest
@testable import MaxHelmet

// The Chat composer's Return key: the software keyboard's Return sends, a newline asked for or pasted stays.

final class ComposerReturnKeyTests: XCTestCase {
    func testReturnAtTheEndSendsTheWordsWithoutIt() {
        XCTAssertEqual(composerEdit(old: "hello", new: "hello\n", newlineAsked: false), ComposerEdit(send: true, text: "hello"))
    }

    func testReturnInsideTheTextSendsToo() {
        XCTAssertEqual(composerEdit(old: "helloworld", new: "hello\nworld", newlineAsked: false), ComposerEdit(send: true, text: "helloworld"))
    }

    func testReturnOnAnEmptyFieldAsksToSendNothing() {
        // The composer's own send refuses empty words; the newline is not kept either.
        XCTAssertEqual(composerEdit(old: "", new: "\n", newlineAsked: false), ComposerEdit(send: true, text: ""))
    }

    func testShiftReturnOnAHardwareKeyboardKeepsTheNewline() {
        XCTAssertEqual(composerEdit(old: "line one", new: "line one\n", newlineAsked: true), ComposerEdit(send: false, text: "line one\n"))
    }

    func testPastedTextWithNewlinesNeverSends() {
        XCTAssertEqual(composerEdit(old: "", new: "a\nb", newlineAsked: false), ComposerEdit(send: false, text: "a\nb"))
        XCTAssertEqual(composerEdit(old: "see ", new: "see one line\n", newlineAsked: false), ComposerEdit(send: false, text: "see one line\n"))
        XCTAssertEqual(composerEdit(old: "x", new: "x\n\n", newlineAsked: false), ComposerEdit(send: false, text: "x\n\n"))
    }

    func testOrdinaryTypingAndDeletingNeverSend() {
        XCTAssertEqual(composerEdit(old: "hell", new: "hello", newlineAsked: false), ComposerEdit(send: false, text: "hello"))
        XCTAssertEqual(composerEdit(old: "hello\n", new: "hello", newlineAsked: false), ComposerEdit(send: false, text: "hello"))
        XCTAssertEqual(composerEdit(old: "a\nb", new: "a\nbc", newlineAsked: false), ComposerEdit(send: false, text: "a\nbc"))
    }

    func testConfirmingAChineseCandidateNeverSends() {
        // Pinyin being composed, then Return (or a tap) confirms it: the candidate replaces the letters, no "\n".
        XCTAssertEqual(composerEdit(old: "今天 ni hao", new: "今天你好", newlineAsked: false), ComposerEdit(send: false, text: "今天你好"))
        // Return confirming the raw letters types them, not a newline.
        XCTAssertEqual(composerEdit(old: "今天", new: "今天nihao", newlineAsked: false), ComposerEdit(send: false, text: "今天nihao"))
        // The next Return, with nothing being composed, sends.
        XCTAssertEqual(composerEdit(old: "今天你好", new: "今天你好\n", newlineAsked: false), ComposerEdit(send: true, text: "今天你好"))
    }

    /// What the software keyboard's Return does to a SwiftUI `TextField(axis: .vertical)`: the keyboard hands the
    /// field's text view "\n" through `insertText`, as it does for any key.
    @MainActor
    func testAVerticalFieldTakesReturnAsANewlineAndDoesNotSubmit() throws {
        final class Model: ObservableObject { @Published var text = "hello"; var submits = 0 }
        struct Field: View {
            @ObservedObject var model: Model
            var body: some View {
                TextField("", text: $model.text, axis: .vertical)
                    .lineLimit(1...5)
                    .submitLabel(.send)
                    .onSubmit { model.submits += 1 }
            }
        }
        let model = Model()
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 320, height: 200))
        let host = UIHostingController(rootView: Field(model: model))
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        host.view.layoutIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        func textInput(in view: UIView) -> (UIView & UITextInput)? {
            if let input = view as? (UIView & UITextInput) { return input }
            for sub in view.subviews { if let found = textInput(in: sub) { return found } }
            return nil
        }
        let input = try XCTUnwrap(textInput(in: host.view), "the field's text view")
        input.becomeFirstResponder()
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        if let end = input.position(from: input.endOfDocument, offset: 0) { input.selectedTextRange = input.textRange(from: end, to: end) }
        input.insertText("\n")
        RunLoop.main.run(until: Date().addingTimeInterval(0.3))
        print("vertical TextField after Return: view=\(type(of: input)) text=\(String(reflecting: model.text)) submits=\(model.submits)")
        XCTAssertEqual(model.submits, 0, "onSubmit is not called")
        XCTAssertEqual(model.text, "hello\n", "the newline is typed into the text")
    }
}
