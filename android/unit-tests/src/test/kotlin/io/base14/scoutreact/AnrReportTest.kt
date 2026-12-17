package io.base14.scoutreact

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class AnrReportTest {
  @get:Rule val tmp = TemporaryFolder()

  private var wall = 1_000_000L
  private var uptime = 50_000L

  private fun store(dir: File = tmp.root) = ScoutAnrReportStore(dir) { wall }

  private fun reporter(
    store: ScoutAnrReportStore,
    sent: MutableList<Map<String, Any>>,
    context: ScoutCrashContext = ScoutCrashContext(),
  ) = ScoutAnrReporter(
    store = store,
    thresholdMs = 5000,
    release = ScoutRelease("1.2.0", "42"),
    context = context,
    pid = 100,
    uptimeMs = { uptime },
    wallMs = { wall },
    captureStack = { source ->
      mapOf("main_thread_stack" to "at $source", "threads_json" to "[{\"name\":\"$source\"}]")
    },
  ) { sent += it }

  @Test
  fun `a detected hang is saved with its context before it ends`() {
    val st = store()
    val ctx = ScoutCrashContext().apply {
      setSession("s-1", "2026-12-17T07:00:00Z")
      setUser("{\"user.id\":\"u-1\"}")
      breadcrumbs = "[{\"type\":\"navigation\",\"message\":\"screen: Home\"}]"
    }
    val sent = mutableListOf<Map<String, Any>>()
    val r = reporter(st, sent, ctx)
    r.onEvent(ScoutAnrMonitor.Detected("main", detectionMs = 5050, hangStartMs = uptime - 5050))
    assertTrue("nothing sent until the hang ends", sent.isEmpty())
    val saved = st.takePending(currentPid = 999).single()
    assertEquals("main", saved.getString("anr.source_thread"))
    assertEquals(5050L, saved.getLong("anr.duration_ms"))
    assertEquals(5050L, saved.getLong("anr.detection_ms"))
    assertEquals(ScoutAnrMonitor.DURATION_PROCESS_EXIT, saved.getString("anr.duration_source"))
    assertEquals(wall - 5050, saved.getLong("anr.hang_start_ms"))
    assertEquals((wall - 5050).toString(), saved.getString("crash.timestamp"))
    assertEquals("at main", saved.getString("anr.main_thread_stack"))
    assertEquals("s-1", saved.getString("crash.previous_session_id"))
    assertEquals("2026-12-17T07:00:00Z", saved.getString("crash.session_started_at"))
    assertEquals("{\"user.id\":\"u-1\"}", saved.getString("crash.user_context"))
    assertTrue(saved.getString("breadcrumbs").contains("screen: Home"))
    assertEquals("1.2.0", saved.getString("crash.app_version"))
    assertEquals("42", saved.getString("crash.application_build_version"))
    assertEquals(100, saved.getInt("crash.pid"))
  }

  @Test
  fun `progress keeps the saved length current and the end sends the event`() {
    val st = store()
    val sent = mutableListOf<Map<String, Any>>()
    val r = reporter(st, sent)
    val start = uptime - 5000
    r.onEvent(ScoutAnrMonitor.Detected("main", 5000, start))
    r.onEvent(ScoutAnrMonitor.Progress("main", 6500))
    assertEquals(6500L, st.takePending(999).single().getLong("anr.duration_ms"))
    uptime += 3000
    wall += 3000
    r.onEvent(ScoutAnrMonitor.Ended("main", 8000, ScoutAnrMonitor.DURATION_HANG_END, uptime))
    val p = sent.single()
    assertEquals(8000L, p["durationMs"])
    assertEquals(5000L, p["detectionMs"])
    assertEquals("hang_end", p["durationSource"])
    assertEquals(wall - 8000, p["hangStartEpochMs"])
    assertEquals(wall, p["hangEndEpochMs"])
    assertEquals("at main", p["mainThreadStack"])
    val saved = st.takePending(999).single()
    assertEquals(p["reportId"], saved.getString("anr.report_id"))
    assertEquals(8000L, saved.getLong("anr.duration_ms"))
    assertEquals("hang_end", saved.getString("anr.duration_source"))
  }

  @Test
  fun `an end without a detection sends nothing`() {
    val sent = mutableListOf<Map<String, Any>>()
    reporter(store(), sent).onEvent(ScoutAnrMonitor.Ended("js", 9000, "hang_end", uptime))
    assertTrue(sent.isEmpty())
  }

  @Test
  fun `this process's reports are not handed out for replay`() {
    val st = store()
    st.write("a", JSONObject().put("crash.pid", 7).put("anr.report_id", "a"))
    assertTrue(st.takePending(currentPid = 7).isEmpty())
    assertEquals(1, st.takePending(currentPid = 8).size)
  }

  @Test
  fun `an acknowledged report is gone`() {
    val st = store()
    st.write("a", JSONObject().put("crash.pid", 7))
    st.delete("a")
    assertTrue(st.takePending(8).isEmpty())
  }

  @Test
  fun `a report that keeps failing is dropped after three attempts`() {
    val st = store()
    st.write("a", JSONObject().put("crash.pid", 7))
    repeat(3) { assertEquals(1, st.takePending(8).size) }
    assertTrue(st.takePending(8).isEmpty())
    assertFalse(File(tmp.root, "a.json").exists())
  }

  @Test
  fun `a week-old report is dropped`() {
    val st = store()
    st.write("a", JSONObject().put("crash.pid", 7).put("scout.written_at", wall))
    wall += ScoutAnrReportStore.MAX_AGE_MS + 1
    assertTrue(st.takePending(8).isEmpty())
  }

  @Test
  fun `an unreadable report is deleted`() {
    File(tmp.root, "bad.json").writeText("{not json")
    assertTrue(store().takePending(8).isEmpty())
    assertFalse(File(tmp.root, "bad.json").exists())
  }

  @Test
  fun `an id from JS cannot name a file outside the store`() {
    val outside = tmp.newFile("victim.json")
    store(File(tmp.root, "anr")).delete("../victim")
    assertTrue(outside.exists())
  }

  @Test
  fun `updating a deleted report does not bring it back`() {
    val st = store()
    st.update("gone", mapOf("anr.duration_ms" to 1L))
    assertNull(File(tmp.root, "gone.json").takeIf { it.exists() })
  }
}
