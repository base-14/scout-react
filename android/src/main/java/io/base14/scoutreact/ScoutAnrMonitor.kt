package io.base14.scoutreact

/**
 * The ANR watchdog's decisions, one poll at a time. Free of Android imports so
 * the timing rules are unit-tested on the JVM (see `android/unit-tests`).
 *
 * Each poll the watchdog hands over how long it slept and when the main and JS
 * threads last answered. Two things are handled before a silence counts:
 *
 * - The watchdog itself not running. When its sleep overshoots by more than
 *   [STALL_TOLERANCE_MS] the whole process was probably frozen or starved
 *   (cached-app freezer, a debugger pause, an overloaded device) and the
 *   threads it watches had no chance to answer either. Detection then waits
 *   one recovery window; a thread that answers in it was never hung, and one
 *   that does not is judged on its silence less that first freeze. The
 *   window and the discount are granted once per heartbeat, so steady
 *   starvation (every poll oversleeping) cannot hold detection off.
 * - For the JS thread, time the main thread was blocked. The JS heartbeat is a
 *   JS timer, and React Native drives timers from the main thread, so a main
 *   hang silences it too and every main hang also looked like a JS hang. The
 *   JS thread's silence, and the length reported for its hang, leave that
 *   time out. A main hang with a stale JS heartbeat says so instead
 *   ([Detected.jsAlsoUnresponsive]).
 *
 * While JS tracking is paused (the app is in the background, where React
 * Native stops its timers) no new JS hang is opened. A JS hang already
 * detected when the pause starts is reported as it stands (`ongoing`) and
 * carried over the pause: it ends at the next JS heartbeat, however long
 * after the resume that is. With no hang open, JS silence counts from the
 * resume. A hang reported as `ongoing` that later ends gives
 * [RecoveredAfterReport].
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

  /**
   * [hangStartMs] is on the caller's clock: the thread's last answer before
   * the hang. [jsAlsoUnresponsive]: a main hang whose JS heartbeat had already
   * stopped before the main thread did.
   */
  data class Detected(
    override val source: String,
    val detectionMs: Long,
    val hangStartMs: Long,
    val jsAlsoUnresponsive: Boolean = false,
  ) : Event()

  data class Progress(override val source: String, val durationMs: Long) : Event()

  /** A hang already reported as `ongoing` ended: its real length and end. */
  data class RecoveredAfterReport(
    override val source: String,
    val durationMs: Long,
    val endMs: Long,
  ) : Event()

  /** [durationSource] is [DURATION_HANG_END] or [DURATION_ONGOING]. */
  data class Ended(
    override val source: String,
    val durationMs: Long,
    val durationSource: String,
    val endMs: Long,
  ) : Event()

  private inner class ThreadState(
    val source: String,
    val recoveryMs: Long,
    val reportsWhileHung: Boolean,
  ) {
    val detector = ScoutHangDetector(thresholdMs, recoveryMs)
    var seenHeartbeatMs = Long.MIN_VALUE
    var mainBlockedAtHeartbeat = 0L
    var graceUntilMs = Long.MIN_VALUE
    var graceHeartbeatMs = Long.MIN_VALUE
    /** The freeze left out of the silence since heartbeat [graceHeartbeatMs]. */
    var frozenMs = 0L
    var hangStartMs = 0L
    var hangMainBlockedAtStart = 0L
    var detectionMs = 0L
    var durationMs = 0L
    var lastProgressMs = 0L
    var reported = false
  }

  private val main = ThreadState(SOURCE_MAIN, MAIN_RECOVERY_MS, reportsWhileHung = true)
  private val js = ThreadState(SOURCE_JS, JS_RECOVERY_MS, reportsWhileHung = false)
  private var mainBlockedTotalMs = 0L
  private var wasJsPaused = false
  /** After a resume with no JS hang open, JS silence counts from here. */
  private var jsBaselineMs = Long.MIN_VALUE
  /** [mainBlockedTotalMs] when [jsBaselineMs] was set. */
  private var jsBaselineMainBlocked = 0L

  /**
   * How much older than main's last answer the JS heartbeat may be before
   * the JS thread counts as stuck too: one heartbeat interval (JS sends one
   * every max(500, threshold / 5) ms) with room to spare.
   */
  private val jsStaleSlackMs = maxOf(JS_RECOVERY_MS, maxOf(500L, thresholdMs / 5) + 1000L)

  /** True while the thread is in a detected, unrecovered hang. */
  fun inHang(source: String): Boolean = state(source).detector.inHang

  /**
   * Detection was turned off: no new hang is opened and none is reported
   * while still going, but one already open is followed to its end, so its
   * saved report gets its real length instead of the "process ended" default.
   */
  var draining = false

  /** True while either thread is in a detected, unrecovered hang. */
  fun hasOpenHang(): Boolean = main.detector.inHang || js.detector.inHang

  /**
   * One poll. [nowMs], [mainHeartbeatMs] and [jsHeartbeatMs] share one
   * monotonic clock; [sleptMs] is how long the watchdog's sleep actually took.
   * [jsPaused]: the JS thread is not to be judged now.
   */
  fun onPoll(
    nowMs: Long,
    sleptMs: Long,
    mainHeartbeatMs: Long,
    jsHeartbeatMs: Long,
    jsPaused: Boolean = false,
  ): List<Event> {
    // Charged from the previous poll's total: a heartbeat seen now happened
    // after it.
    val blockedBefore = mainBlockedTotalMs
    observe(main, mainHeartbeatMs, blockedBefore)
    observe(js, jsHeartbeatMs, blockedBefore)
    if (!jsPaused && wasJsPaused && !js.detector.inHang) {
      // Back from the background with no JS hang open: the time away was not
      // silence. JS is judged from now, as if it had just answered, and a
      // stall from here on gets its own grace.
      jsBaselineMs = nowMs
      jsBaselineMainBlocked = mainBlockedTotalMs
      js.graceHeartbeatMs = Long.MIN_VALUE
    }
    // When the JS thread last answered, or the resume since which it counts.
    val jsSince = maxOf(jsHeartbeatMs, jsBaselineMs)
    val stalled = sleptMs - pollMs > STALL_TOLERANCE_MS
    if (stalled) {
      // Once per heartbeat: under steady starvation every poll oversleeps,
      // and re-arming each time would hold detection off forever. A thread
      // that has not answered since its last grace is judged on its silence.
      // Keyed on the point its silence counts from: for JS, maybe the resume.
      for (t in arrayOf(main, js)) {
        val since = if (t === js) jsSince else mainHeartbeatMs
        if (t.graceHeartbeatMs == since) continue
        t.graceHeartbeatMs = since
        t.graceUntilMs = nowMs + t.recoveryMs
        // That first oversleep was a freeze: not silence of the thread. Later
        // ones under the same heartbeat count, or starvation would hide hangs.
        // Only a silence that started before the sleep can contain it: one
        // counted from a resume handled on this very poll does not.
        t.frozenMs = if (since <= nowMs - sleptMs) sleptMs - pollMs else 0L
      }
    }

    val events = ArrayList<Event>(2)
    val mainElapsed = (nowMs - mainHeartbeatMs - frozenSince(main, mainHeartbeatMs)).coerceAtLeast(0L)
    // Counted even for an oversleeping poll: the JS heartbeat couldn't run
    // while main hadn't answered either way.
    if (mainElapsed >= MAIN_RECOVERY_MS) mainBlockedTotalMs += sleptMs
    // A main hang stops the JS heartbeat too (its timer runs off main's
    // frames), so only a JS heartbeat already stale when main last answered
    // says the JS thread was stuck as well.
    val jsStaleBeforeMain = !jsPaused && mainHeartbeatMs - jsSince > jsStaleSlackMs
    sample(main, mainElapsed, nowMs, mainHeartbeatMs, events, jsStaleBeforeMain, main.mainBlockedAtHeartbeat)
    if (jsPaused) {
      if (!wasJsPaused) {
        // A JS hang already detected stays a hang: reported as it stands,
        // and carried over the pause. Only new ones aren't judged.
        if (js.detector.inHang && !js.reported) {
          js.reported = true
          events += Ended(SOURCE_JS, js.durationMs, DURATION_ONGOING, nowMs)
        }
        if (!js.detector.inHang) js.detector.reset()
      }
    } else {
      // A hang carried over the pause keeps its old heartbeat and stays
      // reported; the next heartbeat ends it. Main-blocked time is charged
      // from the same point the silence is counted from.
      val fromBaseline = jsSince != jsHeartbeatMs
      val blockedAtSince = if (fromBaseline) jsBaselineMainBlocked else js.mainBlockedAtHeartbeat
      val jsRaw = (nowMs - jsSince - frozenSince(js, jsSince)).coerceAtLeast(0L)
      val jsElapsed = (jsRaw - (mainBlockedTotalMs - blockedAtSince)).coerceAtLeast(0L)
      sample(js, jsElapsed, nowMs, jsSince, events, false, blockedAtSince)
    }
    wasJsPaused = jsPaused
    return events
  }

  private fun state(source: String) = if (source == SOURCE_JS) js else main

  private fun observe(t: ThreadState, heartbeatMs: Long, blocked: Long) {
    if (heartbeatMs == t.seenHeartbeatMs) return
    t.seenHeartbeatMs = heartbeatMs
    t.mainBlockedAtHeartbeat = blocked
  }

  /** The freeze forgiven for silence counted from [since], if any. */
  private fun frozenSince(t: ThreadState, since: Long): Long =
    if (since == t.graceHeartbeatMs) t.frozenMs else 0L

  /** Main-blocked time charged to [t] since its hang started (zero for main). */
  private fun blockedDuring(t: ThreadState): Long =
    if (t === js) mainBlockedTotalMs - t.hangMainBlockedAtStart else 0L

  private fun sample(
    t: ThreadState,
    elapsed: Long,
    nowMs: Long,
    heartbeatMs: Long,
    events: MutableList<Event>,
    jsAlsoUnresponsive: Boolean,
    mainBlockedAtStart: Long,
  ) {
    val wasInHang = t.detector.inHang
    // In the grace window after a stall a new hang is not opened, but an open
    // one can still end.
    val inGrace = nowMs < t.graceUntilMs
    if (!wasInHang && (inGrace || draining)) return
    if (t.detector.onSample(elapsed)) {
      t.hangStartMs = heartbeatMs
      t.hangMainBlockedAtStart = mainBlockedAtStart
      t.detectionMs = elapsed
      t.durationMs = elapsed
      t.lastProgressMs = nowMs
      t.reported = false
      events += Detected(t.source, elapsed, heartbeatMs, jsAlsoUnresponsive)
      return
    }
    if (!wasInHang) return
    if (!t.detector.inHang) {
      // Answered again: the hang ran from its last answer before to this one,
      // less any main-blocked time already left out of its silence.
      val length = maxOf(
        t.durationMs,
        heartbeatMs - t.hangStartMs - blockedDuring(t) - frozenSince(t, t.hangStartMs),
      )
      events += if (!t.reported) {
        Ended(t.source, length, DURATION_HANG_END, heartbeatMs)
      } else {
        // Reported while still going; now it is known to have ended.
        RecoveredAfterReport(t.source, length, heartbeatMs)
      }
      t.reported = false
      return
    }
    if (t.reported) return
    t.durationMs = maxOf(t.durationMs, elapsed)
    if (t.reportsWhileHung && !draining && t.durationMs - t.detectionMs >= REPORT_AFTER_MS) {
      t.reported = true
      events += Ended(t.source, t.durationMs, DURATION_ONGOING, nowMs)
      return
    }
    // Every second at first; a hang past a minute is saved every ten.
    val every = if (t.durationMs >= SLOW_PROGRESS_AFTER_MS) SLOW_PROGRESS_EVERY_MS else PROGRESS_EVERY_MS
    if (nowMs - t.lastProgressMs >= every) {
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
    /** How often a running hang's saved length is brought up to date... */
    const val PROGRESS_EVERY_MS = 1000L
    /** ...and, once it has run this long, how much less often. */
    const val SLOW_PROGRESS_AFTER_MS = 60_000L
    const val SLOW_PROGRESS_EVERY_MS = 10_000L
  }
}
