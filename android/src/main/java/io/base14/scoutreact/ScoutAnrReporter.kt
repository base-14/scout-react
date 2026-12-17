package io.base14.scoutreact

import org.json.JSONObject
import java.util.UUID

/**
 * Turns the watchdog's events into saved ANR reports and the `ScoutAnr` event
 * JS builds the span from.
 *
 * - [ScoutAnrMonitor.Detected]: the stack is read now, while the thread is
 *   still stuck, and the report is saved with the session, user, release and
 *   breadcrumbs current now. If the process dies before the hang ends, or
 *   before JS confirms the span went out, the next launch replays it.
 * - [ScoutAnrMonitor.Progress]: the saved length is brought up to date.
 * - [ScoutAnrMonitor.Ended]: the report gets its final length and goes to JS.
 *
 * The clocks and the stack reader are passed in so this runs on the JVM in
 * unit tests; on a device they are `SystemClock.uptimeMillis`,
 * `System.currentTimeMillis` and [ScoutThreadDumpCollector.capture].
 */
internal class ScoutAnrReporter(
  private val store: ScoutAnrReportStore?,
  private val thresholdMs: Long,
  private val release: ScoutRelease?,
  private val context: ScoutCrashContext = ScoutCrashContext.current,
  private val pid: Int,
  private val uptimeMs: () -> Long,
  private val wallMs: () -> Long,
  private val captureStack: (String) -> Map<String, Any>,
  private val send: (Map<String, Any>) -> Unit,
) {
  private class Open(
    val id: String,
    val detectionMs: Long,
    val hangStartWallMs: Long,
    val dump: Map<String, Any>,
  )

  private val open = HashMap<String, Open>()

  @Synchronized
  fun onEvent(event: ScoutAnrMonitor.Event) {
    when (event) {
      is ScoutAnrMonitor.Detected -> detected(event)
      is ScoutAnrMonitor.Progress -> open[event.source]?.let {
        store?.update(it.id, mapOf(DURATION_MS to event.durationMs))
      }
      is ScoutAnrMonitor.Ended -> ended(event)
    }
  }

  private fun detected(e: ScoutAnrMonitor.Detected) {
    val dump = try {
      captureStack(e.source)
    } catch (_: Throwable) {
      emptyMap()
    }
    val hangStartWall = toWall(e.hangStartMs)
    val o = Open(UUID.randomUUID().toString(), e.detectionMs, hangStartWall, dump)
    open[e.source] = o
    val report = JSONObject().apply {
      put(ScoutAnrReportStore.REPORT_ID, o.id)
      put(ScoutAnrReportStore.PID, pid)
      put(ScoutAnrReportStore.WRITTEN_AT, wallMs())
      put(SOURCE_THREAD, e.source)
      put(THRESHOLD_MS, thresholdMs)
      put(DETECTION_MS, e.detectionMs)
      put(DURATION_MS, e.detectionMs)
      // What a replay says unless the hang is seen to end first.
      put(DURATION_SOURCE, ScoutAnrMonitor.DURATION_PROCESS_EXIT)
      put(HANG_START_MS, hangStartWall)
      // Read by the JS side's disabled-period check, like a crash report's.
      put(CRASH_TIMESTAMP, hangStartWall.toString())
      dump[MAIN_STACK_KEY]?.let { put(MAIN_THREAD_STACK, it) }
      dump[THREADS_KEY]?.let { put(THREADS_JSON, it) }
      context.breadcrumbs.takeIf { it.isNotBlank() }?.let { put(BREADCRUMBS, it) }
      for ((k, v) in ScoutCrashRelease.attributes(release)) put(k, v)
      for ((k, v) in context.reportFields()) put(k, v)
    }
    store?.write(o.id, report)
  }

  private fun ended(e: ScoutAnrMonitor.Ended) {
    val o = open.remove(e.source) ?: return
    val endWall = toWall(e.endMs)
    store?.update(
      o.id,
      mapOf(
        DURATION_MS to e.durationMs,
        DURATION_SOURCE to e.durationSource,
        HANG_END_MS to endWall,
      ),
    )
    val payload = HashMap<String, Any>()
    payload["durationMs"] = e.durationMs
    payload["thresholdMs"] = thresholdMs
    payload["source"] = e.source
    payload["reportId"] = o.id
    payload["detectionMs"] = o.detectionMs
    payload["durationSource"] = e.durationSource
    payload["hangStartEpochMs"] = o.hangStartWallMs
    payload["hangEndEpochMs"] = endWall
    o.dump[MAIN_STACK_KEY]?.let { payload["mainThreadStack"] = it }
    o.dump[THREADS_KEY]?.let { payload["threadsJson"] = it }
    send(payload)
  }

  /** An uptime instant on the wall clock, as of now. */
  private fun toWall(uptime: Long): Long = wallMs() - (uptimeMs() - uptime)

  companion object {
    const val SOURCE_THREAD = "anr.source_thread"
    const val THRESHOLD_MS = "anr.threshold_ms"
    const val DETECTION_MS = "anr.detection_ms"
    const val DURATION_MS = "anr.duration_ms"
    const val DURATION_SOURCE = "anr.duration_source"
    const val HANG_START_MS = "anr.hang_start_ms"
    const val HANG_END_MS = "anr.hang_end_ms"
    const val MAIN_THREAD_STACK = "anr.main_thread_stack"
    const val THREADS_JSON = "anr.threads_json"
    const val BREADCRUMBS = "breadcrumbs"
    const val CRASH_TIMESTAMP = "crash.timestamp"
    private const val MAIN_STACK_KEY = "main_thread_stack"
    private const val THREADS_KEY = "threads_json"

    /** A saved report's top-level values, for handing to JS. */
    fun toMap(report: JSONObject): Map<String, Any?> {
      val out = HashMap<String, Any?>()
      for (k in report.keys()) {
        val v = report.get(k)
        out[k] = if (v == JSONObject.NULL) null else if (v is JSONObject) v.toString() else v
      }
      return out
    }
  }
}
