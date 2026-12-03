import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Scout } from '../../core/scout';
import { ATTR } from '../../core/attributes';
import { SPAN } from '../../core/spans';
import { makeRecorder, memoryPlatform, type Recorder } from '../../test/recorder';
import { installNativeCrashReader } from './native-crash';
import { installNativeCrashDetector } from './crash';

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

// The session marker is rewritten by every launch, so the one read at startup
// describes the launch that died: its OTA ID is known, and reported.
describe('an unclean exit from an earlier launch', () => {
  const MARKER = 'scout.session-marker';
  const DEAD_UPDATE = '0193b1f0-1d2e-7a4b-8c5d-6e7f80910a11';
  const deadMarker = (extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      sessionId: 'dead-session',
      startedAt: new Date(Date.now() - 60_000).toISOString(),
      lastScreen: 'home',
      active: true,
      sampled: true,
      ...extra,
    });
  async function exitSpanAfter(marker: string) {
    const rec = makeRecorder();
    const platform = memoryPlatform();
    await platform.setItem(MARKER, marker);
    const s = await makeScout(platform);
    const dispose = await installNativeCrashDetector(s);
    dispose();
    return { exit: rec.spans().find((x) => x.name === SPAN.APP_UNCLEAN_EXIT), platform };
  }

  it("carries the dead launch's OTA ID, not the running one", async () => {
    const { exit } = await exitSpanAfter(deadMarker({ otaId: DEAD_UPDATE }));
    expect(exit?.attributes[ATTR.SESSION_ID]).toBe('dead-session');
    expect(exit?.attributes[ATTR.SCOUT_OTA_ID]).toBe(DEAD_UPDATE);
  });

  it('carries none when the dead launch ran no OTA update (or predates the field)', async () => {
    const { exit } = await exitSpanAfter(deadMarker());
    expect(exit).toBeDefined();
    expect(exit?.attributes[ATTR.SCOUT_OTA_ID]).toBeUndefined();
  });

  it("records this launch's OTA ID in the marker for the next launch", async () => {
    const { platform } = await exitSpanAfter(deadMarker());
    const marker = JSON.parse((await platform.getItem(MARKER)) ?? '{}');
    expect(marker.otaId).toBe(RUNNING_UPDATE);
  });

  // An async OTA library calls setOtaId after the detector wrote its first
  // marker: a launch that dies before the next heartbeat must still say which
  // update it ran.
  it('rewrites the marker as soon as the OTA ID changes', async () => {
    makeRecorder();
    const platform = memoryPlatform();
    const s = await makeScout(platform);
    const dispose = await installNativeCrashDetector(s);
    s.setOtaId('set-later');
    await new Promise((r) => setTimeout(r, 0));
    expect(JSON.parse((await platform.getItem(MARKER)) ?? '{}').otaId).toBe('set-later');
    dispose();
    s.setOtaId('after-dispose');
    await new Promise((r) => setTimeout(r, 0));
    expect(JSON.parse((await platform.getItem(MARKER)) ?? '{}').otaId).toBe('set-later');
  });

  // Writes must land in the order they were made, whatever the storage does:
  // an armed write finishing after dispose's disarming one would report an
  // unclean exit that never happened.
  it("a late OTA ID save can't re-arm the marker after dispose", async () => {
    makeRecorder();
    const base = memoryPlatform();
    let calls = 0;
    const platform = {
      ...base,
      // Each write takes less time than the one before it, so unordered writes
      // would finish in reverse.
      async setItem(k: string, v: string) {
        if (k === MARKER) {
          const delay = Math.max(0, 30 - 10 * calls++);
          await new Promise((r) => setTimeout(r, delay));
        }
        await base.setItem(k, v);
      },
    };
    const s = await makeScout(platform as never);
    const dispose = await installNativeCrashDetector(s);
    s.setOtaId('set-just-before-dispose');
    dispose();
    s.setOtaId('after-dispose');
    await new Promise((r) => setTimeout(r, 100));
    const marker = JSON.parse((await base.getItem(MARKER)) ?? '{}');
    expect(marker.active).toBe(false);
    expect(marker.otaId).toBe('set-just-before-dispose');
  });
});
