// SPDX-License-Identifier: GPL-3.0-or-later
// Probe of the macOS “Local Network” permission before searching for MyChron (TN3179).
// There is no public status API: we open a UDP NWConnection to a random address
// of the Wi-Fi subnet on port 9 (discard) and watch its state. For UDP, connect
// sends no packets to the network (no data is written), nothing goes
// to the device. A Network framework denial is reported as the .waiting state with
// currentPath.unsatisfiedReason == .localNetworkDenied; after “Allow”
// the system retries the connection itself and it moves to .ready.
import Foundation
import Network

/// State the shell passes to the page (`lapscope-local-network`).
enum LocalNetworkProbeState: String {
    /// Connection ready: local network access exists, the device search can proceed.
    case granted
    /// .waiting because of a policy denial: the macOS prompt is on screen or access was denied.
    /// Network framework does not distinguish these cases; the connection waits and becomes .ready on its own.
    case waiting
    /// The connection is preparing longer than usual — the system prompt is probably shown.
    case pending
    /// The probe cannot be run (no Wi-Fi IPv4, another network error): the page searches as before.
    case unavailable
    /// There was no response to the prompt within the allotted time; the probe was stopped.
    case timeout
}

enum LocalNetworkProbeLogic {
    static let port: UInt16 = 9
    /// How long to wait for .ready in .preparing before reporting `pending`.
    static let pendingDelay: TimeInterval = 0.8
    /// Lifetime limit of one probe: then `timeout`, retry via a new “Find device” click.
    static let lifetime: TimeInterval = 600

    /// Classification of the NWConnection state; nil — an intermediate state, keep waiting.
    static func classify(_ state: NWConnection.State, reason: NWPath.UnsatisfiedReason?) -> LocalNetworkProbeState? {
        switch state {
        case .ready: return .granted
        case .waiting(let error):
            return reason == .localNetworkDenied || isPolicyDenied(error) ? .waiting : .unavailable
        case .failed(let error):
            // A policy denial on failed is not retried by the system: the probe is restarted (see LocalNetworkProbe).
            return isPolicyDenied(error) ? .waiting : .unavailable
        case .setup, .preparing, .cancelled: return nil
        @unknown default: return nil
        }
    }

    /// kDNSServiceErr_PolicyDenied (-65570) — a denial marker for Bonjour/DNS paths (TN3179).
    static func isPolicyDenied(_ error: NWError) -> Bool {
        if case .dns(let code) = error { return code == -65570 }
        return false
    }

    /// Random host address in the subnet (host byte order), not equal to our own, the network or broadcast.
    /// Any subnet address will do: the permission is granted to the app, not to an address.
    static func target(address: UInt32, netmask: UInt32, random: UInt32) -> UInt32? {
        let hostBits = ~netmask
        guard netmask != 0, hostBits >= 3 else { return nil } // /31, /32: no separate foreign host
        let network = address & netmask, own = address & hostBits
        var host = random % (hostBits - 1) + 1 // 1…hostBits-1: without the network address and broadcast
        if host == own { host = host == hostBits - 1 ? 1 : host + 1 }
        return network | host
    }

    static func dotted(_ value: UInt32) -> String {
        [24, 16, 8, 0].map { String((value >> UInt32($0)) & 0xff) }.joined(separator: ".")
    }
}

/// IPv4 and interface mask (host byte order) via getifaddrs; nil — no address.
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

/// One live probe; updates arrive on the main queue until granted/unavailable/timeout or cancel().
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
                // failed is not retried by the system: a new attempt while the user is answering.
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
