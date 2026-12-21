package io.base14.scoutreact

import org.json.JSONArray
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
 * A short ledger of delivered reports (pid and hang start) outlives them, so
 * the OS's exit record of an ANR kill that a report already covers can be
 * recognised on the next launch ([coverExitAnr]).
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
    if (!SAFE_ID.matches(id)) return
    try {
      dir.mkdirs()
      val tmp = File(dir, "$id$TMP_SUFFIX")
      tmp.writeText(report.toString())
      if (!tmp.renameTo(file(id))) {
        file(id).writeText(report.toString())
        tmp.delete()
      }
      prune(keep = id)
    } catch (_: Throwable) {
    }
  }

  /** Merges [fields] into a saved report; nothing when it is already gone. */
  @Synchronized
  fun update(id: String, fields: Map<String, Any>) {
    if (!SAFE_ID.matches(id)) return
    val report = read(file(id)) ?: return
    for ((k, v) in fields) report.put(k, v)
    write(id, report)
  }

  /**
   * The report's span went out (or was dropped on purpose): forget it. A
   * main-thread hang that never recovered stays in the ledger, since the OS
   * may have killed the app for it.
   */
  @Synchronized
  fun acknowledge(id: String) {
    if (!SAFE_ID.matches(id)) return
    val report = read(file(id))
    if (report != null && couldBeKilledFor(report)) {
      remember(id, report.optInt(PID, -1), matchStart(report), report.optLong(HANG_END_MS, 0L))
    }
    discard(id)
  }

  /**
   * JS handed the report's span to the exporter ([sent]), or the export
   * failed (not [sent]). A report left marked sent by a process that died
   * before the export was confirmed (during a main-thread hang the
   * confirmation waits for main) is still replayed, flagged
   * `anr.possibly_duplicate`: the same `anr.report_id` twice beats a lost ANR.
   */
  @Synchronized
  fun setSent(id: String, sent: Boolean) {
    if (!SAFE_ID.matches(id)) return
    val report = read(file(id)) ?: return
    if (sent) report.put(SENT, true) else report.remove(SENT)
    write(id, report)
  }

  /**
   * A hang already reported as `ongoing` ended at [hangEndMs] after
   * [durationMs]: recorded on its report (which a replay then sends with its
   * real length, as `hang_end`), or on its ledger entry when the report is
   * gone, so a later kill isn't taken for it.
   */
  @Synchronized
  fun recordHangEnd(id: String, hangEndMs: Long, durationMs: Long) {
    if (!SAFE_ID.matches(id)) return
    val report = read(file(id))
    if (report != null) {
      report.put(HANG_END_MS, hangEndMs)
      report.put(HANG_START_MS, hangEndMs - durationMs)
      report.put(ScoutAnrReporter.DURATION_MS, durationMs)
      report.put(ScoutAnrReporter.DURATION_SOURCE, ScoutAnrMonitor.DURATION_HANG_END)
      report.put(ScoutAnrReporter.RECOVERED, "true")
      write(id, report)
      return
    }
    try {
      val ledger = readLedger()
      var changed = false
      for (i in 0 until ledger.length()) {
        val e = ledger.optJSONObject(i) ?: continue
        if (e.optString("id") != id) continue
        e.put("hang_end_ms", hangEndMs)
        changed = true
      }
      if (changed) File(dir, LEDGER).writeText(ledger.toString())
    } catch (_: Throwable) {
    }
  }

  /** Deletes a report that will never be sent. */
  @Synchronized
  fun discard(id: String) {
    if (!SAFE_ID.matches(id)) return
    try {
      file(id).delete()
    } catch (_: Throwable) {
    }
  }

  /**
   * Deletes every report and the ledger: ANR detection was turned off. A
   * report that took in the OS's exit record of an ANR kill (which was then
   * not written) goes back to [pendingDir] as that exit record, so the crash
   * reader still sends it.
   */
  @Synchronized
  fun clear(pendingDir: File?) {
    try {
      for (f in dir.listFiles() ?: emptyArray()) {
        if (pendingDir != null && f.name.endsWith(".json")) {
          read(f)?.takeIf { it.optString(KILLED_BY_OS) == "true" }?.let { restoreExitRecord(it, pendingDir) }
        }
        f.delete()
      }
    } catch (_: Throwable) {
    }
  }

  /** The exit-info record [coverExitAnr] folded into [report], in the reader's shape. */
  private fun restoreExitRecord(report: JSONObject, pendingDir: File) {
    val pid = report.optInt(PID, -1)
    val deathMs = report.optLong(DEATH_MS, 0L)
    if (pid < 0 || deathMs <= 0) return
    val out = JSONObject()
    // The session, user and release the report saved; never its ANR fields.
    for (k in report.keys()) if (k.startsWith("crash.")) out.put(k, report.get(k))
    out.put("crash.type", "anr")
    out.put("crash.source", ScoutExitInfoClassifier.SOURCE)
    out.put("crash.os_reason_name", "anr")
    out.put("crash.reason", report.optString(EXIT_DESCRIPTION))
    out.remove(EXIT_DESCRIPTION)
    out.put("crash.timestamp", ScoutTimeFormat.isoUtc(deathMs))
    try {
      pendingDir.mkdirs()
      File(pendingDir, "exit_${pid}_$deathMs.json").writeText(out.toString())
    } catch (_: Throwable) {
    }
  }

  /**
   * Reports this process may replay, oldest first, each counted as one more
   * delivery attempt and marked as claimed by [currentPid].
   *
   * Left out: this process's own reports (still being handled) and reports it
   * already claimed (a JS reload installs the reader again; the first replay's
   * ack may still be in flight). Deleted instead: reports past [MAX_ATTEMPTS]
   * or older than [MAX_AGE_MS], so one that keeps failing is not replayed
   * forever, unreadable ones and temp files a dying write left behind.
   */
  @Synchronized
  fun takePending(currentPid: Int): List<JSONObject> {
    val files = try {
      dir.listFiles { f -> f.isFile }
    } catch (_: Throwable) {
      null
    } ?: return emptyList()
    val now = nowMs()
    val out = ArrayList<JSONObject>()
    for (f in files.sortedBy { it.lastModified() }) {
      if (f.name.endsWith(TMP_SUFFIX)) {
        f.delete()
        continue
      }
      if (!f.name.endsWith(".json")) continue
      val report = read(f)
      if (report == null) {
        f.delete()
        continue
      }
      if (report.optInt(PID, -1) == currentPid) continue
      if (report.optInt(CLAIMED_BY, -1) == currentPid) continue
      val attempts = report.optInt(ATTEMPTS, 0) + 1
      val writtenAt = report.optLong(WRITTEN_AT, 0L)
      if (attempts > MAX_ATTEMPTS || (writtenAt > 0 && now - writtenAt > MAX_AGE_MS)) {
        f.delete()
        continue
      }
      report.put(ATTEMPTS, attempts)
      report.put(CLAIMED_BY, currentPid)
      if (report.optBoolean(SENT, false)) report.put(POSSIBLY_DUPLICATE, "true")
      report.remove(SENT)
      write(f.name.removeSuffix(".json"), report)
      out += report
    }
    return out
  }

  /**
   * Whether an ANR report covers the OS's exit record of [pid] killed for an
   * ANR at [deathMs]: a main-thread hang of that process that never recovered
   * (`process_exit` or `ongoing`) or was first sent as `ongoing`, started at most [EXIT_MATCH_WINDOW_MS]
   * before the death (and, if its end is known, ended at most
   * [EXIT_END_SLACK_MS] before it), still waiting here or already delivered.
   * Of several, the latest to start at or before the death. A waiting one
   * takes the record's [tombstone] (the OS's dump of every thread) and is
   * marked unrecovered, so the one span sent has both; it is replayed even
   * if an earlier export of it may have gone out.
   */
  @Synchronized
  fun coverExitAnr(pid: Int, deathMs: Long, tombstone: String?, description: String? = null): Boolean {
    fun matches(reportPid: Int, hangStart: Long, hangEnd: Long) =
      reportPid == pid && hangStart > 0 && hangStart <= deathMs &&
        deathMs - hangStart <= EXIT_MATCH_WINDOW_MS &&
        (hangEnd <= 0 || deathMs <= hangEnd + EXIT_END_SLACK_MS)
    val files = try {
      dir.listFiles { f -> f.isFile && f.name.endsWith(".json") }
    } catch (_: Throwable) {
      null
    } ?: emptyArray()
    var best: Pair<File, JSONObject>? = null
    for (f in files) {
      val report = read(f) ?: continue
      if (!couldBeKilledFor(report)) continue
      val start = matchStart(report)
      if (!matches(report.optInt(PID, -1), start, report.optLong(HANG_END_MS, 0L))) continue
      if (best == null || start > matchStart(best.second)) best = f to report
    }
    best?.let { (f, report) ->
      if (!tombstone.isNullOrEmpty()) report.put(TOMBSTONE, tombstone)
      report.put(ScoutAnrReporter.RECOVERED, "false")
      report.put(KILLED_BY_OS, "true")
      // Enough of the record to write it back if this report is never sent.
      report.put(DEATH_MS, deathMs)
      if (!description.isNullOrEmpty()) report.put(EXIT_DESCRIPTION, description)
      write(f.name.removeSuffix(".json"), report)
      return true
    }
    val ledger = readLedger()
    for (i in 0 until ledger.length()) {
      val e = ledger.optJSONObject(i) ?: continue
      if (matches(e.optInt("pid", -1), e.optLong("hang_start_ms", 0L), e.optLong("hang_end_ms", 0L))) {
        return true
      }
    }
    return false
  }

  /**
   * A main-thread hang the OS may kill the app for: one that never recovered,
   * or one sent as `ongoing` that ended later (the OS's dialog outlives the
   * hang; [EXIT_END_SLACK_MS] bounds how long after the end).
   */
  private fun couldBeKilledFor(report: JSONObject): Boolean =
    report.optString(ScoutAnrReporter.SOURCE_THREAD, ScoutAnrMonitor.SOURCE_MAIN) ==
      ScoutAnrMonitor.SOURCE_MAIN &&
      (report.optString(ScoutAnrReporter.DURATION_SOURCE) != ScoutAnrMonitor.DURATION_HANG_END ||
        report.optBoolean(REPORTED_ONGOING, false))

  /**
   * When the hang began, for matching an OS kill to it. `anr.hang_start_ms`
   * is the span's start, `end - length`, and moves later when a freeze is
   * left out of the length; this one stays where detection put it. A report
   * saved before it existed falls back to the span's start.
   */
  private fun matchStart(report: JSONObject): Long =
    report.optLong(MATCH_START_MS, 0L).takeIf { it > 0 } ?: report.optLong(HANG_START_MS, 0L)

  private fun remember(id: String, pid: Int, hangStart: Long, hangEnd: Long) {
    if (pid < 0 || hangStart <= 0) return
    try {
      val old = readLedger()
      val out = JSONArray()
      val from = maxOf(0, old.length() - (MAX_LEDGER - 1))
      for (i in from until old.length()) out.put(old.get(i))
      val entry = JSONObject().put("id", id).put("pid", pid).put("hang_start_ms", hangStart)
      if (hangEnd > 0) entry.put("hang_end_ms", hangEnd)
      out.put(entry)
      dir.mkdirs()
      File(dir, LEDGER).writeText(out.toString())
    } catch (_: Throwable) {
    }
  }

  private fun readLedger(): JSONArray = try {
    val f = File(dir, LEDGER)
    if (f.exists()) JSONArray(f.readText()) else JSONArray()
  } catch (_: Throwable) {
    JSONArray()
  }

  /** Keeps the newest [MAX_REPORTS]; a hang storm must not fill the disk. */
  private fun prune(keep: String) {
    val files = dir.listFiles { f -> f.isFile && f.name.endsWith(".json") } ?: return
    if (files.size <= MAX_REPORTS) return
    files.filter { it.name != "$keep.json" }
      .sortedBy { it.lastModified() }
      .take(files.size - MAX_REPORTS)
      .forEach { it.delete() }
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
    const val HANG_START_MS = "anr.hang_start_ms"
    const val TOMBSTONE = "crash.tombstone"
    const val KILLED_BY_OS = "anr.killed_by_os"
    const val POSSIBLY_DUPLICATE = "anr.possibly_duplicate"
    const val DEATH_MS = "crash.death_timestamp_ms"
    const val EXIT_DESCRIPTION = "crash.exit_description"
    const val HANG_END_MS = "anr.hang_end_ms"
    const val ATTEMPTS = "scout.delivery_attempts"
    const val CLAIMED_BY = "scout.claimed_by_pid"
    const val SENT = "scout.sent"
    /** Sent as `ongoing` before its hang ended; internal, never on the span. */
    const val REPORTED_ONGOING = "scout.reported_ongoing"
    const val WRITTEN_AT = "scout.written_at"
    /** When the hang began, as detected; internal, never on the span. */
    const val MATCH_START_MS = "scout.hang_start_ms"
    const val MAX_ATTEMPTS = 3
    const val MAX_AGE_MS = 7L * 24 * 60 * 60 * 1000
    const val MAX_REPORTS = 20
    const val MAX_LEDGER = 20
    /** How long after a hang starts the OS may still kill the app for it. */
    const val EXIT_MATCH_WINDOW_MS = 30L * 60 * 1000
    /** How long after a known hang end the OS's kill may still be for it. */
    const val EXIT_END_SLACK_MS = 10_000L
    private const val TMP_SUFFIX = ".json.tmp"
    private const val LEDGER = "delivered.ledger"

    /** Ids come back from JS: never let one name a path outside the store. */
    private val SAFE_ID = Regex("[A-Za-z0-9_-]{1,64}")
  }
}
