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
    assertEquals("false", saved.getString("anr.recovered"))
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
    assertEquals(6500L, st.takePending(998).single().getLong("anr.duration_ms"))
    uptime += 3000
    wall += 3000
    r.onEvent(ScoutAnrMonitor.Ended("main", 8000, ScoutAnrMonitor.DURATION_HANG_END, uptime))
    val p = sent.single()
    assertEquals(8000L, p["durationMs"])
    assertEquals(5000L, p["detectionMs"])
    assertEquals("hang_end", p["durationSource"])
    assertEquals(wall - 8000, p["hangStartEpochMs"])
    assertEquals("true", p["recovered"])
    assertEquals(wall, p["hangEndEpochMs"])
    assertEquals("at main", p["mainThreadStack"])
    val saved = st.takePending(999).single()
    assertEquals(p["reportId"], saved.getString("anr.report_id"))
    assertEquals(8000L, saved.getLong("anr.duration_ms"))
    assertEquals("hang_end", saved.getString("anr.duration_source"))
  }

  @Test
  fun `a hang reported while still going is not replayed after a kill`() {
    val st = store()
    val sent = mutableListOf<Map<String, Any>>()
    val r = reporter(st, sent)
    r.onEvent(ScoutAnrMonitor.Detected("main", 5000, uptime - 5000))
    r.onEvent(ScoutAnrMonitor.Ended("main", 15_000, ScoutAnrMonitor.DURATION_ONGOING, uptime))
    assertEquals(1, sent.size)
    assertTrue(st.takePending(999).isEmpty())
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
    st.acknowledge("a")
    assertTrue(st.takePending(8).isEmpty())
  }

  @Test
  fun `a report is replayed once per process, even across JS reloads`() {
    val st = store()
    st.write("a", JSONObject().put("crash.pid", 7).put("anr.report_id", "a"))
    assertEquals(1, st.takePending(currentPid = 8).size)
    assertTrue("claimed by this process", st.takePending(currentPid = 8).isEmpty())
    val next = st.takePending(currentPid = 9).single()
    assertEquals("crash.pid is kept", 7, next.getInt("crash.pid"))
    assertEquals(2, next.getInt("scout.delivery_attempts"))
  }

  @Test
  fun `the OS record of an ANR kill a waiting report covers is folded into it`() {
    val st = store()
    st.write("a", JSONObject().put("crash.pid", 7).put("anr.hang_start_ms", 1_000L))
    assertTrue(st.coverExitAnr(pid = 7, deathMs = 9_000L, tombstone = "----- pid 7 -----"))
    val r = st.takePending(8).single()
    assertEquals("----- pid 7 -----", r.getString("crash.tombstone"))
    assertEquals("false", r.getString("anr.recovered"))
    assertEquals("true", r.getString("anr.killed_by_os"))
  }

  @Test
  fun `the OS record of an ANR kill already delivered is covered`() {
    val st = store()
    st.write("a", JSONObject().put("crash.pid", 7).put("anr.hang_start_ms", 1_000L))
    st.acknowledge("a")
    assertTrue(st.coverExitAnr(7, 20_000L, "dump"))
    assertTrue(st.takePending(8).isEmpty())
  }

  @Test
  fun `an ANR kill of another process or long after the hang is not covered`() {
    val st = store()
    st.write("a", JSONObject().put("crash.pid", 7).put("anr.hang_start_ms", 1_000L))
    assertFalse(st.coverExitAnr(8, 9_000L, null))
    assertFalse(st.coverExitAnr(7, 1_000L + ScoutAnrReportStore.EXIT_MATCH_WINDOW_MS + 1, null))
    assertFalse("a death before the hang", st.coverExitAnr(7, 500L, null))
  }

  @Test
  fun `a discarded report leaves no ledger entry`() {
    val st = store()
    st.write("a", JSONObject().put("crash.pid", 7).put("anr.hang_start_ms", 1_000L))
    st.discard("a")
    assertFalse(st.coverExitAnr(7, 2_000L, null))
  }

  @Test
  fun `a report sent but never confirmed is not replayed, and covers the OS record`() {
    // The app was killed mid-hang right after JS handed the span to the
    // exporter: sending it again would count it twice.
    val st = store()
    st.write("a", JSONObject().put("crash.pid", 7).put("anr.hang_start_ms", 1_000L))
    st.setSent("a", true)
    assertTrue(st.takePending(8).isEmpty())
    assertFalse(File(tmp.root, "a.json").exists())
    assertTrue(st.coverExitAnr(7, 5_000L, "dump"))
  }

  @Test
  fun `a report whose export failed is replayed`() {
    val st = store()
    st.write("a", JSONObject().put("crash.pid", 7))
    st.setSent("a", true)
    st.setSent("a", false)
    assertEquals(1, st.takePending(8).size)
  }

  @Test
  fun `a temp file a dying write left behind is deleted`() {
    File(tmp.root, "x.json.tmp").writeText("{")
    store().takePending(8)
    assertFalse(File(tmp.root, "x.json.tmp").exists())
  }

  @Test
  fun `the store keeps the newest twenty reports`() {
    val st = store()
    for (i in 0 until 25) {
      st.write("r$i", JSONObject().put("crash.pid", 7))
      File(tmp.root, "r$i.json").setLastModified(1_000_000L + i * 1000)
    }
    val left = tmp.root.listFiles { f -> f.name.endsWith(".json") }!!.map { it.name }.toSet()
    assertEquals(20, left.size)
    assertTrue(left.contains("r24.json"))
    assertFalse(left.contains("r0.json"))
  }

  @Test
  fun `clearing removes every report`() {
    val st = store()
    st.write("a", JSONObject().put("crash.pid", 7))
    st.clear()
    assertTrue(st.takePending(8).isEmpty())
  }

  @Test
  fun `a dropped JS hang deletes its report`() {
    val st = store()
    val sent = mutableListOf<Map<String, Any>>()
    val r = reporter(st, sent)
    r.onEvent(ScoutAnrMonitor.Detected("js", 5000, uptime - 5000))
    r.onEvent(ScoutAnrMonitor.Discarded("js"))
    assertTrue(st.takePending(999).isEmpty())
    r.onEvent(ScoutAnrMonitor.Ended("js", 9000, "hang_end", uptime))
    assertTrue(sent.isEmpty())
  }

  @Test
  fun `a main hang with the JS thread stuck too carries both stacks`() {
    val st = store()
    val sent = mutableListOf<Map<String, Any>>()
    val r = reporter(st, sent)
    r.onEvent(ScoutAnrMonitor.Detected("main", 5000, uptime - 5000, jsAlsoUnresponsive = true))
    val saved = st.takePending(999).single()
    assertEquals("true", saved.getString("anr.js_also_unresponsive"))
    val names = org.json.JSONArray(saved.getString("anr.threads_json"))
    assertEquals(listOf("main", "js"), (0 until names.length()).map { names.getJSONObject(it).getString("name") })
    r.onEvent(ScoutAnrMonitor.Ended("main", 7000, "hang_end", uptime))
    assertEquals(true, sent.single()["jsAlsoUnresponsive"])
    assertEquals("true", sent.single()["recovered"])
  }

  @Test
  fun `a report that keeps failing is dropped after three attempts`() {
    val st = store()
    st.write("a", JSONObject().put("crash.pid", 7))
    // Each launch is a new process.
    for (pid in 8..10) assertEquals(1, st.takePending(pid).size)
    assertTrue(st.takePending(11).isEmpty())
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
    store(File(tmp.root, "anr")).acknowledge("../victim")
    assertTrue(outside.exists())
  }

  @Test
  fun `updating a deleted report does not bring it back`() {
    val st = store()
    st.update("gone", mapOf("anr.duration_ms" to 1L))
    assertNull(File(tmp.root, "gone.json").takeIf { it.exists() })
  }
}
