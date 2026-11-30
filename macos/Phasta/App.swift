// SPDX-License-Identifier: GPL-3.0-or-later
import AppKit
import WebKit
import UniformTypeIdentifiers
import Security
import CoreWLAN
import AuthenticationServices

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

final class PhastaApp: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKScriptMessageHandler, NSWindowDelegate, ASWebAuthenticationPresentationContextProviding {
    var window: NSWindow!
    var viewer: DropWebView!
    var authenticationSession: ASWebAuthenticationSession?
    var authenticationAttempt: String?
    lazy var appleSignIn = AppleSignIn { [unowned self] in self.window }
    var backend: Process?
    var appPaths: AppPaths!
    var migrationTask: Process?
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
    /// First load of the library page after the service starts: if it fails,
    /// the startup loader is replaced by an error (see startupNavigationFailed).
    var startupNavigation: WKNavigation?
    var smokeStarted = Date()
    var language = "en"
    var licensesWindow: NSWindow?
    var licensesViewer: WKWebView?
    var smokeView: WKWebView { CommandLine.arguments.contains("--ui-smoke-licenses") ? (licensesViewer ?? viewer) : viewer }
    var wifiSetup: WiFiSetupController?
    var localNetworkProbe: LocalNetworkProbe?
    private let wifiStatusQueue = DispatchQueue(label: "org.local.lapscope.wifi-status", qos: .utility)
    private let keychainQueue = DispatchQueue(label: "io.github.evhandel.phasta.keychain", qos: .userInitiated)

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
        // Version and build come from Info.plist (written by build-macos.sh); the standard
        // “About Phasta” panel shows CFBundleShortVersionString (CFBundleVersion) on its own.
        configuration.applicationNameForUserAgent = "Phasta/" + appVersion.version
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
           (800...2560).contains(width), (600...1600).contains(height) {
            initialSize = NSSize(width: width, height: height)
        }
        window = NSWindow(contentRect: NSRect(origin: .zero, size: initialSize), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = "Phasta"
        // Below 800×600 the library and viewer layouts stop making sense.
        window.contentMinSize = NSSize(width: 800, height: 600)
        window.appearance = NSAppearance(named: .darkAqua)
        window.contentView = viewer
        window.delegate = self
        window.center(); window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        showStatus(l("Запускаем Phasta", "Starting Phasta"), l("Подготавливаем локальную библиотеку…", "Preparing your local session library…"), busy: true)
        if let i = CommandLine.arguments.firstIndex(of: "--ui-smoke-output"), CommandLine.arguments.count > i + 1 { smokeOutput = CommandLine.arguments[i + 1] }
        if smokeOutput != nil, CommandLine.arguments.contains("--ui-smoke-licenses") {
            if CommandLine.arguments.contains("--ui-smoke-english") { setLanguage("en") }
            window.orderOut(nil)
            showLicenses()
            return
        }
        do {
            appPaths = try AppPaths(bundleID: Bundle.main.bundleIdentifier!)
            prepareLibrary()
        } catch { ShellDiagnostics.shared.record("startup", error.localizedDescription); showStatus(l("Ошибка запуска", "Startup failed"), error.localizedDescription); finishSmoke(error: error.localizedDescription) }
    }

    func makeMenu() {
        let main = NSMenu(), appItem = NSMenuItem(), appMenu = NSMenu()
        let about = appMenu.addItem(withTitle: l("О Phasta", "About Phasta"), action: #selector(showAbout), keyEquivalent: ""); about.target = self
        let licenses = appMenu.addItem(withTitle: l("Лицензии и исходники…", "Licenses and Source Code…"), action: #selector(showLicenses), keyEquivalent: "")
        licenses.target = self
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
        editItem.submenu = edit; main.addItem(editItem)
        let helpItem = NSMenuItem(), help = NSMenu(title: l("Справка", "Help"))
        let report = help.addItem(withTitle: l("Сообщить о проблеме…", "Report a Problem…"), action: #selector(reportProblem), keyEquivalent: ""); report.target = self
        helpItem.submenu = help; main.addItem(helpItem)
        NSApp.mainMenu = main; NSApp.helpMenu = help
    }

    var logURL: URL {
        appPaths?.controllerLog ?? FileManager.default.temporaryDirectory.appendingPathComponent("phasta-controller.log")
    }
    @objc func showLogs() { NSWorkspace.shared.activateFileViewerSelecting([logURL]) }
    /// AiM disclaimer — the same text as in the README and settings (web/app.html).
    var independenceNotice: String {
        l("Phasta — независимое приложение. Оно не связано с AiM Tech и не одобрено ею. AiM, MyChron и Race Studio — товарные знаки их правообладателей; названия указывают только на совместимость.",
          "Phasta is an independent app, not affiliated with or endorsed by AiM Tech. AiM, MyChron and Race Studio are trademarks of their respective owners and are used only to describe compatibility.")
    }

    /// Standard “About Phasta” panel: version and NSHumanReadableCopyright from Info.plist,
    /// credits hold the AiM disclaimer in the interface language.
    @objc func showAbout() {
        let style = NSMutableParagraphStyle(); style.alignment = .center
        let credits = NSAttributedString(string: independenceNotice, attributes: [
            .font: NSFont.systemFont(ofSize: NSFont.smallSystemFontSize), .foregroundColor: NSColor.secondaryLabelColor, .paragraphStyle: style])
        NSApp.orderFrontStandardAboutPanel(options: [.credits: credits])
        NSApp.activate(ignoringOtherApps: true)
    }

    @objc func showLicenses() {
        guard let directory = Bundle.main.resourceURL?.appendingPathComponent("licenses"),
              FileManager.default.fileExists(atPath: directory.appendingPathComponent("index-\(language).html").path) else {
            let alert = NSAlert()
            alert.messageText = l("Не удалось открыть лицензии", "Could not open licenses")
            alert.informativeText = l("В пакете приложения отсутствуют тексты лицензий.", "License texts are missing from the application bundle.")
            alert.beginSheetModal(for: window)
            finishSmoke(error: "Bundled licenses missing")
            return
        }
        if licensesWindow == nil {
            let configuration = WKWebViewConfiguration()
            configuration.websiteDataStore = .nonPersistent()
            let web = WKWebView(frame: .zero, configuration: configuration)
            web.navigationDelegate = self
            let panel = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 820, height: 720),
                                 styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
            panel.isReleasedWhenClosed = false
            panel.minSize = NSSize(width: 400, height: 400)
            panel.appearance = NSAppearance(named: .darkAqua)
            panel.contentView = web
            panel.center()
            licensesWindow = panel; licensesViewer = web
        }
        licensesWindow?.title = l("Лицензии и исходники — Phasta", "Licenses and Source Code — Phasta")
        let navigation = licensesViewer?.loadFileURL(directory.appendingPathComponent("index-\(language).html"), allowingReadAccessTo: directory)
        if smokeOutput != nil, CommandLine.arguments.contains("--ui-smoke-licenses") { smokeNavigation = navigation }
        licensesWindow?.makeKeyAndOrderFront(nil)
    }
    /// Native status page shown before the web UI loads. `busy` means work is in progress (service
    /// startup, library creation or migration): a loader of the same look as `.device-spinner` in
    /// web/app.css spins next to the heading. Errors are shown without `busy` so the spinner
    /// does not hang around: any next call replaces the whole page.
    func showStatus(_ title: String, _ detail: String, busy: Bool = false) {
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
          .busy { display: flex; gap: 14px; align-items: center }
          .spinner { flex: none; width: 34px; height: 34px; border-radius: 50%; border: 3px solid #2b292d; border-top-color: #71d083; box-sizing: border-box; animation: spin .9s linear infinite }
          @keyframes spin { to { transform: rotate(360deg) } }
          @media (prefers-reduced-motion: reduce) { .spinner { animation-duration: 2.4s } }
          @media(max-width:700px) { main { margin-top: 22px } }
        </style>
        <header>\(logo)Phasta</header>
        <main>\(busy ? "<div class=\"busy\" role=\"status\" aria-live=\"polite\"><span class=\"spinner\" aria-hidden=\"true\"></span><h1>\(escape(title))</h1></div>" : "<h1>\(escape(title))</h1>")<p>\(escape(detail))</p>
        <p>\(escape(l("Журнал доступен в меню «Файл». Чтобы сохранить отчёт для поддержки, выберите «Справка» → «Сообщить о проблеме…».", "The log is available from the File menu. To save a report for support, choose Help → Report a Problem….")))</p></main></html>
        """
        viewer.loadHTMLString(document, baseURL: nil)
    }

    func prepareLibrary() {
        if smokeOutput != nil, let i = CommandLine.arguments.firstIndex(of: "--ui-smoke-library-source"),
           CommandLine.arguments.count > i + 1 {
            migrateLibrary(from: URL(fileURLWithPath: CommandLine.arguments[i + 1]))
            return
        }
        if FileManager.default.fileExists(atPath: appPaths.library.appendingPathComponent("library.sqlite").path)
            || (smokeOutput != nil && !CommandLine.arguments.contains("--ui-smoke-library-panel")) {
            startBackend()
            return
        }
        showStatus(l("Ваша библиотека Phasta", "Your Phasta library"),
                   l("Начните с новой библиотеки или скопируйте прежнюю.",
                     "Start a new library or copy your library from an earlier version."))
        // The first NSAlert button is primary (accent, Return): a new user starts
        // with an empty library; migration is a secondary button for those who already used Phasta.
        let alert = NSAlert()
        alert.messageText = l("Настроить библиотеку", "Set Up Your Library")
        alert.informativeText = l("Уже пользовались Phasta? Скопируйте прежнюю библиотеку с записями, настройками и секторами.",
                                  "Used Phasta before? Copy your previous library with recordings, settings and sectors.")
        alert.addButton(withTitle: l("Начать с новой", "Start New Library"))
        alert.addButton(withTitle: l("Скопировать библиотеку…", "Copy Previous Library…"))
        alert.addButton(withTitle: l("Выйти", "Quit"))
        alert.beginSheetModal(for: window) { [weak self] response in
            guard let self = self else { return }
            if response == .alertFirstButtonReturn {
                // Loader right after the click: the choice page stays under it until the service
                // reports its port and the library loads (which has its own “Loading library…”).
                // Errors and the 30 s timeout in startBackend() replace it with an error page.
                self.showStatus(self.l("Создаём библиотеку…", "Creating Your Library…"),
                                self.l("Запускаем локальный сервис и готовим пустую библиотеку. Первый запуск может занять немного больше времени.",
                                       "Starting the local service and preparing an empty library. The first launch can take a little longer."),
                                busy: true)
                self.startBackend()
            }
            else if response == .alertSecondButtonReturn { self.choosePreviousLibrary() }
            else { NSApp.terminate(nil) }
        }
    }

    func choosePreviousLibrary() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = false; panel.canChooseDirectories = true; panel.allowsMultipleSelection = false
        panel.title = l("Прежняя библиотека Phasta", "Previous Phasta Library")
        panel.prompt = l("Перенести", "Copy Library")
        panel.message = l("Выберите папку io.github.evhandel.phasta или org.local.lapscope с файлом library.sqlite. Обычно она находится в ~/Library/Application Support/. Для перехода к папке нажмите ⇧⌘G.",
                          "Choose the io.github.evhandel.phasta or org.local.lapscope folder containing library.sqlite, usually in ~/Library/Application Support/. Press ⇧⌘G to enter a folder path.")
        panel.beginSheetModal(for: window) { [weak self] response in
            guard let self = self else { return }
            if response == .OK, let source = panel.url { self.migrateLibrary(from: source) }
            else { self.prepareLibrary() }
        }
    }

    func migrateLibrary(from source: URL) {
        let scoped = source.startAccessingSecurityScopedResource()
        let task = Process(), result = Pipe()
        task.executableURL = Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/phasta-backend").resolvingSymlinksInPath()
        task.arguments = ["--migrate-library", source.path, "--data-dir", appPaths.library.path]
        task.environment = appPaths.backendEnvironment(ProcessInfo.processInfo.environment)
        task.standardInput = FileHandle.nullDevice
        task.standardOutput = result
        task.standardError = FileHandle.nullDevice
        showStatus(l("Переносим библиотеку", "Copying Your Library"),
                   l("Копируем записи и проверяем целостность. Большая библиотека может занять несколько минут. Прежняя папка сохранится.",
                     "Copying recordings and checking integrity. A large library may take several minutes. The original folder will be preserved."),
                   busy: true)
        task.terminationHandler = { [weak self] ended in
            let data = result.fileHandleForReading.readDataToEndOfFile()
            let message = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String
            if scoped { source.stopAccessingSecurityScopedResource() }
            DispatchQueue.main.async {
                guard let self = self, !self.stopping else { return }
                self.migrationTask = nil
                if ended.terminationStatus == 0 { self.startBackend() }
                else { self.migrationFailed(message ?? self.l("Не удалось прочитать библиотеку. Закройте прежнюю Phasta и проверьте доступ к выбранной папке.", "Could not read the library. Quit the previous Phasta and check access to the selected folder.")) }
            }
        }
        do { migrationTask = task; try task.run() }
        catch {
            migrationTask = nil
            if scoped { source.stopAccessingSecurityScopedResource() }
            migrationFailed(error.localizedDescription)
        }
    }

    func migrationFailed(_ message: String) {
        ShellDiagnostics.shared.record("library migration", message)
        if smokeOutput != nil { finishSmoke(error: message); return }
        let alert = NSAlert()
        alert.messageText = l("Библиотека не перенесена", "Library Was Not Copied")
        alert.informativeText = message
        alert.addButton(withTitle: l("Вернуться", "Go Back"))
        alert.beginSheetModal(for: window) { [weak self] _ in self?.prepareLibrary() }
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
            task.environment = appPaths.backendEnvironment(ProcessInfo.processInfo.environment)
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
                    if !self.stopping { ShellDiagnostics.shared.record("backend", "Local service exited with code \(ended.terminationStatus)"); self.showStatus(self.l("Обработка остановилась", "Local service stopped"), self.l("Локальный сервис завершился (код \(ended.terminationStatus)). Перезапустите приложение. Сохранённая библиотека останется доступной.", "The local service exited (code \(ended.terminationStatus)). Restart the app. Your saved sessions are safe.")); self.finishSmoke(error: "backend exit \(ended.terminationStatus)") }
                }
            }
            backend = task; try task.run()
            send(["token": token, "protocol": 1, "parent_pid": ProcessInfo.processInfo.processIdentifier, "keychain": 1,
                  "apple_native": AppleSignIn.available ? 1 : 0])
            DispatchQueue.main.asyncAfter(deadline: .now() + 30) { [weak self] in
                guard let self = self, self.origin == nil, !self.stopping else { return }
                ShellDiagnostics.shared.record("backend", "Local service did not report its port within 30 seconds")
                self.showStatus(self.l("Не удалось запустить сервис", "Could not start the local service"), self.l("Сервис не ответил за 30 секунд. Подробности находятся в журнале; перезапустите приложение.", "The local service did not respond within 30 seconds. Check the log and restart the app."))
                self.finishSmoke(error: "startup timeout")
                self.stopBackend()
            }
        } catch { ShellDiagnostics.shared.record("startup", error.localizedDescription); showStatus(l("Ошибка запуска", "Startup failed"), error.localizedDescription); finishSmoke(error: error.localizedDescription) }
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor { window }

    func authenticate(_ event: [String: Any]) {
        guard let attempt = event["attempt"] as? String else { return }
        guard let value = event["url"] as? String else {
            if authenticationAttempt == attempt {
                authenticationSession?.cancel(); authenticationSession = nil; authenticationAttempt = nil
            }
            return
        }
        guard let url = URL(string: value), url.scheme == "https", url.host != nil, url.path == "/authorize" else { return }
        authenticationSession?.cancel()
        authenticationAttempt = attempt
        let session = ASWebAuthenticationSession(url: url, callbackURLScheme: "io.github.evhandel.phasta") { [weak self] callback, _ in
            DispatchQueue.main.async {
                guard let self = self, self.authenticationAttempt == attempt else { return }
                self.send(["command": "auth_callback", "attempt": attempt, "url": callback?.absoluteString ?? ""])
                self.authenticationSession = nil; self.authenticationAttempt = nil
            }
        }
        session.presentationContextProvider = self
        session.prefersEphemeralWebBrowserSession = true
        authenticationSession = session
        if !session.start() {
            ShellDiagnostics.shared.record("sign-in", "ASWebAuthenticationSession did not start")
            send(["command": "auth_callback", "attempt": attempt, "url": ""])
            authenticationSession = nil; authenticationAttempt = nil
        }
    }

    func signInWithApple(_ event: [String: Any]) {
        guard let attempt = event["attempt"] as? String, (1...128).contains(attempt.count) else { return }
        guard event["show"] as? Bool == true else { appleSignIn.cancel(attempt: attempt); return }
        NSApp.activate(ignoringOtherApps: true)
        appleSignIn.start(attempt: attempt) { [weak self] attempt, outcome in
            var reply: [String: Any] = ["command": "apple_result", "attempt": attempt]
            switch outcome {
            case .code(let code): reply["code"] = code
            case .canceled: reply["error"] = "canceled"
            case .failed: reply["error"] = "failed"
            }
            self?.send(reply)
        }
    }

    func keychain(_ event: [String: Any]) {
        guard let request = event["request"] as? String, request.range(of: "^[a-f0-9]{32}$", options: .regularExpression) != nil else { return }
        guard let name = event["operation"] as? String, let operation = KeychainStore.Operation(rawValue: name),
              let account = event["account"] as? String, (1...512).contains(account.count) else {
            send(["command": "keychain_result", "request": request, "status": Int(errSecParam)]); return
        }
        let value = event["value"] as? String
        guard operation != .write || (value.map { (1...16384).contains($0.utf8.count) } ?? false) else {
            send(["command": "keychain_result", "request": request, "status": Int(errSecParam)]); return
        }
        // Security may show a system prompt (login keychain without entitlement) — do not block main.
        keychainQueue.async { [weak self] in
            let result = KeychainStore.perform(operation, account: account, value: value)
            // Only the operation and the Security code: no account name or value.
            if result.status != errSecSuccess && result.status != errSecItemNotFound {
                ShellDiagnostics.shared.record("keychain", "\(operation.rawValue) failed with status \(result.status)")
            }
            var reply: [String: Any] = ["command": "keychain_result", "request": request, "status": Int(result.status)]
            if let value = result.value { reply["value"] = value }
            DispatchQueue.main.async { self?.send(reply) }
        }
    }

    func send(_ object: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: object) else { return }
        do { try input?.write(contentsOf: data + Data([10])) } catch { if !stopping { ShellDiagnostics.shared.record("backend pipe", error.localizedDescription); showStatus(l("Сервис недоступен", "Local service unavailable"), error.localizedDescription) } }
    }
    func receive(_ data: Data) {
        guard !data.isEmpty else { return }
        buffer.append(data)
        if buffer.count > 1024 * 1024 { buffer.removeAll(); return }
        while let newline = buffer.firstIndex(of: 10) {
            let line = buffer.prefix(upTo: newline); buffer.removeSubrange(...newline)
            guard let event = try? JSONSerialization.jsonObject(with: line) as? [String: Any], event["protocol"] as? Int == 1 else { continue }
            if event["event"] as? String == "authentication" { authenticate(event); continue }
            if event["event"] as? String == "keychain" { keychain(event); continue }
            if event["event"] as? String == "apple_signin" { signInWithApple(event); continue }
            guard origin == nil, let port = event["port"] as? Int, (1...65535).contains(port),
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
                        let navigation = self.viewer.load(URLRequest(url: initial))
                        self.startupNavigation = navigation; self.smokeNavigation = navigation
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
        case "localNetworkProbe": if let requestID = body["requestID"] as? String, (1...64).contains(requestID.count) { probeLocalNetwork(requestID) }
        case "localNetworkProbeCancel": localNetworkProbe?.cancel(); localNetworkProbe = nil
        case "openLocalNetworkSettings": openLocalNetworkSettings()
        case "export": if let ids = body["session_ids"] as? [String], !ids.isEmpty { exportSessions(ids) }
        case "diagnosticsContext": if let requestID = body["requestID"] as? String, (1...64).contains(requestID.count) { reportDiagnosticsContext(requestID) }
        case "saveDiagnostics":
            if let id = body["report_id"] as? String, id.range(of: "^[a-f0-9]{32}$", options: .regularExpression) != nil { saveDiagnostics(id, body["filename"] as? String ?? "") }
        case "saveOriginal": if let id = body["session_id"] as? String, id.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil { saveOriginal(id) }
        default: break
        }
    }
    func showWiFiSetup() {
        if wifiSetup == nil { wifiSetup = WiFiSetupController(language: language) }
        wifiSetup?.onConnected = { [weak self] in self?.notifyWiFiConnected() }
        wifiSetup?.present(on: window, language: language)
    }
    /// The Wi-Fi window closed after a successful connection: the page waits for an IP address and starts
    /// the same device search as “Find device” (with the “Local Network” probe). Neither the network name
    /// nor the password is passed in the event.
    func notifyWiFiConnected() {
        guard !stopping, viewer.url?.host == "127.0.0.1", viewer.url?.port == origin?.port else { return }
        viewer.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('lapscope-wifi-connected'))",
            arguments: [:], in: nil, in: .page, completionHandler: nil)
    }
    /// “Local Network” probe before the device search: the state is sent to the page as the
    /// `lapscope-local-network` event on every change, until granted/unavailable/timeout.
    /// A new probe replaces the previous one. Nothing is sent to the device (see LocalNetworkProbe.swift).
    func probeLocalNetwork(_ requestID: String) {
        localNetworkProbe?.cancel()
        let probe = LocalNetworkProbe { [weak self] state in
            guard let self = self, !self.stopping,
                  self.viewer.url?.host == "127.0.0.1", self.viewer.url?.port == self.origin?.port else { return }
            self.viewer.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('lapscope-local-network', {detail: status}))",
                arguments: ["status": ["requestID": requestID, "state": state.rawValue]], in: nil, in: .page, completionHandler: nil)
        }
        localNetworkProbe = probe
        wifiStatusQueue.async { probe.start(interface: CWWiFiClient.shared().interface()?.interfaceName) }
    }
    /// The “Privacy & Security → Local Network” panel. If the panel anchor
    /// is not recognized, System Settings opens the “Privacy & Security” section.
    func openLocalNetworkSettings() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork") { NSWorkspace.shared.open(url) }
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
                    ShellDiagnostics.shared.record("save original", error?.localizedDescription ?? "session details unavailable")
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
                            // NSSavePanel grants access to the chosen destination, not
                            // arbitrary siblings. Let Foundation stage the atomic write
                            // using that grant, as with the HTML export below.
                            let original = try Data(contentsOf: temporary, options: .mappedIfSafe)
                            try original.write(to: destination, options: .atomic)
                            DispatchQueue.main.async { NSWorkspace.shared.activateFileViewerSelecting([destination]) }
                        } catch { DispatchQueue.main.async { ShellDiagnostics.shared.record("save original", error.localizedDescription); NSAlert(error: error).beginSheetModal(for: self.window) } }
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
                    DispatchQueue.main.async { ShellDiagnostics.shared.record("export", error.localizedDescription); let alert = NSAlert(error: error); alert.beginSheetModal(for: self.window) }
                }
            }.resume()
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else { decisionHandler(.cancel); return }
        if webView === licensesViewer {
            let directory = Bundle.main.resourceURL!.appendingPathComponent("licenses").resolvingSymlinksInPath().path + "/"
            if url.isFileURL && url.resolvingSymlinksInPath().path.hasPrefix(directory) { decisionHandler(.allow); return }
            if navigationAction.navigationType == .linkActivated && url.scheme == "https" { NSWorkspace.shared.open(url) }
            decisionHandler(.cancel); return
        }
        if url.scheme == "about" || (url.scheme == origin?.scheme && url.host == origin?.host && url.port == origin?.port) { decisionHandler(.allow); return }
        if navigationAction.navigationType == .linkActivated && ["https", "http", "mailto"].contains(url.scheme ?? "") { NSWorkspace.shared.open(url) }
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
        authenticationSession?.cancel(); authenticationSession = nil; authenticationAttempt = nil
        if let task = migrationTask, task.isRunning { task.terminate() }
        guard !stopping else { return }; stopping = true
        localNetworkProbe?.cancel(); localNetworkProbe = nil
        send(["command": "shutdown"]); try? input?.close(); output?.readabilityHandler = nil
        if let task = backend {
            let deadline = Date().addingTimeInterval(4)
            while task.isRunning && Date() < deadline { Thread.sleep(forTimeInterval: 0.05) }
            if task.isRunning { task.terminate() }
        }
        try? log?.close()
    }
    func applicationWillTerminate(_ notification: Notification) { stopBackend() }

    /// The library page did not open after the service started — show an error instead of
    /// an endless loader. Called from navigation error handlers (Diagnostics.swift, which also
    /// write the error to the buffer). Cancellation (-999) means another navigation replaced it, e.g. “Library” from the menu.
    func startupNavigationFailed(_ navigation: WKNavigation!, _ error: Error) {
        guard navigation === startupNavigation, !stopping else { return }
        startupNavigation = nil
        let failure = error as NSError
        if failure.domain == NSURLErrorDomain && failure.code == NSURLErrorCancelled { return }
        showStatus(l("Не удалось открыть библиотеку", "Could not open the library"),
                   l("Локальный сервис запущен, но страница библиотеки не загрузилась. Выберите «Файл» → «Библиотека» или перезапустите приложение.",
                     "The local service started, but the library page did not load. Choose File → Session Library or restart the app."))
        finishSmoke(error: "library page load failed")
    }

    // Invoked only by the explicit acceptance flag; runs inside the real WKWebView.
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if navigation === startupNavigation { startupNavigation = nil }
        guard smokeOutput != nil, let expected = smokeNavigation, expected === navigation else { return }
        smokeNavigation = nil
        runSmoke()
    }
    func runSmoke() {
        guard smokeOutput != nil else { return }
        if let i = CommandLine.arguments.firstIndex(of: "--ui-smoke-script"), CommandLine.arguments.count > i + 1,
           let script = try? String(contentsOfFile: CommandLine.arguments[i + 1], encoding: .utf8) {
            smokeView.callAsyncJavaScript(script, arguments: [:], in: nil, in: .page) { [weak self] result in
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
        smokeView.evaluateJavaScript("JSON.stringify({title:document.title,text:document.body.innerText,canvases:document.querySelectorAll('canvas').length,ready:document.readyState})") { [weak self] result, error in
            guard let self = self else { return }
            if let error = error { self.finishSmoke(error: error.localizedDescription); return }
            if let result = result as? String {
                try? result.write(toFile: self.smokeOutput! + ".page.json", atomically: true, encoding: .utf8)
            }
            self.smokeView.takeSnapshot(with: nil) { image, error in
                if let image = image, let tiff = image.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff), let png = rep.representation(using: .png, properties: [:]) { try? png.write(to: URL(fileURLWithPath: self.smokeOutput! + ".png")) }
                self.finishSmoke(error: error?.localizedDescription)
            }
        }
    }
    var appVersion: (version: String, build: String) {
        let info = Bundle.main.infoDictionary ?? [:]
        return (info["CFBundleShortVersionString"] as? String ?? "", info["CFBundleVersion"] as? String ?? "")
    }
    func finishSmoke(error: String?) {
        guard let path = smokeOutput else { return }
        let result: [String: Any] = ["ok": error == nil, "error": error ?? "", "seconds": Date().timeIntervalSince(smokeStarted), "url": smokeView.url?.absoluteString ?? "", "language": language, "bundleID": Bundle.main.bundleIdentifier ?? "", "version": appVersion.version, "build": appVersion.build, "libraryRoot": appPaths?.library.path ?? "", "cacheRoot": appPaths?.cache.path ?? "", "fileMenu": NSApp.mainMenu?.items.dropFirst().first?.submenu?.title ?? "", "licensesMenu": NSApp.mainMenu?.items.first?.submenu?.items.contains(where: { $0.action == #selector(showLicenses) }) ?? false, "reportProblemMenu": NSApp.helpMenu?.items.contains(where: { $0.action == #selector(reportProblem) }) ?? false]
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
        } else if CommandLine.arguments.contains("--keychain-self-test") {
            // Acceptance of a signed build: a temporary entry, the value is not printed.
            let account = "self-test-\(UUID().uuidString)", value = UUID().uuidString
            let write = KeychainStore.perform(.write, account: account, value: value).status
            let read = KeychainStore.perform(.read, account: account, value: nil)
            let delete = KeychainStore.perform(.delete, account: account, value: nil).status
            let gone = KeychainStore.perform(.read, account: account, value: nil)
            let ok = write == errSecSuccess && read.status == errSecSuccess && read.value == value
                && delete == errSecSuccess && gone.status == errSecSuccess && gone.value == nil
            print("Phasta keychain: dataProtection=\(KeychainStore.dataProtectionAvailable) write=\(write) read=\(read.status) delete=\(delete) ok=\(ok)")
            exit(ok ? 0 : 1)
        } else {
            let app = NSApplication.shared, delegate = PhastaApp()
            app.delegate = delegate; app.setActivationPolicy(.regular); app.run()
        }
    }
}
