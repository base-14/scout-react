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

// Hang watchdog decisions: polls every 50ms at a 250ms threshold. The main
// thread answers each poll unless blocked; an overshooting sleep is the whole
// process suspended, so nothing answered during it.
struct HangSim {
  var sampler = HangSampler(thresholdMs: 250, pollMs: 50)
  var nowMs: UInt64 = 1_000
  var heartbeatMs: UInt64 = 1_000
  var blockedUntilMs: UInt64 = 0
  var events: [HangSampler.Event] = []

  mutating func poll(sleptMs: Int = 50) {
    nowMs += UInt64(sleptMs)
    if sleptMs <= 50 && nowMs >= blockedUntilMs { heartbeatMs = nowMs }
    if let e = sampler.onPoll(
      nowNs: nowMs * 1_000_000, sleptMs: sleptMs, heartbeatNs: heartbeatMs * 1_000_000)
    {
      events.append(e)
    }
  }

  mutating func run(_ ms: Int) {
    let end = nowMs + UInt64(ms)
    while nowMs < end { poll() }
  }
}

var hang = HangSim()
hang.run(200)
hang.blockedUntilMs = hang.nowMs + 800
hang.run(300)
if case .detected(let detectionMs, let hangStartNs)? = hang.events.first {
  check(detectionMs >= 250 && detectionMs <= 300, "detects a hang at the threshold")
  check(hangStartNs == 1_200 * 1_000_000, "dates the hang from the last answer before it")
} else {
  check(false, "detects a hang at the threshold")
}
check(hang.events.count == 1, "does not report a hang before it ends")
hang.run(1_000)
if case .ended(let durationMs, let detectionMs, let source, _)? = hang.events.last {
  check(durationMs == 800, "reports the hang's real length, not the detection time")
  check(detectionMs < durationMs, "keeps the detection time apart")
  check(source == HangSampler.durationHangEnd, "marks a length measured to the hang's end")
} else {
  check(false, "reports the hang when it ends")
}
check(hang.events.count == 2, "reports each hang once")

var suspended = HangSim()
suspended.run(200)
suspended.poll(sleptMs: 20_000)
suspended.run(2_000)
check(suspended.events.isEmpty, "does not report a suspended process's idle main thread as hung")

var stuckAcrossSuspend = HangSim()
stuckAcrossSuspend.run(200)
stuckAcrossSuspend.blockedUntilMs = stuckAcrossSuspend.nowMs + 60_000
stuckAcrossSuspend.poll(sleptMs: 20_000)
stuckAcrossSuspend.poll()
check(stuckAcrossSuspend.events.isEmpty, "waits a grace window after a suspension before opening a hang")
stuckAcrossSuspend.run(600)
if case .detected(let detectionMs, _)? = stuckAcrossSuspend.events.first {
  check(
    detectionMs >= 250 && detectionMs < 1_000,
    "reports a thread still stuck after the grace window, leaving the suspension out")
} else {
  check(false, "reports a hang that outlasts the grace window")
}

// Main busy 100 ms, the app suspended 20 s, main busy 100 ms more: 200 ms of
// real silence, under the 250 ms threshold.
var shortStall = HangSim()
shortStall.run(200)
shortStall.blockedUntilMs = shortStall.nowMs + 100 + 20_000 + 100
shortStall.run(100)
shortStall.poll(sleptMs: 20_000)
shortStall.run(300)
check(shortStall.events.isEmpty, "a suspension inside a short stall is not a hang")

// Steady starvation: every poll oversleeps by more than the tolerance. The
// grace window is granted once, not re-armed forever.
var starved = HangSim()
starved.run(200)
starved.blockedUntilMs = starved.nowMs + 60_000
for _ in 0..<10 { starved.poll(sleptMs: 700) }
check(
  starved.events.contains { if case .detected = $0 { return true } else { return false } },
  "detects a hang under steady starvation")

// The main thread answered once in the middle of a 20 s oversleep (only the
// watchdog was starved) and then hung: its silence started after the
// oversleep began, so none of the oversleep is forgiven.
var answeredMidSleep = HangSampler(thresholdMs: 250, pollMs: 50)
let base: UInt64 = 1_000_000_000_000
_ = answeredMidSleep.onPoll(nowNs: base, sleptMs: 50, heartbeatNs: base)
let wake = base + 20_000_000_000
let midHeartbeat = wake - 100_000_000
_ = answeredMidSleep.onPoll(nowNs: wake, sleptMs: 20_000, heartbeatNs: midHeartbeat)
var midEvents: [HangSampler.Event] = []
var tNs = wake
for _ in 0..<12 {
  tNs += 50_000_000
  if let e = answeredMidSleep.onPoll(nowNs: tNs, sleptMs: 50, heartbeatNs: midHeartbeat) { midEvents.append(e) }
}
check(
  midEvents.contains { if case .detected = $0 { return true } else { return false } },
  "a hang that began during an oversleep is not hidden by it")

var stuck = HangSim()
stuck.blockedUntilMs = stuck.nowMs + 60_000
stuck.run(30_000)
let ongoing = stuck.events.filter {
  if case .ended(_, _, let source, _) = $0 { return source == HangSampler.durationOngoing }
  return false
}
check(ongoing.count == 1, "reports a hang that never ends once, as ongoing")

var staleRead = HangSampler(thresholdMs: 250, pollMs: 50)
check(
  staleRead.onPoll(nowNs: 1_000_000_000, sleptMs: 50, heartbeatNs: 1_000_000_001) == nil,
  "a heartbeat newer than the clock read is no hang")

// Crash reports wait in the pending directory until JS acknowledges them.
let pendingDir = URL(fileURLWithPath: NSTemporaryDirectory())
  .appendingPathComponent("scout-pending-\(UUID().uuidString)", isDirectory: true)
try? FileManager.default.createDirectory(at: pendingDir, withIntermediateDirectories: true)
func savePending(_ name: String, _ json: String) {
  try? json.data(using: .utf8)!.write(to: pendingDir.appendingPathComponent(name))
}
func pendingNames() -> [String] {
  ((try? FileManager.default.contentsOfDirectory(atPath: pendingDir.path)) ?? []).sorted()
}
var pendingIds = 0
func pendingStore() -> ScoutPendingReports {
  ScoutPendingReports(dir: pendingDir) { pendingIds += 1; return "id-\(pendingIds)" }
}
savePending("ks_A.json", "{\"crash.report_id\":\"A\",\"crash.type\":\"kscrash\"}")
savePending("mxc_1.json", "{\"crash.type\":\"metric_kit_crash\"}")
savePending("ns_bad.json", "{not json")
let launch2 = pendingStore()
let taken2 = launch2.take()
check(taken2.map { $0["crash.report_id"] as? String } == ["A", "id-1"], "hands out each report with an id, keeping KSCrash's")
check(!pendingNames().contains("ns_bad.json"), "deletes a report it can't read")
check(launch2.take().isEmpty, "a process hands each report out once")
launch2.setReplayContext(id: "id-1", json: "{\"attrs\":{}}")
// Launch 2 dies before the export is confirmed: launch 3 gets both again.
let launch3 = pendingStore()
let taken3 = launch3.take()
check(taken3.map { $0["crash.report_id"] as? String } == ["A", "id-1"], "a report sent again keeps its id")
check(taken3.last?["scout.replay_context"] as? String == "{\"attrs\":{}}", "keeps the context of the first send")
launch3.acknowledge(ids: ["id-1"])
check(pendingNames() == ["ks_A.json"], "deletes only acknowledged reports")
savePending("mxh_2.json", "{\"crash.report_id\":\"H\"}")
launch3.clearTaken()
check(pendingNames() == ["mxh_2.json"], "a reader that can't acknowledge clears only what it took")
try? FileManager.default.removeItem(at: pendingDir)

if failures > 0 {
  print("\(failures) failed")
  exit(1)
}
print("all passed")
