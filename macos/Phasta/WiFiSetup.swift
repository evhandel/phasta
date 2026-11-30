// SPDX-License-Identifier: GPL-3.0-or-later
import AppKit
import CoreWLAN
import CoreLocation

// This feature never requests coordinate updates. Core Location authorization is
// needed by macOS 14+ for CoreWLAN SSIDs. It is requested only from the Wi-Fi sheet,
// which the user opens explicitly; the sheet starts scanning (and asks) on open.
enum WiFiLocationAccess: Equatable {
    case allowed, undetermined, denied, restricted, servicesDisabled
    static func classify(enabled: Bool, status: CLAuthorizationStatus) -> Self {
        guard enabled else { return .servicesDisabled }
        switch status {
        case .authorizedAlways, .authorizedWhenInUse: return .allowed
        case .notDetermined: return .undetermined
        case .restricted: return .restricted
        default: return .denied
        }
    }
}

enum WiFiSecurityKind: Equatable {
    case open, wep, wpaPersonal, wpaMixed, wpa2Personal, wpa3Personal, wpa3Transition, enterprise, unsupported
    var canJoin: Bool { self != .enterprise && self != .unsupported }
    var needsPassword: Bool { canJoin && self != .open }
    var title: String {
        switch self {
        case .open: return "Open"
        case .wep: return "WEP"
        case .wpaPersonal: return "WPA Personal"
        case .wpaMixed: return "WPA/WPA2 Personal"
        case .wpa2Personal: return "WPA2 Personal"
        case .wpa3Personal: return "WPA3 Personal"
        case .wpa3Transition: return "WPA2/WPA3 Personal"
        case .enterprise: return "Enterprise / 802.1X"
        case .unsupported: return "Unknown / unsupported"
        }
    }
    static func classify(supports: (CWSecurity) -> Bool) -> Self {
        if supports(.enterprise) || supports(.wpaEnterprise) || supports(.wpa2Enterprise)
            || supports(.wpa3Enterprise) || supports(.dynamicWEP) { return .enterprise }
        if supports(.wpa3Transition) { return .wpa3Transition }
        if supports(.wpa3Personal) { return .wpa3Personal }
        if supports(.wpaPersonalMixed) { return .wpaMixed }
        if supports(.wpa2Personal) { return .wpa2Personal }
        if supports(.wpaPersonal) || supports(.personal) { return .wpaPersonal }
        if supports(.WEP) { return .wep }
        if supports(.none) { return .open }
        return .unsupported
    }
}

struct WiFiNetworkInfo {
    let id: String
    let name: String?
    let rssi: Int
    let security: WiFiSecurityKind
    let current: Bool
    var deviceHint: Bool {
        guard let name = name else { return false }
        return name.range(of: "(^|[^a-z0-9])(aim|mychron)[a-z0-9_-]*", options: [.regularExpression, .caseInsensitive]) != nil
    }
    /// Строка списка в окне Wi-Fi: только имя сети, у текущей — «✓ ». Уровень сигнала и защита не показываются.
    var listTitle: String { (current ? "✓ " : "") + (name ?? "") }
    /// В окне показываются только сети с именем: скрытые подключаются через системные настройки.
    static func visible(_ rows: [Self]) -> [Self] { rows.filter { $0.name?.isEmpty == false } }
    static func ordered(_ rows: [Self]) -> [Self] {
        rows.sorted {
            if $0.deviceHint != $1.deviceHint { return $0.deviceHint }
            if $0.rssi != $1.rssi { return $0.rssi > $1.rssi }
            return ($0.name ?? "", $0.id) < ($1.name ?? "", $1.id)
        }
    }
}

struct WiFiScanResult {
    let networks: [WiFiNetworkInfo]
    let currentName: String?
    let administratorRequired: Bool
}

enum WiFiSetupFailure: Error, Equatable {
    case noInterface, radioOff, permission, authentication, timeout, unsupported, staleNetwork, system(Int)
    // Do not display NSError.userInfo or localizedDescription: errors can carry
    // network/credential details. UI gets controlled text and a numeric code only.
    static func classify(_ error: Error) -> Self {
        if let failure = error as? Self { return failure }
        let error = error as NSError
        guard error.domain == CWErrorDomain else { return .system(error.code) }
        switch error.code {
        case -3930: return .permission // kCWOperationNotPermittedErr
        case -3912, -3924: return .authentication // challenge failure / invalid PMK
        case -3905, -3925: return .timeout
        case -3903, -3907, -3910: return .unsupported
        default: return .system(error.code)
        }
    }
}

protocol WiFiRadioAdapter: AnyObject {
    // Both methods are blocking and must run on the controller's serial queue.
    func scan() throws -> WiFiScanResult
    func associate(networkID: String, password: String?) throws
}

final class CoreWLANRadioAdapter: WiFiRadioAdapter {
    private var scannedNetworks: [String: CWNetwork] = [:]
    private var scannedInterface: CWInterface?
    func scan() throws -> WiFiScanResult {
        scannedNetworks.removeAll(); scannedInterface = nil
        guard let interface = CWWiFiClient.shared().interface() else { throw WiFiSetupFailure.noInterface }
        guard interface.powerOn() else { throw WiFiSetupFailure.radioOff }
        let networks = try interface.scanForNetworks(withSSID: nil)
        let currentBSSID = interface.bssid()
        let rows = networks.map { network -> WiFiNetworkInfo in
            let id = UUID().uuidString
            scannedNetworks[id] = network
            return WiFiNetworkInfo(id: id, name: network.ssid, rssi: network.rssiValue,
                                   security: .classify { network.supportsSecurity($0) },
                                   current: currentBSSID != nil && network.bssid == currentBSSID)
        }
        scannedInterface = interface
        return WiFiScanResult(networks: WiFiNetworkInfo.ordered(rows), currentName: interface.ssid(),
                              administratorRequired: interface.configuration()?.requireAdministratorForAssociation ?? false)
    }
    func associate(networkID: String, password: String?) throws {
        guard let interface = scannedInterface, let network = scannedNetworks[networkID] else { throw WiFiSetupFailure.staleNetwork }
        guard interface.powerOn() else { throw WiFiSetupFailure.radioOff }
        let security = WiFiSecurityKind.classify { network.supportsSecurity($0) }
        guard network.ssid != nil, security.canJoin else { throw WiFiSetupFailure.unsupported }
        // Do not enable radio, disassociate, modify policy, save passwords or
        // commit configuration. macOS may perform its own administrator prompt.
        try interface.associate(to: network, password: security.needsPassword ? password : nil)
    }
}

/// Действие двойного клика по строке списка сетей.
enum WiFiRowAction: Equatable {
    case connect        // как нажатие «Подключиться»
    case enterPassword  // нужен пароль: фокус в поле пароля, подключение — по Return/кнопке
    case none           // текущая, Enterprise/неподдерживаемая или скрытая сеть: статус объясняет
}

/// Чистая логика выделения в списке и состояния кнопки «Подключиться» (тестируется без UI и радио).
/// Выделение сети AiM — только подсказка: подключение всегда начинается действием пользователя.
enum WiFiSelection {
    /// Строка для выделения после сканирования. `rows` — уже упорядоченный список
    /// (`WiFiNetworkInfo.ordered`). `userChoice` — имя сети, выбранной пользователем
    /// вручную в этом окне: пересканирование не сбивает выбор; если сеть пропала — без выделения.
    /// Без ручного выбора: текущая сеть AiM (чтобы Return не переключил на соседний прибор),
    /// иначе первая подключаемая AiM по порядку списка, то есть самая сильная.
    static func index(in rows: [WiFiNetworkInfo], userChoice: String?) -> Int? {
        if let choice = userChoice { return rows.firstIndex { $0.name == choice } }
        if let current = rows.firstIndex(where: { $0.current && $0.deviceHint }) { return current }
        return rows.firstIndex { $0.deviceHint && $0.security.canJoin }
    }
    static func joinable(_ network: WiFiNetworkInfo?) -> Bool {
        guard let network = network else { return false }
        return network.name != nil && network.security.canJoin && !network.current
    }
    /// `isDefault` — кнопка по умолчанию (синяя, Return): выбрана сеть, к которой можно подключиться.
    /// `enabled` — ещё и пароль введён, если он нужен. `available` — окно активно и не занято.
    static func connectButton(network: WiFiNetworkInfo?, available: Bool, passwordEntered: Bool) -> (enabled: Bool, isDefault: Bool) {
        let isDefault = available && joinable(network)
        return (isDefault && (network?.security.needsPassword != true || passwordEntered), isDefault)
    }
    static func doubleClick(network: WiFiNetworkInfo, passwordEntered: Bool) -> WiFiRowAction {
        guard joinable(network) else { return .none }
        return network.security.needsPassword && !passwordEntered ? .enterPassword : .connect
    }
}

// A late scan/association callback cannot update a closed or reopened sheet.
struct WiFiOperationGeneration {
    private(set) var value = 0
    mutating func next() -> Int { value += 1; return value }
    func accepts(_ candidate: Int) -> Bool { value == candidate }
}

final class WiFiSetupController: NSWindowController, NSTableViewDataSource, NSTableViewDelegate, CLLocationManagerDelegate, NSTextFieldDelegate {
    private let radio: WiFiRadioAdapter
    private let queue = DispatchQueue(label: "org.local.lapscope.wifi-setup", qos: .userInitiated)
    private lazy var locationManager: CLLocationManager = {
        let manager = CLLocationManager(); manager.delegate = self; return manager
    }()
    private var generation = WiFiOperationGeneration()
    private var waitingForLocation = false
    private var busy = false
    private var active = false
    private var networks: [WiFiNetworkInfo] = []
    private var administratorRequired = false
    private var language: String
    private let table = NSTableView()
    private let intro = NSTextField(wrappingLabelWithString: "")
    private let status = NSTextField(wrappingLabelWithString: "")
    private let password = NSSecureTextField()
    private let scanButton = NSButton(title: "", target: nil, action: nil)
    private let connectButton = NSButton(title: "", target: nil, action: nil)
    private let closeButton = NSButton(title: "", target: nil, action: nil)
    private let settingsButton = NSButton(title: "", target: nil, action: nil)
    private var settingsForLocation = false
    /// «Системные настройки…» видна только когда без них не обойтись (геолокация, сеть не для этого окна, ошибка).
    private var settingsNeeded = false
    /// Имя сети, выбранной пользователем вручную в этом показе окна (nil — выбора не было
    /// или выделение снято). Пересканирование восстанавливает его вместо авто-выделения AiM.
    private var userChoice: String?
    /// Выделение меняется кодом (сканирование, авто-выбор AiM): это не выбор пользователя.
    private var programmaticSelection = false
    /// Вызывается после успешного подключения, когда окно уже закрыто (App.swift запускает
    /// на странице тот же поиск прибора, что и кнопка «Найти прибор»).
    var onConnected: (() -> Void)?

    init(language: String, radio: WiFiRadioAdapter = CoreWLANRadioAdapter()) {
        self.language = language; self.radio = radio
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 440, height: 430),
                              styleMask: [.titled], backing: .buffered, defer: false)
        super.init(window: window)
        window.appearance = NSAppearance(named: .darkAqua)
        buildUI()
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }
    private func l(_ ru: String, _ en: String) -> String { language == "en" ? en : ru }

    private func localizeTexts() {
        window?.title = l("Wi-Fi прибора", "Device Wi-Fi")
        intro.stringValue = l("Выберите сеть своего MyChron.", "Choose your MyChron’s network.")
        scanButton.title = l("Обновить", "Refresh"); connectButton.title = l("Подключиться", "Connect")
        closeButton.title = l("Закрыть", "Close"); settingsButton.title = l("Системные настройки…", "System Settings…")
        password.placeholderString = l("Пароль сети", "Network password")
        password.setAccessibilityLabel(l("Пароль сети Wi-Fi", "Wi-Fi network password"))
        table.setAccessibilityLabel(l("Доступные сети Wi-Fi", "Available Wi-Fi networks"))
    }

    private func buildUI() {
        guard let content = window?.contentView else { return }
        scanButton.target = self; scanButton.action = #selector(scanNetworks)
        connectButton.target = self; connectButton.action = #selector(connectNetwork)
        closeButton.target = self; closeButton.action = #selector(closeSheet); closeButton.keyEquivalent = "\u{1b}"
        settingsButton.target = self; settingsButton.action = #selector(openSettings)
        password.delegate = self
        // Один столбец без заголовка: только имена сетей.
        let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("network")); column.resizingMask = .autoresizingMask; table.addTableColumn(column)
        table.headerView = nil; table.columnAutoresizingStyle = .firstColumnOnlyAutoresizingStyle
        table.dataSource = self; table.delegate = self; table.rowHeight = 28; table.allowsMultipleSelection = false; table.allowsEmptySelection = true
        // Двойной клик по строке = «Подключиться» (с запросом пароля, если он нужен).
        table.target = self; table.doubleAction = #selector(doubleClickRow)
        localizeTexts()
        let scroll = NSScrollView(); scroll.documentView = table; scroll.hasVerticalScroller = true; scroll.borderType = .bezelBorder
        intro.font = .systemFont(ofSize: NSFont.systemFontSize + 1, weight: .medium)
        status.textColor = .secondaryLabelColor
        // Слева — «Обновить» и при необходимости «Системные настройки…», справа — «Закрыть» и «Подключиться».
        let spacer = NSView(); spacer.setContentHuggingPriority(.init(1), for: .horizontal)
        let buttons = NSStackView(views: [scanButton, settingsButton, spacer, closeButton, connectButton]); buttons.spacing = 8
        let stack = NSStackView(views: [intro, scroll, password, status, buttons])
        stack.orientation = .vertical; stack.alignment = .leading; stack.spacing = 12; stack.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 20), stack.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -20),
            stack.topAnchor.constraint(equalTo: content.topAnchor, constant: 20), stack.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -20),
            intro.widthAnchor.constraint(equalTo: stack.widthAnchor), scroll.widthAnchor.constraint(equalTo: stack.widthAnchor), scroll.heightAnchor.constraint(greaterThanOrEqualToConstant: 220),
            password.widthAnchor.constraint(equalTo: stack.widthAnchor), status.widthAnchor.constraint(equalTo: stack.widthAnchor),
            buttons.widthAnchor.constraint(equalTo: stack.widthAnchor)
        ])
    }
    func present(on parent: NSWindow, language: String) {
        guard !active, let window = window, parent.attachedSheet == nil else { return }
        self.language = language
        localizeTexts()
        active = true; busy = false; waitingForLocation = false; settingsForLocation = false; settingsNeeded = false; userChoice = nil
        _ = generation.next(); clearPassword(); setNetworks([]); setStatus("")
        updateControls()
        parent.beginSheet(window) { [weak self] _ in self?.clearPassword() }
        // Сканирование стартует сразу; если macOS ещё не спрашивала про геолокацию (нужна для
        // имён сетей), запрос показывается сейчас, а после «Разрешить» поиск продолжается сам.
        scanNetworks()
    }
    /// Замена списка и выделения кодом: не считается выбором пользователя.
    private func setNetworks(_ rows: [WiFiNetworkInfo], select index: Int? = nil) {
        programmaticSelection = true
        defer { programmaticSelection = false }
        networks = rows; table.reloadData()
        if let index = index, rows.indices.contains(index) {
            table.selectRowIndexes(IndexSet(integer: index), byExtendingSelection: false); table.scrollRowToVisible(index)
        } else { table.deselectAll(nil) }
        if index != nil { describeSelection(automatic: userChoice == nil) }
    }
    private func clearPassword() {
        // Also end field editing so the secure field editor drops the old value.
        window?.makeFirstResponder(nil); password.stringValue = ""
    }
    /// Строка статуса видна только с текстом: ход поиска/подключения и проблемы. `settings` — нужна ли
    /// кнопка «Системные настройки…».
    private func setStatus(_ text: String, settings: Bool = false) {
        status.stringValue = text; status.isHidden = text.isEmpty
        settingsNeeded = settings; settingsButton.isHidden = !settings
    }
    @objc private func closeSheet() {
        guard let window = window else { return }
        active = false; waitingForLocation = false; _ = generation.next(); clearPassword()
        window.sheetParent?.endSheet(window); window.orderOut(nil)
    }
    private var selected: WiFiNetworkInfo? {
        let row = table.selectedRow
        return networks.indices.contains(row) ? networks[row] : nil
    }
    private var access: WiFiLocationAccess {
        .classify(enabled: CLLocationManager.locationServicesEnabled(), status: locationManager.authorizationStatus)
    }
    @objc private func scanNetworks() {
        guard active, !busy else { return }
        clearPassword(); settingsForLocation = false
        switch access {
        case .allowed: performScan()
        case .undetermined:
            waitingForLocation = true; busy = true; updateControls()
            setStatus(l("Ждём разрешения на геолокацию…", "Waiting for location permission…"))
            locationManager.requestWhenInUseAuthorization()
        case let blocked: showLocationProblem(blocked)
        }
    }
    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        guard active, waitingForLocation else { return }
        let value = access
        guard value != .undetermined else { return }
        waitingForLocation = false; busy = false
        if value == .allowed { performScan() } else { showLocationProblem(value) }
    }
    private func showLocationProblem(_ problem: WiFiLocationAccess) {
        busy = false; settingsForLocation = true
        setNetworks([])
        switch problem {
        case .servicesDisabled: setStatus(l("Службы геолокации выключены. Без них macOS не показывает имена сетей.", "Location Services are off, so macOS hides network names."), settings: true)
        case .restricted: setStatus(l("Геолокация ограничена администратором. Подключитесь в Системных настройках.", "Location is restricted by your administrator. Connect in System Settings."), settings: true)
        default: setStatus(l("Разрешите Phasta геолокацию — без неё macOS не показывает имена сетей.", "Allow Phasta to use Location — macOS hides network names without it."), settings: true)
        }
        clearPassword(); updateControls()
    }
    private func performScan() {
        busy = true; administratorRequired = false; setNetworks([]); updateControls()
        let operation = generation.next()
        setStatus(l("Ищем сети…", "Scanning…"))
        queue.async { [weak self] in
            guard let self = self else { return }
            let result = Result { try self.radio.scan() }
            DispatchQueue.main.async {
                guard self.active, self.generation.accepts(operation) else { return }
                self.busy = false
                switch result {
                case .success(let scan):
                    self.administratorRequired = scan.administratorRequired
                    let shown = WiFiNetworkInfo.visible(scan.networks)
                    if !scan.networks.isEmpty && shown.isEmpty {
                        // Сети есть, но macOS не отдала имён — обычно это доступ к геолокации.
                        self.settingsForLocation = true
                        self.setStatus(self.l("macOS не показывает имена сетей. Проверьте доступ Phasta к геолокации.", "macOS hides the network names. Check Phasta’s Location access."), settings: true)
                    } else {
                        self.setStatus(shown.isEmpty ? self.l("Сети не найдены. Включите Wi-Fi на MyChron и нажмите «Обновить».", "No networks found. Turn on Wi-Fi on the MyChron and click Refresh.") : "")
                    }
                    // Выделение: ручной выбор пользователя сохраняется, иначе — сеть AiM (без подключения).
                    let index = WiFiSelection.index(in: shown, userChoice: self.userChoice)
                    self.setNetworks(shown, select: index)
                    self.updateControls()
                    // Авто-выделенной сети нужен пароль: фокус в поле, Return затем = «Подключиться».
                    if index != nil, self.userChoice == nil, WiFiSelection.joinable(self.selected), self.selected?.security.needsPassword == true {
                        self.window?.makeFirstResponder(self.password)
                    }
                case .failure(let error):
                    self.showFailure(.classify(error))
                }
                self.updateControls()
            }
        }
    }
    func numberOfRows(in tableView: NSTableView) -> Int { networks.count }
    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        let network = networks[row]
        let text = network.listTitle
        let field = NSTextField(labelWithString: text); field.lineBreakMode = .byTruncatingTail
        if network.deviceHint { field.font = .boldSystemFont(ofSize: NSFont.systemFontSize) }
        field.toolTip = text; return field
    }
    func tableViewSelectionDidChange(_ notification: Notification) {
        // Изменения кодом (сканирование, авто-выбор AiM) описывает setNetworks.
        guard !programmaticSelection else { return }
        // Выбор пользователя (или снятие выделения) переживает пересканирование.
        userChoice = selected?.name
        clearPassword(); describeSelection(automatic: false); updateControls()
    }
    /// Статус для выделенной сети — только когда «Подключиться» недоступна. `automatic` — выделено
    /// приложением по имени AiM/MyChron (выделение видно в списке, отдельного текста нет).
    private func describeSelection(automatic: Bool) {
        guard let network = selected else { return }
        if !network.security.canJoin || network.name == nil {
            setStatus(l("Эту сеть подключите в Системных настройках.", "Connect to this network in System Settings."), settings: true)
        } else if network.current { setStatus(l("Уже подключено.", "Already connected.")) }
        else { settingsForLocation = false; setStatus("") }
    }
    func controlTextDidChange(_ notification: Notification) { updateControls() }
    private func updateControls() {
        scanButton.isEnabled = active && !busy
        table.isEnabled = active && !busy
        let network = selected
        let needsPassword = network?.security.needsPassword == true && network?.current != true && network?.security.canJoin == true
        password.isHidden = !needsPassword; password.isEnabled = active && !busy && needsPassword
        // Выбрана подключаемая сеть — «Подключиться» становится кнопкой по умолчанию (синяя, Return).
        let state = WiFiSelection.connectButton(network: network, available: active && !busy, passwordEntered: !password.stringValue.isEmpty)
        connectButton.isEnabled = state.enabled
        connectButton.keyEquivalent = state.isDefault ? "\r" : ""
    }
    @objc private func doubleClickRow() {
        let row = table.clickedRow
        guard active, !busy, networks.indices.contains(row) else { return }
        if table.selectedRow != row { table.selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false) }
        switch WiFiSelection.doubleClick(network: networks[row], passwordEntered: !password.stringValue.isEmpty) {
        case .connect: connectNetwork()
        case .enterPassword: window?.makeFirstResponder(password) // статус уже просит ввести пароль
        case .none: break // статус выбранной сети объясняет, почему подключение недоступно
        }
    }
    @objc private func connectNetwork() {
        guard active, !busy, let network = selected, network.name != nil, network.security.canJoin,
              !network.current, !network.security.needsPassword || !password.stringValue.isEmpty else { return }
        guard access == .allowed else { showLocationProblem(access); return }
        let secret = network.security.needsPassword ? password.stringValue : nil
        clearPassword(); busy = true; settingsForLocation = false; updateControls()
        let operation = generation.next()
        setStatus(l("Подключаемся…", "Connecting…"))
        queue.async { [weak self] in
            guard let self = self else { return }
            let result = Result { try self.radio.associate(networkID: network.id, password: secret) }
            DispatchQueue.main.async {
                guard self.active, self.generation.accepts(operation) else { return }
                self.busy = false; self.clearPassword()
                switch result {
                case .success:
                    // Association ещё не означает IP-адрес и готовность MyChron: окно закрывается,
                    // а страница ждёт адрес и запускает поиск прибора (см. onConnected).
                    self.closeSheet()
                    self.onConnected?()
                    return
                case .failure(let error): self.showFailure(.classify(error)) // окно остаётся открытым
                }
                self.updateControls()
            }
        }
    }
    private func showFailure(_ error: WiFiSetupFailure) {
        switch error {
        case .noInterface: setStatus(l("Wi-Fi адаптер не найден.", "No Wi-Fi interface found."), settings: true)
        case .radioOff: setStatus(l("Wi-Fi выключен. Включите его и нажмите «Обновить».", "Wi-Fi is off. Turn it on and click Refresh."))
        case .permission: setStatus(administratorRequired ? l("Для смены сети нужен администратор. Подключитесь в Системных настройках.", "Changing networks needs an administrator. Connect in System Settings.") : l("macOS не разрешила подключение. Подключитесь в Системных настройках.", "macOS did not allow the connection. Connect in System Settings."), settings: true)
        case .authentication: setStatus(l("Неверный пароль.", "Wrong password."))
        case .timeout: setStatus(l("Сеть не ответила. Проверьте MyChron и повторите.", "The network did not respond. Check the MyChron and try again."))
        case .unsupported: setStatus(l("Эту сеть подключите в Системных настройках.", "Connect to this network in System Settings."), settings: true)
        case .staleNetwork: setStatus(l("Список устарел. Нажмите «Обновить».", "The list is out of date. Click Refresh."))
        case .system(let code): setStatus(l("Ошибка Wi-Fi (код \(code)). Повторите или подключитесь в Системных настройках.", "Wi-Fi error (code \(code)). Try again or connect in System Settings."), settings: true)
        }
    }
    @objc private func openSettings() {
        let target = settingsForLocation ? "x-apple.systempreferences:com.apple.preference.security?Privacy_LocationServices" : "x-apple.systempreferences:com.apple.wifi-settings-extension"
        if let url = URL(string: target), !NSWorkspace.shared.open(url) {
            NSWorkspace.shared.open(URL(fileURLWithPath: "/System/Applications/System Settings.app"))
        }
    }
}
