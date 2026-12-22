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

  /** A saved main-thread hang that never recovered, as the reporter writes it. */
  private fun unrecovered(pid: Int, hangStart: Long, id: String? = null) = JSONObject()
    .put("crash.pid", pid)
    .put("anr.hang_start_ms", hangStart)
    .put("anr.source_thread", "main")
    .put("anr.duration_source", "process_exit")
    .apply { if (id != null) put("anr.report_id", id) }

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
  fun `a hang reported while still going is saved without an end`() {
    val st = store()
    val sent = mutableListOf<Map<String, Any>>()
    val r = reporter(st, sent)
    r.onEvent(ScoutAnrMonitor.Detected("main", 5000, uptime - 5000))
    r.onEvent(ScoutAnrMonitor.Ended("main", 15_000, ScoutAnrMonitor.DURATION_ONGOING, uptime))
    assertEquals(1, sent.size)
    // Marked sent natively: a replay after a kill says it may be a duplicate.
    val saved = st.takePending(999).single()
    assertEquals("true", saved.getString("anr.possibly_duplicate"))
    assertFalse("an ongoing hang has no known end", saved.has("anr.hang_end_ms"))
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
    st.write("a", unrecovered(7, 1_000L, "a"))
    assertTrue(st.coverExitAnr(pid = 7, deathMs = 9_000L, tombstone = "----- pid 7 -----"))
    val r = st.takePending(8).single()
    assertEquals("----- pid 7 -----", r.getString("crash.tombstone"))
    assertEquals("false", r.getString("anr.recovered"))
    assertEquals("true", r.getString("anr.killed_by_os"))
  }

  @Test
  fun `the OS record of an ANR kill already delivered is covered`() {
    val st = store()
    st.write("a", unrecovered(7, 1_000L, "a"))
    st.acknowledge("a")
    assertTrue(st.coverExitAnr(7, 20_000L, "dump"))
    assertTrue(st.takePending(8).isEmpty())
  }

  @Test
  fun `an ANR kill of another process or long after the hang is not covered`() {
    val st = store()
    st.write("a", unrecovered(7, 1_000L, "a"))
    assertFalse(st.coverExitAnr(8, 9_000L, null))
    assertFalse(st.coverExitAnr(7, 1_000L + ScoutAnrReportStore.EXIT_MATCH_WINDOW_MS + 1, null))
    assertFalse("a death before the hang", st.coverExitAnr(7, 500L, null))
  }

  @Test
  fun `a discarded report leaves no ledger entry`() {
    val st = store()
    st.write("a", unrecovered(7, 1_000L, "a"))
    st.discard("a")
    assertFalse(st.coverExitAnr(7, 2_000L, null))
  }

  @Test
  fun `a report sent but never confirmed is replayed as a possible duplicate`() {
    // The app was killed mid-hang after JS handed the span to the exporter:
    // whether it went out is unknown, and losing it is worse than a repeat.
    val st = store()
    st.write("a", unrecovered(7, 1_000L, "a"))
    st.setSent("a", true)
    val r = st.takePending(8).single()
    assertEquals("true", r.getString("anr.possibly_duplicate"))
    assertEquals("a", r.getString("anr.report_id"))
  }

  @Test
  fun `a sent report and the OS record of its kill arrive as one span`() {
    val st = store()
    st.write("a", unrecovered(7, 1_000L, "a"))
    st.setSent("a", true)
    assertTrue(st.coverExitAnr(7, 9_000L, "dump"))
    val r = st.takePending(8).single()
    assertEquals("dump", r.getString("crash.tombstone"))
    assertEquals("true", r.getString("anr.possibly_duplicate"))
  }

  @Test
  fun `a recovered hang or a JS hang delivered earlier does not cover a later kill`() {
    val st = store()
    st.write("r", unrecovered(7, 1_000L, "r").put("anr.duration_source", "hang_end").put("anr.hang_end_ms", 9_000L))
    st.write("j", unrecovered(7, 2_000L, "j").put("anr.source_thread", "js"))
    st.acknowledge("r")
    st.acknowledge("j")
    assertFalse(st.coverExitAnr(7, 60_000L, "dump"))
  }

  @Test
  fun `a waiting recovered hang does not cover a later kill`() {
    val st = store()
    st.write("r", unrecovered(7, 1_000L, "r").put("anr.duration_source", "hang_end").put("anr.hang_end_ms", 9_000L))
    assertFalse(st.coverExitAnr(7, 60_000L, null))
    assertFalse(st.takePending(8).single().has("anr.killed_by_os"))
  }

  @Test
  fun `an ongoing hang delivered, then ended, doesn't cover a much later kill`() {
    val st = store()
    val sent = mutableListOf<Map<String, Any>>()
    val r = reporter(st, sent)
    r.onEvent(ScoutAnrMonitor.Detected("main", 5000, uptime - 5000))
    r.onEvent(ScoutAnrMonitor.Ended("main", 15_000, ScoutAnrMonitor.DURATION_ONGOING, uptime))
    val id = sent.single()["reportId"] as String
    st.acknowledge(id)
    uptime += 20_000
    wall += 20_000
    r.onEvent(ScoutAnrMonitor.RecoveredAfterReport("main", 35_000, uptime))
    // Still inside the hang: covered. A minute after it ended: not.
    assertTrue(st.coverExitAnr(100, wall - 1_000, null))
    assertFalse(st.coverExitAnr(100, wall + 60_000, null))
  }

  @Test
  fun `an ongoing hang still waiting records its end on the report`() {
    val st = store()
    val sent = mutableListOf<Map<String, Any>>()
    val r = reporter(st, sent)
    r.onEvent(ScoutAnrMonitor.Detected("main", 5000, uptime - 5000))
    r.onEvent(ScoutAnrMonitor.Ended("main", 15_000, ScoutAnrMonitor.DURATION_ONGOING, uptime))
    r.onEvent(ScoutAnrMonitor.RecoveredAfterReport("main", 20_000, uptime + 5000))
    assertFalse(st.coverExitAnr(100, wall + 5000 + ScoutAnrReportStore.EXIT_END_SLACK_MS + 1, null))
    assertTrue(st.takePending(999).single().has("anr.hang_end_ms"))
  }

  @Test
  fun `an ongoing hang that ends before its ack still covers a kill just after the end`() {
    val st = store()
    val sent = mutableListOf<Map<String, Any>>()
    val r = reporter(st, sent)
    r.onEvent(ScoutAnrMonitor.Detected("main", 5000, uptime - 5000))
    r.onEvent(ScoutAnrMonitor.Ended("main", 15_000, ScoutAnrMonitor.DURATION_ONGOING, uptime))
    val id = sent.single()["reportId"] as String
    // The confirmation waits for main, so the end is recorded first.
    r.onEvent(ScoutAnrMonitor.RecoveredAfterReport("main", 20_000, uptime + 5000))
    st.acknowledge(id)
    val end = wall + 5000
    assertTrue(st.coverExitAnr(100, end + 5000, null))
    assertFalse(st.coverExitAnr(100, end + ScoutAnrReportStore.EXIT_END_SLACK_MS + 1, null))
  }

  @Test
  fun `an ongoing hang that ended takes in a kill just after the end if the ack never came`() {
    val st = store()
    val sent = mutableListOf<Map<String, Any>>()
    val r = reporter(st, sent)
    r.onEvent(ScoutAnrMonitor.Detected("main", 5000, uptime - 5000))
    r.onEvent(ScoutAnrMonitor.Ended("main", 15_000, ScoutAnrMonitor.DURATION_ONGOING, uptime))
    r.onEvent(ScoutAnrMonitor.RecoveredAfterReport("main", 20_000, uptime + 5000))
    // The process dies before the ack; the next launch reads the exit record.
    assertTrue(st.coverExitAnr(100, wall + 10_000, "dump"))
    val saved = st.takePending(999).single()
    assertEquals("true", saved.getString("anr.killed_by_os"))
    assertEquals("dump", saved.getString("crash.tombstone"))
    // The marker is saved under scout.*, which a replay never puts on the span
    // (it sends anr.* keys only; anr.test.ts checks that side).
    assertTrue(saved.optBoolean(ScoutAnrReportStore.REPORTED_ONGOING))
    assertFalse(ScoutAnrReportStore.REPORTED_ONGOING.startsWith("anr."))
  }

  @Test
  fun `a late hang end gives the saved report its real length and source`() {
    val st = store()
    val sent = mutableListOf<Map<String, Any>>()
    val r = reporter(st, sent)
    r.onEvent(ScoutAnrMonitor.Detected("main", 5000, uptime - 5000))
    r.onEvent(ScoutAnrMonitor.Ended("main", 15_000, ScoutAnrMonitor.DURATION_ONGOING, uptime))
    r.onEvent(ScoutAnrMonitor.RecoveredAfterReport("main", 21_000, uptime + 6000))
    val saved = st.takePending(999).single()
    assertEquals(21_000L, saved.getLong("anr.duration_ms"))
    assertEquals("hang_end", saved.getString("anr.duration_source"))
    assertEquals("true", saved.getString("anr.recovered"))
    assertEquals(21_000L, saved.getLong("anr.hang_end_ms") - saved.getLong("anr.hang_start_ms"))
  }

  @Test
  fun `a late hang end with a freeze taken out keeps the start the kill is matched from`() {
    val st = store()
    val sent = mutableListOf<Map<String, Any>>()
    val r = reporter(st, sent)
    val start = wall - 5000
    r.onEvent(ScoutAnrMonitor.Detected("main", 5000, uptime - 5000))
    uptime += 10_000
    wall += 10_000
    r.onEvent(ScoutAnrMonitor.Ended("main", 15_000, ScoutAnrMonitor.DURATION_ONGOING, uptime))
    // It ends 30 min 2 s after it started; a 10 s freeze is left out of its length.
    val end = start + ScoutAnrReportStore.EXIT_MATCH_WINDOW_MS + 2_000
    uptime += end - wall
    wall = end
    r.onEvent(ScoutAnrMonitor.RecoveredAfterReport("main", end - start - 10_000, uptime))
    // A kill 1 s later is 30 min 3 s after the hang started: outside the window,
    // although it is inside it counted from end - length.
    assertFalse(st.coverExitAnr(100, end + 1_000, null))
    // The span still runs for the length reported.
    val saved = st.takePending(999).single()
    assertEquals(end - start - 10_000, saved.getLong("anr.hang_end_ms") - saved.getLong("anr.hang_start_ms"))
    // Delivered: the ledger entry is matched from the same start.
    st.acknowledge(saved.getString("anr.report_id"))
    assertFalse(st.coverExitAnr(100, end + 1_000, null))
    assertTrue(st.coverExitAnr(100, end - 60_000, null))
  }

  @Test
  fun `the saved report and the event say which thread's stack was read`() {
    val st = store()
    val sent = mutableListOf<Map<String, Any>>()
    val r = ScoutAnrReporter(
      store = st,
      thresholdMs = 5000,
      release = null,
      context = ScoutCrashContext(),
      pid = 100,
      uptimeMs = { uptime },
      wallMs = { wall },
      // No JS thread found: the main thread was read instead.
      captureStack = { mapOf("threads_json" to "[{\"name\":\"main\"}]", "stack_thread" to "main") },
    ) { sent += it }
    r.onEvent(ScoutAnrMonitor.Detected("js", 5000, uptime - 5000))
    assertEquals("main", st.takePending(999).single().getString("anr.stack_thread"))
    r.onEvent(ScoutAnrMonitor.Ended("js", 6000, ScoutAnrMonitor.DURATION_HANG_END, uptime + 1000))
    assertEquals("main", sent.single()["stackThread"])
  }

  @Test
  fun `a main stack read without a thread label is labelled main`() {
    val st = store()
    val sent = mutableListOf<Map<String, Any>>()
    val r = reporter(st, sent)
    r.onEvent(ScoutAnrMonitor.Detected("main", 5000, uptime - 5000))
    assertEquals("main", st.takePending(999).single().getString("anr.stack_thread"))
    r.onEvent(ScoutAnrMonitor.Ended("main", 6000, ScoutAnrMonitor.DURATION_HANG_END, uptime + 1000))
    assertEquals("main", sent.single()["stackThread"])
  }

  @Test
  fun `the crash reader clears only what it read, not a record handed back meanwhile`() {
    val pendingDir = File(tmp.root, "pending").apply { mkdirs() }
    File(pendingDir, "java_1.json").writeText("{\"crash.type\":\"uncaught_exception\"}")
    File(pendingDir, "bad.json").writeText("{not json")
    val reader = ScoutPendingReports(pendingDir)
    assertEquals(1, reader.read().size)
    // Between JS's read and its clear: ANR detection turned off hands an
    // exit record back.
    val st = store(File(tmp.root, "anr"))
    st.write("a", unrecovered(7, 1_000L, "a"))
    assertTrue(st.coverExitAnr(7, 9_000L, "dump", "anr"))
    st.clear(pendingDir)
    reader.clear()
    val left = pendingDir.listFiles()!!.map { it.name }
    assertEquals(listOf("exit_7_9000.json"), left)
    assertEquals("anr", reader.read().single().getString("crash.type"))
  }

  @Test
  fun `turning detection off after a fold-in still sends the OS record`() {
    val st = store(File(tmp.root, "anr"))
    val pending = File(tmp.root, "pending")
    st.write("a", unrecovered(7, 1_000L, "a").put("crash.previous_session_id", "s-1").put("crash.app_version", "1.2.0"))
    st.write("b", unrecovered(8, 1_000L, "b"))
    assertTrue(st.coverExitAnr(7, 9_000L, "dump", "user request after error"))
    st.clear(pending)
    assertTrue(File(tmp.root, "anr").listFiles()!!.isEmpty())
    val restored = pending.listFiles()!!.single()
    val rec = JSONObject(restored.readText())
    assertEquals("anr", rec.getString("crash.type"))
    assertEquals("exit_info", rec.getString("crash.source"))
    assertEquals(7, rec.getInt("crash.pid"))
    assertEquals("dump", rec.getString("crash.tombstone"))
    assertEquals("user request after error", rec.getString("crash.reason"))
    assertEquals("s-1", rec.getString("crash.previous_session_id"))
    assertEquals("1.2.0", rec.getString("crash.app_version"))
    assertEquals(ScoutTimeFormat.isoUtc(9_000L), rec.getString("crash.timestamp"))
    assertFalse(rec.has("anr.report_id"))
  }

  @Test
  fun `of several hangs the kill covers the latest that started before it`() {
    val st = store()
    st.write("early", unrecovered(7, 1_000L, "early"))
    st.write("late", unrecovered(7, 5_000L, "late"))
    st.write("after", unrecovered(7, 20_000L, "after"))
    assertTrue(st.coverExitAnr(7, 10_000L, "dump"))
    val byId = st.takePending(8).associateBy { it.getString("anr.report_id") }
    assertEquals("true", byId.getValue("late").optString("anr.killed_by_os"))
    assertFalse(byId.getValue("early").has("anr.killed_by_os"))
    assertFalse(byId.getValue("after").has("anr.killed_by_os"))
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
    st.clear(null)
    assertTrue(st.takePending(8).isEmpty())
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

  @Test
  fun `fields a replay saves into a report come back on the next take`() {
    val st = store()
    st.write("a", unrecovered(7, 1_000L, "a"))
    assertEquals(1, st.takePending(999).size)
    st.update("a", mapOf("crash.previous_session_id" to "s-delivery", "crash.session_source" to "delivery"))
    val again = st.takePending(1000).single()
    assertEquals("s-delivery", again.getString("crash.previous_session_id"))
    assertEquals("delivery", again.getString("crash.session_source"))
  }
}
