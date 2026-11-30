// SPDX-License-Identifier: GPL-3.0-or-later
// Pure native tests: no CoreWLAN client, scan, association, location manager or UI.
import Foundation
import CoreWLAN
import CoreLocation
import Network

@main
enum WiFiSetupTests {
    static func main() {
        assert(WiFiLocationAccess.classify(enabled: false, status: .authorizedAlways) == .servicesDisabled)
        assert(WiFiLocationAccess.classify(enabled: true, status: .notDetermined) == .undetermined)
        assert(WiFiLocationAccess.classify(enabled: true, status: .denied) == .denied)
        assert(WiFiLocationAccess.classify(enabled: true, status: .restricted) == .restricted)
        assert(WiFiLocationAccess.classify(enabled: true, status: .authorizedAlways) == .allowed)

        func classify(_ supported: [CWSecurity]) -> WiFiSecurityKind {
            WiFiSecurityKind.classify { supported.contains($0) }
        }
        assert(classify([.none]) == .open)
        assert(classify([.WEP]) == .wep)
        assert(classify([.wpaPersonal]) == .wpaPersonal)
        assert(classify([.wpaPersonalMixed, .wpa2Personal]) == .wpaMixed)
        assert(classify([.wpa3Transition, .wpa2Personal, .wpa3Personal]) == .wpa3Transition)
        assert(classify([.wpa2Personal]) == .wpa2Personal)
        assert(classify([.wpa3Personal]) == .wpa3Personal)
        assert(classify([.wpa2Enterprise, .wpa2Personal]) == .enterprise)
        assert(classify([.dynamicWEP]) == .enterprise)
        assert(classify([]) == .unsupported)
        assert(!WiFiSecurityKind.enterprise.canJoin && !WiFiSecurityKind.unsupported.canJoin)
        assert(WiFiSecurityKind.wep.canJoin && WiFiSecurityKind.wep.needsPassword)
        assert(WiFiSecurityKind.open.canJoin && !WiFiSecurityKind.open.needsPassword)

        let rows = [
            WiFiNetworkInfo(id: "office", name: "Office", rssi: -20, security: .enterprise, current: true),
            WiFiNetworkInfo(id: "aim", name: "AiM123", rssi: -80, security: .wpa2Personal, current: false),
            WiFiNetworkInfo(id: "mychron", name: "MYCHRON_6", rssi: -40, security: .open, current: false),
            WiFiNetworkInfo(id: "unrelated", name: "Claim", rssi: -30, security: .open, current: false),
            WiFiNetworkInfo(id: "hidden", name: nil, rssi: -70, security: .unsupported, current: false)
        ]
        assert(!rows[0].deviceHint && !rows[3].deviceHint && !rows[4].deviceHint)
        let ordered = WiFiNetworkInfo.ordered(rows)
        assert(ordered.map { $0.id } == ["mychron", "aim", "office", "unrelated", "hidden"])
        assert(ordered.count == rows.count) // Never filter other visible networks.
        assert(ordered.first(where: { $0.current })?.id == "office")
        // The window shows names only: the current network gets “✓ ”, no signal or security; nameless networks are hidden.
        assert(rows[0].listTitle == "✓ Office" && rows[1].listTitle == "AiM123")
        assert(!rows[1].listTitle.contains("dBm") && !rows[1].listTitle.contains("WPA"))
        assert(WiFiNetworkInfo.visible(ordered).map { $0.id } == ["mychron", "aim", "office", "unrelated"])
        assert(WiFiNetworkInfo.visible([WiFiNetworkInfo(id: "e", name: "", rssi: -10, security: .open, current: false)]).isEmpty)

        let nearby = WiFiNetworkInfo.ordered([
            WiFiNetworkInfo(id: "aim-1", name: "AiM-123", rssi: -70, security: .open, current: false),
            WiFiNetworkInfo(id: "aim-2", name: "AiM-456", rssi: -30, security: .open, current: false),
            WiFiNetworkInfo(id: "aim-3", name: "AiM-789", rssi: -50, security: .open, current: true)
        ])
        assert(Set(nearby.map { $0.name! }) == Set(["AiM-123", "AiM-456", "AiM-789"]))
        assert(nearby.filter { $0.current }.map { $0.name! } == ["AiM-789"])

        // Selection after a scan: AiM is selected automatically but not connected.
        func net(_ id: String, _ name: String?, _ rssi: Int, _ security: WiFiSecurityKind = .wpa2Personal, current: Bool = false) -> WiFiNetworkInfo {
            WiFiNetworkInfo(id: id, name: name, rssi: rssi, security: security, current: current)
        }
        let scan1 = WiFiNetworkInfo.ordered([
            net("office", "Office", -20, current: true), net("weak", "AiM-111", -75), net("strong", "aim_222", -45), net("other", "Cafe", -30, .open)
        ])
        assert(WiFiSelection.index(in: scan1, userChoice: nil).map { scan1[$0].id } == "strong") // several AiM — the strongest
        assert(WiFiSelection.index(in: [net("x", "Office", -20), net("h", nil, -30)], userChoice: nil) == nil) // no AiM — no selection
        assert(WiFiSelection.index(in: [], userChoice: nil) == nil && WiFiSelection.index(in: [], userChoice: "AiM-111") == nil)
        let lower = [net("l", "mychron6-77", -60)]
        assert(WiFiSelection.index(in: lower, userChoice: nil) == 0) // case does not matter
        // An Enterprise network named AiM is not selected (cannot connect from the window).
        let enterpriseAiM = WiFiNetworkInfo.ordered([net("e", "AiM-ent", -20, .enterprise), net("ok", "AiM-ok", -70)])
        assert(WiFiSelection.index(in: enterpriseAiM, userChoice: nil).map { enterpriseAiM[$0].id } == "ok")
        // The Mac is already on an AiM network — that one is selected, not a stronger neighbouring device.
        let onAiM = WiFiNetworkInfo.ordered([net("near", "AiM-near", -30), net("mine", "AiM-mine", -60, current: true)])
        assert(WiFiSelection.index(in: onAiM, userChoice: nil).map { onAiM[$0].id } == "mine")
        // A manual choice survives a rescan (new IDs and order), even if an AiM is nearby.
        let rescan = WiFiNetworkInfo.ordered([net("n1", "aim_222", -40), net("n2", "Cafe", -35, .open), net("n3", "AiM-111", -70)])
        assert(WiFiSelection.index(in: rescan, userChoice: "Cafe").map { rescan[$0].name } == "Cafe")
        assert(WiFiSelection.index(in: rescan, userChoice: "AiM-111").map { rescan[$0].name } == "AiM-111")
        assert(WiFiSelection.index(in: rescan, userChoice: "Gone") == nil) // the selected network disappeared — no substitution with AiM

        // “Connect” button: default (Return, blue) only when a connectable network is selected.
        typealias S = WiFiSelection
        assert(S.connectButton(network: nil, available: true, passwordEntered: false) == (false, false))
        assert(S.connectButton(network: net("o", "Open", -40, .open), available: true, passwordEntered: false) == (true, true))
        assert(S.connectButton(network: net("p", "AiM-1", -40), available: true, passwordEntered: false) == (false, true))
        assert(S.connectButton(network: net("p", "AiM-1", -40), available: true, passwordEntered: true) == (true, true))
        assert(S.connectButton(network: net("p", "AiM-1", -40), available: false, passwordEntered: true) == (false, false)) // scanning/connecting in progress
        assert(S.connectButton(network: net("c", "AiM-1", -40, current: true), available: true, passwordEntered: true) == (false, false))
        assert(S.connectButton(network: net("e", "Corp", -40, .enterprise), available: true, passwordEntered: true) == (false, false))
        assert(S.connectButton(network: net("h", nil, -40, .open), available: true, passwordEntered: false) == (false, false))
        // Double click = “Connect”; without a password — the password field first.
        assert(S.doubleClick(network: net("o", "Open", -40, .open), passwordEntered: false) == .connect)
        assert(S.doubleClick(network: net("p", "AiM-1", -40), passwordEntered: false) == .enterPassword)
        assert(S.doubleClick(network: net("p", "AiM-1", -40), passwordEntered: true) == .connect)
        assert(S.doubleClick(network: net("c", "AiM-1", -40, current: true), passwordEntered: true) == .none)
        assert(S.doubleClick(network: net("e", "Corp", -40, .enterprise), passwordEntered: true) == .none)

        let sensitiveDetails = [NSLocalizedDescriptionKey: "credential-must-not-appear"]
        assert(WiFiSetupFailure.classify(NSError(domain: CWErrorDomain, code: -3930, userInfo: sensitiveDetails)) == .permission)
        assert(WiFiSetupFailure.classify(NSError(domain: CWErrorDomain, code: -3912)) == .authentication)
        assert(WiFiSetupFailure.classify(NSError(domain: CWErrorDomain, code: -3924)) == .authentication)
        assert(WiFiSetupFailure.classify(NSError(domain: CWErrorDomain, code: -3905)) == .timeout)
        assert(WiFiSetupFailure.classify(NSError(domain: CWErrorDomain, code: -3903)) == .unsupported)
        assert(WiFiSetupFailure.classify(NSError(domain: "other", code: -3930)) == .system(-3930))
        assert(WiFiSetupFailure.classify(WiFiSetupFailure.radioOff) == .radioOff)

        var generation = WiFiOperationGeneration()
        let beforeClose = generation.next()
        assert(generation.accepts(beforeClose))
        _ = generation.next() // Closing the sheet invalidates an in-flight callback.
        assert(!generation.accepts(beforeClose))
        let reopened = generation.next()
        assert(generation.accepts(reopened) && !generation.accepts(beforeClose))

        // “Local Network” probe: classification and address choice only, no connections.
        typealias Probe = LocalNetworkProbeLogic
        assert(Probe.classify(.ready, reason: nil) == .granted)
        assert(Probe.classify(.waiting(.posix(.EHOSTUNREACH)), reason: .localNetworkDenied) == .waiting)
        assert(Probe.classify(.waiting(.dns(-65570)), reason: nil) == .waiting) // kDNSServiceErr_PolicyDenied
        assert(Probe.classify(.waiting(.posix(.ENETDOWN)), reason: .notAvailable) == .unavailable)
        assert(Probe.classify(.failed(.dns(-65570)), reason: nil) == .waiting)
        assert(Probe.classify(.failed(.posix(.ECONNREFUSED)), reason: nil) == .unavailable)
        for state: NWConnection.State in [.setup, .preparing, .cancelled] { assert(Probe.classify(state, reason: nil) == nil) }
        let mask24: UInt32 = 0xffff_ff00, own: UInt32 = 0x0a00_0002 // 10.0.0.2/24
        for random in [0, 1, 2, 253, 254, 255, UInt32.max, 123_456] as [UInt32] {
            let target = Probe.target(address: own, netmask: mask24, random: random)!
            assert(target & mask24 == own & mask24 && target != own)
            assert(target & ~mask24 != 0 && target & ~mask24 != ~mask24) // Not the network address and not broadcast.
        }
        assert(Probe.target(address: own, netmask: 0xffff_fffe, random: 7) == nil)
        assert(Probe.target(address: own, netmask: 0xffff_ffff, random: 7) == nil)
        assert(Probe.target(address: own, netmask: 0, random: 7) == nil)
        assert(Probe.dotted(0x0a00_0001) == "10.0.0.1")
        assert(Probe.port == 9 && Probe.pendingDelay < 2)

        print("WiFiSetup: permission, security, ordering, selection, connect button, errors, generation and local network probe tests passed; no radio, location or network access.")
    }
}
