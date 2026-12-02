import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Scout } from '../../core/scout';
import { ATTR } from '../../core/attributes';
import { SPAN } from '../../core/spans';
import { makeRecorder, memoryPlatform, type Recorder } from '../../test/recorder';
import { installNativeCrashReader } from './native-crash';

const RUNNING_UPDATE = '0193a5c2-7e41-7b3c-9d10-4f2a8e6b1c55';

async function makeScout(platform = memoryPlatform()) {
  const s = new Scout(
    {
      serviceName: 'test-svc',
      endpoint: 'http://localhost:4318',
      secure: false,
      sessionSampleRate: 100,
      otaId: RUNNING_UPDATE,
    } as never,
    platform,
  );
  await s.bootstrap();
  return s;
}

function fakeCrashModule(reports: Record<string, unknown>[]) {
  const pending = [...reports];
  return {
    getPendingCrashes: vi.fn(async () => [...pending]),
    clearPendingCrashes: vi.fn(async () => {
      pending.length = 0;
    }),
    isInstalled: async () => true,
  };
}

// Reports read at launch were written by an earlier launch, which may have run
// another OTA update (updates apply on restart), so the running one's ID would
// be a lie. Unknown is left out rather than guessed.
describe('reports from an earlier launch do not carry the running OTA ID', () => {
  let rec: Recorder;
  beforeEach(() => {
    rec = makeRecorder();
  });

  it('native crash', async () => {
    const s = await makeScout();
    await installNativeCrashReader(
      s,
      fakeCrashModule([
        {
          'crash.type': 'jvm_crash',
          'crash.reason': 'boom',
          'crash.timestamp': new Date().toISOString(),
          'crash.stack_trace': 'java.lang.IllegalStateException: boom',
        },
      ]),
    );
    const crash = rec.spans().find((x) => x.name === SPAN.NATIVE_CRASH);
    expect(crash).toBeDefined();
    expect(crash?.attributes[ATTR.SCOUT_OTA_ID]).toBeUndefined();
    // The running launch keeps it.
    expect(s.commonAttributes()[ATTR.SCOUT_OTA_ID]).toBe(RUNNING_UPDATE);
  });

  it('OS-recorded exit (app_exit)', async () => {
    const s = await makeScout();
    await installNativeCrashReader(
      s,
      fakeCrashModule([
        {
          'scout.span': SPAN.APP_EXIT,
          'crash.type': 'low_memory',
          'crash.reason': 'low memory',
          'crash.timestamp': new Date().toISOString(),
        },
      ]),
    );
    const exit = rec.spans().find((x) => x.name === SPAN.APP_EXIT);
    expect(exit).toBeDefined();
    expect(exit?.attributes[ATTR.SCOUT_OTA_ID]).toBeUndefined();
  });
});

describe('an unclean exit from an earlier launch', () => {
  it('does not carry the running OTA ID', async () => {
    const rec = makeRecorder();
    const platform = memoryPlatform();
    await platform.setItem(
      'scout.session-marker',
      JSON.stringify({
        sessionId: 'dead-session',
        startedAt: new Date(Date.now() - 60_000).toISOString(),
        lastScreen: 'home',
        active: true,
        sampled: true,
      }),
    );
    const s = await makeScout(platform);
    const { installNativeCrashDetector } = await import('./crash');
    const dispose = await installNativeCrashDetector(s);
    dispose();
    const exit = rec.spans().find((x) => x.name === SPAN.APP_UNCLEAN_EXIT);
    expect(exit).toBeDefined();
    expect(exit?.attributes[ATTR.SESSION_ID]).toBe('dead-session');
    expect(exit?.attributes[ATTR.SCOUT_OTA_ID]).toBeUndefined();
  });
});
