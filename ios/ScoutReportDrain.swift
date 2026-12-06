import Foundation

/// The KSCrash report store, as the drain uses it. Free of KSCrash so the drain
/// can be unit-tested with plain swiftc (`make test-ios`).
protocol ScoutDrainableReportStore {
  var drainReportIDs: [Int64] { get }
  func drainReport(_ id: Int64) -> [String: Any]?
  func drainDelete(_ id: Int64)
  /// Deletes the sidecar files of runs that have no report left, keeping the
  /// current run's; false where the store has no such step (KSCrash < 2.6).
  func drainCleanupOrphanedRunSidecars() -> Bool
}

/// Hands each pending KSCrash report on, then deletes exactly the reports it
/// drained. Never `deleteAllReports`: in KSCrash 2.6 that also deletes the
/// current run's sidecar files, which hold the `system` section (OS, device,
/// memory, app state) KSCrash stitches into a report when it is read. A later
/// crash in this process would then arrive without them. Old runs' sidecars
/// are removed by KSCrash's orphan cleanup instead, which keeps the current
/// run's, on every launch: KSCrash runs it only after its own send.
enum ScoutReportDrain {
  static func drain(_ store: ScoutDrainableReportStore, handle: ([String: Any]) -> Void) {
    for id in store.drainReportIDs {
      autoreleasepool {
        if let report = store.drainReport(id) {
          handle(report)
        }
      }
      // Unreadable ones too, so they aren't retried on every launch.
      store.drainDelete(id)
    }
    _ = store.drainCleanupOrphanedRunSidecars()
  }
}
