import Foundation

/// The crash reports waiting in `scout-crash/pending` for the JS reader: KSCrash
/// reports drained at launch, MetricKit payloads and the fallback NSException
/// writer's reports.
///
/// A report stays until JS confirms its span was exported (`acknowledge`), not
/// just read: a launch that dies between sending a report and the export's
/// confirmation used to lose it. Each report gets a `crash.report_id` the first
/// time it is handed out (unless its writer gave it one, as KSCrash does),
/// saved with it, so a report sent again carries the same id. JS also saves
/// the context its first send took from that launch (`setReplayContext`), so a
/// later launch sends the same.
///
/// A report is handed out once per process (`take`): a JS reload runs the
/// reader again while the first read's export may still be in flight.
///
/// Free of KSCrash and Expo so it can be unit-tested with plain swiftc.
final class ScoutPendingReports {
  static let reportIdKey = "crash.report_id"
  /// Mirrors `REPLAY_CONTEXT_KEY` in native-crash.ts; internal, never on a span.
  static let replayContextKey = "scout.replay_context"

  private let dir: URL
  private let newId: () -> String
  private let lock = NSLock()
  /// File names this process handed to JS; not handed out again by it.
  private var handedOut = Set<String>()
  private var lastTaken: [String] = []

  init(dir: URL, newId: @escaping () -> String = { UUID().uuidString }) {
    self.dir = dir
    self.newId = newId
  }

  /// The reports this process hasn't handed out yet, oldest file name first,
  /// each with its `crash.report_id`. An unreadable one is deleted: it can
  /// never be sent.
  func take() -> [[String: Any]] {
    lock.lock()
    defer { lock.unlock() }
    lastTaken = []
    var out: [[String: Any]] = []
    for name in fileNames() where !handedOut.contains(name) {
      let url = dir.appendingPathComponent(name)
      guard var report = parse(url) else {
        try? FileManager.default.removeItem(at: url)
        continue
      }
      if ((report[Self.reportIdKey] as? String) ?? "").isEmpty {
        report[Self.reportIdKey] = newId()
        write(report, to: url)
      }
      handedOut.insert(name)
      lastTaken.append(name)
      out.append(report)
    }
    return out
  }

  /// Deletes what the last `take` handed out, for a reader that can't acknowledge.
  func clearTaken() {
    lock.lock()
    defer { lock.unlock() }
    for name in lastTaken {
      try? FileManager.default.removeItem(at: dir.appendingPathComponent(name))
    }
    lastTaken = []
  }

  /// Saves `json` with the report, for a later launch that sends it again.
  func setReplayContext(id: String, json: String) {
    lock.lock()
    defer { lock.unlock() }
    for name in fileNames() {
      let url = dir.appendingPathComponent(name)
      guard var report = parse(url), report[Self.reportIdKey] as? String == id else { continue }
      report[Self.replayContextKey] = json
      write(report, to: url)
      return
    }
  }

  /// The reports' spans are out (or they were dropped on purpose): deleted.
  func acknowledge(ids: [String]) {
    guard !ids.isEmpty else { return }
    lock.lock()
    defer { lock.unlock() }
    let wanted = Set(ids)
    for name in fileNames() {
      let url = dir.appendingPathComponent(name)
      if let id = parse(url)?[Self.reportIdKey] as? String, wanted.contains(id) {
        try? FileManager.default.removeItem(at: url)
      }
    }
  }

  private func fileNames() -> [String] {
    let names = (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []
    return names.filter { $0.hasSuffix(".json") }.sorted()
  }

  private func parse(_ url: URL) -> [String: Any]? {
    guard let data = try? Data(contentsOf: url) else { return nil }
    return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
  }

  private func write(_ report: [String: Any], to url: URL) {
    guard let data = try? JSONSerialization.data(withJSONObject: report, options: []) else { return }
    try? data.write(to: url, options: .atomic)
  }
}
