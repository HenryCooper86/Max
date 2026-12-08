import UIKit

extension UIImage {
    /// Aspect-fit downscale so the longest side is at most `maxDimension`
    /// pixels. The renderer draws at scale 1: at the screen's scale a "640"
    /// image would be 1920 px wide on a 3x phone, too big for the relay's
    /// frame cap and three times the thumbnail size.
    func downscaled(to maxDimension: CGFloat) -> UIImage? {
        let pixels = CGSize(width: size.width * scale, height: size.height * scale)
        let longest = max(pixels.width, pixels.height)
        guard longest > maxDimension else { return self }
        let factor = maxDimension / longest
        let target = CGSize(width: max(1, (pixels.width * factor).rounded()), height: max(1, (pixels.height * factor).rounded()))
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = !hasAlpha
        // Left automatic, drawing an image picks a format with alpha whatever
        // `opaque` says; frames for the relay are standard-range anyway.
        format.preferredRange = .standard
        return UIGraphicsImageRenderer(size: target, format: format).image { _ in
            draw(in: CGRect(origin: .zero, size: target))
        }
    }

    /// Whether the pixels carry transparency; a photo or video frame does not,
    /// and an opaque renderer skips the alpha channel.
    private var hasAlpha: Bool {
        guard let alpha = cgImage?.alphaInfo else { return true }
        switch alpha {
        case .none, .noneSkipFirst, .noneSkipLast: return false
        default: return true
        }
    }
}
