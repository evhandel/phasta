// SPDX-License-Identifier: GPL-3.0-or-later
import AppKit
import WebKit
import UniformTypeIdentifiers

/// Ring buffer of the latest shell errors for “Report a Problem”.
/// Holds only error descriptions — no tokens, cookies or request contents.
/// Before display and saving, Python sanitizes the whole report (app_core/diagnostics.py).
final class ShellDiagnostics {
    static let shared = ShellDiagnostics()
    static let limit = 40
    private var entries: [[String: String]] = []
    private let lock = NSLock()
    private let formatter = ISO8601DateFormatter()

    func record(_ source: String, _ message: String) {
        lock.lock(); defer { lock.unlock() }
        entries.append(["time": formatter.string(from: Date()), "source": String(source.prefix(80)), "message": String(message.prefix(2000))])
        if entries.count > Self.limit { entries.removeFirst(entries.count - Self.limit) }
    }

    func snapshot() -> [[String: String]] {
        lock.lock(); defer { lock.unlock() }
        return entries
    }

    /// The last bytes of controller.log: the backend stderr goes there (Python tracebacks).
    static func logTail(_ url: URL, maxBytes: UInt64 = 64 * 1024) -> String {
        guard let handle = try? FileHandle(forReadingFrom: url) else { return "" }
        defer { try? handle.close() }
        guard let size = try? handle.seekToEnd() else { return "" }
        try? handle.seek(toOffset: size > maxBytes ? size - maxBytes : 0)
        return String(decoding: (try? handle.readToEnd()) ?? Data(), as: UTF8.self)
    }

    static var architecture: String {
        #if arch(arm64)
        return "arm64"
        #elseif arch(x86_64)
        return "x86_64"
        #else
        return "unknown"
        #endif
    }
}

extension PhastaApp {
    /// Shell data for the report. System uptime and free disk space are not collected
    /// (that would need a different privacy manifest, see docs/PRIVACY_MANIFEST.md).
    func shellDiagnostics() -> [String: Any] {
        ["errors": ShellDiagnostics.shared.snapshot(), "log_tail": ShellDiagnostics.logTail(logURL),
         "os": ProcessInfo.processInfo.operatingSystemVersionString, "arch": ShellDiagnostics.architecture,
         "version": appVersion.version, "build": appVersion.build]
    }

    var serviceReady: Bool { origin != nil && backend?.isRunning == true && !stopping }

    /// Menu “Help → Report a Problem…”. With the service running, the dialog with a preview
    /// is opened by the UI (web/diagnostics.js); otherwise a one-off backend launch builds the report.
    @objc func reportProblem() {
        guard serviceReady, let origin = origin else { nativeReport(); return }
        let onApp = viewer.url?.host == origin.host && viewer.url?.port == origin.port && ["", "/"].contains(viewer.url?.path ?? "-")
        guard onApp else {
            // From the viewer — with return=<current /viewer?…>: “← Back to analysis” in settings
            // returns to the same laps (the same mechanism as the settings link in web/comparison.js).
            var fragment = "settings&report=1"
            if viewer.url?.host == origin.host, viewer.url?.port == origin.port, viewer.url?.path == "/viewer",
               let query = viewer.url?.query, !query.isEmpty,
               let encoded = ("/viewer?" + query).addingPercentEncoding(withAllowedCharacters: Self.uriComponentAllowed) {
                fragment += "&return=" + encoded
            }
            if let url = URL(string: "/#" + fragment, relativeTo: origin) { viewer.load(URLRequest(url: url.absoluteURL)) }
            return
        }
        // The handler in app.js calls preventDefault(); otherwise the page cannot open the dialog.
        viewer.callAsyncJavaScript("return window.dispatchEvent(new CustomEvent('lapscope-report-problem', {cancelable: true}))",
                                   arguments: [:], in: nil, in: .page) { [weak self] result in
            if case .success(let value) = result, (value as? Bool) == false { return }
            self?.nativeReport()
        }
    }

    /// Like encodeURIComponent: everything except letters, digits and -_.!~*'() is encoded.
    static let uriComponentAllowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")

    /// anyLocalPage — for replying to the page when the service has already stopped (origin == nil):
    /// there is no port to check against, but the page is still our local one (127.0.0.1).
    func dispatchToPage(_ name: String, _ detail: [String: Any], anyLocalPage: Bool = false) {
        guard !stopping, viewer.url?.host == "127.0.0.1",
              viewer.url?.port == origin?.port || (anyLocalPage && origin == nil) else { return }
        viewer.callAsyncJavaScript("window.dispatchEvent(new CustomEvent(name, {detail}))",
                                   arguments: ["name": name, "detail": detail], in: nil, in: .page, completionHandler: nil)
    }

    func reportDiagnosticsContext(_ requestID: String) {
        dispatchToPage("lapscope-diagnostics-context", ["requestID": requestID, "shell": shellDiagnostics()])
    }

    /// Saving the previewed report: the shell takes exactly the text the backend showed.
    func saveDiagnostics(_ reportID: String, _ suggested: String) {
        guard let origin = origin else {
            // The service stopped between preview and save: otherwise the page would stay
            // in the “saving” state.
            let message = l("Локальный сервис не работает. Подготовьте отчёт заново после перезапуска.",
                            "The local service is not running. Prepare the report again after it restarts.")
            ShellDiagnostics.shared.record("save report", "local service is not running")
            dispatchToPage("lapscope-diagnostics-saved", ["ok": false, "error": message], anyLocalPage: true)
            return
        }
        let name = suggested.range(of: "^Phasta-diagnostics-[0-9]{8}-[0-9]{6}\\.txt$", options: .regularExpression) != nil ? suggested : "Phasta-diagnostics.txt"
        let panel = NSSavePanel()
        panel.title = l("Сохранить диагностический отчёт", "Save Diagnostic Report")
        panel.prompt = l("Сохранить", "Save"); panel.nameFieldStringValue = name; panel.allowedContentTypes = [.plainText]
        panel.beginSheetModal(for: window) { [weak self] result in
            guard let self = self else { return }
            guard result == .OK, let destination = panel.url else {
                self.dispatchToPage("lapscope-diagnostics-saved", ["ok": false, "cancelled": true]); return
            }
            var request = URLRequest(url: origin.appendingPathComponent("api/v1/diagnostics/\(reportID)"))
            request.setValue("lapscope_session=\(self.token)", forHTTPHeaderField: "Cookie")
            URLSession.shared.dataTask(with: request) { data, response, error in
                do {
                    if let error = error { throw error }
                    guard let data = data, (response as? HTTPURLResponse)?.statusCode == 200 else {
                        throw NSError(domain: "Phasta", code: 4, userInfo: [NSLocalizedDescriptionKey: self.l("Отчёт устарел. Подготовьте его заново.", "The report has expired. Prepare it again.")])
                    }
                    try data.write(to: destination, options: .atomic)
                    DispatchQueue.main.async {
                        self.dispatchToPage("lapscope-diagnostics-saved", ["ok": true, "name": destination.lastPathComponent])
                        NSWorkspace.shared.activateFileViewerSelecting([destination])
                    }
                } catch {
                    DispatchQueue.main.async {
                        ShellDiagnostics.shared.record("save report", error.localizedDescription)
                        self.dispatchToPage("lapscope-diagnostics-saved", ["ok": false, "error": error.localizedDescription])
                    }
                }
            }.resume()
        }
    }

    /// Report without a running service: `phasta-backend --diagnostics` reads the library read-only
    /// and applies the same sanitization as the main path.
    func nativeReport() {
        let task = Process(), input = Pipe(), output = Pipe()
        task.executableURL = Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/phasta-backend").resolvingSymlinksInPath()
        task.arguments = ["--diagnostics"] + (appPaths.map { ["--data-dir", $0.library.path] } ?? [])
        task.environment = appPaths?.backendEnvironment(ProcessInfo.processInfo.environment)
        task.standardInput = input; task.standardOutput = output; task.standardError = FileHandle.nullDevice
        let payload = (try? JSONSerialization.data(withJSONObject: shellDiagnostics())) ?? Data("{}".utf8)
        do { try task.run() } catch { presentNativeReport(nil, error.localizedDescription); return }
        try? input.fileHandleForWriting.write(contentsOf: payload + Data([10])); try? input.fileHandleForWriting.close()
        DispatchQueue.main.asyncAfter(deadline: .now() + 20) { if task.isRunning { task.terminate() } }
        // Read until the process ends: the report is larger than the pipe buffer.
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let data = output.fileHandleForReading.readDataToEndOfFile()
            task.waitUntilExit()
            let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            DispatchQueue.main.async { self?.presentNativeReport(task.terminationStatus == 0 ? json : nil, json?["error"] as? String) }
        }
    }

    func presentNativeReport(_ report: [String: Any]?, _ failure: String?) {
        guard let report = report, let text = report["text"] as? String else {
            ShellDiagnostics.shared.record("report", failure ?? "diagnostics helper failed")
            let alert = NSAlert()
            alert.messageText = l("Не удалось подготовить отчёт", "Could Not Prepare the Report")
            alert.informativeText = l("Журнал приложения доступен в меню «Файл» → «Показать журнал».", "The app log is available from File → Show Log.")
            alert.beginSheetModal(for: window); return
        }
        let support = report["support"] as? [String: String] ?? [:]
        let contact = [support["email"], support["url"]].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
        let alert = NSAlert()
        alert.messageText = l("Сообщить о проблеме", "Report a Problem")
        alert.informativeText = l("Локальный сервис не работает, поэтому отчёт собрала оболочка. Ниже — ровно то, что будет записано в файл. Phasta ничего не отправляет сама: сохраните отчёт и приложите его к сообщению.",
                                  "The local service is not running, so the app shell prepared this report. Below is exactly what will be written to the file. Phasta does not send anything itself: save the report and attach it to your message.")
            + "\n\n" + (contact.isEmpty ? l("Контакт поддержки пока не указан в этой сборке.", "A support contact is not yet listed in this build.")
                                        : l("Поддержка: ", "Support: ") + contact)
        let scroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: 620, height: 320))
        scroll.hasVerticalScroller = true; scroll.borderType = .bezelBorder
        let view = NSTextView(frame: scroll.bounds)
        view.isEditable = false; view.isSelectable = true; view.autoresizingMask = [.width]
        view.font = .monospacedSystemFont(ofSize: 11, weight: .regular); view.string = text
        scroll.documentView = view
        alert.accessoryView = scroll
        alert.addButton(withTitle: l("Сохранить отчёт…", "Save Report…"))
        alert.addButton(withTitle: l("Отмена", "Cancel"))
        let name = report["filename"] as? String ?? "Phasta-diagnostics.txt"
        alert.beginSheetModal(for: window) { [weak self] response in
            guard response == .alertFirstButtonReturn else { return }
            DispatchQueue.main.async { self?.saveNativeReport(text, name) }
        }
    }

    func saveNativeReport(_ text: String, _ name: String) {
        let panel = NSSavePanel()
        panel.title = l("Сохранить диагностический отчёт", "Save Diagnostic Report")
        panel.prompt = l("Сохранить", "Save"); panel.nameFieldStringValue = name; panel.allowedContentTypes = [.plainText]
        panel.beginSheetModal(for: window) { [weak self] result in
            guard let self = self, result == .OK, let destination = panel.url else { return }
            do {
                try Data(text.utf8).write(to: destination, options: .atomic)
                NSWorkspace.shared.activateFileViewerSelecting([destination])
            } catch {
                ShellDiagnostics.shared.record("save report", error.localizedDescription)
                NSAlert(error: error).beginSheetModal(for: self.window)
            }
        }
    }

    // WKWebView errors go to the buffer; cancellations and external links are normal events.
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { recordNavigation(webView, error); startupNavigationFailed(navigation, error) }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { recordNavigation(webView, error); startupNavigationFailed(navigation, error) }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        ShellDiagnostics.shared.record("webkit", "Web content process terminated (\(webView === viewer ? "main window" : "licenses"))")
    }
    func recordNavigation(_ webView: WKWebView, _ error: Error) {
        let error = error as NSError
        if error.domain == NSURLErrorDomain && error.code == NSURLErrorCancelled { return }
        if error.domain == "WebKitErrorDomain" && error.code == 102 { return }  // navigation cancelled by policy (external link)
        // Path only, without the query: it holds identifiers of the selected sessions.
        ShellDiagnostics.shared.record("navigation", "\(error.domain) \(error.code) \(webView.url?.path ?? ""): \(error.localizedDescription)")
    }
}
