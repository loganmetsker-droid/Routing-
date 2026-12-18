import SwiftUI
import WebKit

struct DriverWebShell: View {
    @State private var reloadToken = UUID()
    @State private var loadError: String?
    private let driverURL = DriverWorkspace.entryURL(
        bundled: Bundle.main.object(forInfoDictionaryKey: "TrovanDriverURL") as? String,
        environment: ProcessInfo.processInfo.environment
    )

    var body: some View {
        ZStack {
            if let driverURL {
                DriverWebView(url: driverURL, reloadToken: reloadToken, loadError: $loadError)
            } else {
                DriverShellMessage(message: "This build has no valid Trovan driver workspace. Contact your fleet administrator.")
            }

            if let loadError {
                DriverShellMessage(message: loadError) {
                    self.loadError = nil
                    reloadToken = UUID()
                }
            }
        }
        .background(Color(red: 0.06, green: 0.05, blue: 0.04))
    }
}

private struct DriverShellMessage: View {
    let message: String
    var retry: (() -> Void)?

    var body: some View {
        VStack(spacing: 16) {
            Text("Trovan Driver")
                .font(.title2.weight(.semibold))
            Text(message)
                .font(.callout)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            if let retry {
                Button("Retry", action: retry)
                    .buttonStyle(.borderedProminent)
            }
        }
        .padding(24)
        .frame(maxWidth: 340)
        .background(.regularMaterial)
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .padding()
    }
}

struct DriverWebView: UIViewRepresentable {
    private static let requestTimeout: TimeInterval = 8

    let url: URL
    let reloadToken: UUID
    @Binding var loadError: String?

    func makeCoordinator() -> Coordinator {
        Coordinator(loadError: $loadError, entry: url)
    }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.allowsInlineMediaPlayback = true
        configuration.websiteDataStore = .default()

        let preferences = WKWebpagePreferences()
        preferences.allowsContentJavaScript = true
        configuration.defaultWebpagePreferences = preferences

        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.allowsBackForwardNavigationGestures = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.keyboardDismissMode = .interactive
        context.coordinator.lastReloadToken = reloadToken
        context.coordinator.lastURL = url
        webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: Self.requestTimeout))
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        guard context.coordinator.lastReloadToken != reloadToken || context.coordinator.lastURL != url else {
            return
        }
        context.coordinator.lastReloadToken = reloadToken
        context.coordinator.lastURL = url
        webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: Self.requestTimeout))
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        var lastReloadToken: UUID?
        var lastURL: URL?
        private var loadError: Binding<String?>
        private let entry: URL

        init(loadError: Binding<String?>, entry: URL) {
            self.loadError = loadError
            self.entry = entry
        }

        func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
            loadError.wrappedValue = nil
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            guard (error as? URLError)?.code != .cancelled else { return }

            loadError.wrappedValue = "Trovan Driver could not reach the configured HTTPS workspace. \(error.localizedDescription)"
        }

        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            guard let url = navigationAction.request.url else {
                decisionHandler(.allow)
                return
            }

            if shouldOpenOutsideApp(url) {
                UIApplication.shared.open(url)
                decisionHandler(.cancel)
                return
            }

            if navigationAction.targetFrame?.isMainFrame != false,
               DriverWorkspace.needsDriverHome(url, entry: entry) {
                decisionHandler(.cancel)
                webView.load(URLRequest(url: entry))
                return
            }

            if navigationAction.targetFrame == nil {
                decisionHandler(.cancel)
                webView.load(navigationAction.request)
                return
            }

            decisionHandler(.allow)
        }

        private func shouldOpenOutsideApp(_ url: URL) -> Bool {
            guard let scheme = url.scheme?.lowercased() else {
                return false
            }
            if ["tel", "sms", "mailto", "maps"].contains(scheme) {
                return true
            }
            if scheme == "https", url.host?.contains("maps.apple.com") == true {
                return true
            }
            if ["http", "https"].contains(scheme) {
                let host = url.host?.lowercased() ?? ""
                if host.contains("maps.google.") || host == "google.com" || host == "www.google.com" {
                    return url.path.lowercased().contains("/maps") || url.query?.lowercased().contains("q=") == true
                }
            }
            return false
        }
    }
}
