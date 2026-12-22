package io.base14.scoutreact

import io.base14.scoutreact.ScoutAnrMonitor.Detected
import io.base14.scoutreact.ScoutAnrMonitor.Ended
import io.base14.scoutreact.ScoutAnrMonitor.Event
import io.base14.scoutreact.ScoutAnrMonitor.Progress
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The watchdog's decisions over simulated time. A [Sim] polls every 100ms;
 * the main thread answers each poll unless blocked, the JS thread heartbeats
 * every second unless it (or the main thread, which drives JS timers) is
 * blocked.
 */
class AnrMonitorTest {
  private class Sim(thresholdMs: Long = 5000) {
    val monitor = ScoutAnrMonitor(thresholdMs, POLL)
    var now = 0L
    var mainHb = 0L
    var jsHb = 0L
    var mainBlockedUntil = -1L
    var jsBlockedUntil = -1L
    var jsPaused = false
    val events = mutableListOf<Event>()

    fun blockMain(fromNowMs: Long) { mainBlockedUntil = now + fromNowMs }
    fun blockJs(fromNowMs: Long) { jsBlockedUntil = now + fromNowMs }

    /**
     * One poll after a sleep of [sleptMs]. An overshoot is the whole process
     * frozen: no thread ran, so none has answered when the watchdog wakes.
     */
    fun poll(sleptMs: Long = POLL) {
      now += sleptMs
      if (sleptMs > POLL) {
        events += monitor.onPoll(now, sleptMs, mainHb, jsHb, jsPaused)
        return
      }
      val mainFree = now >= mainBlockedUntil
      if (mainFree) mainHb = now
      // A JS timer fires on the main thread's next frame, then JS runs it.
      if (mainFree && now >= jsBlockedUntil && now - jsHb >= JS_INTERVAL) jsHb = now
      events += monitor.onPoll(now, sleptMs, mainHb, jsHb, jsPaused)
    }

    fun run(ms: Long) {
      val end = now + ms
      while (now < end) poll()
    }

    inline fun <reified T : Event> of(source: String) =
      events.filterIsInstance<T>().filter { it.source == source }
  }

  @Test
  fun `a main hang is detected at the threshold and reported when it ends`() {
    val s = Sim()
    s.run(1000)
    s.blockMain(8000)
    s.run(5200)
    val detected = s.of<Detected>("main")
    assertEquals(1, detected.size)
    assertTrue(detected[0].detectionMs in 5000..5100)
    assertTrue("not reported while hung", s.of<Ended>("main").isEmpty())
    s.run(4000)
    val ended = s.of<Ended>("main").single()
    assertEquals(ScoutAnrMonitor.DURATION_HANG_END, ended.durationSource)
    // Last answer at 1000ms, next one at 9000ms.
    assertEquals(8000L, ended.durationMs)
    assertEquals(1000L, detected[0].hangStartMs)
  }

  @Test
  fun `a short stall below the threshold reports nothing`() {
    val s = Sim()
    s.blockMain(4000)
    s.run(10_000)
    assertTrue(s.events.isEmpty())
  }

  @Test
  fun `a main hang does not also report a JS hang`() {
    // The JS heartbeat is a JS timer, and timers run off the main thread's
    // frames: before, every main hang produced a JS-thread ANR as well.
    val s = Sim()
    s.run(2000)
    s.blockMain(10_000)
    s.run(20_000)
    assertEquals(1, s.of<Detected>("main").size)
    assertTrue("JS events: ${s.of<Event>("js")}", s.of<Event>("js").isEmpty())
  }

  @Test
  fun `a JS hang with a free main thread is reported with its length`() {
    val s = Sim()
    s.run(2000)
    s.blockJs(9000)
    s.run(15_000)
    assertEquals(1, s.of<Detected>("js").size)
    assertTrue(s.of<Event>("main").isEmpty())
    val ended = s.of<Ended>("js").single()
    assertEquals(ScoutAnrMonitor.DURATION_HANG_END, ended.durationSource)
    // Last heartbeat at 2000ms, the next once JS is free at 11000ms.
    assertEquals(9000L, ended.durationMs)
  }

  @Test
  fun `a JS hang that outlasts a main hang is still reported`() {
    val s = Sim()
    s.run(2000)
    s.blockJs(20_000)
    s.blockMain(3000)
    s.run(25_000)
    assertEquals(1, s.of<Detected>("js").size)
    assertTrue(s.of<Detected>("main").isEmpty())
  }

  @Test
  fun `a frozen watchdog does not report idle threads as hung`() {
    // The cached-app freezer, a debugger pause or an overloaded device stops
    // every thread, the watchdog included. When it wakes, its heartbeats are
    // 18s old although neither thread ever failed to answer.
    val s = Sim()
    s.run(2000)
    s.poll(sleptMs = 18_000)
    s.run(10_000)
    assertTrue("events: ${s.events}", s.events.isEmpty())
  }

  @Test
  fun `a watchdog frozen mid-poll while the thread answered reports nothing`() {
    val s = Sim()
    s.run(2000)
    // The process ran, the watchdog alone was starved: main answered in the
    // middle of the long sleep.
    s.now += 9000
    s.mainHb = s.now
    s.jsHb = s.now
    s.now += 9000
    s.events += s.monitor.onPoll(s.now, 18_000, s.mainHb, s.jsHb)
    s.run(5000)
    assertTrue("events: ${s.events}", s.events.isEmpty())
  }

  @Test
  fun `a real hang across a watchdog freeze is still reported`() {
    val s = Sim()
    s.run(1000)
    s.blockMain(30_000)
    s.poll(sleptMs = 10_000)
    s.run(10_000)
    assertEquals(1, s.of<Detected>("main").size)
  }

  @Test
  fun `after a stall a thread that never answers is judged on its silence less the freeze`() {
    // The grace window is one recovery window, not a pardon: a main thread
    // that is really stuck is reported once its silence outside the freeze
    // reaches the threshold.
    val s = Sim()
    s.run(1000)
    s.blockMain(60_000)
    s.poll(sleptMs = 8000)
    s.run(6000)
    val detected = s.of<Detected>("main").single()
    assertTrue("detection ${detected.detectionMs}", detected.detectionMs in 5000..5200)
    s.blockMain(0)
    s.run(1000)
    // Its length leaves the freeze out too: 9.1 s of silence, 7.9 s frozen.
    assertTrue(s.of<Ended>("main").single().durationMs < 8000)
  }

  @Test
  fun `a freeze inside a short stall is not an ANR`() {
    // Main busy for 2 s, the whole process frozen for 30 s, main busy 2 s
    // more: 4 s of real silence, under the threshold.
    val s = Sim()
    s.run(1000)
    s.blockMain(2000 + 30_000 + 2000)
    s.run(2000)
    s.poll(sleptMs = 30_000)
    s.run(4000)
    assertTrue("events: ${s.events}", s.events.isEmpty())
  }

  @Test
  fun `no new hang is opened inside the grace window`() {
    val s = Sim()
    s.run(1000)
    s.blockMain(60_000)
    s.poll(sleptMs = 8000)
    s.poll()
    s.poll()
    assertTrue("events: ${s.events}", s.of<Detected>("main").isEmpty())
  }

  @Test
  fun `a JS hang's length leaves out the time main was blocked`() {
    val s = Sim()
    s.run(2000)
    s.blockJs(12_000)
    s.run(3000)
    s.blockMain(3000)
    s.run(15_000)
    val ended = s.of<Ended>("js").single()
    // JS silent from 2000 to 14000; main blocked ~3000 of that.
    assertTrue("length ${ended.durationMs}", ended.durationMs in 8500..9600)
  }

  @Test
  fun `a main hang with a stale JS heartbeat says so`() {
    val s = Sim()
    s.run(2000)
    s.blockJs(30_000)
    s.run(3000)
    s.blockMain(10_000)
    s.run(8000)
    assertTrue(s.of<Detected>("main").single().jsAlsoUnresponsive)
  }

  @Test
  fun `an ordinary main hang does not flag the JS thread`() {
    val s = Sim()
    s.run(2000)
    s.blockMain(8000)
    s.run(10_000)
    assertFalse(s.of<Detected>("main").single().jsAlsoUnresponsive)
  }

  @Test
  fun `a JS hang open when the app goes to the background is kept, as ongoing`() {
    val s = Sim()
    s.run(2000)
    s.blockJs(60_000)
    s.run(8000)
    assertEquals(1, s.of<Detected>("js").size)
    s.jsPaused = true
    s.run(20_000)
    val ended = s.of<Ended>("js").single()
    assertEquals(ScoutAnrMonitor.DURATION_ONGOING, ended.durationSource)
    assertTrue(ended.durationMs >= 5000)
    assertEquals("no new JS hang while paused", 1, s.of<Detected>("js").size)
  }

  @Test
  fun `a JS hang still going at the resume is not reported again`() {
    val s = Sim()
    s.run(2000)
    s.blockJs(60_000)
    s.run(8000)
    s.jsPaused = true
    s.run(10_000)
    s.jsPaused = false
    s.run(30_000) // still hung after the resume
    assertEquals("one detection", 1, s.of<Detected>("js").size)
    assertEquals("one report", 1, s.of<Ended>("js").size)
    s.run(15_000) // JS answers again (free at 62s)
    val recovered = s.of<ScoutAnrMonitor.RecoveredAfterReport>("js").single()
    assertTrue(recovered.durationMs >= 50_000)
    s.blockJs(8000)
    s.run(12_000)
    assertEquals("a later hang is a new one", 2, s.of<Detected>("js").size)
  }

  @Test
  fun `a main hang reported as ongoing says when it ends`() {
    val s = Sim()
    s.run(1000)
    s.blockMain(25_000)
    s.run(30_000)
    assertEquals(ScoutAnrMonitor.DURATION_ONGOING, s.of<Ended>("main").single().durationSource)
    val recovered = s.of<ScoutAnrMonitor.RecoveredAfterReport>("main").single()
    assertEquals(25_000L, recovered.durationMs)
  }

  @Test
  fun `a JS hang right after a resume is measured from the resume`() {
    val s = Sim()
    s.run(2000)
    s.jsPaused = true
    s.blockJs(30_000 + 9000) // paused timers, then 9 s of real JS hang
    s.run(30_000)
    s.jsPaused = false
    s.run(15_000)
    assertEquals(1, s.of<Detected>("js").size)
    val ended = s.of<Ended>("js").single()
    assertEquals(ScoutAnrMonitor.DURATION_HANG_END, ended.durationSource)
    assertTrue("length ${ended.durationMs} leaves the background out", ended.durationMs in 8500..10_000)
  }

  @Test
  fun `a main hang right after a resume sends no JS ANR and no JS flag`() {
    val s = Sim()
    s.run(2000)
    s.jsPaused = true
    s.blockJs(30_000) // timers paused while away
    s.run(30_000)
    s.jsPaused = false
    s.blockMain(9000)
    s.run(15_000)
    val main = s.of<Detected>("main").single()
    assertFalse("the JS heartbeat isn't stale from before main hung", main.jsAlsoUnresponsive)
    assertTrue("events: ${s.events}", s.of<Detected>("js").isEmpty())
  }

  @Test
  fun `a freeze right after a resume gets its grace`() {
    // A freeze while away already used the old heartbeat's grace; a second
    // one just after the resume must still be forgiven, not counted as JS
    // silence.
    val s = Sim()
    s.run(2000)
    s.jsPaused = true
    s.blockJs(60_000) // timers paused while away and frozen
    s.poll(sleptMs = 20_000)
    s.run(5000)
    s.jsPaused = false
    s.poll()
    s.poll(sleptMs = 20_000)
    s.jsBlockedUntil = s.now // timers back once the process runs again
    s.run(10_000)
    assertTrue("events: ${s.events}", s.events.isEmpty())
  }

  @Test
  fun `a JS hang right after a resume seen on the freeze's own poll is still detected`() {
    // Frozen in the background for 30 minutes; the resume is handled on the
    // poll that wakes from that freeze. The freeze is not inside the silence
    // counted from the resume, so nothing of it may be forgiven: a 20 s JS
    // stall after it is an ANR.
    val s = Sim()
    s.run(2000)
    s.jsPaused = true
    s.blockJs(Long.MAX_VALUE / 4) // timers paused, then a real JS stall
    s.run(1000)
    s.jsPaused = false
    s.poll(sleptMs = 30L * 60 * 1000)
    s.run(20_000)
    assertEquals(1, s.of<Detected>("js").size)
  }

  @Test
  fun `a watchdog started in the background judges no JS hang until resumed`() {
    val s = Sim()
    s.jsPaused = true
    // Timers paused from the outset, and back a moment after the resume.
    s.blockJs(31_000)
    s.run(30_000)
    assertTrue("events: ${s.events}", s.events.isEmpty())
    s.jsPaused = false
    s.run(5000)
    assertTrue("events: ${s.events}", s.events.isEmpty())
  }

  @Test
  fun `steady starvation does not hold detection off`() {
    // Every poll oversleeps by more than the tolerance; the main thread is
    // really stuck. Grace is granted once per heartbeat, not on every poll.
    val s = Sim()
    s.run(1000)
    s.blockMain(120_000)
    repeat(20) { s.poll(sleptMs = 800) }
    assertEquals(1, s.of<Detected>("main").size)
    assertTrue("main explains the JS silence", s.of<Detected>("js").isEmpty())
  }

  @Test
  fun `backgrounding stops the JS heartbeat without an ANR`() {
    // React Native pauses JS timers in the background: 30s with no JS
    // heartbeat, and the first one comes a moment after the resume. The time
    // away doesn't count as silence.
    val s = Sim()
    s.run(2000)
    s.jsPaused = true
    s.blockJs(31_000) // timers paused: no heartbeat
    s.run(30_000)
    s.jsPaused = false
    s.run(5000)
    assertTrue("events: ${s.events}", s.events.isEmpty())
  }

  @Test
  fun `progress slows down after a minute`() {
    val s = Sim()
    s.blockJs(200_000)
    s.run(180_000)
    val progress = s.of<Progress>("js")
    val late = progress.filter { it.durationMs > 70_000 }
    assertTrue("late progress ${late.size}", late.size in 10..13)
  }

  @Test
  fun `a hang that never ends is reported as ongoing after the wait`() {
    val s = Sim()
    s.blockMain(60_000)
    s.run(30_000)
    val ended = s.of<Ended>("main").single()
    assertEquals(ScoutAnrMonitor.DURATION_ONGOING, ended.durationSource)
    assertTrue(ended.durationMs >= 15_000)
    s.run(40_000)
    assertEquals("one report per hang", 1, s.of<Ended>("main").size)
  }

  @Test
  fun `a JS hang is not reported while JS is still stuck`() {
    // JS could not take the event anyway; the saved report covers a death.
    val s = Sim()
    s.blockJs(60_000)
    s.run(40_000)
    assertEquals(1, s.of<Detected>("js").size)
    assertTrue(s.of<Ended>("js").isEmpty())
  }

  @Test
  fun `progress is reported about once a second while hung`() {
    val s = Sim()
    s.blockMain(9000)
    s.run(8000)
    val progress = s.of<Progress>("main")
    assertTrue("progress=${progress.size}", progress.size in 2..4)
    assertTrue(progress.zipWithNext().all { (a, b) -> b.durationMs > a.durationMs })
  }

  @Test
  fun `a second hang is reported again`() {
    val s = Sim()
    s.blockMain(6000)
    s.run(8000)
    s.blockMain(6000)
    s.run(8000)
    assertEquals(2, s.of<Detected>("main").size)
    assertEquals(2, s.of<Ended>("main").size)
  }

  @Test
  fun `a hang open when detection is turned off is followed to its real end`() {
    val s = Sim()
    s.run(1000)
    s.blockMain(12_000)
    s.run(7000) // detected at ~6s, then the SDK is disabled
    assertEquals(1, s.of<Detected>("main").size)
    s.monitor.draining = true
    s.run(8000)
    val ended = s.of<Ended>("main").single()
    assertEquals(ScoutAnrMonitor.DURATION_HANG_END, ended.durationSource)
    assertEquals(12_000L, ended.durationMs)
    assertFalse(s.monitor.hasOpenHang())
  }

  @Test
  fun `a draining monitor neither reports a hang as ongoing nor opens a new one`() {
    val s = Sim()
    s.run(1000)
    s.blockMain(22_000)
    s.run(7000)
    s.monitor.draining = true
    s.run(20_000)
    val ended = s.of<Ended>("main").single()
    assertEquals("not sent as ongoing first", ScoutAnrMonitor.DURATION_HANG_END, ended.durationSource)
    assertEquals(22_000L, ended.durationMs)
    s.blockMain(8000)
    s.run(10_000)
    assertEquals(1, s.of<Detected>("main").size)
    assertFalse(s.monitor.hasOpenHang())
  }

  @Test
  fun `a hang followed through a disable and re-enable is reported once`() {
    val s = Sim()
    s.run(1000)
    s.blockMain(20_000)
    s.run(6000)
    s.monitor.draining = true // SDK disabled mid-hang
    s.run(3000)
    s.monitor.draining = false // and enabled again, same watchdog
    s.run(16_000)
    assertEquals(1, s.of<Detected>("main").size)
    val reported = s.of<Ended>("main").single()
    // Ten seconds past detection, counted across the drain: reported as ongoing once.
    assertEquals(ScoutAnrMonitor.DURATION_ONGOING, reported.durationSource)
    assertEquals(20_000L, s.events.filterIsInstance<ScoutAnrMonitor.RecoveredAfterReport>().single().durationMs)
  }

  companion object {
    const val POLL = 100L
    const val JS_INTERVAL = 1000L
  }
}
