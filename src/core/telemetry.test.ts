import { describe, expect, it, vi } from 'vitest';
import type { Scout } from './scout';
import { emitScoutConfigLog } from './telemetry';

function configLog(platform: string, config: Record<string, unknown>) {
  const logInfo = vi.fn();
  emitScoutConfigLog({
    config,
    platformAdapter: { name: platform },
    logInfo,
  } as unknown as Scout);
  return logInfo.mock.calls[0]![1] as Record<string, unknown>;
}

describe('scout.config diagnostic log', () => {
  it('reports long-task tracking from enableLongTaskDetection on web', () => {
    const attrs = configLog('web', {
      enableLongTaskDetection: true,
      enableFrameMetrics: false,
    });
    expect(attrs['scout.config.track_long_task']).toBe(true);
    expect(attrs['scout.config.track_native_long_tasks']).toBe(true);
    expect(attrs['scout.config.track_cross_platform_long_tasks']).toBe(true);
  });

  // React Native ignores enableLongTaskDetection: long tasks come from frame metrics.
  it('reports what is in effect on React Native', () => {
    const off = configLog('react-native', {
      enableLongTaskDetection: true,
      enableFrameMetrics: false,
    });
    expect(off['scout.config.track_long_task']).toBe(false);
    expect(off['scout.config.track_native_long_tasks']).toBe(false);
    expect(off['scout.config.track_cross_platform_long_tasks']).toBe(false);
    // The flag itself is still reported as given.
    expect(off['scout.config.enable_long_task_detection']).toBe(true);
    const on = configLog('react-native', {
      enableLongTaskDetection: false,
      enableFrameMetrics: true,
    });
    expect(on['scout.config.track_native_long_tasks']).toBe(true);
  });
});
