package io.base14.scoutreact

import org.json.JSONArray
import org.json.JSONObject

/**
 * Formats the ANR watchdog's thread dump from one already-captured stack.
 * Kept free of Android APIs so the JVM unit tests can check the payload shape.
 */
object ScoutThreadDump {

  const val MAX_FRAMES_PER_THREAD = 64

  /** `anr.stack_thread`: whose stack the dump holds. A JS-thread hang whose
   *  JS thread could not be found falls back to main and says so. */
  const val STACK_THREAD_MAIN = "main"
  const val STACK_THREAD_JS = "js"

  /**
   * React Native's JS thread: `mqt_v_js` under the new architecture
   * (bridgeless `ReactInstance`), `mqt_js` under the old bridge.
   */
  val JS_THREAD_NAMES = listOf("mqt_v_js", "mqt_js")

  fun findJsThread(threads: Iterable<Thread>): Thread? {
    val list = threads.toList()
    for (name in JS_THREAD_NAMES) {
      list.firstOrNull { it.name == name }?.let { return it }
    }
    return null
  }

  /**
   * `main_thread_stack` (one `StackTraceElement.toString()` line per frame),
   * `stack_thread` and `threads_json` (a one-entry array of `{name, state, priority, daemon,
   * frames}`, the shape the RUM UI reads). No `thread_count`: the dump holds a
   * single thread, not every live one.
   */
  fun build(thread: Thread, frames: Array<StackTraceElement>): Map<String, Any> {
    val out = HashMap<String, Any>()
    out["stack_thread"] = STACK_THREAD_MAIN
    out["main_thread_stack"] = formatStack(frames)
    try {
      out["threads_json"] = JSONArray().put(threadJson(thread, frames)).toString()
    } catch (_: Throwable) {
    }
    return out
  }

  /**
   * A JS-thread hang: `threads_json` holds the JS thread alone and there is no
   * `main_thread_stack`, since the main thread was not read (and was not the
   * one stuck). The RUM UI labels `anr.main_thread_stack` "Main Thread", so
   * putting the JS stack there would mislabel it.
   */
  fun buildJs(thread: Thread, frames: Array<StackTraceElement>): Map<String, Any> {
    val out = HashMap<String, Any>()
    out["stack_thread"] = STACK_THREAD_JS
    try {
      out["threads_json"] = JSONArray().put(threadJson(thread, frames)).toString()
    } catch (_: Throwable) {
    }
    return out
  }

  private fun formatStack(frames: Array<StackTraceElement>): String {
    val sb = StringBuilder()
    var count = 0
    for (frame in frames) {
      if (count >= MAX_FRAMES_PER_THREAD) {
        sb.append("...")
        break
      }
      sb.append(frame.toString()).append('\n')
      count++
    }
    return sb.toString()
  }

  private fun threadJson(thread: Thread, frames: Array<StackTraceElement>): JSONObject {
    val obj = JSONObject()
    obj.put("name", thread.name)
    obj.put("state", thread.state.name)
    obj.put("priority", thread.priority)
    obj.put("daemon", thread.isDaemon)
    val frameArr = JSONArray()
    for (frame in frames.take(MAX_FRAMES_PER_THREAD)) {
      frameArr.put(frame.toString())
    }
    // Cut short: say so, as main_thread_stack does (and scout-kmp).
    if (frames.size > MAX_FRAMES_PER_THREAD) frameArr.put("...")
    obj.put("frames", frameArr)
    return obj
  }
}
