package io.base14.scoutreact

import org.json.JSONObject
import java.io.File

/**
 * The crash reports waiting in `scout-crash/pending` for the JS reader.
 *
 * [clear] deletes only what the last [read] returned: another crash, or an
 * exit record an ANR report hands back when ANR detection is turned off, may
 * be written between JS's read and its clear, and must wait for the next
 * read rather than be deleted unsent.
 *
 * Free of Android imports so it can be unit-tested on the JVM.
 */
internal class ScoutPendingReports(private val dir: File) {
  private val lastRead = HashSet<File>()

  /** Every report, oldest first; unreadable ones are left out but cleared. */
  @Synchronized
  fun read(): List<JSONObject> {
    lastRead.clear()
    if (!dir.exists()) return emptyList()
    val files = dir.listFiles { f -> f.isFile && f.name.endsWith(".json") } ?: return emptyList()
    return files.sortedBy { it.lastModified() }.mapNotNull { f ->
      lastRead += f
      try {
        JSONObject(f.readText())
      } catch (_: Throwable) {
        null
      }
    }
  }

  @Synchronized
  fun clear() {
    for (f in lastRead) f.delete()
    lastRead.clear()
  }
}
