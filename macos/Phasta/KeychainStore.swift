// SPDX-License-Identifier: GPL-3.0-or-later
import Foundation
import Security

/// Community refresh token in the keychain; the backend reaches it via private stdin/stdout.
///
/// The main path is the data protection keychain: access is tied to the application-identifier
/// from the provisioning profile, without a per-binary ACL and without system prompts
/// after an update. Without this entitlement (ad-hoc and Developer ID without a profile) the
/// login keychain of the same process is used. The choice is made once by a trial delete: a read
/// without the entitlement answers errSecItemNotFound rather than errSecMissingEntitlement.
/// The new service name does not overlap with the former Python backend's entry: its ACL was granted to
/// a different binary, and reading it would trigger a system prompt. The former entry is not read.
enum KeychainStore {
    static let service = "io.github.evhandel.phasta.refresh"

    enum Operation: String { case read, write, delete }

    static let dataProtectionAvailable: Bool = {
        let probe: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                    kSecAttrService as String: service,
                                    kSecAttrAccount as String: "availability-probe",
                                    kSecUseDataProtectionKeychain as String: true]
        return SecItemDelete(probe as CFDictionary) != errSecMissingEntitlement
    }()

    static func perform(_ operation: Operation, account: String, value: String?) -> (status: OSStatus, value: String?) {
        run(operation, account: account, value: value, dataProtection: dataProtectionAvailable)
    }

    private static func run(_ operation: Operation, account: String, value: String?, dataProtection: Bool) -> (status: OSStatus, value: String?) {
        var query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                    kSecAttrService as String: service,
                                    kSecAttrAccount as String: account]
        if dataProtection { query[kSecUseDataProtectionKeychain as String] = true }
        switch operation {
        case .read:
            query[kSecReturnData as String] = true
            query[kSecMatchLimit as String] = kSecMatchLimitOne
            var item: CFTypeRef?
            let status = SecItemCopyMatching(query as CFDictionary, &item)
            if status == errSecItemNotFound { return (errSecSuccess, nil) }
            guard status == errSecSuccess else { return (status, nil) }
            guard let data = item as? Data, let text = String(data: data, encoding: .utf8) else { return (errSecDecode, nil) }
            return (errSecSuccess, text)
        case .write:
            guard let value = value, !value.isEmpty else { return (errSecParam, nil) }
            let data = Data(value.utf8)
            var status = SecItemUpdate(query as CFDictionary, [kSecValueData as String: data] as CFDictionary)
            if status == errSecItemNotFound {
                var item = query
                item[kSecValueData as String] = data
                item[kSecAttrLabel as String] = "Phasta"
                // This device only: the token is not synced via iCloud and is not carried over to another Mac.
                if dataProtection { item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly }
                status = SecItemAdd(item as CFDictionary, nil)
            }
            return (status, nil)
        case .delete:
            let status = SecItemDelete(query as CFDictionary)
            return (status == errSecItemNotFound ? errSecSuccess : status, nil)
        }
    }
}
