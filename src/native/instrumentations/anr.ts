import { ATTR } from '../../core/attributes';
import { SPAN, BREADCRUMB_TYPE } from '../../core/spans';
import type { Scout } from '../../core/scout';
import { withSuppression } from '../soft-load';
import { getCurrentScreen } from './navigation';
import { lastScreenOf, releaseOfCrash, userOfCrash } from './native-crash';
import { SESSION_AT_DELIVERY } from './metrickit';

let RN: any = null;
try {
  RN = withSuppression(() => require('react-native'));
} catch {}

export interface ScoutCrashAnrApi {
  startAnrDetection(thresholdMs: number): Promise<void>;
  stopAnrDetection(): Promise<void>;
  notifyJsAlive?(): Promise<void>;
  getPendingAnrReports?(): Promise<Array<Record<string, unknown>>>;
  ackAnrReport?(reportId: string): Promise<void>;
  setAnrReportSent?(reportId: string, sent: boolean): Promise<void>;
  /** Merges string fields (JSON object) into a saved report. */
  setAnrReportFields?(reportId: string, json: string): Promise<void>;
  clearAnrReports?(): Promise<void>;
  addListener?(event: string, cb: (payload: AnrPayload) => void): { remove: () => void };
}

export interface AnrPayload {
  durationMs?: number;
  thresholdMs?: number;
  source?: string;
  mainThreadStack?: string;
  threadsJson?: string;
  threadCount?: number;
  /** Whose stack was read: `main` or `js`. */
  stackThread?: string;
  reportId?: string;
  detectionMs?: number;
  durationSource?: string;
  hangStartEpochMs?: number;
  hangEndEpochMs?: number;
  recovered?: string;
  jsAlsoUnresponsive?: boolean;
}

export interface AnrDetectorOptions {
  /** Stands in for the native ScoutCrash module in tests. */
  module?: ScoutCrashAnrApi | null;
  /** Stands in for `Platform.OS` in tests. */
  platform?: string;
  /**
   * Exports the queued spans; rejects when the export failed. A saved report
   * is acknowledged (and deleted natively) only once its span is out, so one
   * lost to a failed export or a dying process is replayed on the next launch.
   */
  flushTraces?: () => Promise<unknown>;
  /** The offline buffer keeps a failed export's spans: acknowledge anyway. */
  ackOnExportFailure?: boolean;
}

/** `anr.source`, as the other Scout SDKs send it for an in-process watchdog. */
export const ANR_SOURCE_WATCHDOG = 'watchdog';
/** `anr.delivery` on a report a previous launch saved and this one sent. */
export const ANR_DELIVERY_NEXT_LAUNCH = 'next_launch';

/** `error.message` (and so the crash group's title) for a hang on [source]. */
export function anrMessage(source: string): string {
  return source === 'js'
    ? 'Application Not Responding (JS thread)'
    : 'Application Not Responding';
}

/** Report keys kept off the span: the span's own start and end carry them. */
const REPORT_ONLY_KEYS = new Set(['anr.hang_start_ms', 'anr.hang_end_ms']);

/**
 * Deletes saved ANR reports when ANR detection is off: nothing would ever
 * send them. `module` stands in for the native module in tests.
 */
export async function clearSavedAnrReports(
  module?: ScoutCrashAnrApi | null,
): Promise<void> {
  let ScoutCrash: ScoutCrashAnrApi | null = module ?? null;
  if (module === undefined) {
    try {
      const ExpoModules = withSuppression(() => require('expo-modules-core'));
      ScoutCrash = ExpoModules?.requireOptionalNativeModule?.('ScoutCrash') ?? null;
    } catch {}
  }
  try {
    await ScoutCrash?.clearAnrReports?.();
  } catch {}
}

export async function installNativeAnrDetector(
  scout: Scout,
  thresholdMs: number,
  options: AnrDetectorOptions = {},
): Promise<() => void> {
  const os = options.platform ?? RN?.Platform?.OS;
  if (os !== 'android' || thresholdMs <= 0) return () => {};
  let ScoutCrash: ScoutCrashAnrApi | null = options.module ?? null;
  if (options.module === undefined) {
    try {
      const ExpoModules = withSuppression(() => require('expo-modules-core'));
      ScoutCrash = ExpoModules?.requireOptionalNativeModule?.('ScoutCrash') ?? null;
    } catch {}
  }
  if (!ScoutCrash || typeof ScoutCrash.startAnrDetection !== 'function') {
    return () => {};
  }
  const module = ScoutCrash;
  const setSent = (ids: string[], sent: boolean) => {
    if (typeof module.setAnrReportSent !== 'function') return;
    for (const id of ids) {
      try {
        void module.setAnrReportSent(id, sent);
      } catch {}
    }
  };
  // The spans are with the exporter: marked sent right away, since during a
  // main-thread hang the app may be killed before the export is confirmed
  // (a report left marked sent is not replayed). Acknowledged once the
  // export succeeds; unmarked when it fails, so a later launch replays it.
  const acknowledge = (ids: string[]) => {
    if (ids.length === 0 || typeof module.ackAnrReport !== 'function') return;
    const ack = () => {
      for (const id of ids) {
        try {
          void module.ackAnrReport!(id);
        } catch {}
      }
    };
    if (!options.flushTraces) {
      ack();
      return;
    }
    setSent(ids, true);
    let flushed: Promise<unknown>;
    try {
      flushed = options.flushTraces();
    } catch {
      setSent(ids, false);
      return;
    }
    Promise.resolve(flushed).then(ack, () => {
      if (options.ackOnExportFailure) ack();
      else setSent(ids, false);
    });
  };
  const sub = module.addListener?.('ScoutAnr', (payload: AnrPayload) => {
    const durationMs = Number(payload?.durationMs ?? 0);
    if (durationMs <= 0) return;
    const screen = getCurrentScreen();
    const source = typeof payload?.source === 'string' ? payload.source : 'main';
    const message = anrMessage(source);
    const attrs: Record<string, unknown> = {
      [ATTR.ANR_DURATION_MS]: durationMs,
      [ATTR.ANR_THRESHOLD_MS]: Number(payload?.thresholdMs ?? thresholdMs),
      'anr.source_thread': source,
      [ATTR.ANR_SOURCE]: ANR_SOURCE_WATCHDOG,
      [ATTR.CRASH_TYPE]: 'anr',
      [ATTR.ERROR_MESSAGE]: message,
      ...(screen ? { [ATTR.SCREEN_NAME]: screen } : {}),
      [ATTR.BREADCRUMBS]: scout.breadcrumbsManager.serialize(),
      ...scout.commonAttributes(),
    };
    const detectionMs = Number(payload?.detectionMs);
    if (Number.isFinite(detectionMs) && detectionMs > 0) {
      attrs[ATTR.ANR_DETECTION_MS] = detectionMs;
    }
    if (typeof payload?.durationSource === 'string' && payload.durationSource) {
      attrs[ATTR.ANR_DURATION_SOURCE] = payload.durationSource;
    }
    if (payload?.recovered === 'true' || payload?.recovered === 'false') {
      attrs[ATTR.ANR_RECOVERED] = payload.recovered;
    }
    if (payload?.jsAlsoUnresponsive === true)
      attrs[ATTR.ANR_JS_ALSO_UNRESPONSIVE] = 'true';
    const reportId = typeof payload?.reportId === 'string' ? payload.reportId : '';
    if (reportId) attrs[ATTR.ANR_REPORT_ID] = reportId;
    if (
      typeof payload?.mainThreadStack === 'string' &&
      payload.mainThreadStack.length > 0
    ) {
      attrs[ATTR.ANR_MAIN_THREAD_STACK] = payload.mainThreadStack;
    }
    if (typeof payload?.threadsJson === 'string' && payload.threadsJson.length > 0) {
      attrs[ATTR.ANR_THREADS_JSON] = payload.threadsJson;
    }
    if (payload?.stackThread === 'main' || payload?.stackThread === 'js') {
      attrs[ATTR.ANR_STACK_THREAD] = payload.stackThread;
    }
    if (typeof payload?.threadCount === 'number' && payload.threadCount > 0) {
      attrs[ATTR.ANR_THREAD_COUNT] = payload.threadCount;
    }
    // Disabled meanwhile: the span is not sent, so the saved report stays for
    // a later launch (dated while enabled, it is replayed then). An ongoing
    // report was marked sent natively; unmarked, so its replay isn't flagged
    // as a possible duplicate of a span that never went out.
    if (!scout.enabled) {
      if (reportId) setSent([reportId], false);
      return;
    }
    try {
      // The hang belongs in the span's duration, not only in an attribute.
      // The native side says when it started and ended; an older one doesn't,
      // and the hang is taken to have just ended.
      const endTime = positive(payload?.hangEndEpochMs) ?? Date.now();
      const startTime = positive(payload?.hangStartEpochMs) ?? endTime - durationMs;
      scout.emitSpan(SPAN.ANR, attrs as Record<string, never>, { startTime, endTime });
      scout.breadcrumbsManager.add(
        BREADCRUMB_TYPE.ANR,
        `App not responding (${source}): ${Math.round(durationMs)}ms`,
      );
    } catch {
      return;
    }
    if (reportId) acknowledge([reportId]);
  });
  await replayPendingAnrReports(scout, module, acknowledge);
  try {
    await module.startAnrDetection(thresholdMs);
  } catch {}
  const heartbeatInterval = Math.max(500, Math.floor(thresholdMs / 5));
  const heartbeatId =
    typeof module.notifyJsAlive === 'function'
      ? setInterval(() => {
          try {
            void module.notifyJsAlive!();
          } catch {}
        }, heartbeatInterval)
      : null;
  return () => {
    if (heartbeatId !== null) {
      try {
        clearInterval(heartbeatId);
      } catch {}
    }
    try {
      sub?.remove();
    } catch {}
    try {
      void module.stopAnrDetection();
    } catch {}
  };
}

/**
 * Sends the ANR reports an earlier process saved and never confirmed sent:
 * a hang that ended with the process dying, or whose span's export failed.
 * Each goes out under the session, user and release it happened in.
 */
async function replayPendingAnrReports(
  scout: Scout,
  module: ScoutCrashAnrApi,
  acknowledge: (ids: string[]) => void,
): Promise<void> {
  // Claiming a report counts a delivery attempt: only when it can be sent.
  if (typeof module.getPendingAnrReports !== 'function' || !scout.enabled) return;
  let reports: Array<Record<string, unknown>>;
  try {
    reports = (await module.getPendingAnrReports()) ?? [];
  } catch {
    return;
  }
  const done: string[] = [];
  for (const report of reports) {
    const reportId = String(report[ATTR.ANR_REPORT_ID] ?? '');
    if (!reportId) continue;
    // Disabled while replaying: the rest wait for the next launch.
    if (!scout.enabled) break;
    // Dated in a disabled period: dropped on purpose, like a crash report.
    if (scout.crashHappenedWhileDisabled(report)) {
      done.push(reportId);
      continue;
    }
    try {
      await saveDeliveryFallback(scout, module, reportId, report);
      emitReplayedAnr(scout, report);
      done.push(reportId);
    } catch {}
  }
  acknowledge(done);
}

/**
 * A report saved without a session or user takes the ones current now. They
 * are saved into it (and [report]) before it is sent, so a later launch that
 * sends it again, because this one died before the export was confirmed,
 * sends the same.
 */
async function saveDeliveryFallback(
  scout: Scout,
  module: ScoutCrashAnrApi,
  reportId: string,
  report: Record<string, unknown>,
): Promise<void> {
  const fields: Record<string, string> = {};
  const sessionId = report['crash.previous_session_id'];
  if (typeof sessionId !== 'string' || !sessionId) {
    const current = scout.commonAttributes();
    const sid = current[ATTR.SESSION_ID];
    if (typeof sid === 'string' && sid) {
      fields['crash.previous_session_id'] = sid;
      const start = current[ATTR.SESSION_START_TIME];
      if (typeof start === 'string' && start) fields['crash.session_started_at'] = start;
    }
    fields['crash.session_source'] = SESSION_AT_DELIVERY;
  }
  if (typeof report[ATTR.CRASH_USER_CONTEXT] !== 'string') {
    fields[ATTR.CRASH_USER_CONTEXT] = JSON.stringify(scout.userContext());
  }
  if (Object.keys(fields).length === 0) return;
  Object.assign(report, fields);
  if (typeof module.setAnrReportFields !== 'function') return;
  try {
    await module.setAnrReportFields(reportId, JSON.stringify(fields));
  } catch {}
}

function emitReplayedAnr(scout: Scout, report: Record<string, unknown>): void {
  const source = String(report['anr.source_thread'] ?? 'main');
  const attrs: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(report)) {
    if (!k.startsWith('anr.') || REPORT_ONLY_KEYS.has(k)) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      if (v !== '') attrs[k] = v;
    }
  }
  attrs[ATTR.ANR_SOURCE] = ANR_SOURCE_WATCHDOG;
  attrs[ATTR.CRASH_TYPE] = 'anr';
  attrs[ATTR.ERROR_MESSAGE] = anrMessage(source);
  attrs[ATTR.ANR_DELIVERY] = ANR_DELIVERY_NEXT_LAUNCH;
  // The OS's own thread dump, when it killed the app for this hang.
  const tombstone = report[ATTR.CRASH_TOMBSTONE];
  if (typeof tombstone === 'string' && tombstone) attrs[ATTR.CRASH_TOMBSTONE] = tombstone;
  const crumbs =
    typeof report[ATTR.BREADCRUMBS] === 'string' ? report[ATTR.BREADCRUMBS] : '';
  if (crumbs) {
    attrs[ATTR.BREADCRUMBS] = crumbs as string;
    try {
      const screen = lastScreenOf(JSON.parse(crumbs as string));
      if (screen) attrs[ATTR.SCREEN_NAME] = screen;
    } catch {}
  }
  const common = scout.commonAttributes();
  // Saved by an earlier launch, which may have run another OTA update.
  delete common[ATTR.SCOUT_OTA_ID];
  // The screen this launch is on is not the hang's: only the saved trail's
  // (in attrs above) is sent.
  delete common[ATTR.SCREEN_NAME];
  const sessionId = report['crash.previous_session_id'];
  const sessionStart = report['crash.session_started_at'];
  if (typeof sessionId === 'string' && sessionId) common[ATTR.SESSION_ID] = sessionId;
  // Saved before any session was known: the delivering one stands in (and
  // was saved into the report by the first launch that sent it).
  const sessionSource = report['crash.session_source'];
  if (typeof sessionSource === 'string' && sessionSource) {
    attrs['crash.session_source'] = sessionSource;
  } else if (typeof sessionId !== 'string' || !sessionId) {
    attrs['crash.session_source'] = SESSION_AT_DELIVERY;
  }
  if (typeof sessionStart === 'string' && sessionStart) {
    common[ATTR.SESSION_START_TIME] = sessionStart;
  }
  const user = userOfCrash(report);
  if (user) {
    for (const k of Object.keys(common)) {
      if (k.startsWith('user.')) delete common[k];
    }
    Object.assign(common, user);
  }
  const durationMs = Number(report[ATTR.ANR_DURATION_MS] ?? 0);
  const startTime = positive(report['anr.hang_start_ms']) ?? Date.now() - durationMs;
  const endTime = positive(report['anr.hang_end_ms']) ?? startTime + durationMs;
  scout.emitSpan(SPAN.ANR, { ...attrs, ...common } as Record<string, never>, {
    startTime,
    endTime,
    release: releaseOfCrash(report) ?? undefined,
  });
}

function positive(v: unknown): number | undefined {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}
