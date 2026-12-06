import Foundation

/// The release a KSCrash report was written by, kept in two places. KSCrash's
/// `system` section names it (CFBundleShortVersionString / CFBundleVersion),
/// but a report can arrive without that section; one did in testing, first
/// crash after an install, not reproduced since. The SDK also records the
/// running release in KSCrash's user info at install, which the report keeps,
/// and the reader falls back to it. Without a release the reader counts the
/// crash under the release that delivers it. Free of KSCrash and UIKit so it
/// can be unit-tested with plain swiftc (`make test-ios`).
enum ScoutCrashReleaseInfo {
  static let versionKey = "scout.app_version"
  static let buildKey = "scout.app_build"
  static let internalKeys: Set<String> = [versionKey, buildKey]

  /// User info naming the running release; empty unless both parts are known.
  static func userInfo(fromBundleInfo info: [String: Any]?) -> [String: Any] {
    guard let version = nonBlank(info?["CFBundleShortVersionString"]),
          let build = nonBlank(info?["CFBundleVersion"])
    else { return [:] }
    return [versionKey: version, buildKey: build]
  }

  /// Fills the report's release from user info when the system section gave
  /// none at all. A system release, even a partial one, is left alone: the
  /// two halves must come from the same place.
  static func applyFallback(user: [String: Any], to out: inout [String: Any]) {
    let releaseKeys = ["crash.app_version", "crash.application_version", "crash.application_build_version"]
    guard releaseKeys.allSatisfy({ out[$0] == nil }),
          let version = nonBlank(user[versionKey]),
          let build = nonBlank(user[buildKey])
    else { return }
    out["crash.app_version"] = version
    out["crash.application_version"] = version
    out["crash.application_build_version"] = build
  }

  private static func nonBlank(_ value: Any?) -> String? {
    guard let s = value as? String else { return nil }
    let trimmed = s.trimmingCharacters(in: .whitespaces)
    return trimmed.isEmpty ? nil : trimmed
  }
}
