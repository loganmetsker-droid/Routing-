import Foundation

enum DriverWorkspace {
    // The install must work without an Xcode launch environment. Never fall back
    // from an invalid or unreachable staging destination to a live fleet.
    static func entryURL(bundled: String?, environment: [String: String]) -> URL? {
        #if DEBUG
        let value = environment["TROVAN_DRIVER_URL"] ?? bundled
        guard value == "https://customer-stage.trytrovan.com/driver" else { return nil }
        #else
        let value = bundled
        guard value == "https://app.trytrovan.com/driver" ||
              value == "https://customer-stage.trytrovan.com/driver" else { return nil }
        #endif
        return value.flatMap { URL(string: $0) }
    }

    // Only redirect other workspace pages. An identity provider may navigate
    // back with an authorization code and state; leave that request intact.
    static func needsDriverHome(_ url: URL, entry: URL) -> Bool {
        guard url.host?.lowercased() == entry.host?.lowercased() else { return false }
        guard url.scheme == "https", url.port == nil || url.port == 443,
              url.user == nil, url.password == nil else { return true }
        let path = url.path
        return !(path == "/driver" || path.hasPrefix("/driver/") ||
                 path == "/login" || path == "/auth/callback")
    }
}
