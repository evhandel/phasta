// SPDX-License-Identifier: GPL-3.0-or-later
// Проба разрешения macOS «Локальная сеть» перед поиском MyChron (TN3179).
// Публичного API статуса нет: открываем UDP NWConnection к случайному адресу
// подсети Wi-Fi на порт 9 (discard) и смотрим её состояние. Для UDP connect
// не отправляет в сеть ни одного пакета (данные не пишутся), прибору ничего
// не уходит. Отказ Network framework сообщает состоянием .waiting с
// currentPath.unsatisfiedReason == .localNetworkDenied; после «Разрешить»
// система сама повторяет соединение и оно переходит в .ready.
import Foundation
import Network

/// Состояние, которое оболочка передаёт странице (`lapscope-local-network`).
enum LocalNetworkProbeState: String {
    /// Соединение готово: доступ к локальной сети есть, можно искать прибор.
    case granted
    /// .waiting из-за запрета политики: запрос macOS на экране или доступ отклонён.
    /// Network framework эти случаи не различает; соединение ждёт и само станет .ready.
    case waiting
    /// Соединение подготавливается дольше обычного — вероятно, показан системный запрос.
    case pending
    /// Пробу не выполнить (нет IPv4 Wi-Fi, другая сетевая ошибка): страница ищет как раньше.
    case unavailable
    /// Ответа на запрос так и не было за отведённое время; проба остановлена.
    case timeout
}

enum LocalNetworkProbeLogic {
    static let port: UInt16 = 9
    /// Сколько ждать .ready в .preparing, прежде чем сообщить `pending`.
    static let pendingDelay: TimeInterval = 0.8
    /// Предел жизни одной пробы: потом `timeout`, повтор — новой кнопкой «Найти прибор».
    static let lifetime: TimeInterval = 600

    /// Классификация состояния NWConnection; nil — промежуточное состояние, ждать дальше.
    static func classify(_ state: NWConnection.State, reason: NWPath.UnsatisfiedReason?) -> LocalNetworkProbeState? {
        switch state {
        case .ready: return .granted
        case .waiting(let error):
            return reason == .localNetworkDenied || isPolicyDenied(error) ? .waiting : .unavailable
        case .failed(let error):
            // Отказ политики на failed не повторяется системой: проба перезапускается (см. LocalNetworkProbe).
            return isPolicyDenied(error) ? .waiting : .unavailable
        case .setup, .preparing, .cancelled: return nil
        @unknown default: return nil
        }
    }

    /// kDNSServiceErr_PolicyDenied (-65570) — признак отказа для Bonjour/DNS-путей (TN3179).
    static func isPolicyDenied(_ error: NWError) -> Bool {
        if case .dns(let code) = error { return code == -65570 }
        return false
    }

    /// Случайный адрес узла в подсети (host-порядок байт), не равный своему, сети и broadcast.
    /// Любой адрес подсети годится: разрешение выдаётся приложению, а не адресу.
    static func target(address: UInt32, netmask: UInt32, random: UInt32) -> UInt32? {
        let hostBits = ~netmask
        guard netmask != 0, hostBits >= 3 else { return nil } // /31, /32: нет отдельного чужого узла
        let network = address & netmask, own = address & hostBits
        var host = random % (hostBits - 1) + 1 // 1…hostBits-1: без адреса сети и broadcast
        if host == own { host = host == hostBits - 1 ? 1 : host + 1 }
        return network | host
    }

    static func dotted(_ value: UInt32) -> String {
        [24, 16, 8, 0].map { String((value >> UInt32($0)) & 0xff) }.joined(separator: ".")
    }
}

/// IPv4 и маска интерфейса (host-порядок байт) через getifaddrs; nil — адреса нет.
func interfaceIPv4(_ name: String) -> (address: UInt32, netmask: UInt32)? {
    var list: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&list) == 0, let first = list else { return nil }
    defer { freeifaddrs(list) }
    for entry in sequence(first: first, next: { $0.pointee.ifa_next }) {
        let item = entry.pointee
        guard String(cString: item.ifa_name) == name, let address = item.ifa_addr, let mask = item.ifa_netmask,
              address.pointee.sa_family == UInt8(AF_INET) else { continue }
        func value(_ pointer: UnsafeMutablePointer<sockaddr>) -> UInt32 {
            pointer.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { UInt32(bigEndian: $0.pointee.sin_addr.s_addr) }
        }
        return (value(address), value(mask))
    }
    return nil
}

/// Одна живая проба; обновления приходят на main queue, пока не granted/unavailable/timeout или cancel().
final class LocalNetworkProbe {
    private let queue = DispatchQueue(label: "io.github.evhandel.phasta.local-network-probe", qos: .userInitiated)
    private var connection: NWConnection?
    private var host: String?
    private var last: LocalNetworkProbeState?
    private var finished = false
    private var generation = 0
    private let update: (LocalNetworkProbeState) -> Void

    init(update: @escaping (LocalNetworkProbeState) -> Void) { self.update = update }

    func start(interface: String?) {
        queue.async { [self] in
            guard let interface = interface, let ipv4 = interfaceIPv4(interface),
                  let target = LocalNetworkProbeLogic.target(address: ipv4.address, netmask: ipv4.netmask, random: UInt32.random(in: 0...UInt32.max)) else {
                return report(.unavailable)
            }
            host = LocalNetworkProbeLogic.dotted(target)
            queue.asyncAfter(deadline: .now() + LocalNetworkProbeLogic.lifetime) { [weak self] in self?.report(.timeout) }
            connect()
        }
    }

    func cancel() {
        queue.async { [self] in finished = true; connection?.cancel(); connection = nil }
    }

    private func connect() {
        guard !finished, let host = host, let port = NWEndpoint.Port(rawValue: LocalNetworkProbeLogic.port) else { return }
        generation += 1
        let current = generation
        let connection = NWConnection(host: NWEndpoint.Host(host), port: port, using: .udp)
        self.connection = connection
        connection.stateUpdateHandler = { [weak self, weak connection] state in
            guard let self = self, current == self.generation, let connection = connection else { return }
            guard let result = LocalNetworkProbeLogic.classify(state, reason: connection.currentPath?.unsatisfiedReason) else { return }
            if case .failed = state, result == .waiting {
                // failed не повторяется системой: новая попытка, пока пользователь отвечает.
                connection.cancel()
                self.queue.asyncAfter(deadline: .now() + 1) { [weak self] in self?.connect() }
            }
            self.report(result)
        }
        connection.start(queue: queue)
        queue.asyncAfter(deadline: .now() + LocalNetworkProbeLogic.pendingDelay) { [weak self] in
            guard let self = self, current == self.generation, self.last == nil else { return }
            self.report(.pending)
        }
    }

    private func report(_ state: LocalNetworkProbeState) {
        guard !finished, state != last else { return }
        last = state
        if [.granted, .unavailable, .timeout].contains(state) {
            finished = true; connection?.cancel(); connection = nil
        }
        DispatchQueue.main.async { self.update(state) }
    }
}
