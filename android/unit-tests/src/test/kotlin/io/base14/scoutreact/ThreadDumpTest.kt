package io.base14.scoutreact

import java.io.File
import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Payload of the ANR watchdog's thread dump (B14-3769). The watchdog reads one
 * thread's stack (main, or JS for a JS-thread hang); the RUM UI still gets a
 * `threads_json` array in the shape it parses.
 */
class ThreadDumpTest {
  private fun frames(n: Int) = Array(n) { i ->
    StackTraceElement("com.example.Foo", "bar$i", "Foo.java", i + 1)
  }

  private val mainThread = Thread({}, "main")

  @Test
  fun `main thread stack is one StackTraceElement line per frame`() {
    val out = ScoutThreadDump.build(mainThread, frames(2))
    assertEquals(
      "com.example.Foo.bar0(Foo.java:1)\ncom.example.Foo.bar1(Foo.java:2)\n",
      out["main_thread_stack"],
    )
  }

  @Test
  fun `threads_json holds only the main thread in the shape the RUM UI reads`() {
    val out = ScoutThreadDump.build(mainThread, frames(2))
    val arr = JSONArray(out["threads_json"] as String)
    assertEquals(1, arr.length())
    val t = arr.getJSONObject(0)
    assertEquals("main", t.getString("name"))
    assertEquals("NEW", t.getString("state"))
    assertEquals(mainThread.priority, t.getInt("priority"))
    assertFalse(t.getBoolean("daemon"))
    assertEquals("com.example.Foo.bar1(Foo.java:2)", t.getJSONArray("frames").getString(1))
  }

  @Test
  fun `sends no thread_count since the dump is not every live thread`() {
    assertFalse(ScoutThreadDump.build(mainThread, frames(1)).containsKey("thread_count"))
  }

  @Test
  fun `caps frames per thread`() {
    val max = ScoutThreadDump.MAX_FRAMES_PER_THREAD
    val out = ScoutThreadDump.build(mainThread, frames(max + 10))
    val stack = out["main_thread_stack"] as String
    assertEquals(max, stack.lines().count { it.startsWith("com.example") })
    assertTrue(stack.endsWith("..."))
    val t = JSONArray(out["threads_json"] as String).getJSONObject(0)
    assertEquals(max, t.getJSONArray("frames").length())
  }

  @Test
  fun `finds the new-architecture JS thread first`() {
    val threads = listOf(Thread({}, "main"), Thread({}, "mqt_js"), Thread({}, "mqt_v_js"))
    assertEquals("mqt_v_js", ScoutThreadDump.findJsThread(threads)?.name)
  }

  @Test
  fun `finds the old-bridge JS thread`() {
    val threads = listOf(Thread({}, "main"), Thread({}, "mqt_native_modules"), Thread({}, "mqt_js"))
    assertEquals("mqt_js", ScoutThreadDump.findJsThread(threads)?.name)
  }

  @Test
  fun `no JS thread means null so the caller falls back to main`() {
    val threads = listOf(Thread({}, "main"), Thread({}, "mqt_native_modules"), Thread({}, "js"))
    assertNull(ScoutThreadDump.findJsThread(threads))
  }

  @Test
  fun `JS hang dump holds the JS thread alone and no main thread stack`() {
    val out = ScoutThreadDump.buildJs(Thread({}, "mqt_v_js"), frames(3))
    assertFalse(out.containsKey("main_thread_stack"))
    assertFalse(out.containsKey("thread_count"))
    val arr = JSONArray(out["threads_json"] as String)
    assertEquals(1, arr.length())
    val t = arr.getJSONObject(0)
    assertEquals("mqt_v_js", t.getString("name"))
    assertEquals(3, t.getJSONArray("frames").length())
  }

  @Test
  fun `no Android source reads every thread's stack`() {
    // Thread.getAllStackTraces() suspends every thread; one that misses ART's
    // suspend timeout aborts the process (B14-3769).
    val root = File("../src/main/java")
    assertTrue("missing ${root.absolutePath}", root.isDirectory)
    val sources = root.walkTopDown().filter { it.isFile && it.extension == "kt" }.toList()
    assertTrue("no .kt files scanned", sources.isNotEmpty())
    val offenders = sources
      .filter { f ->
        f.readLines().any { line ->
          // Skip comments (// and KDoc/block lines) that explain the rule.
          val trimmed = line.trimStart()
          val isComment = trimmed.startsWith("*") || trimmed.startsWith("/*")
          !isComment && "getAllStackTraces" in line.substringBefore("//")
        }
      }
      .map { it.name }
      .toList()
    assertEquals(emptyList<String>(), offenders)
  }
}
