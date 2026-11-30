// SPDX-License-Identifier: GPL-3.0-or-later
import AppKit
import WebKit
import UniformTypeIdentifiers

/// Кольцевой буфер последних ошибок оболочки для «Сообщить о проблеме».
/// Хранит только описания ошибок — без токенов, cookie и содержимого запросов.
/// Перед показом и сохранением отчёт целиком очищает Python (app_core/diagnostics.py).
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

    /// Последние байты controller.log: туда идёт stderr backend (трассировки Python).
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
    /// Данные оболочки для отчёта. Время работы системы и свободное место не собираются
    /// (иначе нужен другой privacy manifest, см. docs/PRIVACY_MANIFEST.md).
    func shellDiagnostics() -> [String: Any] {
        ["errors": ShellDiagnostics.shared.snapshot(), "log_tail": ShellDiagnostics.logTail(logURL),
         "os": ProcessInfo.processInfo.operatingSystemVersionString, "arch": ShellDiagnostics.architecture,
         "version": appVersion.version, "build": appVersion.build]
    }

    var serviceReady: Bool { origin != nil && backend?.isRunning == true && !stopping }

    /// Меню «Справка → Сообщить о проблеме…». При работающем сервисе диалог с предпросмотром
    /// открывает интерфейс (web/diagnostics.js); иначе отчёт собирает одноразовый запуск backend.
    @objc func reportProblem() {
        guard serviceReady, let origin = origin else { nativeReport(); return }
        let onApp = viewer.url?.host == origin.host && viewer.url?.port == origin.port && ["", "/"].contains(viewer.url?.path ?? "-")
        guard onApp else {
            // Из просмотрщика — с return=<текущий /viewer?…>: «← Вернуться к анализу» в настройках
            // возвращает к тем же кругам (тот же механизм, что ссылка настроек в web/comparison.js).
            var fragment = "settings&report=1"
            if viewer.url?.host == origin.host, viewer.url?.port == origin.port, viewer.url?.path == "/viewer",
               let query = viewer.url?.query, !query.isEmpty,
               let encoded = ("/viewer?" + query).addingPercentEncoding(withAllowedCharacters: Self.uriComponentAllowed) {
                fragment += "&return=" + encoded
            }
            if let url = URL(string: "/#" + fragment, relativeTo: origin) { viewer.load(URLRequest(url: url.absoluteURL)) }
            return
        }
        // Обработчик в app.js вызывает preventDefault(); иначе страница не умеет открыть диалог.
        viewer.callAsyncJavaScript("return window.dispatchEvent(new CustomEvent('lapscope-report-problem', {cancelable: true}))",
                                   arguments: [:], in: nil, in: .page) { [weak self] result in
            if case .success(let value) = result, (value as? Bool) == false { return }
            self?.nativeReport()
        }
    }

    /// Как encodeURIComponent: всё, кроме букв, цифр и -_.!~*'(), кодируется.
    static let uriComponentAllowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")

    /// anyLocalPage — для ответа странице, когда сервис уже остановился (origin == nil):
    /// порт сверить не с чем, но страница всё ещё наша локальная (127.0.0.1).
    func dispatchToPage(_ name: String, _ detail: [String: Any], anyLocalPage: Bool = false) {
        guard !stopping, viewer.url?.host == "127.0.0.1",
              viewer.url?.port == origin?.port || (anyLocalPage && origin == nil) else { return }
        viewer.callAsyncJavaScript("window.dispatchEvent(new CustomEvent(name, {detail}))",
                                   arguments: ["name": name, "detail": detail], in: nil, in: .page, completionHandler: nil)
    }

    func reportDiagnosticsContext(_ requestID: String) {
        dispatchToPage("lapscope-diagnostics-context", ["requestID": requestID, "shell": shellDiagnostics()])
    }

    /// Сохранение предпросмотренного отчёта: оболочка берёт ровно тот текст, который показал backend.
    func saveDiagnostics(_ reportID: String, _ suggested: String) {
        guard let origin = origin else {
            // Сервис остановился между предпросмотром и сохранением: иначе страница так и
            // осталась бы в состоянии «сохраняется».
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

    /// Отчёт без работающего сервиса: `phasta-backend --diagnostics` читает библиотеку только
    /// на чтение и применяет ту же очистку, что и основной путь.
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
        // Читать до завершения процесса: отчёт больше буфера pipe.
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

    // Ошибки WKWebView попадают в буфер; отмены и внешние ссылки — штатные события.
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { recordNavigation(webView, error); startupNavigationFailed(navigation, error) }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { recordNavigation(webView, error); startupNavigationFailed(navigation, error) }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        ShellDiagnostics.shared.record("webkit", "Web content process terminated (\(webView === viewer ? "main window" : "licenses"))")
    }
    func recordNavigation(_ webView: WKWebView, _ error: Error) {
        let error = error as NSError
        if error.domain == NSURLErrorDomain && error.code == NSURLErrorCancelled { return }
        if error.domain == "WebKitErrorDomain" && error.code == 102 { return }  // переход отменён политикой (внешняя ссылка)
        // Только путь, без query: там идентификаторы выбранных сессий.
        ShellDiagnostics.shared.record("navigation", "\(error.domain) \(error.code) \(webView.url?.path ?? ""): \(error.localizedDescription)")
    }
}
