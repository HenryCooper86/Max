import UIKit
import XCTest
@testable import MaxHelmet

final class FrameExtractionTests: XCTestCase {
    private func syntheticJpeg(side: CGFloat) -> Data {
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: side, height: side))
        let image = renderer.image { context in
            UIColor.systemRed.setFill()
            context.fill(CGRect(x: 0, y: 0, width: side, height: side))
        }
        return image.jpegData(compressionQuality: 0.9)!
    }

    /// A 2 s, 320x240 H.264 clip checked in beside the tests. The test used to
    /// encode one at run time, and on CI simulators the encoder's first start
    /// sometimes took longer than the test would wait.
    private func fixtureMov() throws -> URL {
        try XCTUnwrap(
            Bundle(for: FrameExtractionTests.self).url(forResource: "two-second-clip", withExtension: "mov"),
            "two-second-clip.mov is missing from the test bundle"
        )
    }

    func testPhotoBase64UnderCap() {
        let base64 = FrameExtraction.photoBase64(from: syntheticJpeg(side: 3000))
        XCTAssertNotNil(base64)
        XCTAssertLessThanOrEqual(base64!.count, FrameExtraction.maxBase64Chars)
        XCTAssertNotNil(Data(base64Encoded: base64!))
    }

    func testPhotoBase64FailsHonestlyOnGarbage() {
        XCTAssertNil(FrameExtraction.photoBase64(from: Data([0x00, 0x01])))
    }

    func testVideoFramesCountAndCap() async throws {
        let frames = await FrameExtraction.videoFramesBase64(from: try fixtureMov())
        XCTAssertEqual(frames?.count, FrameExtraction.videoFrameCount)
        for frame in frames ?? [] {
            XCTAssertLessThanOrEqual(frame.count, FrameExtraction.maxBase64Chars)
            XCTAssertNotNil(Data(base64Encoded: frame))
        }
    }

    func testVideoFramesFailHonestlyOnMissingFile() async {
        let frames = await FrameExtraction.videoFramesBase64(from: URL(fileURLWithPath: "/nonexistent.mov"))
        XCTAssertNil(frames)
    }
}

final class ImageDownscaleTests: XCTestCase {
    private func image(width: Int, height: Int, scale: CGFloat = 1) -> UIImage {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        let cg = UIGraphicsImageRenderer(size: CGSize(width: width, height: height), format: format).image { context in
            UIColor.systemBlue.setFill()
            context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        }.cgImage!
        return UIImage(cgImage: cg, scale: scale, orientation: .up)
    }

    func testTheResultIsAtMostTheTargetInPixelsWhateverTheScreenScale() throws {
        // The simulator's screen is 2x or 3x; the result must not follow it.
        let scaled = try XCTUnwrap(image(width: 3000, height: 2000).downscaled(to: 640))
        let cg = try XCTUnwrap(scaled.cgImage)
        XCTAssertEqual(cg.width, 640)
        XCTAssertEqual(cg.height, 427)
        XCTAssertEqual(scaled.scale, 1)
        XCTAssertFalse([.first, .last, .premultipliedFirst, .premultipliedLast].contains(cg.alphaInfo),
                       "a photo is drawn opaque")
    }

    func testAnImageWithAScaleIsMeasuredInPixels() throws {
        // 400 x 300 points at 3x is 1200 x 900 pixels: over a 640 cap.
        let scaled = try XCTUnwrap(image(width: 1200, height: 900, scale: 3).downscaled(to: 640))
        let cg = try XCTUnwrap(scaled.cgImage)
        XCTAssertLessThanOrEqual(max(cg.width, cg.height), 640)
        let small = image(width: 300, height: 200)
        XCTAssertTrue(small.downscaled(to: 640) === small, "an image already small enough is kept")
    }

    func testPhotoFramesAreSixHundredFortyPixels() throws {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let jpeg = UIGraphicsImageRenderer(size: CGSize(width: 2000, height: 1000), format: format).image { context in
            UIColor.systemRed.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 2000, height: 1000))
        }.jpegData(compressionQuality: 0.9)!
        let base64 = try XCTUnwrap(FrameExtraction.photoBase64(from: jpeg))
        let decoded = try XCTUnwrap(UIImage(data: try XCTUnwrap(Data(base64Encoded: base64)))?.cgImage)
        XCTAssertEqual(max(decoded.width, decoded.height), Int(FrameExtraction.maxDimension))
    }
}
