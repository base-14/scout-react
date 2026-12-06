import Foundation

/// The KSCrash report store, as the drain uses it. Free of KSCrash so the drain
/// can be unit-tested with plain swiftc (`make test-ios`).
protocol ScoutDrainableReportStore {
  var drainReportIDs: [Int64] { get }
  func drainReport(_ id: Int64) -> [String: Any]?
  func drainDelete(_ id: Int64)
  /// Deletes the sidecar files of runs that have no report left, keeping the
  /// current run's (a no-op where the store has no such step, KSCrash < 2.6).
  func drainCleanupOrphanedRunSidecars()
}

/// Hands each pending KSCrash report on, then deletes exactly the reports it
/// drained. Never `deleteAllReports`: in KSCrash 2.6 that also deletes the
/// current run's sidecar files, which hold the `system` section (OS, device,
/// memory, app state) KSCrash stitches into a report when it is read. A later
/// crash in this process would then arrive without them. Old runs' sidecars
/// are removed by KSCrash's orphan cleanup instead, which keeps the current
/// run's, on every launch: KSCrash runs it only after its own send.
enum ScoutReportDrain {
  /// `handle` returns false when the report couldn't be handed on but may be
  /// later (the write failed): that report stays for the next launch.
  static func drain(_ store: ScoutDrainableReportStore, handle: ([String: Any]) -> Bool) {
    for id in store.drainReportIDs {
      guard let report = store.drainReport(id) else {
        // Unreadable: deleted, so it isn't retried on every launch.
        store.drainDelete(id)
        continue
      }
      if handle(report) {
        store.drainDelete(id)
      }
    }
    store.drainCleanupOrphanedRunSidecars()
  }

  /// The pending file a drained report is written to: named by KSCrash's
  /// report id where there is one, so a report drained a second time (the app
  /// died between writing it and deleting it from KSCrash) overwrites its own
  /// file instead of being sent twice. Only letters, digits and dashes are kept.
  static func pendingFileName(reportID: String?) -> String {
    let safe = String((reportID ?? "").unicodeScalars.filter {
      (CharacterSet.alphanumerics.contains($0) && $0.isASCII) || $0 == "-"
    }.map(Character.init))
    let name = safe.isEmpty
      ? String(format: "%@_%.0f", UUID().uuidString, Date().timeIntervalSince1970 * 1000)
      : safe
    return "ks_\(name).json"
  }
}
