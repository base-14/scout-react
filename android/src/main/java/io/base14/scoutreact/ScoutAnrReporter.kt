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
    val jsAlsoUnresponsive: Boolean,
    val dump: Map<String, Any>,
  )

  private val open = HashMap<String, Open>()
  /** Reports sent as `ongoing`, by source, until their hang ends. */
  private val reportedOngoing = HashMap<String, String>()

  @Synchronized
  fun onEvent(event: ScoutAnrMonitor.Event) {
    when (event) {
      is ScoutAnrMonitor.Detected -> detected(event)
      is ScoutAnrMonitor.Progress -> open[event.source]?.let {
        store?.update(it.id, mapOf(DURATION_MS to event.durationMs))
      }
      is ScoutAnrMonitor.Ended -> ended(event)
      is ScoutAnrMonitor.RecoveredAfterReport -> reportedOngoing.remove(event.source)?.let { id ->
        store?.recordHangEnd(id, toWall(event.endMs), event.durationMs)
      }
    }
  }

  private fun detected(e: ScoutAnrMonitor.Detected) {
    val dump = capture(e.source).toMutableMap()
    // The JS thread was past the threshold too: its stack goes along, since
    // the main hang alone may not explain it.
    if (e.jsAlsoUnresponsive) {
      val jsThreads = capture(ScoutAnrMonitor.SOURCE_JS)[THREADS_KEY] as? String
      val merged = mergeThreads(dump[THREADS_KEY] as? String, jsThreads)
      if (merged != null) dump[THREADS_KEY] = merged
    }
    // A main stack with no label is the main thread's.
    if (STACK_THREAD_KEY !in dump && MAIN_STACK_KEY in dump) {
      dump[STACK_THREAD_KEY] = ScoutThreadDump.STACK_THREAD_MAIN
    }
    val hangStartWall = toWall(e.hangStartMs)
    val o = Open(UUID.randomUUID().toString(), e.detectionMs, e.jsAlsoUnresponsive, dump)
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
      put(RECOVERED, "false")
      if (e.jsAlsoUnresponsive) put(JS_ALSO_UNRESPONSIVE, "true")
      put(HANG_START_MS, hangStartWall)
      // Never moved: the OS's kill is matched from when the hang began.
      put(ScoutAnrReportStore.MATCH_START_MS, hangStartWall)
      // Read by the JS side's disabled-period check, like a crash report's.
      put(CRASH_TIMESTAMP, hangStartWall.toString())
      dump[STACK_THREAD_KEY]?.let { put(STACK_THREAD, it) }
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
    val recovered = if (e.durationSource == ScoutAnrMonitor.DURATION_HANG_END) "true" else "false"
    // The span covers the length reported, which for a JS hang leaves out
    // time the main thread was blocked: it ends at the end and starts that
    // long before.
    val startWall = endWall - e.durationMs
    val fields = mutableMapOf<String, Any>(
      DURATION_MS to e.durationMs,
      DURATION_SOURCE to e.durationSource,
      RECOVERED to recovered,
      HANG_START_MS to startWall,
    )
    // Only a hang that ended has an end; an ongoing one was still going.
    if (recovered == "true") fields[HANG_END_MS] = endWall
    // Its end, recorded later, must not drop it from exit-record matching.
    if (e.durationSource == ScoutAnrMonitor.DURATION_ONGOING) {
      fields[ScoutAnrReportStore.REPORTED_ONGOING] = true
    }
    store?.update(o.id, fields)
    if (e.durationSource == ScoutAnrMonitor.DURATION_ONGOING) {
      reportedOngoing[e.source] = o.id
      // Sent while the thread is still hung. For a main-thread hang the
      // export's confirmation can't reach JS until main is free, and the app
      // is often killed first: marked as handed over now, so a replay after a
      // kill says it may be a duplicate even if JS never got to mark it.
      store?.setSent(o.id, true)
    }
    val payload = HashMap<String, Any>()
    payload["durationMs"] = e.durationMs
    payload["thresholdMs"] = thresholdMs
    payload["source"] = e.source
    payload["reportId"] = o.id
    payload["detectionMs"] = o.detectionMs
    payload["durationSource"] = e.durationSource
    payload["recovered"] = recovered
    if (o.jsAlsoUnresponsive) payload["jsAlsoUnresponsive"] = true
    payload["hangStartEpochMs"] = startWall
    payload["hangEndEpochMs"] = endWall
    o.dump[STACK_THREAD_KEY]?.let { payload["stackThread"] = it }
    o.dump[MAIN_STACK_KEY]?.let { payload["mainThreadStack"] = it }
    o.dump[THREADS_KEY]?.let { payload["threadsJson"] = it }
    send(payload)
  }

  private fun capture(source: String): Map<String, Any> = try {
    captureStack(source)
  } catch (_: Throwable) {
    emptyMap()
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
    const val RECOVERED = "anr.recovered"
    const val JS_ALSO_UNRESPONSIVE = "anr.js_also_unresponsive"
    const val MAIN_THREAD_STACK = "anr.main_thread_stack"
    const val THREADS_JSON = "anr.threads_json"
    const val STACK_THREAD = "anr.stack_thread"
    const val BREADCRUMBS = "breadcrumbs"
    const val CRASH_TIMESTAMP = "crash.timestamp"
    private const val MAIN_STACK_KEY = "main_thread_stack"
    private const val THREADS_KEY = "threads_json"
    private const val STACK_THREAD_KEY = "stack_thread"

    /**
     * [main]'s `threads_json` with the JS thread's entries added; null when
     * there is nothing to add (no JS thread found falls back to main).
     */
    fun mergeThreads(main: String?, js: String?): String? {
      if (main.isNullOrBlank() || js.isNullOrBlank()) return null
      return try {
        val out = org.json.JSONArray(main)
        val names = (0 until out.length()).map { out.optJSONObject(it)?.optString("name") }.toSet()
        val extra = org.json.JSONArray(js)
        var added = false
        for (i in 0 until extra.length()) {
          val t = extra.optJSONObject(i) ?: continue
          if (t.optString("name") in names) continue
          out.put(t)
          added = true
        }
        if (added) out.toString() else null
      } catch (_: Throwable) {
        null
      }
    }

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
