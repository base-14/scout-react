package io.base14.scoutreact

import android.os.Looper

object ScoutThreadDumpCollector {

  /**
   * Reads ONE thread's stack: the JS thread for a JS-thread hang (when it can
   * be found), otherwise the main thread. Never Thread.getAllStackTraces():
   * reading another thread's stack makes ART suspend it, and reading all of
   * them suspends every thread. If one (e.g. ART's own "Profile Saver") does
   * not suspend within ART's timeout, ART aborts the whole process ("Thread
   * suspension timed out", SIGABRT) from this watchdog. Only the one thread
   * read here is suspended. When the OS kills the app for an ANR, the full
   * all-threads dump arrives on the next launch in the ApplicationExitInfo
   * record's tombstone (Android 11+, ScoutExitInfoCollector).
   */
  fun capture(source: String): Map<String, Any> {
    if (source == "js") {
      try {
        val js = ScoutThreadDump.findJsThread(liveThreads())
        if (js != null) return ScoutThreadDump.buildJs(js, js.stackTrace)
      } catch (_: Throwable) {
      }
    }
    return try {
      val mainThread = Looper.getMainLooper().thread
      ScoutThreadDump.build(mainThread, mainThread.stackTrace)
    } catch (_: Throwable) {
      emptyMap()
    }
  }

  /** Lists threads via the root ThreadGroup, which suspends nothing. */
  private fun liveThreads(): List<Thread> {
    var group = Thread.currentThread().threadGroup ?: return emptyList()
    while (true) group = group.parent ?: break
    var buf = arrayOfNulls<Thread>(group.activeCount() + 16)
    var n = group.enumerate(buf, true)
    while (n == buf.size) {
      buf = arrayOfNulls(buf.size * 2)
      n = group.enumerate(buf, true)
    }
    return buf.take(n).filterNotNull()
  }
}
