// SPDX-License-Identifier: GPL-3.0-or-later
import Foundation
import Security

/// Refresh-токен сообщества в связке ключей; backend обращается сюда через приватный stdin/stdout.
///
/// Основной путь — data protection keychain: доступ привязан к application-identifier
/// из provisioning-профиля, без ACL конкретного бинарника и без системных запросов
/// после обновления. Без этого entitlement (ad-hoc и Developer ID без профиля) используется
/// login keychain того же процесса. Выбор делается один раз пробным удалением: чтение
/// без entitlement отвечает не errSecMissingEntitlement, а errSecItemNotFound.
/// Новое имя сервиса не пересекается с записью прежнего Python-backend: её ACL выдан
/// другому бинарнику, и чтение вызвало бы системный запрос. Прежняя запись не читается.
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
                // Только это устройство: токен не синхронизируется через iCloud и не попадает в перенос на другой Mac.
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
