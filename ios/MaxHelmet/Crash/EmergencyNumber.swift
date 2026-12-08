import Foundation

/// The emergency number for where the phone is, shown on and dialled by the
/// crash call button. The Android app uses the same table.
enum EmergencyNumber {
    /// What the app dials when it cannot tell where it is: the number it was
    /// built around.
    static let unknownRegionNumber = "120"

    /// The stored crash call target (`MainViewModel.crashCallTarget`) that means
    /// "emergency services". It keeps this value whatever the region; only
    /// what is shown and dialled follows the region.
    static let emergencyServicesTarget = "120"

    /// Mainland China's time zones. A phone set to one is taken to be in China
    /// whatever its locale says.
    static let chinaTimeZones: Set<String> = ["Asia/Shanghai", "Asia/Urumqi", "Asia/Chongqing", "Asia/Harbin", "Asia/Kashgar"]

    /// The numbers the relay asks the phone to dial for a spoken emergency
    /// (server/device-actions.ts): police, ambulance, traffic police in China.
    static let relayEmergencyNumbers: Set<String> = ["110", "120", "122"]

    /// The number for an ISO 3166-1 alpha-2 region; nil means the region is unknown.
    static func number(forRegion region: String?) -> String {
        guard let region = region.flatMap(normalisedRegion) else { return unknownRegionNumber }
        switch region {
        case "CN": return "120"
        case "US", "CA", "MX", "PH": return "911"
        case "GB", "HK", "MO", "MY": return "999"
        case "SG": return "995"
        case "AU": return "000"
        case "NZ": return "111"
        case "JP", "KR", "TW": return "119"
        default: return "112"
        }
    }

    /// Where the phone is, as far as it can tell without asking for location:
    /// a mainland China time zone means CN; otherwise the locale's region,
    /// unless that is CN (a Chinese locale abroad is a preference, not a place)
    /// or missing, which is unknown.
    static func currentRegion(
        timeZoneIdentifier: String = TimeZone.current.identifier,
        localeRegion: String? = Locale.current.region?.identifier
    ) -> String? {
        if chinaTimeZones.contains(timeZoneIdentifier) { return "CN" }
        guard let region = localeRegion.flatMap(normalisedRegion), region != "CN" else { return nil }
        return region
    }

    /// The emergency number for where the phone is now.
    static var current: String { number(forRegion: currentRegion()) }

    /// The number to dial for a `call.dial` the relay sent. Its Chinese
    /// emergency numbers become the local one when the phone is known to be
    /// outside China; any other number is the rider's own (a contact, a number
    /// they dictated) and is never rewritten.
    static func numberToDial(forRelayNumber number: String, region: String?) -> String {
        guard relayEmergencyNumbers.contains(number),
              let region = region.flatMap(normalisedRegion), region != "CN" else { return number }
        return self.number(forRegion: region)
    }

    /// Two ASCII letters, upper-cased; anything else (a UN M.49 area such as
    /// "419", an empty string) is not a region this table knows.
    private static func normalisedRegion(_ region: String) -> String? {
        let upper = region.trimmingCharacters(in: .whitespaces).uppercased()
        guard upper.count == 2, upper.unicodeScalars.allSatisfy({ ("A"..."Z").contains($0) }) else { return nil }
        return upper
    }
}
