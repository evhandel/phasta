// SPDX-License-Identifier: GPL-3.0-or-later
import Foundation

struct AppPaths {
    let library: URL
    let cache: URL
    let controllerLog: URL

    init(bundleID: String, environment: [String: String] = ProcessInfo.processInfo.environment,
         fileManager: FileManager = .default) throws {
        if let override = environment["LAPSCOPE_DATA_DIR"], !override.isEmpty {
            library = URL(fileURLWithPath: override, isDirectory: true).standardizedFileURL
            cache = environment["LAPSCOPE_CACHE_DIR"].flatMap { $0.isEmpty ? nil : URL(fileURLWithPath: $0, isDirectory: true) }
                ?? library.appendingPathComponent("cache")
            // Logging must not create a destination before atomic migration.
            controllerLog = library.deletingLastPathComponent().appendingPathComponent(library.lastPathComponent + ".controller.log")
        } else {
            library = try fileManager.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                          appropriateFor: nil, create: true).appendingPathComponent(bundleID)
            cache = try fileManager.url(for: .cachesDirectory, in: .userDomainMask,
                                        appropriateFor: nil, create: true).appendingPathComponent(bundleID)
            controllerLog = cache.appendingPathComponent("controller.log")
        }
    }

    func backendEnvironment(_ inherited: [String: String]) -> [String: String] {
        var result = inherited
        result["LAPSCOPE_DATA_DIR"] = library.path
        result["LAPSCOPE_CACHE_DIR"] = cache.path
        result["PATH"] = "/usr/bin:/bin:/usr/sbin:/sbin"
        result.removeValue(forKey: "PYTHONPATH")
        result.removeValue(forKey: "PYTHONHOME")
        return result
    }
}
