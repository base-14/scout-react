package io.base14.scoutreact

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/** Crash reports kept in `scout-crash/pending` until JS says their spans are out. */
class PendingReportsTest {
  @get:Rule val tmp = TemporaryFolder()

  private var nextId = 0
  private fun reports(dir: File = tmp.root) = ScoutPendingReports(dir) { "id-${++nextId}" }

  private fun save(name: String, json: String, modified: Long) =
    File(tmp.root, name).apply {
      writeText(json)
      setLastModified(modified)
    }

  @Test
  fun `a report stays until it is acknowledged, under the same id`() {
    save("java_1.json", """{"crash.type":"uncaught_exception"}""", 1_000L)
    val launch2 = reports()
    val first = launch2.take().single()
    assertEquals("id-1", first.getString("crash.report_id"))
    // Launch 2 dies before the export is confirmed; launch 3 reads it again.
    val launch3 = reports()
    assertEquals("id-1", launch3.take().single().getString("crash.report_id"))
    launch3.acknowledge(listOf("id-1"))
    assertTrue(tmp.root.listFiles()!!.isEmpty())
  }

  @Test
  fun `a writer's own report id is kept`() {
    save("ndk_1.json", """{"crash.type":"ndk_signal","crash.report_id":"ndk-abc"}""", 1_000L)
    assertEquals("ndk-abc", reports().take().single().getString("crash.report_id"))
  }

  @Test
  fun `a process hands each report out once`() {
    save("java_1.json", """{"crash.type":"uncaught_exception"}""", 1_000L)
    val r = reports()
    assertEquals(1, r.take().size)
    // A JS reload reads again while the first read's export may be in flight.
    assertTrue(r.take().isEmpty())
    save("java_2.json", """{"crash.type":"uncaught_exception"}""", 2_000L)
    assertEquals(1, r.take().size)
  }

  @Test
  fun `only acknowledged reports are deleted`() {
    save("a.json", """{"crash.report_id":"a"}""", 1_000L)
    save("b.json", """{"crash.report_id":"b"}""", 2_000L)
    val r = reports()
    assertEquals(listOf("a", "b"), r.take().map { it.getString("crash.report_id") })
    r.acknowledge(listOf("b"))
    assertEquals(listOf("a.json"), tmp.root.listFiles()!!.map { it.name })
  }

  @Test
  fun `the replay context is saved with the report`() {
    save("a.json", """{"crash.report_id":"a","crash.type":"uncaught_exception"}""", 1_000L)
    val r = reports()
    r.take()
    r.setReplayContext("a", """{"attrs":{"breadcrumbs":"[]"}}""")
    val again = reports().take().single()
    assertEquals("""{"attrs":{"breadcrumbs":"[]"}}""", again.getString("scout.replay_context"))
    assertEquals("uncaught_exception", again.getString("crash.type"))
  }

  @Test
  fun `reports keep their order after an id is written into them`() {
    save("new.json", """{"crash.report_id":"new"}""", 5_000L)
    save("old.json", """{"crash.type":"uncaught_exception"}""", 1_000L)
    reports().take()
    assertEquals(listOf("id-1", "new"), reports().take().map { it.getString("crash.report_id") })
  }

  @Test
  fun `an unreadable report is deleted, it can never be sent`() {
    save("bad.json", "{not json", 1_000L)
    save("ok.json", """{"crash.report_id":"ok"}""", 2_000L)
    assertEquals(1, reports().take().size)
    assertEquals(listOf("ok.json"), tmp.root.listFiles()!!.map { it.name })
  }

  @Test
  fun `a reader that can't acknowledge clears what it took, not what came later`() {
    save("a.json", """{"crash.report_id":"a"}""", 1_000L)
    val r = reports()
    r.take()
    save("exit_7_9000.json", """{"crash.type":"anr"}""", 2_000L)
    r.clearTaken()
    assertEquals(listOf("exit_7_9000.json"), tmp.root.listFiles()!!.map { it.name })
    assertEquals("anr", JSONObject(File(tmp.root, "exit_7_9000.json").readText()).getString("crash.type"))
  }
}
