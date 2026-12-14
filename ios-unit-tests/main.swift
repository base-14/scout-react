// Unit tests for the KSCrash-free parts of the iOS crash module, compiled
// with plain swiftc (no Xcode project, no KSCrash): `make test-ios`.
import Foundation

var failures = 0
func check(_ condition: Bool, _ name: String, file: StaticString = #filePath, line: UInt = #line) {
  if condition {
    print("ok   \(name)")
  } else {
    failures += 1
    print("FAIL \(name) (\(file):\(line))")
  }
}

// The running release, recorded in KSCrash's user info at install.
let info: [String: Any] = ["CFBundleShortVersionString": "1.4.0", "CFBundleVersion": "77"]
let recorded = ScoutCrashReleaseInfo.userInfo(fromBundleInfo: info)
check(recorded[ScoutCrashReleaseInfo.versionKey] as? String == "1.4.0", "records the version")
check(recorded[ScoutCrashReleaseInfo.buildKey] as? String == "77", "records the build")
check(ScoutCrashReleaseInfo.userInfo(fromBundleInfo: nil).isEmpty, "records nothing without an Info.plist")
check(
  ScoutCrashReleaseInfo.userInfo(fromBundleInfo: ["CFBundleShortVersionString": " ", "CFBundleVersion": "77"]).isEmpty,
  "records nothing unless both version and build are known")

// A report without its `system` section takes the release from user info.
var missing: [String: Any] = ["crash.type": "kscrash"]
ScoutCrashReleaseInfo.applyFallback(user: recorded, to: &missing)
check(missing["crash.app_version"] as? String == "1.4.0", "fills crash.app_version")
check(missing["crash.application_version"] as? String == "1.4.0", "fills crash.application_version")
check(missing["crash.application_build_version"] as? String == "77", "fills crash.application_build_version")
check(missing["crash.release_source"] as? String == "user_info", "marks a release taken from user info")

// The system section, written by the crashing process, wins.
var present: [String: Any] = [
  "crash.app_version": "1.3.0", "crash.application_version": "1.3.0", "crash.application_build_version": "70",
]
ScoutCrashReleaseInfo.applyFallback(user: recorded, to: &present)
check(present["crash.app_version"] as? String == "1.3.0", "keeps the system section's version")
check(present["crash.application_version"] as? String == "1.3.0", "keeps the system section's application_version")
check(present["crash.application_build_version"] as? String == "70", "keeps the system section's build")
check(present["crash.release_source"] as? String == "system", "marks a release from the system section")

// A half-known release is no release (the reader needs both).
var halfSystem: [String: Any] = ["crash.app_version": "1.3.0"]
ScoutCrashReleaseInfo.applyFallback(user: recorded, to: &halfSystem)
check(halfSystem["crash.application_build_version"] == nil, "doesn't mix a system version with a user-info build")
check(halfSystem["crash.release_source"] == nil, "marks no source for a half-known release")
var buildOnly: [String: Any] = ["crash.application_build_version": "70"]
ScoutCrashReleaseInfo.applyFallback(user: recorded, to: &buildOnly)
check(buildOnly["crash.app_version"] == nil, "doesn't mix a system build with a user-info version")

var noUserRelease: [String: Any] = [:]
ScoutCrashReleaseInfo.applyFallback(user: ["scout.session_id": "s"], to: &noUserRelease)
check(noUserRelease.isEmpty, "leaves a report alone when user info has no release")

var blank: [String: Any] = [:]
ScoutCrashReleaseInfo.applyFallback(
  user: [ScoutCrashReleaseInfo.versionKey: "", ScoutCrashReleaseInfo.buildKey: "77"], to: &blank)
check(blank.isEmpty, "ignores a blank recorded version")

// Trimmed like the JS reader's trim(): newlines too.
let padded = ScoutCrashReleaseInfo.userInfo(fromBundleInfo: ["CFBundleShortVersionString": "1.4.0\n", "CFBundleVersion": " 77\n"])
check(padded[ScoutCrashReleaseInfo.versionKey] as? String == "1.4.0", "trims a trailing newline from the version")
check(padded[ScoutCrashReleaseInfo.buildKey] as? String == "77", "trims spaces and newlines from the build")

// Bookkeeping keys stay out of crash.user_info_json.
check(ScoutCrashReleaseInfo.internalKeys.contains(ScoutCrashReleaseInfo.versionKey), "version key is internal")
check(ScoutCrashReleaseInfo.internalKeys.contains(ScoutCrashReleaseInfo.buildKey), "build key is internal")

// --- Draining KSCrash reports ---
// KSCrash 2.6's deleteAllReports also deletes the current run's sidecar files
// (OS, device, memory, app state), so a later crash in this process arrives
// without its system section. The drain deletes only what it read.
final class FakeStore: ScoutDrainableReportStore {
  var ids: [Int64]
  var reports: [Int64: [String: Any]]
  var calls: [String] = []
  init(_ reports: [Int64: [String: Any]], unreadable: [Int64] = []) {
    self.reports = reports
    self.ids = (Array(reports.keys) + unreadable).sorted()
  }
  var drainReportIDs: [Int64] { ids }
  func drainReport(_ id: Int64) -> [String: Any]? { reports[id] }
  func drainDelete(_ id: Int64) { calls.append("delete \(id)") }
  func drainCleanupOrphanedRunSidecars() { calls.append("cleanup") }
}

// The store has no delete-all at all: deleting only what was drained is the
// protocol's guarantee, and the order below is the property that matters.
let twoReports = FakeStore([1: ["a": 1], 2: ["b": 2]])
var handled: [[String: Any]] = []
ScoutReportDrain.drain(twoReports) { handled.append($0); return true }
check(handled.count == 2, "hands every pending report on")
check(twoReports.calls == ["delete 1", "delete 2", "cleanup"], "deletes each drained report, then cleans up old runs")

// Each report is deleted only after it was handed on, one by one: a crash
// mid-drain re-drains only what wasn't handed on yet.
let ordered = FakeStore([1: ["n": 1], 2: ["n": 2]])
ScoutReportDrain.drain(ordered) { report in
  ordered.calls.append("handle \(report["n"] as? Int ?? 0)")
  return true
}
check(ordered.calls == ["handle 1", "delete 1", "handle 2", "delete 2", "cleanup"], "deletes each report right after handing it on")

let withUnreadable = FakeStore([1: ["a": 1]], unreadable: [9])
var handledUnreadable = 0
ScoutReportDrain.drain(withUnreadable) { _ in handledUnreadable += 1; return true }
check(handledUnreadable == 1, "skips a report it can't read")
check(withUnreadable.calls.contains("delete 9"), "still deletes an unreadable report, so it isn't retried every launch")

// Writing the drained report failed (e.g. disk full): keep it for next launch.
let failedWrite = FakeStore([1: ["a": 1], 2: ["b": 2]])
ScoutReportDrain.drain(failedWrite) { report in report["a"] == nil }
check(failedWrite.calls == ["delete 2", "cleanup"], "keeps a report it couldn't hand on, for the next launch")

let empty = FakeStore([:])
ScoutReportDrain.drain(empty) { _ in true }
check(empty.calls == ["cleanup"], "cleans up old runs' sidecars even with nothing to drain")

// --- The drained report's file name ---
// Named by KSCrash's report id, so a report drained again (the app died
// between writing it and deleting it from KSCrash) overwrites its file.
let named = ScoutReportDrain.pendingFileName(reportID: "C394064D-2D85-4BE5-B7C8-C333E17CE2EA")
check(named == "ks_C394064D-2D85-4BE5-B7C8-C333E17CE2EA.json", "names the file by report id")
check(ScoutReportDrain.pendingFileName(reportID: "C394064D-2D85-4BE5-B7C8-C333E17CE2EA") == named, "the same report gets the same file")
check(ScoutReportDrain.pendingFileName(reportID: "../etc/x y") == "ks_etcxy.json", "keeps only letters, digits and dashes")
let unnamed1 = ScoutReportDrain.pendingFileName(reportID: nil)
let unnamed2 = ScoutReportDrain.pendingFileName(reportID: "")
check(unnamed1.hasPrefix("ks_") && unnamed1.hasSuffix(".json") && unnamed1 != unnamed2, "a report without an id gets a unique name")

// The user a crash happened under, saved in KSCrash's user info and written
// into the report for the JS reader (the key the Android writers use too).
let savedUser = "{\"user.id\":\"trainer-1\"}"
check(ScoutCrashUserContext.userInfo(json: savedUser)[ScoutCrashUserContext.key] as? String == savedUser,
      "records the user context in user info")
check(ScoutCrashUserContext.userInfo(json: "").isEmpty, "records nothing for an empty user context")
var withUser: [String: Any] = ["crash.type": "kscrash"]
ScoutCrashUserContext.apply(user: [ScoutCrashUserContext.key: savedUser], to: &withUser)
check(withUser["crash.user_context"] as? String == savedUser, "writes crash.user_context")
var noUser: [String: Any] = ["crash.type": "kscrash"]
ScoutCrashUserContext.apply(user: [:], to: &noUser)
check(noUser["crash.user_context"] == nil, "writes no crash.user_context without a saved user")
var blankUser: [String: Any] = ["crash.type": "kscrash"]
ScoutCrashUserContext.apply(user: [ScoutCrashUserContext.key: ""], to: &blankUser)
check(blankUser["crash.user_context"] == nil, "writes no crash.user_context for a blank one")
var notAString: [String: Any] = ["crash.type": "kscrash"]
ScoutCrashUserContext.apply(user: [ScoutCrashUserContext.key: ["user.id": "x"]], to: &notAString)
check(notAString["crash.user_context"] == nil, "writes no crash.user_context that is not a string")
check(ScoutCrashUserContext.internalKeys.contains(ScoutCrashUserContext.key),
      "keeps the user context out of crash.user_info_json")

if failures > 0 {
  print("\(failures) failed")
  exit(1)
}
print("all passed")
