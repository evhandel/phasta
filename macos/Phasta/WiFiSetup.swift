// SPDX-License-Identifier: GPL-3.0-or-later
import AppKit
import CoreWLAN
import CoreLocation

// This feature never requests coordinate updates. Core Location authorization is
// needed by macOS 14+ for CoreWLAN SSIDs, and is requested only by the Scan action.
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
    private let passwordLabel = NSTextField(labelWithString: "")
    private let status = NSTextField(wrappingLabelWithString: "")
    private let current = NSTextField(labelWithString: "")
    private let password = NSSecureTextField()
    private let scanButton = NSButton(title: "", target: nil, action: nil)
    private let connectButton = NSButton(title: "", target: nil, action: nil)
    private let closeButton = NSButton(title: "", target: nil, action: nil)
    private let settingsButton = NSButton(title: "", target: nil, action: nil)
    private var settingsForLocation = false

    init(language: String, radio: WiFiRadioAdapter = CoreWLANRadioAdapter()) {
        self.language = language; self.radio = radio
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 650, height: 640),
                              styleMask: [.titled], backing: .buffered, defer: false)
        super.init(window: window)
        window.title = l("Подключение к Wi-Fi", "Connect to Wi-Fi")
        window.appearance = NSAppearance(named: .darkAqua)
        buildUI()
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }
    private func l(_ ru: String, _ en: String) -> String { language == "en" ? en : ru }

    private func buildUI() {
        guard let content = window?.contentView else { return }
        intro.stringValue = l(
            "Если рядом несколько сетей AiM, выберите сеть своего прибора по имени. Подключение может отключить интернет. Имена AiM/MyChron — только подсказка: проверьте сеть по прибору.",
            "If several AiM networks are nearby, choose your recorder’s network by name. Connecting may disconnect the internet. AiM/MyChron names are only hints: verify the network on your recorder.")
        scanButton.title = l("Найти сети", "Scan Networks"); scanButton.target = self; scanButton.action = #selector(scanNetworks)
        connectButton.title = l("Подключиться", "Connect"); connectButton.target = self; connectButton.action = #selector(connectNetwork)
        closeButton.title = l("Закрыть", "Close"); closeButton.target = self; closeButton.action = #selector(closeSheet); closeButton.keyEquivalent = "\u{1b}"
        settingsButton.title = l("Системные настройки…", "System Settings…"); settingsButton.target = self; settingsButton.action = #selector(openSettings)
        password.placeholderString = l("Пароль выбранной сети", "Password for selected network"); password.delegate = self
        password.setAccessibilityLabel(l("Пароль сети Wi-Fi", "Wi-Fi network password"))
        for (id, title, width) in [("network", l("Сеть", "Network"), 285.0), ("signal", "RSSI", 75.0), ("security", l("Защита", "Security"), 210.0)] {
            let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier(id)); column.title = title; column.width = width; table.addTableColumn(column)
        }
        table.dataSource = self; table.delegate = self; table.rowHeight = 27; table.allowsMultipleSelection = false; table.allowsEmptySelection = true
        table.setAccessibilityLabel(l("Доступные сети Wi-Fi", "Available Wi-Fi networks"))
        let scroll = NSScrollView(); scroll.documentView = table; scroll.hasVerticalScroller = true; scroll.borderType = .bezelBorder
        passwordLabel.stringValue = l("Пароль", "Password")
        let passwordRow = NSStackView(views: [passwordLabel, password]); passwordRow.spacing = 12
        let buttons = NSStackView(views: [scanButton, connectButton, settingsButton, closeButton]); buttons.spacing = 8
        let stack = NSStackView(views: [intro, current, scroll, passwordRow, status, buttons])
        stack.orientation = .vertical; stack.alignment = .leading; stack.spacing = 14; stack.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 20), stack.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -20),
            stack.topAnchor.constraint(equalTo: content.topAnchor, constant: 20), stack.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -20),
            intro.widthAnchor.constraint(equalTo: stack.widthAnchor), scroll.widthAnchor.constraint(equalTo: stack.widthAnchor), scroll.heightAnchor.constraint(greaterThanOrEqualToConstant: 190),
            passwordRow.widthAnchor.constraint(equalTo: stack.widthAnchor), password.widthAnchor.constraint(greaterThanOrEqualToConstant: 350),
            status.widthAnchor.constraint(equalTo: stack.widthAnchor), status.heightAnchor.constraint(greaterThanOrEqualToConstant: 60)
        ])
    }
    func present(on parent: NSWindow, language: String) {
        guard !active, let window = window, parent.attachedSheet == nil else { return }
        self.language = language
        window.title = l("Подключение к Wi-Fi", "Connect to Wi-Fi")
        intro.stringValue = l("Если рядом несколько сетей AiM, выберите сеть своего прибора по имени. Подключение может отключить интернет. Имена AiM/MyChron — только подсказка: проверьте сеть по прибору.", "If several AiM networks are nearby, choose your recorder’s network by name. Connecting may disconnect the internet. AiM/MyChron names are only hints: verify the network on your recorder.")
        scanButton.title = l("Найти сети", "Scan Networks"); connectButton.title = l("Подключиться", "Connect")
        closeButton.title = l("Закрыть", "Close"); settingsButton.title = l("Системные настройки…", "System Settings…")
        password.placeholderString = l("Пароль выбранной сети", "Password for selected network")
        password.setAccessibilityLabel(l("Пароль сети Wi-Fi", "Wi-Fi network password"))
        passwordLabel.stringValue = l("Пароль", "Password")
        table.tableColumns[0].title = l("Сеть", "Network"); table.tableColumns[2].title = l("Защита", "Security")
        table.setAccessibilityLabel(l("Доступные сети Wi-Fi", "Available Wi-Fi networks"))
        active = true; busy = false; waitingForLocation = false; settingsForLocation = false
        _ = generation.next(); clearPassword(); networks.removeAll(); table.reloadData()
        current.stringValue = l("Текущая сеть: не проверена", "Current network: not checked")
        status.stringValue = l("Нажмите «Найти сети». macOS может запросить геолокацию для показа имён сетей; координаты не запрашиваются.", "Click Scan Networks. macOS may request location access to show network names; coordinates are not requested.")
        updateControls()
        parent.beginSheet(window) { [weak self] _ in self?.clearPassword() }
    }
    private func clearPassword() {
        // Also end field editing so the secure field editor drops the old value.
        window?.makeFirstResponder(nil); password.stringValue = ""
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
            status.stringValue = l("Ожидаем решение о доступе к геолокации для имён Wi-Fi сетей…", "Waiting for location permission for Wi-Fi network names…")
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
        current.stringValue = l("Текущая сеть: имя недоступно", "Current network: name unavailable")
        switch problem {
        case .servicesDisabled: status.stringValue = l("Службы геолокации выключены в macOS. Включите их в «Конфиденциальность и безопасность → Службы геолокации» и повторите поиск.", "Location Services are disabled in macOS. Enable them in Privacy & Security → Location Services, then scan again.")
        case .restricted: status.stringValue = l("Геолокация ограничена политикой macOS. Обратитесь к администратору или подключитесь через системные настройки Wi-Fi.", "Location access is restricted by macOS policy. Contact your administrator or connect through system Wi-Fi settings.")
        default: status.stringValue = l("Phasta не разрешён доступ к геолокации, поэтому имена сетей недоступны. Разрешите доступ в настройках macOS или подключитесь через системные настройки Wi-Fi.", "Phasta is denied location access, so network names are unavailable. Allow access in macOS settings or connect through system Wi-Fi settings.")
        }
        networks.removeAll(); table.reloadData(); clearPassword(); updateControls()
    }
    private func performScan() {
        busy = true; administratorRequired = false; networks.removeAll(); table.reloadData(); updateControls()
        let operation = generation.next()
        current.stringValue = l("Текущая сеть: проверяем…", "Current network: checking…")
        status.stringValue = l("Ищем доступные сети Wi-Fi…", "Scanning available Wi-Fi networks…")
        queue.async { [weak self] in
            guard let self = self else { return }
            let result = Result { try self.radio.scan() }
            DispatchQueue.main.async {
                guard self.active, self.generation.accepts(operation) else { return }
                self.busy = false
                switch result {
                case .success(let scan):
                    self.networks = scan.networks; self.administratorRequired = scan.administratorRequired; self.table.reloadData(); self.table.deselectAll(nil)
                    self.current.stringValue = self.l("Текущая сеть: ", "Current network: ") + (scan.currentName ?? self.l("не подключена или имя недоступно", "not connected or name unavailable"))
                    self.status.stringValue = scan.networks.isEmpty ? self.l("Сети не найдены. Проверьте Wi-Fi прибора и повторите поиск.", "No networks found. Check the recorder Wi-Fi and scan again.") : self.l("Выберите сеть. ✓ — текущее подключение; ★ — имя похоже на AiM/MyChron.", "Select a network. ✓ marks the current connection; ★ marks an AiM/MyChron name hint.")
                    if !scan.networks.isEmpty && scan.networks.allSatisfy({ $0.name == nil }) {
                        self.settingsForLocation = true
                        self.status.stringValue = self.l("macOS не вернула имена сетей. Они могут быть скрыты или ограничены геолокацией. Проверьте доступ Phasta в «Службах геолокации» либо подключитесь через системные настройки Wi-Fi.", "macOS returned no network names. They may be hidden or restricted by location privacy. Check Phasta in Location Services or connect through system Wi-Fi settings.")
                    }
                    if scan.administratorRequired { self.status.stringValue += self.l(" Политика macOS требует администратора при смене сети. При отказе используйте системные настройки.", " macOS policy requires an administrator to change networks. If access is denied, use System Settings.") }
                case .failure(let error):
                    self.current.stringValue = self.l("Текущая сеть: не проверена", "Current network: not checked")
                    self.showFailure(.classify(error))
                }
                self.updateControls()
            }
        }
    }
    func numberOfRows(in tableView: NSTableView) -> Int { networks.count }
    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        let network = networks[row]
        let text: String
        switch tableColumn?.identifier.rawValue {
        case "signal": text = "\(network.rssi) dBm"
        case "security": text = network.security.title
        default: text = (network.current ? "✓ " : "") + (network.deviceHint ? "★ " : "") + (network.name ?? l("Скрытое/недоступное имя", "Hidden/unavailable name"))
        }
        let field = NSTextField(labelWithString: text); field.lineBreakMode = .byTruncatingTail
        if network.deviceHint { field.font = .boldSystemFont(ofSize: NSFont.systemFontSize) }
        field.toolTip = text; return field
    }
    func tableViewSelectionDidChange(_ notification: Notification) {
        clearPassword()
        if let network = selected {
            if !network.security.canJoin || network.name == nil {
                status.stringValue = l("Эта сеть требует подключения через системные настройки Wi-Fi (Enterprise/802.1X, неподдерживаемая защита или скрытое имя).", "Use system Wi-Fi settings for this network (Enterprise/802.1X, unsupported security or hidden name).")
            } else if network.current { status.stringValue = l("Эта сеть уже подключена. Закройте окно и запустите поиск MyChron.", "This network is already connected. Close this window and discover MyChron.") }
            else {
                settingsForLocation = false
                status.stringValue = network.security.needsPassword ? l("Введите пароль выбранной сети и нажмите «Подключиться».", "Enter the selected network password and click Connect.") : l("Нажмите «Подключиться» для выбранной открытой сети.", "Click Connect for the selected open network.")
                if administratorRequired { status.stringValue += l(" Политика macOS может потребовать администратора; при отказе используйте системные настройки.", " macOS policy may require an administrator; if denied, use System Settings.") }
            }
        }
        updateControls()
    }
    func controlTextDidChange(_ notification: Notification) { updateControls() }
    private func updateControls() {
        scanButton.isEnabled = active && !busy
        table.isEnabled = active && !busy
        let network = selected
        password.isEnabled = active && !busy && network?.security.needsPassword == true && network?.current != true
        connectButton.isEnabled = active && !busy && network?.name != nil && network?.security.canJoin == true && network?.current != true
            && (network?.security.needsPassword != true || !password.stringValue.isEmpty)
    }
    @objc private func connectNetwork() {
        guard active, !busy, let network = selected, network.name != nil, network.security.canJoin,
              !network.current, !network.security.needsPassword || !password.stringValue.isEmpty else { return }
        guard access == .allowed else { showLocationProblem(access); return }
        let secret = network.security.needsPassword ? password.stringValue : nil
        clearPassword(); busy = true; settingsForLocation = false; updateControls()
        let operation = generation.next()
        status.stringValue = l("macOS подключается к сети. Закрытие окна не отменяет начатое системное подключение.", "macOS is connecting. Closing this window does not cancel the system connection already started.")
        queue.async { [weak self] in
            guard let self = self else { return }
            let result = Result { try self.radio.associate(networkID: network.id, password: secret) }
            DispatchQueue.main.async {
                guard self.active, self.generation.accepts(operation) else { return }
                self.busy = false; self.clearPassword()
                switch result {
                case .success:
                    self.current.stringValue = self.l("Подключена сеть: ", "Associated with: ") + (network.name ?? "")
                    self.networks.removeAll(); self.table.reloadData()
                    self.status.stringValue = self.l("macOS подключилась к сети. Получение IP-адреса может занять время; готовность MyChron ещё не проверена. Закройте окно и запустите поиск прибора.", "macOS associated with the network. Getting an IP address may take time; MyChron readiness has not been checked. Close this window and discover the recorder.")
                case .failure(let error): self.showFailure(.classify(error))
                }
                self.updateControls()
            }
        }
    }
    private func showFailure(_ error: WiFiSetupFailure) {
        switch error {
        case .noInterface: status.stringValue = l("Wi-Fi адаптер не найден. Проверьте системные настройки сети.", "No Wi-Fi interface found. Check system network settings.")
        case .radioOff: status.stringValue = l("Wi-Fi выключен. Включите его в macOS и повторите поиск.", "Wi-Fi is off. Turn it on in macOS and scan again.")
        case .permission: status.stringValue = administratorRequired ? l("macOS требует права администратора для смены сети. Подключитесь через системные настройки Wi-Fi.", "macOS requires administrator rights to change networks. Connect through system Wi-Fi settings.") : l("macOS не разрешила операцию Wi-Fi. Проверьте доступ к геолокации и ограничения администратора; можно подключиться через системные настройки.", "macOS did not permit the Wi-Fi operation. Check location access and administrator restrictions, or connect through System Settings.")
        case .authentication: status.stringValue = l("Сеть отклонила аутентификацию. Проверьте пароль и повторите попытку.", "The network rejected authentication. Check the password and try again.")
        case .timeout: status.stringValue = l("Сеть не ответила вовремя. Проверьте прибор и повторите поиск.", "The network did not respond in time. Check the recorder and scan again.")
        case .unsupported: status.stringValue = l("macOS не поддержала это подключение. Используйте системные настройки Wi-Fi.", "macOS could not support this connection. Use system Wi-Fi settings.")
        case .staleNetwork: status.stringValue = l("Список сетей устарел. Повторите поиск.", "The network list is outdated. Scan again.")
        case .system(let code): status.stringValue = l("Ошибка Wi-Fi macOS (код \(code)). Повторите поиск или подключитесь через системные настройки.", "macOS Wi-Fi error (code \(code)). Scan again or connect through System Settings.")
        }
    }
    @objc private func openSettings() {
        let target = settingsForLocation ? "x-apple.systempreferences:com.apple.preference.security?Privacy_LocationServices" : "x-apple.systempreferences:com.apple.wifi-settings-extension"
        if let url = URL(string: target), !NSWorkspace.shared.open(url) {
            NSWorkspace.shared.open(URL(fileURLWithPath: "/System/Applications/System Settings.app"))
        }
    }
}
