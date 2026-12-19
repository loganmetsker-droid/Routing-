import Foundation

// Compile alongside the exact policy used by the app; no network or sign-in.
@main
struct DriverWorkspaceChecks {
    static func main() throws {
        let data = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
        let info = try PropertyListSerialization.propertyList(from: data, format: nil) as! [String: Any]
        let bundled = info["TrovanDriverURL"] as? String
        let live = "https://app.trytrovan.com/driver"
        let stage = "https://customer-stage.trytrovan.com/driver"
        #if DEBUG
        precondition(bundled == stage)
        precondition(DriverWorkspace.entryURL(bundled: stage, environment: ["TROVAN_DRIVER_URL": live]) == nil)
        #elseif STAGING_REHEARSAL
        precondition(bundled == stage)
        precondition(DriverWorkspace.entryURL(bundled: bundled, environment: ["TROVAN_DRIVER_URL": live])?.absoluteString == stage)
        #else
        precondition(bundled == live)
        precondition(DriverWorkspace.entryURL(bundled: live, environment: ["TROVAN_DRIVER_URL": stage])?.absoluteString == live)
        #endif
        let entry = DriverWorkspace.entryURL(bundled: bundled, environment: [:])!
        precondition(entry.absoluteString == bundled)
        for invalid in [nil, "", "http://app.trytrovan.com/driver", live + "?preview=true",
                        "https://app.trytrovan.com.invalid/driver", "https://rogue@app.trytrovan.com/driver",
                        "https://trytrovan.com/driver", "https://app.trytrovan.com:1234/driver"] {
            precondition(DriverWorkspace.entryURL(bundled: invalid, environment: [:]) == nil)
        }
        func redirect(_ path: String) -> Bool {
            DriverWorkspace.needsDriverHome(URL(string: path, relativeTo: entry)!.absoluteURL, entry: entry)
        }
        for path in ["/driver", "/driver/help", "/driver/route-runs/fixture", "/login",
                     "/auth/callback?code=synthetic&state=test", "https://identity.example.invalid/login"] {
            precondition(!redirect(path), path)
        }
        for path in ["/", "/dashboard", "/driver-other", "/login/admin", "/auth/callback/other", "/dispatch"] {
            precondition(redirect(path), path)
        }
        for key in ["NSLocationWhenInUseUsageDescription", "NSCameraUsageDescription"] {
            precondition(!(info[key] as? String ?? "").isEmpty)
        }
        precondition(info["NSLocationAlwaysAndWhenInUseUsageDescription"] == nil)
        precondition(!(info["UIBackgroundModes"] as? [String] ?? []).contains("location"))
        let ats = info["NSAppTransportSecurity"] as! [String: Any]
        precondition(ats["NSAllowsArbitraryLoadsInWebContent"] as? Bool == false)
        precondition(ats["NSAllowsArbitraryLoads"] as? Bool != true)
        print("PASS: packaged destination, authentication navigation and foreground permissions: \(entry.host!)")
    }
}
