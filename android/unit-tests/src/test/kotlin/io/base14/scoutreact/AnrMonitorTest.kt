package io.base14.scoutreact

import io.base14.scoutreact.ScoutAnrMonitor.Detected
import io.base14.scoutreact.ScoutAnrMonitor.Ended
import io.base14.scoutreact.ScoutAnrMonitor.Event
import io.base14.scoutreact.ScoutAnrMonitor.Progress
import org.junit.Assert.assertEquals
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
        events += monitor.onPoll(now, sleptMs, mainHb, jsHb)
        return
      }
      val mainFree = now >= mainBlockedUntil
      if (mainFree) mainHb = now
      // A JS timer fires on the main thread's next frame, then JS runs it.
      if (mainFree && now >= jsBlockedUntil && now - jsHb >= JS_INTERVAL) jsHb = now
      events += monitor.onPoll(now, sleptMs, mainHb, jsHb)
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

  companion object {
    const val POLL = 100L
    const val JS_INTERVAL = 1000L
  }
}
