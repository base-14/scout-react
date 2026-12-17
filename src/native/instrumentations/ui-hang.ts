import { ATTR } from '../../core/attributes';
import { SPAN, BREADCRUMB_TYPE } from '../../core/spans';
import type { Scout } from '../../core/scout';
import { withSuppression } from '../soft-load';
import { getCurrentScreen } from './navigation';
let RN: any = null;
try {
  RN = withSuppression(() => require('react-native'));
} catch {}

export interface ScoutCrashHangApi {
  startHangDetection(thresholdMs: number): Promise<void>;
  stopHangDetection(): Promise<void>;
  addListener?(event: string, cb: (payload: HangPayload) => void): { remove: () => void };
}

interface HangPayload {
  durationMs?: number;
  thresholdMs?: number;
  mainThreadStack?: string;
  detectionMs?: number;
  durationSource?: string;
  hangStartEpochMs?: number;
  hangEndEpochMs?: number;
}

/** `module` and `platform` stand in for the native module and `Platform.OS` in tests. */
export async function installUiHangDetector(
  scout: Scout,
  thresholdMs: number,
  options: { module?: ScoutCrashHangApi | null; platform?: string } = {},
): Promise<() => void> {
  const os = options.platform ?? RN?.Platform?.OS;
  if (os !== 'ios' || thresholdMs <= 0) return () => {};
  let ScoutCrash: ScoutCrashHangApi | null = options.module ?? null;
  if (options.module === undefined) {
    try {
      const ExpoModules = withSuppression(() => require('expo-modules-core'));
      ScoutCrash = ExpoModules?.requireOptionalNativeModule?.('ScoutCrash') ?? null;
    } catch {}
  }
  if (!ScoutCrash || typeof ScoutCrash.startHangDetection !== 'function') {
    return () => {};
  }
  const sub = ScoutCrash.addListener?.('ScoutUIHang', (payload: HangPayload) => {
    const durationMs = Number(payload?.durationMs ?? 0);
    if (durationMs <= 0) return;
    const durationSec = durationMs / 1000;
    const thresholdSec = Number(payload?.thresholdMs ?? thresholdMs) / 1000;
    try {
      const screen = getCurrentScreen();
      const stack =
        typeof payload?.mainThreadStack === 'string' && payload.mainThreadStack.length > 0
          ? payload.mainThreadStack
          : null;
      const detectionMs = Number(payload?.detectionMs);
      const durationSource =
        typeof payload?.durationSource === 'string' ? payload.durationSource : '';
      // The native side reports once the hang ends, with when it started and
      // ended; an older one reported at detection, and the hang is taken to
      // have just ended.
      const endTime = positive(payload?.hangEndEpochMs) ?? Date.now();
      const startTime = positive(payload?.hangStartEpochMs) ?? endTime - durationMs;
      scout.emitSpan(
        SPAN.UI_HANG,
        {
          [ATTR.UI_HANG_DURATION]: durationSec,
          [ATTR.UI_HANG_THRESHOLD]: thresholdSec,
          ...(Number.isFinite(detectionMs) && detectionMs > 0
            ? { [ATTR.UI_HANG_DETECTION_DURATION]: detectionMs / 1000 }
            : {}),
          ...(durationSource ? { [ATTR.UI_HANG_DURATION_SOURCE]: durationSource } : {}),
          ...(screen ? { [ATTR.SCREEN_NAME]: screen } : {}),
          ...(stack ? { [ATTR.UI_HANG_MAIN_THREAD_STACK]: stack } : {}),
          [ATTR.BREADCRUMBS]: scout.breadcrumbsManager.serialize(),
          ...scout.commonAttributes(),
        },
        { startTime, endTime },
      );
      scout.breadcrumbsManager.add(BREADCRUMB_TYPE.ANR, `UI hang: ${durationMs}ms`);
    } catch {}
  });
  try {
    await ScoutCrash.startHangDetection(thresholdMs);
  } catch {}
  return () => {
    try {
      sub?.remove();
    } catch {}
    try {
      void ScoutCrash?.stopHangDetection();
    } catch {}
  };
}

function positive(v: unknown): number | undefined {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}
