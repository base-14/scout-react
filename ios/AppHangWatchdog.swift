import Foundation
import Darwin

/// Polls the main thread (and the JS thread, once JS heartbeats) every
/// `pollIntervalMs`. The main thread's decisions are `HangSampler`'s:
/// `onHangDetected` fires at the threshold, while the thread is still stuck,
/// and `onHangEnded` once with the hang's length. Times are
/// `CLOCK_UPTIME_RAW` nanoseconds.
final class AppHangWatchdog {
  private let thresholdMs: Int
  private let pollIntervalMs: Int
  private let onHangDetected: (Int, String) -> Void
  private let onHangEnded: (HangEnd) -> Void
  private let queue: DispatchQueue
  private var lastMainHeartbeatNs: UInt64 = 0
  private var lastJsHeartbeatNs: UInt64 = 0
  private var jsTracked: Bool = false
  private var running = false
  private var inHangJs = false

  struct HangEnd {
    let source: String
    let durationMs: Int
    let detectionMs: Int
    let durationSource: String
    let hangStartNs: UInt64
    let hangEndNs: UInt64
  }

  init(
    label: String,
    thresholdMs: Int,
    pollIntervalMs: Int = 50,
    onHangDetected: @escaping (Int, String) -> Void,
    onHangEnded: @escaping (HangEnd) -> Void
  ) {
    self.thresholdMs = thresholdMs
    self.pollIntervalMs = max(10, min(pollIntervalMs, thresholdMs))
    self.onHangDetected = onHangDetected
    self.onHangEnded = onHangEnded
    self.queue = DispatchQueue(
      label: "io.base14.scout-react.watchdog.\(label)",
      qos: .userInitiated
    )
  }

  func start() {
    lastMainHeartbeatNs = Self.nowNs()
    lastJsHeartbeatNs = Self.nowNs()
    running = true
    queue.async { [weak self] in self?.loop() }
  }

  func stop() { running = false }

  func notifyJsAlive() {
    lastJsHeartbeatNs = Self.nowNs()
    jsTracked = true
  }

  deinit { stop() }

  private func loop() {
    var main = HangSampler(thresholdMs: thresholdMs, pollMs: pollIntervalMs)
    var mainHangStartNs: UInt64 = 0
    while running {
      DispatchQueue.main.async { [weak self] in
        self?.lastMainHeartbeatNs = Self.nowNs()
      }
      let sleptFrom = Self.nowNs()
      Thread.sleep(forTimeInterval: Double(pollIntervalMs) / 1000.0)
      guard running else { return }
      // Heartbeats before the clock: one written after `now` would read as
      // a lag of ~2^64 ns.
      let mainHeartbeat = lastMainHeartbeatNs
      let jsHeartbeat = lastJsHeartbeatNs
      let now = Self.nowNs()
      let sleptMs = Int((now &- sleptFrom) / 1_000_000)
      switch main.onPoll(nowNs: now, sleptMs: sleptMs, heartbeatNs: mainHeartbeat) {
      case .detected(let detectionMs, let hangStartNs)?:
        mainHangStartNs = hangStartNs
        onHangDetected(detectionMs, "main")
      case .ended(let durationMs, let detectionMs, let durationSource, let endNs)?:
        onHangEnded(
          HangEnd(
            source: "main", durationMs: durationMs, detectionMs: detectionMs,
            durationSource: durationSource, hangStartNs: mainHangStartNs, hangEndNs: endNs))
      case nil:
        break
      }
      if jsTracked {
        let elapsedJsMs = jsHeartbeat >= now ? 0 : Int((now - jsHeartbeat) / 1_000_000)
        if elapsedJsMs >= thresholdMs {
          if !inHangJs {
            inHangJs = true
            onHangDetected(elapsedJsMs, "js")
            onHangEnded(
              HangEnd(
                source: "js", durationMs: elapsedJsMs, detectionMs: elapsedJsMs,
                durationSource: HangSampler.durationOngoing, hangStartNs: jsHeartbeat,
                hangEndNs: now))
          }
        } else if inHangJs && elapsedJsMs < pollIntervalMs * 4 {
          inHangJs = false
        }
      }
    }
  }

  static func nowNs() -> UInt64 {
    var ts = timespec()
    clock_gettime(CLOCK_UPTIME_RAW, &ts)
    return UInt64(ts.tv_sec) * 1_000_000_000 + UInt64(ts.tv_nsec)
  }
}
