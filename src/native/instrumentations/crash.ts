import { ATTR } from '../../core/attributes';
import { SPAN } from '../../core/spans';
import type { Scout } from '../../core/scout';
import { withSuppression } from '../soft-load';
import { normalizeOtaId } from '../../core/ota-id';
const MARKER_KEY = 'scout.session-marker';
/**
 * How often the marker is refreshed while the app is foregrounded. The crash
 * timestamp can only be as precise as the last refresh, so this bounds
 * `crash.timestamp` error to ~30s — matched to the export interval to keep
 * the write rate in line with the SDK's other periodic work.
 */
const HEARTBEAT_MS = 30000;
interface Marker {
  sessionId: string;
  startedAt: string;
  lastScreen: string;
  active: boolean;
  /** Wall-clock of the last time the app was known to be alive. */
  lastActiveAt?: string;
  /**
   * The writing session's own sampling decision; an unsampled session
   * exported nothing else. Absent before 0.1.20 — treated as sampled once.
   */
  sampled?: boolean;
  /**
   * Last session id an `app_unclean_exit` was emitted for. A session resumed
   * within `sessionTimeoutMinutes` keeps its id, so this stops one dead
   * session being reported once per relaunch.
   */
  reportedSessionId?: string;
  /**
   * The OTA update this launch ran (`scout.ota.id`), so its unclean exit is
   * reported against it rather than whatever runs next. Absent before 0.1.27.
   */
  otaId?: string;
}
let RN: any = null;
try {
  RN = withSuppression(() => require('react-native'));
} catch {}
export async function installNativeCrashDetector(scout: Scout): Promise<() => void> {
  const platform = scout.platformAdapter;
  let reportedSessionId: string | undefined;
  try {
    const raw = await platform.getItem(MARKER_KEY);
    if (raw) {
      const prev = JSON.parse(raw) as Marker;
      reportedSessionId = prev.reportedSessionId;
      const alreadyReported = prev.reportedSessionId === prev.sessionId;
      if (prev.active && prev.sampled !== false && !alreadyReported) {
        // The span describes the *crashed* session, so it must be attributed
        // to it — the common attributes carry the new session that started
        // when the app relaunched. Same rewrite native-crash.ts does for NDK
        // reports.
        const common = scout.commonAttributes();
        common[ATTR.SESSION_ID] = prev.sessionId;
        // The dead launch may have run another OTA update than this one: the
        // marker it wrote says which (none recorded means none).
        delete common[ATTR.SCOUT_OTA_ID];
        const deadOtaId = normalizeOtaId(prev.otaId);
        if (deadOtaId) common[ATTR.SCOUT_OTA_ID] = deadOtaId;
        common[ATTR.SESSION_START_TIME] = prev.startedAt;
        scout.emitSpan(
          SPAN.APP_UNCLEAN_EXIT,
          {
            [ATTR.CRASH_PREVIOUS_SESSION_ID]: prev.sessionId,
            [ATTR.CRASH_STARTED_AT]: prev.startedAt,
            // When the app was last known alive, not when we noticed on relaunch.
            [ATTR.CRASH_TIMESTAMP]: prev.lastActiveAt ?? prev.startedAt,
            [ATTR.CRASH_STATUS]: 'session_marker',
            [ATTR.CRASH_LAST_SCREEN]:
              prev.lastScreen ||
              lastScreenFromBreadcrumbs(scout.breadcrumbsManager.orphaned()),
            [ATTR.CRASH_TYPE]: 'unclean_termination',
            // The dead session's trail — the live one is empty this early, and
            // would describe the wrong session anyway.
            [ATTR.BREADCRUMBS]: scout.breadcrumbsManager.serializeOrphaned() ?? '[]',
            ...common,
          },
          // Reports on a *previous* session, so the current session's sample
          // decision must not gate it; the dead session's own decision was
          // applied above. Not an error-class span, so no other bypass.
          { forceSample: true },
        );
        reportedSessionId = prev.sessionId;
      }
    }
  } catch {}
  // The marker as of now: built when a write is requested, not when it runs.
  const markerJson = (active: boolean) =>
    JSON.stringify({
      sessionId: scout.sessionId ?? 'unknown',
      startedAt: scout.sessionManager.startedAtIso ?? new Date().toISOString(),
      lastScreen: lastScreenFromBreadcrumbs(scout.breadcrumbsManager.list()),
      active,
      lastActiveAt: new Date().toISOString(),
      sampled: scout.sessionManager.isSampled,
      reportedSessionId,
      otaId: scout.otaId,
    } satisfies Marker);
  // Writes are queued so they land in the order they were made: storage gives
  // no ordering guarantee, and an armed write (heartbeat, OTA ID change)
  // finishing after dispose's disarming one would report an unclean exit that
  // never happened. After dispose only the disarming write is made.
  let writes: Promise<void> = Promise.resolve();
  let stopped = false;
  const writeMarker = (active: boolean, final = false): Promise<void> => {
    if (stopped && !final) return writes;
    const json = markerJson(active);
    writes = writes.then(async () => {
      try {
        await platform.setItem(MARKER_KEY, json);
      } catch {}
    });
    return writes;
  };
  const stop = () => {
    stopped = true;
    void writeMarker(false, true);
  };
  const AppState = RN?.AppState;
  // Android keeps JS timers running for a while after the app is backgrounded,
  // so the heartbeat must write the *current* state, never a blanket `true`,
  // or a background kill would be re-armed as an unclean exit.
  let foreground = AppState ? AppState.currentState !== 'background' : true;
  await writeMarker(foreground);
  // An OTA ID set after this point (an async OTA library) is saved right
  // away, not at the next heartbeat.
  const offOtaId = scout.onOtaIdChange(() => {
    void writeMarker(foreground);
  });
  // Refresh while foregrounded so a crash timestamp is close to the real
  // death time rather than to whenever the app last changed state.
  const heartbeat = setInterval(() => {
    void writeMarker(foreground);
  }, HEARTBEAT_MS);
  // Disposed on a clean stop (shutdown, or RUM being disabled): disarm the
  // marker, so a later death is not reported as this session's unclean exit.
  if (!AppState)
    return () => {
      offOtaId();
      clearInterval(heartbeat);
      stop();
    };
  const onChange = (state: string) => {
    foreground = state === 'active';
    void writeMarker(foreground);
  };
  const sub = AppState.addEventListener('change', onChange);
  return () => {
    offOtaId();
    clearInterval(heartbeat);
    stop();
    try {
      if (typeof sub?.remove === 'function') sub.remove();
      else AppState.removeEventListener?.('change', onChange);
    } catch {}
  };
}
function lastScreenFromBreadcrumbs(
  crumbs: Array<{ type?: string; message?: string }>,
): string {
  try {
    for (let i = crumbs.length - 1; i >= 0; i--) {
      const c = crumbs[i];
      if (c?.type === 'navigation' && typeof c.message === 'string') {
        const m = c.message.match(/screen:\s*(.+)/);
        if (m && m[1]) return m[1];
      }
    }
  } catch {}
  return '';
}
