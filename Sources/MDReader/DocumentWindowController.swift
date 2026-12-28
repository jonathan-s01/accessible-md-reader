import AppKit
import WebKit
import UniformTypeIdentifiers

/// One window per document: a WKWebView running web/index.html.
/// All document behaviour lives in web/app.js; this class bridges menus,
/// saving, preferences, VoiceOver announcements and link opening.
final class DocumentWindowController: NSWindowController, NSWindowDelegate, WKScriptMessageHandler, WKNavigationDelegate, NSMenuItemValidation {
    let webView: WKWebView
    private var editing = false
    private var symbols = false
    private var defaultView = "normal"

    private var mdDocument: MarkdownDocument? { document as? MarkdownDocument }

    init() {
        let config = WKWebViewConfiguration()
        let content = WKUserContentController()
        config.userContentController = content
        webView = WKWebView(frame: NSRect(x: 0, y: 0, width: 960, height: 760), configuration: config)
        if #available(macOS 13.3, *) { webView.isInspectable = true }

        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 960, height: 760),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered, defer: false)
        window.tabbingMode = .disallowed
        window.minSize = NSSize(width: 420, height: 300)
        window.contentView = webView
        window.center()
        super.init(window: window)

        window.delegate = self
        shouldCascadeWindows = true
        content.add(WeakScriptHandler(self), name: "app")
        webView.navigationDelegate = self
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    // MARK: Loading

    func loadPage() {
        guard let dir = Self.webDirectory() else {
            webView.loadHTMLString("<p>Could not find the web folder inside the app.</p>", baseURL: nil)
            return
        }
        // Read access to "/" so relative images next to the .md file can load.
        webView.loadFileURL(dir.appendingPathComponent("index.html"), allowingReadAccessTo: URL(fileURLWithPath: "/"))
    }

    /// Inside the .app: Contents/Resources/web. During `swift run`: ../../web from this file.
    static func webDirectory() -> URL? {
        if let url = Bundle.main.resourceURL?.appendingPathComponent("web"),
           FileManager.default.fileExists(atPath: url.appendingPathComponent("index.html").path) {
            return url
        }
        let dev = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("web")
        return FileManager.default.fileExists(atPath: dev.appendingPathComponent("index.html").path) ? dev : nil
    }

    func sendInit() {
        guard let doc = mdDocument else { return }
        let d = UserDefaults.standard
        let payload: [String: Any] = [
            "text": doc.text,
            "filename": doc.fileURL?.lastPathComponent ?? doc.displayName ?? "",
            "baseURL": doc.fileURL?.deletingLastPathComponent().absoluteString ?? "",
            "symbols": d.bool(forKey: "symbols"),
            "defaultView": d.string(forKey: "defaultView") ?? "normal",
            "tableViews": d.dictionary(forKey: tableViewsKey) ?? [:]
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8) else { return }
        webView.evaluateJavaScript("App.init(\(json));", completionHandler: nil)
        window?.makeFirstResponder(webView)
    }

    private var tableViewsKey: String {
        "tableViews:" + (mdDocument?.fileURL?.path ?? "untitled")
    }

    // MARK: Messages from app.js

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let type = body["type"] as? String else { return }
        let d = UserDefaults.standard
        switch type {
        case "ready":
            sendInit()
        case "changed":
            if let t = body["text"] as? String { mdDocument?.textDidChange(t) }
        case "save":
            if let t = body["text"] as? String { mdDocument?.textDidChange(t) }
            mdDocument?.save(nil)
        case "announce":
            if let t = body["text"] as? String { announce(t, queued: body["queued"] as? Bool ?? false) }
        case "state":
            editing = body["editing"] as? Bool ?? false
            symbols = body["symbols"] as? Bool ?? false
            defaultView = body["defaultView"] as? String ?? "normal"
        case "prefs":
            if let v = body["defaultView"] as? String { d.set(v, forKey: "defaultView") }
            if let s = body["symbols"] as? Bool { d.set(s, forKey: "symbols") }
        case "tableViews":
            if let map = body["map"] as? [String: Any] { d.set(map, forKey: tableViewsKey) }
        case "openLink":
            if let s = body["url"] as? String, let url = URL(string: s) { open(url) }
        default:
            break
        }
    }

    private func open(_ url: URL) {
        guard url.isFileURL else {
            NSWorkspace.shared.open(url)
            return
        }
        let file = URL(fileURLWithPath: url.path) // drops any #section
        guard FileManager.default.fileExists(atPath: file.path) else {
            announce("File not found: \(file.lastPathComponent)")
            return
        }
        if ["md", "markdown", "mdown", "mkd"].contains(file.pathExtension.lowercased()) {
            NSDocumentController.shared.openDocument(withContentsOf: file, display: true) { _, _, error in
                if let error { NSDocumentController.shared.presentError(error) }
            }
        } else if Self.isSafeToOpen(file) {
            NSWorkspace.shared.open(file)
        } else {
            NSWorkspace.shared.activateFileViewerSelecting([file])
        }
    }

    /// A link in a document must not start an app or script: only folders and content (text, images, PDF, office files) open.
    static func isSafeToOpen(_ file: URL) -> Bool {
        let target = file.resolvingSymlinksInPath()
        guard let v = try? target.resourceValues(forKeys: [.contentTypeKey, .isDirectoryKey, .isPackageKey]) else { return false }
        if v.isDirectory == true && v.isPackage != true { return true }
        guard let type = v.contentType else { return false }
        return type.conforms(to: .content) && !type.conforms(to: .script) && !type.conforms(to: .executable)
    }

    /// Stores a grid cell that is being typed in. Its "changed" message arrives before `done` runs.
    func commitOpenCell(then done: @escaping () -> Void) {
        webView.evaluateJavaScript("App.commitOpenCell();") { _, _ in done() }
    }

    /// Queued announcements wait for the screen reader to finish what it is saying (heading levels after a line).
    private func announce(_ text: String, queued: Bool = false) {
        NSAccessibility.post(
            element: window ?? webView,
            notification: .announcementRequested,
            userInfo: [
                .announcement: text,
                .priority: (queued ? NSAccessibilityPriorityLevel.medium : .high).rawValue
            ])
    }

    // MARK: Menu commands (only reached when the web view did not handle the key)

    private func command(_ name: String) {
        webView.evaluateJavaScript("App.command('\(name)');", completionHandler: nil)
    }

    @objc func toggleEditing(_ sender: Any?) { command("toggleEdit") }
    @objc func toggleSymbols(_ sender: Any?) { command("toggleSymbols") }
    @objc func tableNormal(_ sender: Any?) { command("table:normal") }
    @objc func tableLinear(_ sender: Any?) { command("table:linear") }
    @objc func tableGrid(_ sender: Any?) { command("table:grid") }
    @objc func defaultNormal(_ sender: Any?) { command("default:normal") }
    @objc func defaultLinear(_ sender: Any?) { command("default:linear") }
    @objc func defaultGrid(_ sender: Any?) { command("default:grid") }

    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        switch item.action {
        case #selector(toggleEditing(_:)):
            item.state = editing ? .on : .off
        case #selector(toggleSymbols(_:)):
            item.state = symbols ? .on : .off
            return !editing
        case #selector(defaultNormal(_:)):
            item.state = defaultView == "normal" ? .on : .off
        case #selector(defaultLinear(_:)):
            item.state = defaultView == "linear" ? .on : .off
        case #selector(defaultGrid(_:)):
            item.state = defaultView == "grid" ? .on : .off
        default:
            break
        }
        return true
    }

    // MARK: Lifecycle

    /// Only our own page loads (programmatic) may navigate; anything the user triggers is sent to open().
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if navigationAction.navigationType == .other && navigationAction.targetFrame?.isMainFrame != false {
            decisionHandler(.allow)
            return
        }
        decisionHandler(.cancel)
        if navigationAction.navigationType == .linkActivated, let url = navigationAction.request.url {
            open(url)
        }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        loadPage()
    }

    func windowWillClose(_ notification: Notification) {
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "app")
    }
}

/// Avoids the retain cycle WKUserContentController creates with its handlers.
@MainActor
final class WeakScriptHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) { self.target = target }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(controller, didReceive: message)
    }
}
