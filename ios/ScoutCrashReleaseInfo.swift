import Foundation

/// The release a KSCrash report was written by, kept in two places. KSCrash
/// writes the report's `system` section (app version and build included) empty
/// at crash time and fills it in on the next launch from the crashing run's
/// sidecar files. Those used to be deleted whenever the session had started by
/// sending an earlier report (the drain called deleteAllReports; see
/// ScoutReportDrain), which left the section empty, along with its other fields
/// (OS, device, memory). The `user` section is written by the crashing process
/// itself from in-memory user info, so the SDK records the running release
/// there too, and the reader falls back to it should the sidecars ever be
/// missing again. In memory only, so it always names the process that crashed.
/// Without a release the reader counts the crash under the release that
/// delivers it. Free of KSCrash and UIKit so it can be unit-tested with plain
/// swiftc (`make test-ios`).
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
  /// none at all, and records where the release came from in
  /// `crash.release_source` ("system" or "user_info"), so how often the
  /// fallback fires shows in the data. A system release, even a partial one,
  /// is left alone (and gets no source): the two halves must come from the
  /// same place. `out` is checked after the system section was copied in,
  /// which already dropped blank values, so a system section of blanks counts
  /// as none and takes the fallback; keep that order.
  static func applyFallback(user: [String: Any], to out: inout [String: Any]) {
    let releaseKeys = ["crash.app_version", "crash.application_version", "crash.application_build_version"]
    let hasVersion = out["crash.app_version"] != nil || out["crash.application_version"] != nil
    if hasVersion && out["crash.application_build_version"] != nil {
      out["crash.release_source"] = "system"
      return
    }
    guard releaseKeys.allSatisfy({ out[$0] == nil }),
          let version = nonBlank(user[versionKey]),
          let build = nonBlank(user[buildKey])
    else { return }
    out["crash.app_version"] = version
    out["crash.application_version"] = version
    out["crash.application_build_version"] = build
    out["crash.release_source"] = "user_info"
  }

  private static func nonBlank(_ value: Any?) -> String? {
    guard let s = value as? String else { return nil }
    let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }
}
