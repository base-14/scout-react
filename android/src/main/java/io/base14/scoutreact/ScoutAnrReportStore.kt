package io.base14.scoutreact

import org.json.JSONObject
import java.io.File

/**
 * ANR reports on disk, one JSON file each, from the moment a hang is detected
 * until JS confirms the span went out.
 *
 * A report used to exist only as a span in JS memory, so a hang that ended
 * with the process dying (the user closing the "isn't responding" dialog, the
 * OS killing a JS-thread hang) or an export that failed lost it. The next
 * launch replays whatever is still here.
 *
 * Kept apart from `scout-crash/pending`, which the crash reader clears
 * wholesale. Free of Android imports so it can be unit-tested on the JVM.
 */
internal class ScoutAnrReportStore(
  private val dir: File,
  private val nowMs: () -> Long = System::currentTimeMillis,
) {
  @Synchronized
  fun write(id: String, report: JSONObject) {
    try {
      dir.mkdirs()
      val tmp = File(dir, "$id.json.tmp")
      tmp.writeText(report.toString())
      if (!tmp.renameTo(file(id))) {
        file(id).writeText(report.toString())
        tmp.delete()
      }
    } catch (_: Throwable) {
    }
  }

  /** Merges [fields] into a saved report; nothing when it is already gone. */
  @Synchronized
  fun update(id: String, fields: Map<String, Any>) {
    val report = read(file(id)) ?: return
    for ((k, v) in fields) report.put(k, v)
    write(id, report)
  }

  @Synchronized
  fun delete(id: String) {
    if (!SAFE_ID.matches(id)) return
    try {
      file(id).delete()
    } catch (_: Throwable) {
    }
  }

  /**
   * Reports written by other processes, oldest first, each counted as one
   * more delivery attempt. Reports past [MAX_ATTEMPTS] or older than
   * [MAX_AGE_MS] are deleted instead: one that keeps failing must not be
   * replayed forever. This process's own reports are still being handled.
   */
  @Synchronized
  fun takePending(currentPid: Int): List<JSONObject> {
    val files = try {
      dir.listFiles { f -> f.isFile && f.name.endsWith(".json") }
    } catch (_: Throwable) {
      null
    } ?: return emptyList()
    val now = nowMs()
    val out = ArrayList<JSONObject>()
    for (f in files.sortedBy { it.lastModified() }) {
      val report = read(f)
      if (report == null) {
        f.delete()
        continue
      }
      if (report.optInt(PID, -1) == currentPid) continue
      val attempts = report.optInt(ATTEMPTS, 0) + 1
      val writtenAt = report.optLong(WRITTEN_AT, 0L)
      if (attempts > MAX_ATTEMPTS || (writtenAt > 0 && now - writtenAt > MAX_AGE_MS)) {
        f.delete()
        continue
      }
      report.put(ATTEMPTS, attempts)
      write(f.name.removeSuffix(".json"), report)
      out += report
    }
    return out
  }

  private fun file(id: String) = File(dir, "$id.json")

  private fun read(f: File): JSONObject? = try {
    if (f.exists()) JSONObject(f.readText()) else null
  } catch (_: Throwable) {
    null
  }

  companion object {
    const val REPORT_ID = "anr.report_id"
    const val PID = "crash.pid"
    const val ATTEMPTS = "scout.delivery_attempts"
    const val WRITTEN_AT = "scout.written_at"
    const val MAX_ATTEMPTS = 3
    const val MAX_AGE_MS = 7L * 24 * 60 * 60 * 1000

    /** Ids come back from JS: never let one name a path outside the store. */
    private val SAFE_ID = Regex("[A-Za-z0-9_-]{1,64}")
  }
}
