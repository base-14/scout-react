package io.base14.scoutreact

import org.json.JSONObject
import java.io.File
import java.util.UUID

/**
 * The crash reports waiting in `scout-crash/pending` for the JS reader.
 *
 * A report stays until JS confirms its span was exported ([acknowledge]), not
 * just read: a launch that dies between sending a report and the export's
 * confirmation used to lose it. Each report gets a `crash.report_id` the first
 * time it is handed out (unless its writer gave it one), saved with it, so a
 * report sent again carries the same id and the backend can tell the copies
 * apart. JS also saves the context its first send took from that launch
 * ([setReplayContext]), so a later launch sends the same.
 *
 * A report is handed out once per process ([take]): a JS reload runs the
 * reader again while the first read's export may still be in flight.
 *
 * [read] and [clear] are the older read-then-delete-all pair ([clearTaken]
 * after [take] the same, for a reader that can't acknowledge). [clear] deletes
 * only what the last [read] returned: another crash, or an exit record an ANR
 * report hands back when ANR detection is turned off, may be written between
 * JS's read and its clear, and must wait for the next read rather than be
 * deleted unsent.
 *
 * Free of Android imports so it can be unit-tested on the JVM.
 */
internal class ScoutPendingReports(
  private val dir: File,
  private val newId: () -> String = { UUID.randomUUID().toString() },
) {
  private val lastRead = HashSet<File>()
  /** File names this process handed to JS; not handed out again by it. */
  private val handedOut = HashSet<String>()
  private val lastTaken = HashSet<File>()

  /** Every report, oldest first; unreadable ones are left out but cleared. */
  @Synchronized
  fun read(): List<JSONObject> {
    lastRead.clear()
    return files().mapNotNull { f ->
      lastRead += f
      parse(f)
    }
  }

  @Synchronized
  fun clear() {
    for (f in lastRead) f.delete()
    lastRead.clear()
  }

  /**
   * The reports this process hasn't handed out yet, oldest first, each with
   * its `crash.report_id`. An unreadable one is deleted: it can never be sent.
   */
  @Synchronized
  fun take(): List<JSONObject> {
    lastTaken.clear()
    val out = ArrayList<JSONObject>()
    for (f in files()) {
      if (f.name in handedOut) continue
      val report = parse(f)
      if (report == null) {
        f.delete()
        continue
      }
      if (report.optString(REPORT_ID).isEmpty()) {
        report.put(REPORT_ID, newId())
        write(f, report)
      }
      handedOut += f.name
      lastTaken += f
      out += report
    }
    return out
  }

  /** Deletes what the last [take] handed out, for a reader that can't acknowledge. */
  @Synchronized
  fun clearTaken() {
    for (f in lastTaken) f.delete()
    lastTaken.clear()
  }

  /** Saves [json] with the report, for a later launch that sends it again. */
  @Synchronized
  fun setReplayContext(id: String, json: String) {
    val f = find(id) ?: return
    val report = parse(f) ?: return
    report.put(REPLAY_CONTEXT, json)
    write(f, report)
  }

  /** The reports' spans are out (or they were dropped on purpose): deleted. */
  @Synchronized
  fun acknowledge(ids: Collection<String>) {
    if (ids.isEmpty()) return
    val wanted = ids.toHashSet()
    for (f in files()) {
      val id = parse(f)?.optString(REPORT_ID) ?: continue
      if (id in wanted) f.delete()
    }
  }

  private fun find(id: String): File? =
    files().firstOrNull { parse(it)?.optString(REPORT_ID) == id }

  private fun files(): List<File> {
    if (!dir.exists()) return emptyList()
    val files = dir.listFiles { f -> f.isFile && f.name.endsWith(".json") } ?: return emptyList()
    return files.sortedBy { it.lastModified() }
  }

  private fun parse(f: File): JSONObject? = try {
    JSONObject(f.readText())
  } catch (_: Throwable) {
    null
  }

  /** Rewrites [f] in place, through a temp file, keeping its age for the ordering. */
  private fun write(f: File, report: JSONObject) {
    try {
      val modified = f.lastModified()
      val tmp = File(dir, "${f.name}.tmp")
      tmp.writeText(report.toString())
      if (!tmp.renameTo(f)) {
        f.writeText(report.toString())
        tmp.delete()
      }
      if (modified > 0) f.setLastModified(modified)
    } catch (_: Throwable) {
    }
  }

  companion object {
    const val REPORT_ID = "crash.report_id"
    /** Mirrors `REPLAY_CONTEXT_KEY` in native-crash.ts; internal, never on a span. */
    const val REPLAY_CONTEXT = "scout.replay_context"
  }
}
