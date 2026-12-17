package io.base14.scoutreact

/**
 * The ANR watchdog's decisions, one poll at a time. Free of Android imports so
 * the timing rules are unit-tested on the JVM (see `android/unit-tests`).
 *
 * Each poll the watchdog hands over how long it slept and when the main and JS
 * threads last answered. Two kinds of silence are not counted as hang time:
 *
 * - Time the watchdog itself was not running. When its sleep overshoots by
 *   more than [STALL_TOLERANCE_MS] the whole process was frozen or starved
 *   (cached-app freezer, a debugger pause, an overloaded device), and the
 *   threads it watches had no chance to answer either. Counting it reported
 *   idle threads as hung.
 * - For the JS thread, time the main thread was blocked. The JS heartbeat is a
 *   JS timer, and React Native drives timers from the main thread, so a main
 *   hang silences it too and every main hang also looked like a JS hang.
 *
 * A hang is reported once, when the thread answers again ([Ended] with its
 * real length), or, for the main thread, once it has lasted [REPORT_AFTER_MS]
 * past detection ([Ended] with `ongoing`). [Detected] fires at the threshold so
 * the caller can capture the stack and save the report while the thread is
 * still stuck; [Progress] lets it keep that saved report's length current.
 */
internal class ScoutAnrMonitor(
  private val thresholdMs: Long,
  private val pollMs: Long,
) {
  sealed class Event {
    abstract val source: String
  }

  /** [hangStartMs] is on the caller's clock: the thread's last answer before the hang. */
  data class Detected(
    override val source: String,
    val detectionMs: Long,
    val hangStartMs: Long,
  ) : Event()

  data class Progress(override val source: String, val durationMs: Long) : Event()

  /** [durationSource] is [DURATION_HANG_END] or [DURATION_ONGOING]. */
  data class Ended(
    override val source: String,
    val durationMs: Long,
    val durationSource: String,
    val endMs: Long,
  ) : Event()

  private inner class ThreadState(
    val source: String,
    recoveryMs: Long,
    val reportsWhileHung: Boolean,
  ) {
    val detector = ScoutHangDetector(thresholdMs, recoveryMs)
    var seenHeartbeatMs = Long.MIN_VALUE
    var frozenAtHeartbeat = 0L
    var mainBlockedAtHeartbeat = 0L
    var hangStartMs = 0L
    var detectionMs = 0L
    var durationMs = 0L
    var lastProgressMs = 0L
    var reported = false
  }

  private val main = ThreadState(SOURCE_MAIN, MAIN_RECOVERY_MS, reportsWhileHung = true)
  private val js = ThreadState(SOURCE_JS, JS_RECOVERY_MS, reportsWhileHung = false)
  private var frozenTotalMs = 0L
  private var mainBlockedTotalMs = 0L

  /** True while the thread is in a detected, unrecovered hang. */
  fun inHang(source: String): Boolean = state(source).detector.inHang

  /**
   * One poll. [nowMs], [mainHeartbeatMs] and [jsHeartbeatMs] share one
   * monotonic clock; [sleptMs] is how long the watchdog's sleep actually took.
   */
  fun onPoll(
    nowMs: Long,
    sleptMs: Long,
    mainHeartbeatMs: Long,
    jsHeartbeatMs: Long,
  ): List<Event> {
    // Totals as of the previous poll: a heartbeat seen now happened after it,
    // and is charged nothing from before. Conservative on purpose: one that
    // landed mid-stall gets the whole stall forgiven.
    val frozenBefore = frozenTotalMs
    val blockedBefore = mainBlockedTotalMs
    observe(main, mainHeartbeatMs, frozenBefore, blockedBefore)
    observe(js, jsHeartbeatMs, frozenBefore, blockedBefore)
    val stalledMs = (sleptMs - pollMs).takeIf { it > STALL_TOLERANCE_MS } ?: 0L
    frozenTotalMs += stalledMs

    val events = ArrayList<Event>(2)
    val mainElapsed = effective(main, nowMs, mainHeartbeatMs, subtractMainBlocked = false)
    if (mainElapsed >= MAIN_RECOVERY_MS) mainBlockedTotalMs += sleptMs - stalledMs
    sample(main, mainElapsed, nowMs, mainHeartbeatMs, events)
    val jsElapsed = effective(js, nowMs, jsHeartbeatMs, subtractMainBlocked = true)
    sample(js, jsElapsed, nowMs, jsHeartbeatMs, events)
    return events
  }

  private fun state(source: String) = if (source == SOURCE_JS) js else main

  private fun observe(t: ThreadState, heartbeatMs: Long, frozen: Long, blocked: Long) {
    if (heartbeatMs == t.seenHeartbeatMs) return
    t.seenHeartbeatMs = heartbeatMs
    t.frozenAtHeartbeat = frozen
    t.mainBlockedAtHeartbeat = blocked
  }

  private fun effective(
    t: ThreadState,
    nowMs: Long,
    heartbeatMs: Long,
    subtractMainBlocked: Boolean,
  ): Long {
    var elapsed = nowMs - heartbeatMs - (frozenTotalMs - t.frozenAtHeartbeat)
    if (subtractMainBlocked) elapsed -= mainBlockedTotalMs - t.mainBlockedAtHeartbeat
    return elapsed.coerceAtLeast(0L)
  }

  private fun sample(
    t: ThreadState,
    elapsed: Long,
    nowMs: Long,
    heartbeatMs: Long,
    events: MutableList<Event>,
  ) {
    val wasInHang = t.detector.inHang
    if (t.detector.onSample(elapsed)) {
      t.hangStartMs = heartbeatMs
      t.detectionMs = elapsed
      t.durationMs = elapsed
      t.lastProgressMs = nowMs
      t.reported = false
      events += Detected(t.source, elapsed, heartbeatMs)
      return
    }
    if (!wasInHang) return
    if (!t.detector.inHang) {
      // Answered again: the hang ran from its last answer before to this one.
      if (!t.reported) {
        val length = maxOf(t.durationMs, heartbeatMs - t.hangStartMs)
        events += Ended(t.source, length, DURATION_HANG_END, heartbeatMs)
      }
      return
    }
    if (t.reported) return
    t.durationMs = maxOf(t.durationMs, elapsed)
    if (t.reportsWhileHung && t.durationMs - t.detectionMs >= REPORT_AFTER_MS) {
      t.reported = true
      events += Ended(t.source, t.durationMs, DURATION_ONGOING, nowMs)
      return
    }
    if (nowMs - t.lastProgressMs >= PROGRESS_EVERY_MS) {
      t.lastProgressMs = nowMs
      events += Progress(t.source, t.durationMs)
    }
  }

  companion object {
    const val SOURCE_MAIN = "main"
    const val SOURCE_JS = "js"

    /** `anr.duration_source`: the thread answered again; the length is the hang's. */
    const val DURATION_HANG_END = "hang_end"
    /** `anr.duration_source`: still hung when reported; the length so far. */
    const val DURATION_ONGOING = "ongoing"
    /** `anr.duration_source`: the process ended mid-hang; the length last seen. */
    const val DURATION_PROCESS_EXIT = "process_exit"

    /** Elapsed-since-ping below which the main thread counts as recovered. */
    const val MAIN_RECOVERY_MS = 500L
    /**
     * The JS thread heartbeats far less often than the main looper, so it
     * needs a slacker recovery window to avoid flapping in and out of hang.
     */
    const val JS_RECOVERY_MS = 2000L
    /** Sleep overshoot past which the watchdog counts itself as not having run. */
    const val STALL_TOLERANCE_MS = 500L
    /** A main hang still going this long after detection is reported as it stands. */
    const val REPORT_AFTER_MS = 10_000L
    /** How often a running hang's saved length is brought up to date. */
    const val PROGRESS_EVERY_MS = 1000L
  }
}
