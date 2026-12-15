package io.base14.scoutreact

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * Locks what the JVM crash handler writes about the session and user the
 * crash happened under. The JS reader replays a report under
 * `crash.previous_session_id` / `crash.session_started_at` and the user in
 * `crash.user_context`, the same keys the NDK handler writes; without them
 * the crash is credited to the session and user current when it is sent.
 */
class CrashContextTest {

  @Test
  fun `nothing known, nothing written`() {
    assertEquals(emptyMap<String, String>(), ScoutCrashContext().reportFields())
  }

  @Test
  fun `writes the session and user last pushed`() {
    val ctx = ScoutCrashContext()
    ctx.setSession("session-1", "2026-12-01T10:00:00.000Z")
    ctx.setUser("""{"user.id":"trainer-1"}""")
    assertEquals(
      mapOf(
        "crash.previous_session_id" to "session-1",
        "crash.session_started_at" to "2026-12-01T10:00:00.000Z",
        "crash.user_context" to """{"user.id":"trainer-1"}""",
      ),
      ctx.reportFields(),
    )
  }

  @Test
  fun `a later push replaces the earlier one`() {
    val ctx = ScoutCrashContext()
    ctx.setSession("session-1", "2026-12-01T10:00:00.000Z")
    ctx.setUser("""{"user.id":"trainer-1"}""")
    ctx.setSession("session-2", "2026-12-01T11:00:00.000Z")
    ctx.setUser("{}")
    assertEquals(
      mapOf(
        "crash.previous_session_id" to "session-2",
        "crash.session_started_at" to "2026-12-01T11:00:00.000Z",
        "crash.user_context" to "{}",
      ),
      ctx.reportFields(),
    )
  }

  @Test
  fun `blank values are left out`() {
    val ctx = ScoutCrashContext()
    ctx.setSession("session-1", " ")
    ctx.setUser("")
    assertEquals(mapOf("crash.previous_session_id" to "session-1"), ctx.reportFields())
  }

  @Test
  fun `the user is kept without a session, and the session without a user`() {
    val userOnly = ScoutCrashContext().apply { setUser("{}") }
    assertEquals(mapOf("crash.user_context" to "{}"), userOnly.reportFields())
    val sessionOnly = ScoutCrashContext().apply { setSession("s", "t") }
    assertEquals(
      mapOf("crash.previous_session_id" to "s", "crash.session_started_at" to "t"),
      sessionOnly.reportFields(),
    )
  }
}
