package io.base14.scoutreact

/**
 * The session and user the app is running under, as last pushed from JS, for
 * the JVM crash handler to write into its report. The JS reader replays a
 * report sent on a later launch under these, not under the session and user
 * current then. Same keys as the NDK handler writes.
 *
 * Free of Android imports so it can be unit-tested on the JVM.
 */
internal class ScoutCrashContext {
  private data class Snapshot(
    val sessionId: String = "",
    val sessionStartedAt: String = "",
    val userContext: String = "",
  )

  // One immutable snapshot, so a crash never reads one push's session id with
  // another's start time.
  @Volatile private var snapshot = Snapshot()

  @Synchronized
  fun setSession(sessionId: String, sessionStartedAt: String) {
    snapshot = snapshot.copy(sessionId = sessionId, sessionStartedAt = sessionStartedAt)
  }

  /** The `user.*` attributes as JSON; `{}` when no user is known. */
  @Synchronized
  fun setUser(json: String) {
    snapshot = snapshot.copy(userContext = json)
  }

  /**
   * The breadcrumb trail as JSON, as last pushed from JS. Saved with an ANR
   * report, which may be replayed on a later launch; not part of
   * [reportFields], which the JVM crash writer uses.
   */
  @Volatile var breadcrumbs: String = ""

  /** The report fields for the current snapshot; blank values left out. */
  fun reportFields(): Map<String, String> {
    val s = snapshot
    val out = LinkedHashMap<String, String>()
    if (s.sessionId.isNotBlank()) out[PREVIOUS_SESSION_ID] = s.sessionId
    if (s.sessionStartedAt.isNotBlank()) out[SESSION_STARTED_AT] = s.sessionStartedAt
    if (s.userContext.isNotBlank()) out[USER_CONTEXT] = s.userContext
    return out
  }

  companion object {
    const val PREVIOUS_SESSION_ID = "crash.previous_session_id"
    const val SESSION_STARTED_AT = "crash.session_started_at"
    const val USER_CONTEXT = "crash.user_context"

    /** The one the module's setters fill and the JVM handler reads. */
    val current = ScoutCrashContext()
  }
}
