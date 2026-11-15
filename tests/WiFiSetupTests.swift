// SPDX-License-Identifier: GPL-3.0-or-later
// Pure native tests: no CoreWLAN client, scan, association, location manager or UI.
import Foundation
import CoreWLAN
import CoreLocation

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

        let nearby = WiFiNetworkInfo.ordered([
            WiFiNetworkInfo(id: "aim-1", name: "AiM-123", rssi: -70, security: .open, current: false),
            WiFiNetworkInfo(id: "aim-2", name: "AiM-456", rssi: -30, security: .open, current: false),
            WiFiNetworkInfo(id: "aim-3", name: "AiM-789", rssi: -50, security: .open, current: true)
        ])
        assert(Set(nearby.map { $0.name! }) == Set(["AiM-123", "AiM-456", "AiM-789"]))
        assert(nearby.filter { $0.current }.map { $0.name! } == ["AiM-789"])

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

        print("WiFiSetup: permission, security, ordering, errors and generation tests passed; no radio or location access.")
    }
}
