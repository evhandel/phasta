// SPDX-License-Identifier: GPL-3.0-or-later
import AppKit
import WebKit
import UniformTypeIdentifiers
import Security
import CoreWLAN

final class DropWebView: WKWebView {
    var filesDropped: (([URL]) -> Void)?
    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        sender.draggingPasteboard.canReadObject(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) ? .copy : super.draggingEntered(sender)
    }
    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        guard let urls = sender.draggingPasteboard.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL], !urls.isEmpty else { return super.performDragOperation(sender) }
        filesDropped?(urls); return true
    }
}

final class PhastaApp: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKScriptMessageHandler, NSWindowDelegate {
    var window: NSWindow!
    var viewer: DropWebView!
    var backend: Process?
    var input: FileHandle?
    var output: FileHandle?
    var log: FileHandle?
    var token = ""
    var origin: URL?
    var buffer = Data()
    var pendingFiles: [URL] = []
    var importDialogOpen = false
    var stopping = false
    var smokeOutput: String?
    var smokeNavigation: WKNavigation?
    var smokeStarted = Date()
    var language = "ru"
    var wifiSetup: WiFiSetupController?
    private let wifiStatusQueue = DispatchQueue(label: "org.local.lapscope.wifi-status", qos: .utility)

    func l(_ ru: String, _ en: String) -> String { language == "en" ? en : ru }
    func setLanguage(_ value: String) {
        guard ["ru", "en"].contains(value) else { return }
        language = value
        makeMenu()
    }

    func loadLanguage(from url: URL, completion: @escaping () -> Void) {
        var request = URLRequest(url: url.appendingPathComponent("api/v1/settings")); request.timeoutInterval = 3
        request.setValue("lapscope_session=\(token)", forHTTPHeaderField: "Cookie")
        URLSession.shared.dataTask(with: request) { [weak self] data, response, _ in
            DispatchQueue.main.async {
                if let data = data, (response as? HTTPURLResponse)?.statusCode == 200,
                   let values = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   let value = values["language"] as? String { self?.setLanguage(value) }
                completion()
            }
        }.resume()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        makeMenu()
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.applicationNameForUserAgent = "Phasta/0.3.3"
        configuration.userContentController.add(self, name: "native")
        viewer = DropWebView(frame: .zero, configuration: configuration)
        viewer.navigationDelegate = self
        viewer.registerForDraggedTypes([.fileURL])
        viewer.filesDropped = { [weak self] urls in self?.importFiles(urls) }
        var initialSize = NSSize(width: 1240, height: 850)
        // Explicit acceptance-only viewport override for responsive WKWebView checks.
        if CommandLine.arguments.contains("--ui-smoke-output"),
           let i = CommandLine.arguments.firstIndex(of: "--ui-smoke-size"), CommandLine.arguments.count > i + 2,
           let width = Int(CommandLine.arguments[i + 1]), let height = Int(CommandLine.arguments[i + 2]),
           (320...2560).contains(width), (540...1600).contains(height) {
            initialSize = NSSize(width: width, height: height)
        }
        window = NSWindow(contentRect: NSRect(origin: .zero, size: initialSize), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = "Phasta"
        window.minSize = NSSize(width: 320, height: 540)
        window.appearance = NSAppearance(named: .darkAqua)
        window.contentView = viewer
        window.delegate = self
        window.center(); window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        showStatus(l("Запускаем Phasta", "Starting Phasta"), l("Подготавливаем локальную библиотеку…", "Preparing your local session library…"))
        if let i = CommandLine.arguments.firstIndex(of: "--ui-smoke-output"), CommandLine.arguments.count > i + 1 { smokeOutput = CommandLine.arguments[i + 1] }
        startBackend()
    }

    func makeMenu() {
        let main = NSMenu(), appItem = NSMenuItem(), appMenu = NSMenu()
        appMenu.addItem(withTitle: l("О Phasta", "About Phasta"), action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: l("Завершить Phasta", "Quit Phasta"), action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu; main.addItem(appItem)
        let fileItem = NSMenuItem(), file = NSMenu(title: l("Файл", "File"))
        let open = file.addItem(withTitle: l("Импортировать записи…", "Import Recordings…"), action: #selector(chooseFiles), keyEquivalent: "o"); open.target = self
        let library = file.addItem(withTitle: l("Библиотека", "Session Library"), action: #selector(showLibrary), keyEquivalent: "l"); library.target = self
        file.addItem(.separator())
        let logs = file.addItem(withTitle: l("Показать журнал", "Show Log"), action: #selector(showLogs), keyEquivalent: ""); logs.target = self
        fileItem.submenu = file; main.addItem(fileItem)
        let editItem = NSMenuItem(), edit = NSMenu(title: l("Правка", "Edit"))
        for (title, action, key) in [(l("Вырезать", "Cut"), #selector(NSText.cut(_:)), "x"), (l("Копировать", "Copy"), #selector(NSText.copy(_:)), "c"), (l("Вставить", "Paste"), #selector(NSText.paste(_:)), "v"), (l("Выбрать всё", "Select All"), #selector(NSText.selectAll(_:)), "a")] { edit.addItem(withTitle: title, action: action, keyEquivalent: key) }
        editItem.submenu = edit; main.addItem(editItem); NSApp.mainMenu = main
    }

    var logURL: URL {
        if let directory = ProcessInfo.processInfo.environment["LAPSCOPE_DATA_DIR"] {
            return URL(fileURLWithPath: directory).appendingPathComponent("logs/controller.log")
        }
        return FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/org.local.lapscope/controller.log")
    }
    @objc func showLogs() { NSWorkspace.shared.activateFileViewerSelecting([logURL]) }
    func showStatus(_ title: String, _ detail: String) {
        let logo = Bundle.main.url(forResource: "phasta-logo", withExtension: "png", subdirectory: "web")
            .flatMap { try? Data(contentsOf: $0) }
            .map { "<img src=\"data:image/png;base64,\($0.base64EncodedString())\" width=\"32\" height=\"32\" alt=\"\">" } ?? ""
        func escape(_ s: String) -> String { s.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;").replacingOccurrences(of: ">", with: "&gt;") }
        let document = """
        <!doctype html><html lang="\(language)"><meta charset="utf-8">
        <meta name="viewport" content="width=device-width,initial-scale=1">
        <style>
          :root { color-scheme: dark; font: 14px/1.5 -apple-system, sans-serif; color: #eeeef0; background: #04040b }
          body { margin: 0 }
          header { display: flex; gap: 9px; align-items: center; height: 66px; border-bottom: 1px solid #2b292d; background: #121113; font-size: 22px; font-weight: 700 }
          main { margin-top: 32px; padding: 24px; background: #121113; border: 1px solid #2b292d; border-radius: 6px }
          h1 { margin: 0; font-size: clamp(24px, 3vw, 36px) }
          p { color: #b5b2bc }
          @media(max-width:700px) { main { margin-top: 22px } }
        </style>
        <header>\(logo)Phasta</header>
        <main><h1>\(escape(title))</h1><p>\(escape(detail))</p>
        <p>\(escape(l("Журнал доступен в меню «Файл».", "The log is available from the File menu.")))</p></main></html>
        """
        viewer.loadHTMLString(document, baseURL: nil)
    }

    func startBackend() {
        do {
            var bytes = [UInt8](repeating: 0, count: 32)
            guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { throw NSError(domain: "Phasta", code: 1, userInfo: [NSLocalizedDescriptionKey: l("Не удалось создать защищённую локальную сессию.", "Could not establish a secure local session.")]) }
            token = bytes.map { String(format: "%02x", $0) }.joined()
            try FileManager.default.createDirectory(at: logURL.deletingLastPathComponent(), withIntermediateDirectories: true)
            if !FileManager.default.fileExists(atPath: logURL.path) { FileManager.default.createFile(atPath: logURL.path, contents: nil) }
            log = try FileHandle(forWritingTo: logURL); try log?.seekToEnd()
            let task = Process(), stdinPipe = Pipe(), stdoutPipe = Pipe()
            task.executableURL = Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/phasta-backend").resolvingSymlinksInPath()
            task.currentDirectoryURL = FileManager.default.homeDirectoryForCurrentUser
            var environment = ProcessInfo.processInfo.environment
            environment["PATH"] = "/usr/bin:/bin:/usr/sbin:/sbin"
            environment.removeValue(forKey: "PYTHONPATH"); environment.removeValue(forKey: "PYTHONHOME")
            task.environment = environment
            task.standardInput = stdinPipe; task.standardOutput = stdoutPipe; task.standardError = log
            input = stdinPipe.fileHandleForWriting; output = stdoutPipe.fileHandleForReading
            output?.readabilityHandler = { [weak self] handle in
                let data = handle.availableData
                DispatchQueue.main.async { self?.receive(data) }
            }
            task.terminationHandler = { [weak self] ended in
                DispatchQueue.main.async {
                    guard let self = self else { return }
                    self.output?.readabilityHandler = nil
                    if !self.stopping { self.showStatus(self.l("Обработка остановилась", "Local service stopped"), self.l("Локальный сервис завершился (код \(ended.terminationStatus)). Перезапустите приложение. Сохранённая библиотека останется доступной.", "The local service exited (code \(ended.terminationStatus)). Restart the app. Your saved sessions are safe.")); self.finishSmoke(error: "backend exit \(ended.terminationStatus)") }
                }
            }
            backend = task; try task.run()
            send(["token": token, "protocol": 1, "parent_pid": ProcessInfo.processInfo.processIdentifier])
            DispatchQueue.main.asyncAfter(deadline: .now() + 30) { [weak self] in
                guard let self = self, self.origin == nil, !self.stopping else { return }
                self.showStatus(self.l("Не удалось запустить сервис", "Could not start the local service"), self.l("Сервис не ответил за 30 секунд. Подробности находятся в журнале; перезапустите приложение.", "The local service did not respond within 30 seconds. Check the log and restart the app."))
                self.finishSmoke(error: "startup timeout")
                self.stopBackend()
            }
        } catch { showStatus(l("Ошибка запуска", "Startup failed"), error.localizedDescription); finishSmoke(error: error.localizedDescription) }
    }

    func send(_ object: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: object) else { return }
        do { try input?.write(contentsOf: data + Data([10])) } catch { if !stopping { showStatus(l("Сервис недоступен", "Local service unavailable"), error.localizedDescription) } }
    }
    func receive(_ data: Data) {
        guard !data.isEmpty else { return }
        buffer.append(data)
        if buffer.count > 1024 * 1024 { buffer.removeAll(); return }
        while let newline = buffer.firstIndex(of: 10) {
            let line = buffer.prefix(upTo: newline); buffer.removeSubrange(...newline)
            guard let event = try? JSONSerialization.jsonObject(with: line) as? [String: Any], origin == nil,
                  event["protocol"] as? Int == 1, let port = event["port"] as? Int, (1...65535).contains(port),
                  let url = URL(string: "http://127.0.0.1:\(port)") else { continue }
            origin = url
            let cookie = HTTPCookie(properties: [.domain: "127.0.0.1", .path: "/", .name: "lapscope_session", .value: token, .originURL: url, HTTPCookiePropertyKey("HttpOnly"): "TRUE", HTTPCookiePropertyKey("SameSite"): "Strict"])!
            viewer.configuration.websiteDataStore.httpCookieStore.setCookie(cookie) { [weak self] in
                DispatchQueue.main.async {
                    guard let self = self else { return }
                    var initial = url
                    if let i = CommandLine.arguments.firstIndex(of: "--ui-smoke-path"), CommandLine.arguments.count > i + 1,
                       let requested = URL(string: CommandLine.arguments[i + 1], relativeTo: url)?.absoluteURL,
                       requested.host == url.host, requested.port == url.port { initial = requested }
                    self.loadLanguage(from: url) { [weak self] in
                        guard let self = self, !self.stopping else { return }
                        self.smokeNavigation = self.viewer.load(URLRequest(url: initial))
                        if !self.pendingFiles.isEmpty { let files = self.pendingFiles; self.pendingFiles.removeAll(); self.importFiles(files) }
                    }
                }
            }
        }
    }

    @objc func chooseFiles() {
        let panel = NSOpenPanel(); panel.canChooseDirectories = true; panel.allowsMultipleSelection = true
        panel.title = l("Импорт записей", "Import Recordings"); panel.prompt = l("Импортировать", "Import")
        panel.message = l("Выберите XRZ, HRZ, XRK или папку runs. Оригиналы будут скопированы в библиотеку.", "Choose XRZ, HRZ, XRK recordings or a runs folder. Original files will be copied into your library.")
        panel.beginSheetModal(for: window) { [weak self] result in if result == .OK { self?.importFiles(panel.urls) } }
    }
    func importFiles(_ urls: [URL]) {
        guard origin != nil, !importDialogOpen else { pendingFiles.append(contentsOf: urls); return }
        guard !urls.isEmpty else { return }
        importDialogOpen = true
        let alert = NSAlert()
        alert.messageText = l("Данные сессий", "Session Details")
        alert.informativeText = l("Данные применятся к новым записям. Пустые поля сохранят имена из прибора; существующие сессии сохранят свои данные.", "Details apply to new recordings. Empty fields keep names from the recorder; existing sessions retain their details.")
        alert.addButton(withTitle: l("Импортировать", "Import"))
        alert.addButton(withTitle: l("Отмена", "Cancel"))
        let driver = NSTextField(), vehicle = NSTextField(), event = NSTextField()
        driver.placeholderString = l("Имя пилота из записи", "Driver from recording")
        vehicle.placeholderString = l("Машина из записи", "Vehicle from recording")
        event.placeholderString = l("Необязательно", "Optional")
        let grid = NSGridView(views: [[NSTextField(labelWithString: l("Пилот", "Driver")), driver],
                                      [NSTextField(labelWithString: l("Машина", "Vehicle")), vehicle],
                                      [NSTextField(labelWithString: l("Ивент", "Event")), event]])
        grid.column(at: 1).width = 300
        grid.rowSpacing = 12
        grid.frame.size = grid.fittingSize
        alert.accessoryView = grid
        alert.window.initialFirstResponder = driver
        alert.beginSheetModal(for: window) { [weak self] result in
            guard let self = self else { return }
            self.importDialogOpen = false
            if result == .alertFirstButtonReturn {
                let attributes = ["driver_name": driver.stringValue, "vehicle_name": vehicle.stringValue, "event_name": event.stringValue]
                if attributes.values.contains(where: { $0.count > 160 }) {
                    let invalid = NSAlert(); invalid.messageText = self.l("Не более 160 символов в каждом поле", "Use at most 160 characters per field")
                    invalid.runModal()
                    self.importFiles(urls)
                    return
                }
                self.send(["command": "import", "paths": urls.map { $0.path }, "attributes": attributes])
                self.showLibrary()
            }
            if !self.pendingFiles.isEmpty { let files = self.pendingFiles; self.pendingFiles.removeAll(); self.importFiles(files) }
        }
    }
    @objc func showLibrary() { if let origin = origin { viewer.load(URLRequest(url: origin)) } }
    func application(_ sender: NSApplication, open urls: [URL]) { importFiles(urls) }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let origin = origin,
              message.frameInfo.securityOrigin.host == "127.0.0.1", message.frameInfo.securityOrigin.port == origin.port,
              let body = message.body as? [String: Any], let command = body["command"] as? String else { return }
        switch command {
        case "setLanguage": if let value = body["language"] as? String { setLanguage(value) }
        case "import": chooseFiles()
        case "wifiSetup": showWiFiSetup()
        case "wifiStatus": if let requestID = body["requestID"] as? String { reportWiFiStatus(requestID) }
        case "export": if let ids = body["session_ids"] as? [String], !ids.isEmpty { exportSessions(ids) }
        case "saveOriginal": if let id = body["session_id"] as? String, id.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil { saveOriginal(id) }
        default: break
        }
    }
    func showWiFiSetup() {
        if wifiSetup == nil { wifiSetup = WiFiSetupController(language: language) }
        wifiSetup?.present(on: window, language: language)
    }
    func reportWiFiStatus(_ requestID: String) {
        // Read the current association only: no scan, Location prompt or network changes.
        wifiStatusQueue.async { [weak self] in
            let interface = CWWiFiClient.shared().interface()
            let status: [String: Any] = ["requestID": requestID,
                "powered": interface?.powerOn() ?? false,
                "interface": interface?.interfaceName as Any? ?? NSNull(),
                "ssid": interface?.ssid() as Any? ?? NSNull()]
            DispatchQueue.main.async {
                guard let self = self, !self.stopping,
                      self.viewer.url?.host == "127.0.0.1", self.viewer.url?.port == self.origin?.port else { return }
                self.viewer.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('lapscope-wifi-status', {detail: status}))",
                    arguments: ["status": status], in: nil, in: .page, completionHandler: nil)
            }
        }
    }
    func saveOriginal(_ id: String) {
        guard let origin = origin else { return }
        var details = URLRequest(url: origin.appendingPathComponent("api/v1/sessions/\(id)"))
        details.setValue("lapscope_session=\(token)", forHTTPHeaderField: "Cookie")
        URLSession.shared.dataTask(with: details) { [weak self] data, response, error in
            guard let self = self else { return }
            DispatchQueue.main.async {
                guard let data = data, (response as? HTTPURLResponse)?.statusCode == 200,
                      let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let session = json["session"] as? [String: Any], let name = session["source_name"] as? String else {
                    let alert = NSAlert(); alert.messageText = self.l("Не удалось открыть исходный файл", "Could not open the original recording"); alert.informativeText = error?.localizedDescription ?? ""; alert.beginSheetModal(for: self.window); return
                }
                let panel = NSSavePanel(); panel.title = self.l("Сохранить исходный файл", "Save Original Recording")
                panel.prompt = self.l("Сохранить", "Save"); panel.nameFieldStringValue = URL(fileURLWithPath: name).lastPathComponent
                panel.beginSheetModal(for: self.window) { result in
                    guard result == .OK, let destination = panel.url else { return }
                    var request = URLRequest(url: origin.appendingPathComponent("api/v1/sessions/\(id)/original"))
                    request.setValue("lapscope_session=\(self.token)", forHTTPHeaderField: "Cookie")
                    URLSession.shared.downloadTask(with: request) { temporary, response, error in
                        do {
                            if let error = error { throw error }
                            guard let temporary = temporary, (response as? HTTPURLResponse)?.statusCode == 200 else { throw NSError(domain: "Phasta", code: 3, userInfo: [NSLocalizedDescriptionKey: self.l("Исходный файл недоступен.", "The original recording is unavailable.")]) }
                            let staged = destination.deletingLastPathComponent().appendingPathComponent(".phasta-\(UUID().uuidString)")
                            defer { try? FileManager.default.removeItem(at: staged) }
                            try FileManager.default.copyItem(at: temporary, to: staged)
                            if FileManager.default.fileExists(atPath: destination.path) {
                                _ = try FileManager.default.replaceItemAt(destination, withItemAt: staged)
                            } else { try FileManager.default.moveItem(at: staged, to: destination) }
                            DispatchQueue.main.async { NSWorkspace.shared.activateFileViewerSelecting([destination]) }
                        } catch { DispatchQueue.main.async { NSAlert(error: error).beginSheetModal(for: self.window) } }
                    }.resume()
                }
            }
        }.resume()
    }
    func exportSessions(_ ids: [String]) {
        guard let origin = origin else { return }
        let panel = NSSavePanel(); panel.title = l("Экспорт сравнения", "Export Lap Comparison"); panel.prompt = l("Сохранить", "Save"); panel.nameFieldStringValue = "Phasta-comparison.html"; panel.allowedContentTypes = [.html]
        panel.beginSheetModal(for: window) { [weak self] result in
            guard result == .OK, let destination = panel.url, let self = self else { return }
            var request = URLRequest(url: origin.appendingPathComponent("api/v1/export")); request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.setValue(origin.absoluteString, forHTTPHeaderField: "Origin")
            request.setValue("lapscope_session=\(self.token)", forHTTPHeaderField: "Cookie")
            request.httpBody = try? JSONSerialization.data(withJSONObject: ["session_ids": ids])
            URLSession.shared.dataTask(with: request) { data, response, error in
                do {
                    if let error = error { throw error }
                    guard let data = data, (response as? HTTPURLResponse)?.statusCode == 200 else { throw NSError(domain: "Phasta", code: 2, userInfo: [NSLocalizedDescriptionKey: self.l("Не удалось подготовить экспорт.", "Could not prepare the HTML export.")]) }
                    try data.write(to: destination, options: .atomic)
                    DispatchQueue.main.async { NSWorkspace.shared.activateFileViewerSelecting([destination]) }
                } catch {
                    DispatchQueue.main.async { let alert = NSAlert(error: error); alert.beginSheetModal(for: self.window) }
                }
            }.resume()
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else { decisionHandler(.cancel); return }
        if url.scheme == "about" || (url.scheme == origin?.scheme && url.host == origin?.host && url.port == origin?.port) { decisionHandler(.allow); return }
        if navigationAction.navigationType == .linkActivated && ["https", "http"].contains(url.scheme ?? "") { NSWorkspace.shared.open(url) }
        decisionHandler(.cancel)
    }
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        // The same confirmation applies to close and Quit; no invisible downloader remains.
        NSApp.terminate(nil); return false
    }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if stopping { return .terminateNow }
        guard let origin = origin else { stopBackend(); return .terminateNow }
        var request = URLRequest(url: origin.appendingPathComponent("api/v1/jobs")); request.timeoutInterval = 2
        request.setValue("lapscope_session=\(token)", forHTTPHeaderField: "Cookie")
        URLSession.shared.dataTask(with: request) { [weak self] data, _, _ in
            DispatchQueue.main.async {
                guard let self = self else { NSApp.reply(toApplicationShouldTerminate: true); return }
                var active = false
                if let data = data, let json = try? JSONSerialization.jsonObject(with: data) {
                    let jobs = (json as? [[String: Any]]) ?? ((json as? [String: Any])?["jobs"] as? [[String: Any]]) ?? []
                    active = jobs.contains { ["queued", "running", "pending"].contains(($0["status"] ?? $0["state"]) as? String ?? "") }
                }
                if active && self.smokeOutput == nil {
                    let alert = NSAlert(); alert.messageText = self.l("Остановить текущие задания и выйти?", "Stop active jobs and quit?"); alert.informativeText = self.l("Готовые записи сохранятся в библиотеке. Незавершённую обработку можно будет повторить.", "Completed recordings will remain in your library. Unfinished processing can be restarted later.")
                    alert.addButton(withTitle: self.l("Остаться", "Keep Working")); alert.addButton(withTitle: self.l("Остановить и выйти", "Stop and Quit"))
                    if alert.runModal() == .alertFirstButtonReturn { NSApp.reply(toApplicationShouldTerminate: false); return }
                }
                self.stopBackend(); NSApp.reply(toApplicationShouldTerminate: true)
            }
        }.resume()
        return .terminateLater
    }
    func stopBackend() {
        guard !stopping else { return }; stopping = true
        send(["command": "shutdown"]); try? input?.close(); output?.readabilityHandler = nil
        if let task = backend {
            let deadline = Date().addingTimeInterval(4)
            while task.isRunning && Date() < deadline { Thread.sleep(forTimeInterval: 0.05) }
            if task.isRunning { task.terminate() }
        }
        try? log?.close()
    }
    func applicationWillTerminate(_ notification: Notification) { stopBackend() }

    // Invoked only by the explicit acceptance flag; runs inside the real WKWebView.
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard smokeOutput != nil, let expected = smokeNavigation, expected === navigation else { return }
        smokeNavigation = nil
        runSmoke()
    }
    func runSmoke() {
        guard smokeOutput != nil else { return }
        if let i = CommandLine.arguments.firstIndex(of: "--ui-smoke-script"), CommandLine.arguments.count > i + 1,
           let script = try? String(contentsOfFile: CommandLine.arguments[i + 1], encoding: .utf8) {
            viewer.callAsyncJavaScript(script, arguments: [:], in: nil, in: .page) { [weak self] result in
                guard let self = self, let path = self.smokeOutput else { return }
                switch result {
                case .failure(let error): self.finishSmoke(error: String(describing: (error as NSError).userInfo))
                case .success(let value):
                    if let data = try? JSONSerialization.data(withJSONObject: value, options: [.prettyPrinted, .sortedKeys]) { try? data.write(to: URL(fileURLWithPath: path + ".checks.json")) }
                    self.captureSmoke()
                }
            }
            return
        }
        captureSmoke()
    }
    func captureSmoke() {
        viewer.evaluateJavaScript("JSON.stringify({title:document.title,text:document.body.innerText,canvases:document.querySelectorAll('canvas').length,ready:document.readyState})") { [weak self] result, error in
            guard let self = self else { return }
            if let error = error { self.finishSmoke(error: error.localizedDescription); return }
            if let result = result as? String {
                try? result.write(toFile: self.smokeOutput! + ".page.json", atomically: true, encoding: .utf8)
            }
            self.viewer.takeSnapshot(with: nil) { image, error in
                if let image = image, let tiff = image.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff), let png = rep.representation(using: .png, properties: [:]) { try? png.write(to: URL(fileURLWithPath: self.smokeOutput! + ".png")) }
                self.finishSmoke(error: error?.localizedDescription)
            }
        }
    }
    func finishSmoke(error: String?) {
        guard let path = smokeOutput else { return }
        let result: [String: Any] = ["ok": error == nil, "error": error ?? "", "seconds": Date().timeIntervalSince(smokeStarted), "url": viewer.url?.absoluteString ?? "", "language": language, "fileMenu": NSApp.mainMenu?.items.dropFirst().first?.submenu?.title ?? ""]
        if let data = try? JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted]) { try? data.write(to: URL(fileURLWithPath: path)) }
        smokeOutput = nil; stopBackend(); NSApp.terminate(nil)
    }
}

@main
enum PhastaMain {
    static func main() {
        if CommandLine.arguments.contains("--self-test") {
            guard FileManager.default.isExecutableFile(atPath: Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/phasta-backend").path) else { fputs("Bundled backend missing\n", stderr); exit(1) }
            print("Phasta: AppKit/WebKit loaded; bundled backend found.")
        } else {
            let app = NSApplication.shared, delegate = PhastaApp()
            app.delegate = delegate; app.setActivationPolicy(.regular); app.run()
        }
    }
}
