import Foundation

/// The hang watchdog's decisions for one thread, one poll at a time. Kept free
/// of KSCrash and UIKit so `make test-ios` covers it.
///
/// Time the watchdog itself was not running is not counted as hang time: when
/// its sleep overshoots by more than `stallToleranceMs` the whole process was
/// suspended or starved (an app resumed from the background, a debugger
/// pause), and the thread it watches had no chance to answer either.
///
/// A hang is reported once: when the thread answers again, with its real
/// length (`hang_end`), or once it has lasted `reportAfterMs` past detection,
/// with its length so far (`ongoing`). `detected` fires at the threshold so the
/// caller can read the stack while the thread is still stuck.
struct HangSampler {
  enum Event: Equatable {
    /// `hangStartNs`: the thread's last answer before the hang.
    case detected(detectionMs: Int, hangStartNs: UInt64)
    case ended(durationMs: Int, detectionMs: Int, durationSource: String, endNs: UInt64)
  }

  static let durationHangEnd = "hang_end"
  static let durationOngoing = "ongoing"
  static let stallToleranceMs = 500
  static let reportAfterMs = 10_000

  let thresholdMs: Int
  let pollMs: Int

  private(set) var inHang = false
  private var frozenTotalMs = 0
  private var frozenAtHeartbeat = 0
  private var seenHeartbeatNs: UInt64?
  private var hangStartNs: UInt64 = 0
  private var detectionMs = 0
  private var durationMs = 0
  private var reported = false

  init(thresholdMs: Int, pollMs: Int) {
    self.thresholdMs = thresholdMs
    self.pollMs = pollMs
  }

  /// `nowNs` and `heartbeatNs` share one monotonic clock; `sleptMs` is how
  /// long the watchdog's sleep actually took.
  mutating func onPoll(nowNs: UInt64, sleptMs: Int, heartbeatNs: UInt64) -> Event? {
    // Charged from the previous poll's total: a heartbeat seen now happened
    // after it, so one that landed mid-stall gets the whole stall forgiven.
    if heartbeatNs != seenHeartbeatNs {
      seenHeartbeatNs = heartbeatNs
      frozenAtHeartbeat = frozenTotalMs
    }
    let stalled = sleptMs - pollMs
    if stalled > Self.stallToleranceMs { frozenTotalMs += stalled }
    // A heartbeat newer than `nowNs` (written between the two reads) is no lag.
    let raw = heartbeatNs >= nowNs ? 0 : Int((nowNs - heartbeatNs) / 1_000_000)
    let elapsed = max(0, raw - (frozenTotalMs - frozenAtHeartbeat))

    if elapsed >= thresholdMs {
      if !inHang {
        inHang = true
        reported = false
        hangStartNs = heartbeatNs
        detectionMs = elapsed
        durationMs = elapsed
        return .detected(detectionMs: elapsed, hangStartNs: heartbeatNs)
      }
      if reported { return nil }
      durationMs = max(durationMs, elapsed)
      if durationMs - detectionMs >= Self.reportAfterMs {
        reported = true
        return .ended(
          durationMs: durationMs, detectionMs: detectionMs,
          durationSource: Self.durationOngoing, endNs: nowNs)
      }
      return nil
    }
    guard inHang else { return nil }
    inHang = false
    if reported { return nil }
    // Answered again: the hang ran from its last answer before to this one.
    let length = max(
      durationMs, heartbeatNs > hangStartNs ? Int((heartbeatNs - hangStartNs) / 1_000_000) : 0)
    return .ended(
      durationMs: length, detectionMs: detectionMs,
      durationSource: Self.durationHangEnd, endNs: heartbeatNs)
  }
}
