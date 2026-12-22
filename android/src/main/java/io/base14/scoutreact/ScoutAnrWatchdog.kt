package io.base14.scoutreact

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log

/**
 * Polls the main and JS threads every [POLL_INTERVAL_MS] and hands the
 * decisions [ScoutAnrMonitor] makes to [onEvent]. Times in the events are
 * `SystemClock.uptimeMillis()`.
 */
class ScoutAnrWatchdog internal constructor(
  internal val thresholdMs: Long,
  private val onEvent: (ScoutAnrMonitor.Event) -> Unit,
) {
  private var watchdogThread: Thread? = null
  @Volatile private var running = false
  @Volatile private var lastMainHeartbeatMs = 0L
  @Volatile private var lastJsHeartbeatMs = 0L
  @Volatile private var jsPaused = false
  @Volatile private var drainUntilMs = 0L
  /** Guards ending a drain against [resumeIfDraining]. */
  private val drainLock = Any()
  private val mainHandler = Handler(Looper.getMainLooper())

  fun start() {
    running = true
    val now = SystemClock.uptimeMillis()
    lastMainHeartbeatMs = now
    lastJsHeartbeatMs = now
    // Fixed 100ms cadence: detection lands at threshold + ~0.1s instead of
    // threshold + up to a full poll (500ms at the default 5s threshold).
    val pollMs = POLL_INTERVAL_MS.coerceAtMost(thresholdMs)
    Log.i(TAG, "start threshold=${thresholdMs}ms poll=${pollMs}ms")
    watchdogThread = Thread({
      val monitor = ScoutAnrMonitor(thresholdMs, pollMs)
      var pendingMainHeartbeat = false
      var cycle = 0L
      while (running) {
        val done = synchronized(drainLock) {
          monitor.draining = drainUntilMs > 0L
          val over = monitor.draining &&
            (!monitor.hasOpenHang() || SystemClock.uptimeMillis() > drainUntilMs)
          if (over) running = false
          over
        }
        if (done) break
        if (!pendingMainHeartbeat) {
          pendingMainHeartbeat = true
          mainHandler.post {
            lastMainHeartbeatMs = SystemClock.uptimeMillis()
            pendingMainHeartbeat = false
          }
        }
        val sleptFrom = SystemClock.uptimeMillis()
        try {
          Thread.sleep(pollMs)
        } catch (_: InterruptedException) {
          break
        }
        val nowMs = SystemClock.uptimeMillis()
        val mainHeartbeat = lastMainHeartbeatMs
        val jsHeartbeat = lastJsHeartbeatMs
        cycle++
        val slept = nowMs - sleptFrom
        // 100ms polling makes a per-cycle log far too chatty; log once a
        // second, or whenever a thread is visibly lagging or the watchdog
        // itself overslept.
        if (cycle % LOG_EVERY_N_CYCLES == 0L ||
          nowMs - mainHeartbeat > ScoutAnrMonitor.MAIN_RECOVERY_MS ||
          nowMs - jsHeartbeat > ScoutAnrMonitor.JS_RECOVERY_MS ||
          slept - pollMs > ScoutAnrMonitor.STALL_TOLERANCE_MS
        ) {
          Log.i(
            TAG,
            "cycle=$cycle main=${nowMs - mainHeartbeat}ms js=${nowMs - jsHeartbeat}ms " +
              "slept=${slept}ms inHang(m/j)=${monitor.inHang("main")}/${monitor.inHang("js")}",
          )
        }
        for (event in monitor.onPoll(nowMs, slept, mainHeartbeat, jsHeartbeat, jsPaused)) {
          if (event !is ScoutAnrMonitor.Progress) Log.w(TAG, "$event")
          fireSafe(event)
        }
      }
      Log.i(TAG, "watchdog loop exited")
    }, "scout-anr-watchdog")
    watchdogThread?.start()
  }

  fun notifyJsAlive() {
    lastJsHeartbeatMs = SystemClock.uptimeMillis()
  }

  /**
   * Stops judging the JS thread while the app is in the background, where
   * React Native pauses JS timers and so the heartbeat. What happens on
   * resume is [ScoutAnrMonitor]'s call: the time away is not silence, but a
   * JS hang open since before the pause is still the same hang.
   */
  fun setJsPaused(paused: Boolean) {
    jsPaused = paused
    Log.i(TAG, "js tracking ${if (paused) "paused" else "resumed"}")
  }

  fun stop() {
    Log.i(TAG, "stop")
    running = false
    watchdogThread?.interrupt()
    watchdogThread = null
  }

  /**
   * Stops once no hang is open. Called from JS (the SDK was disabled
   * mid-hang): a main hang open now is followed until the thread answers, so
   * its saved report, replayed on a later launch, has its real length and
   * says it recovered. JS just ran, so a JS hang open now has ended.
   */
  fun stopAfterOpenHangs() {
    Log.i(TAG, "stop after open hangs")
    lastJsHeartbeatMs = SystemClock.uptimeMillis()
    drainUntilMs = SystemClock.uptimeMillis() + MAX_DRAIN_MS
  }

  /**
   * Detection was turned on again while this watchdog, stopped from JS, still
   * follows an open hang: it carries on as a running watchdog, so that hang
   * is reported once, by it, instead of being detected again by a new one.
   * False when it has already stopped.
   */
  fun resumeIfDraining(): Boolean = synchronized(drainLock) {
    if (!running || drainUntilMs == 0L) return@synchronized false
    drainUntilMs = 0L
    Log.i(TAG, "resumed while following an open hang")
    true
  }

  private fun fireSafe(event: ScoutAnrMonitor.Event) {
    try {
      onEvent(event)
    } catch (t: Throwable) {
      Log.e(TAG, "onEvent threw: $t")
    }
  }

  companion object {
    private const val TAG = "ScoutAnrWatchdog"
    private const val POLL_INTERVAL_MS = 100L
    /** 50 cycles × 100ms = one heartbeat log every 5s, as before. */
    private const val LOG_EVERY_N_CYCLES = 50L
    /** How long a stopped watchdog may wait for an open hang to end. */
    private const val MAX_DRAIN_MS = 10L * 60 * 1000
  }
}
