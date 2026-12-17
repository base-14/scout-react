import Foundation

/// The hang watchdog's decisions for one thread, one poll at a time. Kept free
/// of KSCrash and UIKit so `make test-ios` covers it.
///
/// When the watchdog's sleep overshoots by more than `stallToleranceMs` the
/// whole process was probably suspended or starved (an app resumed from the
/// background, a debugger pause), and the thread it watches had no chance to
/// answer either. Detection then waits `stallGraceMs`: a thread that answers
/// in it was never hung, and one that does not is judged on its silence
/// less that first suspension. The window and the discount are granted once
/// per heartbeat, so steady starvation cannot hold detection off.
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
  static let stallGraceMs = 500
  static let reportAfterMs = 10_000

  let thresholdMs: Int
  let pollMs: Int

  private(set) var inHang = false
  private var graceUntilNs: UInt64 = 0
  private var graceHeartbeatNs: UInt64?
  /// The freeze left out of the silence since `graceHeartbeatNs`.
  private var frozenMs = 0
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
    // Once per heartbeat: under steady starvation every poll oversleeps, and
    // re-arming each time would hold detection off forever.
    if sleptMs - pollMs > Self.stallToleranceMs && graceHeartbeatNs != heartbeatNs {
      graceHeartbeatNs = heartbeatNs
      graceUntilNs = nowNs + UInt64(Self.stallGraceMs) * 1_000_000
      // That first oversleep was a suspension, not silence of the thread.
      // Later ones under the same heartbeat count, or starvation would hide
      // hangs. Only a silence that started before the sleep can contain it:
      // a heartbeat written during the oversleep starts a silence after it.
      let sleptNs = UInt64(max(0, sleptMs)) * 1_000_000
      let sleepStartNs = nowNs > sleptNs ? nowNs - sleptNs : 0
      frozenMs = heartbeatNs <= sleepStartNs ? sleptMs - pollMs : 0
    }
    let forgiven = graceHeartbeatNs == heartbeatNs ? frozenMs : 0
    // A heartbeat newer than `nowNs` (written between the two reads) is no lag.
    let raw = heartbeatNs >= nowNs ? 0 : Int((nowNs - heartbeatNs) / 1_000_000)
    let elapsed = max(0, raw - forgiven)

    if elapsed >= thresholdMs {
      if !inHang {
        // Just after a stall: give the thread its chance to answer first.
        if nowNs < graceUntilNs { return nil }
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
    let gap = heartbeatNs > hangStartNs ? Int((heartbeatNs - hangStartNs) / 1_000_000) : 0
    let length = max(durationMs, gap - (graceHeartbeatNs == hangStartNs ? frozenMs : 0))
    return .ended(
      durationMs: length, detectionMs: detectionMs,
      durationSource: Self.durationHangEnd, endNs: heartbeatNs)
  }
}
