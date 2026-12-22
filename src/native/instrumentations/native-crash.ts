import { ATTR } from '../../core/attributes';
import { SPAN } from '../../core/spans';
import type { Scout } from '../../core/scout';
import type { Release } from '../../core/release-tracers';
import { withSuppression } from '../soft-load';
import {
  METRIC_KIT_CRASH,
  METRIC_KIT_HANG,
  MAX_SESSION_WINDOW_MS,
  PAYLOAD_BEGIN,
  SESSION_AT_CRASH,
  SESSION_AT_DELIVERY,
  asInProcessCrash,
  findDuplicates,
  isInProcessCrash,
  loadRecentInProcessCrashes,
  metricKitReason,
  payloadWindow,
  saveRecentInProcessCrashes,
} from './metrickit';
import {
  EXIT_INFO_SOURCE,
  asAndroidCrash,
  findExitInfoDuplicates,
  loadRecentAndroidCrashes,
  loadSeenExitRecords,
  saveAndroidState,
  type AndroidCrash,
} from './android-exit';

/**
 * Key the Android exit-info collector sets on a pending report that must be
 * emitted as `app_exit` (a low-memory reclaim) instead of `native_crash`.
 * Mirrors `ScoutExitInfoClassifier.SPAN_KEY`.
 */
export const EXIT_SPAN_KEY = 'scout.span';

/**
 * Saved into a pending report the first time it is sent: the context its span
 * went out with (breadcrumbs, screen, session and user, some of which may come
 * from the launch that sent it rather than the report) and a tombstone moved
 * onto it from an exit record. A report sent again, because the launch that
 * sent it died before the export was confirmed, goes out with the same values.
 */
export const REPLAY_CONTEXT_KEY = 'scout.replay_context';

/** The report's own keys a frozen context covers; the user.* keys too. */
const CONTEXT_ATTR_KEYS: string[] = [
  ATTR.BREADCRUMBS,
  'crash.last_screen',
  'crash.session_source',
  ATTR.CRASH_USER_SOURCE,
];
const CONTEXT_COMMON_KEYS: string[] = [
  ATTR.SESSION_ID,
  ATTR.SESSION_START_TIME,
  ATTR.SCREEN_NAME,
];

type Attrs = Record<string, string | number | boolean>;

interface ReplayContext {
  attrs: Attrs;
  common: Attrs;
}

function readReplayContext(report: Record<string, unknown>): ReplayContext | null {
  const raw = report[REPLAY_CONTEXT_KEY];
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ReplayContext>;
    if (!parsed || typeof parsed !== 'object') return null;
    return { attrs: primitives(parsed.attrs), common: primitives(parsed.common) };
  } catch {
    return null;
  }
}

function primitives(v: unknown): Attrs {
  const out: Attrs = {};
  if (!v || typeof v !== 'object') return out;
  for (const [k, x] of Object.entries(v)) {
    if (typeof x === 'string' || typeof x === 'number' || typeof x === 'boolean')
      out[k] = x;
  }
  return out;
}

const isContextCommonKey = (k: string) =>
  CONTEXT_COMMON_KEYS.includes(k) || k.startsWith('user.');

/**
 * The context [attrs] and [common] took from this launch, to save with the
 * report, and [movedTombstone], one an exit record of the same death handed
 * over (a report sent again skips that matching).
 */
function captureReplayContext(
  attrs: Attrs,
  common: Attrs,
  movedTombstone: string | null,
): ReplayContext {
  const ctx: ReplayContext = { attrs: {}, common: {} };
  for (const k of CONTEXT_ATTR_KEYS) if (k in attrs) ctx.attrs[k] = attrs[k]!;
  if (movedTombstone) ctx.attrs[ATTR.CRASH_TOMBSTONE] = movedTombstone;
  for (const [k, v] of Object.entries(common))
    if (isContextCommonKey(k)) ctx.common[k] = v;
  return ctx;
}

/** Replaces what [attrs] and [common] took from this launch with [ctx]. */
function applyReplayContext(ctx: ReplayContext, attrs: Attrs, common: Attrs): void {
  for (const k of CONTEXT_ATTR_KEYS) delete attrs[k];
  for (const k of Object.keys(common)) if (isContextCommonKey(k)) delete common[k];
  Object.assign(attrs, ctx.attrs);
  Object.assign(common, ctx.common);
}

/** `crash.user_source`: the report saved the user who crashed. */
export const USER_AT_CRASH = 'crash_time';
/** `crash.user_source`: the report saved none; the user current at drain is used. */
export const USER_AT_DELIVERY = 'delivery';

/**
 * `crash.*` → `exit.*` for the `app_exit` span shape: the OS reason name
 * becomes `exit.reason`, its description `exit.description`, every other
 * `crash.<k>` keeps its key under the `exit.` prefix. Non-`crash.` keys pass
 * through; an empty `error.stack_trace` (there never is one for an exit) is
 * dropped.
 */
export function toAppExitAttributes(
  attrs: Record<string, string | number | boolean>,
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (k === ATTR.ERROR_STACK_TRACE && v === '') continue;
    if (k === ATTR.CRASH_TYPE) out['exit.reason'] = v;
    else if (k === ATTR.CRASH_REASON) out['exit.description'] = v;
    else if (k.startsWith('crash.')) out[`exit.${k.slice('crash.'.length)}`] = v;
    else out[k] = v;
  }
  return out;
}

/**
 * The release a report was written by, when it names both its version and
 * build. Every native writer records both for the process that crashed; an
 * Android exit record leaves them out when that process's release is not
 * known for certain, and reports from older SDK versions may lack the build.
 */
export function releaseOfCrash(report: Record<string, unknown>): Release | null {
  const version = report['crash.app_version'] ?? report['crash.application_version'];
  const build = report['crash.application_build_version'];
  if (typeof version !== 'string' || typeof build !== 'string') return null;
  if (!version.trim() || !build.trim()) return null;
  return { version: version.trim(), build: build.trim() };
}

/**
 * The `user.*` attributes saved with a report when it was written, or `null`
 * when it has none (an older SDK) or they cannot be read. An empty object is a
 * crash while no user was known: the crash then has no user.
 */
export function userOfCrash(
  report: Record<string, unknown>,
): Record<string, string | number | boolean> | null {
  const raw = report[ATTR.CRASH_USER_CONTEXT];
  if (typeof raw !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (!k.startsWith('user.')) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[k] = v;
    }
  }
  return out;
}

export interface CrashReaderOptions {
  /**
   * Exports the queued spans; rejects when the export failed. A report is
   * deleted natively only once its span is out, so one whose export failed,
   * or whose launch died first, is sent again on the next launch.
   */
  flushTraces?: () => Promise<unknown>;
  /** The offline buffer keeps a failed export's spans: delete the reports anyway. */
  ackOnExportFailure?: boolean;
}

/** `module` stands in for the native ScoutCrash module in tests. */
export async function installNativeCrashReader(
  scout: Scout,
  module?: ScoutCrashApi | null,
  options: CrashReaderOptions = {},
): Promise<void> {
  let ScoutCrash: ScoutCrashApi | null = module ?? null;
  if (module === undefined) {
    try {
      const ExpoModules = withSuppression(() => require('expo-modules-core'));
      ScoutCrash = ExpoModules?.requireOptionalNativeModule?.('ScoutCrash') ?? null;
    } catch {}
  }
  if (!ScoutCrash) return;
  const native = ScoutCrash;
  try {
    const reports = await native.getPendingCrashes();
    if (!reports || reports.length === 0) return;
    // Crumbs from the session that crashed. The NDK path bakes its own into
    // the report at signal time; the JVM and exit-info paths have none, and
    // the current in-memory trail belongs to the session that just started.
    const orphanedCrumbs = scout.breadcrumbsManager.orphaned();
    const orphanedJson = scout.breadcrumbsManager.serializeOrphaned();
    // Independent reads: together, not one after another. On a busy startup
    // each storage round trip can take seconds.
    const [drainProvenance, recentInProcess, loadedAndroid, seenExitRecords] =
      await Promise.all([
        collectDrainProvenance(),
        loadRecentInProcessCrashes(scout.platformAdapter),
        loadRecentAndroidCrashes(scout.platformAdapter),
        loadSeenExitRecords(scout.platformAdapter),
      ]);
    // A report an earlier launch already sent (and died before its export
    // was confirmed) goes out again as it went then: its context is saved
    // with it, and the duplicate matching below already ran for it.
    const replayContexts = new Map<Record<string, unknown>, ReplayContext>();
    for (const report of reports) {
      const ctx = readReplayContext(report);
      if (ctx) replayContexts.set(report, ctx);
    }
    const tombstoneBefore = new Map<Record<string, unknown>, unknown>(
      reports.map((r) => [r, r[ATTR.CRASH_TOMBSTONE]]),
    );
    // In-process crashes from this drain and earlier ones that MetricKit may
    // still report again, possibly launches later. Recorded before the
    // disabled-period check on purpose: a crash dropped because RUM was off
    // still has a MetricKit copy that must be dropped too.
    for (const report of reports) {
      const crash = isInProcessCrash(report) ? asInProcessCrash(report) : null;
      if (crash) recentInProcess.push(crash);
    }
    const enabledReports = reports.filter(
      (r) => !scout.crashHappenedWhileDisabled(r) && !replayContexts.has(r),
    );
    const duplicates = findDuplicates(recentInProcess, enabledReports);
    // Android: the OS's exit-info record of a death the in-process handlers
    // already reported. Recorded the same way, for a record that arrives on a
    // later launch, and also before the disabled-period check: the OS copy of
    // a crash dropped because RUM was off is dropped too.
    const recentAndroid: Array<AndroidCrash & { report?: Record<string, unknown> }> =
      loadedAndroid;
    for (const report of reports) {
      const crash = asAndroidCrash(report);
      if (crash) recentAndroid.push({ ...crash, report });
    }
    for (const exit of findExitInfoDuplicates(
      recentAndroid,
      seenExitRecords,
      enabledReports,
    )) {
      duplicates.add(exit);
    }
    // Reports dropped on purpose (deleted at once) and sent (deleted once
    // their spans are exported), by crash.report_id.
    const dropped: string[] = [];
    const sent: string[] = [];
    for (const report of reports) {
      const rawId = report[ATTR.CRASH_REPORT_ID];
      const reportId = typeof rawId === 'string' ? rawId : '';
      // Persisted by the native handlers while RUM was disabled: dropped (and
      // deleted below with the rest), never replayed.
      if (scout.crashHappenedWhileDisabled(report) || duplicates.has(report)) {
        if (reportId) dropped.push(reportId);
        continue;
      }
      const crashType = String(report['crash.type'] ?? '');
      try {
        const attrs: Attrs = {
          [ATTR.CRASH_TYPE]: String(report['crash.type'] ?? 'unknown'),
          [ATTR.CRASH_REASON]: String(report['crash.reason'] ?? ''),
          [ATTR.ERROR_STACK_TRACE]: String(report['crash.stack_trace'] ?? ''),
        };
        for (const [k, v] of Object.entries(report)) {
          if (!k.startsWith('crash.')) continue;
          if (k === 'crash.type' || k === 'crash.reason' || k === 'crash.stack_trace')
            continue;
          if (k === ATTR.CRASH_USER_CONTEXT) continue;
          if (v === undefined || v === null) continue;
          if (typeof v === 'string') {
            if (v === '') continue;
            attrs[k] = v;
          } else if (typeof v === 'number' || typeof v === 'boolean') {
            attrs[k] = v;
          } else if (typeof v === 'object') {
            // A nested value (the NDK handler writes crash.binary_images_json
            // as a JSON array, which arrives here as an array of objects):
            // kept as JSON. String() made it "[object Object],…".
            try {
              attrs[k] = JSON.stringify(v);
            } catch {
              attrs[k] = String(v);
            }
          } else {
            attrs[k] = String(v);
          }
        }
        // Only fall back to the orphaned trail when the report carries none
        // of its own.
        const ownCrumbs = attrs['crash.breadcrumbs'];
        const hasOwnCrumbs = typeof ownCrumbs === 'string' && ownCrumbs.length > 2;
        if (!hasOwnCrumbs && orphanedJson) {
          attrs[ATTR.BREADCRUMBS] = orphanedJson;
        }
        let lastScreen: string | null = null;
        try {
          const crumbs = hasOwnCrumbs
            ? (JSON.parse(ownCrumbs as string) as Array<{
                type?: string;
                message?: string;
              }>)
            : orphanedCrumbs;
          lastScreen = lastScreenOf(crumbs);
          if (lastScreen) attrs['crash.last_screen'] = lastScreen;
        } catch {}
        Object.assign(attrs, drainProvenance);
        // The OS's record of an ANR kill: named as the other SDKs name it.
        if (crashType === 'anr' && report['crash.source'] === EXIT_INFO_SOURCE) {
          attrs[ATTR.ANR_SOURCE] = EXIT_INFO_SOURCE;
        }
        if (typeof attrs['crash.error_type'] === 'string' && attrs['crash.error_type']) {
          attrs[ATTR.CRASH_TYPE] = attrs['crash.error_type'];
        }
        delete attrs['crash.error_type'];
        const common = scout.commonAttributes() as Attrs;
        // Written by an earlier launch, which may have run another OTA update
        // (they apply on restart): the running one's ID would be wrong here.
        delete common[ATTR.SCOUT_OTA_ID];
        // The screen this launch is on is not the crash's: the crashed
        // session's last one, when its trail names one.
        delete common[ATTR.SCREEN_NAME];
        if (lastScreen) common[ATTR.SCREEN_NAME] = lastScreen;
        const crashedSessionId =
          (report['crash.previous_session_id'] as string | undefined) ??
          (report['crash.session_id'] as string | undefined);
        const crashedSessionStart =
          (report['crash.session_started_at'] as string | undefined) ??
          (report['crash.started_at'] as string | undefined);
        if (crashedSessionId) {
          common[ATTR.SESSION_ID] = crashedSessionId;
        }
        if (crashedSessionStart) {
          common[ATTR.SESSION_START_TIME] = crashedSessionStart;
        }
        // The user who crashed, when the report saved one. Reports from older
        // SDK versions keep whoever is logged in now.
        const crashedUser = userOfCrash(report);
        if (crashedUser) {
          for (const k of Object.keys(common)) {
            if (k.startsWith('user.')) delete common[k];
          }
          Object.assign(common, crashedUser);
        }
        // Set here, after the report's own crash.* keys, so a report can't
        // claim it.
        attrs[ATTR.CRASH_USER_SOURCE] = crashedUser ? USER_AT_CRASH : USER_AT_DELIVERY;
        const payload = payloadWindow(report);
        if (crashType === METRIC_KIT_CRASH || crashType === METRIC_KIT_HANG) {
          // MetricKit doesn't say which session crashed: take the one running
          // at the payload window, unless the window is too wide to tell.
          // RUM drops crashes without a session, so otherwise the reading
          // session is kept, marked as such.
          const crashed =
            payload && payload.end - payload.begin <= MAX_SESSION_WINDOW_MS
              ? await scout.sessionManager.sessionAt(payload.begin)
              : null;
          if (crashed) {
            common[ATTR.SESSION_ID] = crashed.id;
            common[ATTR.SESSION_START_TIME] = new Date(crashed.s).toISOString();
          }
          attrs['crash.session_source'] = crashed
            ? SESSION_AT_CRASH
            : SESSION_AT_DELIVERY;
        }
        const replayed = replayContexts.get(report);
        if (replayed) {
          applyReplayContext(replayed, attrs, common);
        } else if (reportId && typeof native.setPendingCrashContext === 'function') {
          // Saved before the span goes out, so a launch that sends it again
          // sends the same context.
          const before = tombstoneBefore.get(report);
          const moved =
            !before && typeof report[ATTR.CRASH_TOMBSTONE] === 'string'
              ? (report[ATTR.CRASH_TOMBSTONE] as string)
              : null;
          try {
            await native.setPendingCrashContext(
              reportId,
              JSON.stringify(captureReplayContext(attrs, common, moved)),
            );
          } catch {}
        }
        if (crashType === METRIC_KIT_HANG) {
          const durationMs = Number(report['crash.hang_duration_ms'] ?? 0);
          // Hangs in one payload share its start; without a window the
          // delivery time is all there is, and the span says so.
          const startTime = payload ? payload.begin : Date.now() - durationMs;
          scout.emitSpan(
            SPAN.ANR,
            {
              ...attrs,
              [ATTR.ANR_DURATION_MS]: durationMs,
              'anr.source': 'metric_kit',
              'anr.timestamp_source': payload ? PAYLOAD_BEGIN : 'delivery',
              ...common,
            },
            { startTime, endTime: startTime + durationMs },
          );
          if (reportId) sent.push(reportId);
          continue;
        }
        let startTime: number | undefined;
        if (crashType === METRIC_KIT_CRASH) {
          if (payload) {
            startTime = payload.begin;
            attrs[ATTR.CRASH_TIMESTAMP] = new Date(payload.begin).toISOString();
            // Not the exact crash time, only the start of the window it fell in.
            attrs['crash.timestamp_source'] = PAYLOAD_BEGIN;
          }
          if (!attrs[ATTR.CRASH_REASON])
            attrs[ATTR.CRASH_REASON] = metricKitReason(report);
        }
        // Counted under the release that crashed, not the one reading it.
        const release = releaseOfCrash(report) ?? undefined;
        if (report[EXIT_SPAN_KEY] === SPAN.APP_EXIT) {
          scout.emitSpan(
            SPAN.APP_EXIT,
            { ...toAppExitAttributes(attrs), ...common },
            { release },
          );
        } else {
          scout.emitSpan(
            SPAN.NATIVE_CRASH,
            { ...attrs, ...common },
            startTime === undefined
              ? { release }
              : { startTime, endTime: startTime, release },
          );
        }
        if (reportId) sent.push(reportId);
      } catch {
        // It would fail the same way on every launch: deleted, as before.
        if (reportId) dropped.push(reportId);
      }
    }
    // The export starts now, not after the bookkeeping below: the sooner it
    // is out, the smaller the window in which a dying launch sends it again.
    const exported: Promise<boolean> | null =
      sent.length > 0 && options.flushTraces
        ? Promise.resolve()
            .then(options.flushTraces)
            .then(
              () => true,
              // Left for the next launch, unless the offline buffer has the spans.
              () => !!options.ackOnExportFailure,
            )
        : null;
    // Save before deleting: if anything above throws, the reports stay pending
    // and the next drain records them again.
    await Promise.all([
      saveRecentInProcessCrashes(scout.platformAdapter, recentInProcess),
      saveAndroidState(scout.platformAdapter, recentAndroid, seenExitRecords),
    ]);
    const ack = native.ackPendingCrashes?.bind(native);
    if (!ack) {
      // An older native module: it can only delete everything it handed out.
      await native.clearPendingCrashes();
      return;
    }
    if (dropped.length) await ack(dropped);
    if (sent.length === 0) return;
    if (exported === null || (await exported)) await ack(sent);
  } catch {}
}
/** The screen of the last navigation breadcrumb in a trail. */
export function lastScreenOf(
  crumbs: Array<{ type?: string; message?: string }> | undefined,
): string | null {
  if (!Array.isArray(crumbs)) return null;
  for (let i = crumbs.length - 1; i >= 0; i--) {
    const c = crumbs[i];
    if (c?.type === 'navigation' && typeof c.message === 'string') {
      const m = c.message.match(/screen:\s*(.+)/);
      if (m && m[1]) return m[1];
    }
  }
  return null;
}

/**
 * Describes the *drain*, not the crash: which app state the report was
 * recovered in, and how long the recovering process had been up. Makes it
 * possible to tell a report drained seconds after relaunch from one that sat
 * on disk across several launches.
 */
async function collectDrainProvenance(): Promise<Record<string, string | number>> {
  const out: Record<string, string | number> = {};
  try {
    const RN = withSuppression(() => require('react-native'));
    const state = RN?.AppState?.currentState;
    if (typeof state === 'string' && state) out[ATTR.CRASH_DRAIN_APP_STATE] = state;
  } catch {}
  try {
    const ExpoModules = withSuppression(() => require('expo-modules-core'));
    const mod: { getProcessStartTimeMillis?: () => Promise<number> } | null =
      ExpoModules?.requireOptionalNativeModule?.('ScoutCrash') ?? null;
    if (typeof mod?.getProcessStartTimeMillis === 'function') {
      const startMs = await mod.getProcessStartTimeMillis();
      if (typeof startMs === 'number' && Number.isFinite(startMs) && startMs > 0) {
        out[ATTR.CRASH_DRAIN_PROCESS_START_TIME] = new Date(startMs).toISOString();
        out[ATTR.CRASH_DRAIN_UPTIME_SECS] = (Date.now() - startMs) / 1000;
      }
    }
  } catch {}
  return out;
}

export interface ScoutCrashApi {
  /**
   * The saved reports this process hasn't handed out yet, each with a
   * `crash.report_id` that stays the same until it is deleted.
   */
  getPendingCrashes(): Promise<Array<Record<string, unknown>>>;
  /** Deletes every report the last read handed out (older native modules). */
  clearPendingCrashes(): Promise<void>;
  /** Deletes these reports: their spans are out, or they were dropped. */
  ackPendingCrashes?(reportIds: string[]): Promise<void>;
  /** Saves [REPLAY_CONTEXT_KEY] with a report. */
  setPendingCrashContext?(reportId: string, json: string): Promise<void>;
  isInstalled(): Promise<boolean>;
}
