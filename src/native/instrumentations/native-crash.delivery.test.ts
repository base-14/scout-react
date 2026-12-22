import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Scout } from '../../core/scout';
import { ATTR } from '../../core/attributes';
import { SPAN } from '../../core/spans';
import { makeRecorder, memoryPlatform, type Recorder } from '../../test/recorder';
import { REPLAY_CONTEXT_KEY, installNativeCrashReader } from './native-crash';

type Platform = ReturnType<typeof memoryPlatform>;
type Report = Record<string, unknown>;

const iso = (ms: number) => new Date(ms).toISOString();

/** A platform whose persisted breadcrumbs are the previous session's trail. */
function platformWithTrail(screen: string): Platform {
  const p = memoryPlatform();
  void p.setItem(
    'scout.breadcrumbs',
    JSON.stringify([{ type: 'navigation', message: `screen: ${screen}`, time: iso(0) }]),
  );
  return p;
}

async function makeScout(platform: Platform = memoryPlatform()) {
  const s = new Scout(
    {
      serviceName: 'test-svc',
      endpoint: 'http://localhost:4318',
      secure: false,
      sessionSampleRate: 100,
    } as never,
    platform,
  );
  await s.bootstrap();
  return s;
}

/** The native pending store: reports stay until acknowledged by id. */
function fakeStore(reports: Report[]) {
  const pending = new Map<string, Report>(
    reports.map((r) => [String(r['crash.report_id']), { ...r }]),
  );
  return {
    pending,
    getPendingCrashes: vi.fn(async () => [...pending.values()].map((r) => ({ ...r }))),
    clearPendingCrashes: vi.fn(async () => pending.clear()),
    ackPendingCrashes: vi.fn(async (ids: string[]) => {
      for (const id of ids) pending.delete(id);
    }),
    setPendingCrashContext: vi.fn(async (id: string, json: string) => {
      const r = pending.get(id);
      if (r) r[REPLAY_CONTEXT_KEY] = json;
    }),
    isInstalled: async () => true,
  };
}

const t0 = Date.now() - 60 * 60 * 1000;

/** What the JVM handler writes: no breadcrumbs, and here no session or user. */
function jvm(id: string, pid = 4242): Report {
  return {
    'crash.report_id': id,
    'crash.type': 'uncaught_exception',
    'crash.reason': 'boom',
    'crash.stack_trace': 'java.lang.IllegalStateException: boom',
    'crash.thread': 'main',
    'crash.pid': pid,
    'crash.timestamp': String(t0),
  };
}

function exitRecord(id: string, pid: number, deathMs: number, tombstone: string): Report {
  return {
    'crash.report_id': id,
    'crash.type': 'jvm_crash',
    'crash.source': 'exit_info',
    'crash.os_reason_name': 'crash',
    'crash.death_timestamp_ms': deathMs,
    'crash.pid': pid,
    'crash.reason': 'crash',
    'crash.timestamp': iso(deathMs),
    'crash.tombstone': tombstone,
  };
}

function deferred() {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe('native crash reports are kept until their spans are exported', () => {
  let rec: Recorder;
  beforeEach(() => {
    rec = makeRecorder();
  });
  const crashSpans = () => rec.spans().filter((x) => x.name === SPAN.NATIVE_CRASH);

  it('deletes a report only once the export carrying it succeeded', async () => {
    const s = await makeScout();
    const store = fakeStore([jvm('r1')]);
    const flush = deferred();
    const done = installNativeCrashReader(s, store, { flushTraces: () => flush.promise });
    await settle();
    expect(crashSpans()).toHaveLength(1);
    expect(store.ackPendingCrashes).not.toHaveBeenCalled();
    expect(store.pending.has('r1')).toBe(true);
    flush.resolve();
    await done;
    expect(store.ackPendingCrashes).toHaveBeenCalledWith(['r1']);
    expect(store.pending.size).toBe(0);
    expect(store.clearPendingCrashes).not.toHaveBeenCalled();
  });

  it('keeps the report for the next launch when the export fails', async () => {
    const s = await makeScout();
    const store = fakeStore([jvm('r1')]);
    await installNativeCrashReader(s, store, {
      flushTraces: () => Promise.reject(new Error('offline')),
    });
    expect(crashSpans()).toHaveLength(1);
    expect(store.pending.has('r1')).toBe(true);
  });

  it('deletes it after a failed export when the offline buffer kept the spans', async () => {
    const s = await makeScout();
    const store = fakeStore([jvm('r1')]);
    await installNativeCrashReader(s, store, {
      flushTraces: () => Promise.reject(new Error('offline')),
      ackOnExportFailure: true,
    });
    expect(store.pending.size).toBe(0);
  });

  it('deletes a report it drops at once, without waiting for an export', async () => {
    const s = await makeScout();
    // The OS record of the JVM crash above: a duplicate, never sent.
    const store = fakeStore([jvm('r1', 31659), exitRecord('e1', 31659, t0 + 1000, 'TS')]);
    const flush = deferred();
    const done = installNativeCrashReader(s, store, { flushTraces: () => flush.promise });
    await settle();
    expect(store.ackPendingCrashes).toHaveBeenCalledWith(['e1']);
    expect(store.pending.has('r1')).toBe(true);
    flush.resolve();
    await done;
    expect(store.pending.size).toBe(0);
  });

  it("sends the crashed session's screen, not the one this launch is on", async () => {
    const s = await makeScout(platformWithTrail('Checkout'));
    s.setCurrentScreen('Home');
    await installNativeCrashReader(s, fakeStore([jvm('r1')]), {
      flushTraces: async () => {},
    });
    const attrs = crashSpans()[0]!.attributes;
    expect(attrs['crash.last_screen']).toBe('Checkout');
    expect(attrs[ATTR.SCREEN_NAME]).toBe('Checkout');
  });

  it('sends no screen when the crashed session named none', async () => {
    const s = await makeScout();
    s.setCurrentScreen('Home');
    await installNativeCrashReader(s, fakeStore([jvm('r1')]), {
      flushTraces: async () => {},
    });
    expect(crashSpans()[0]!.attributes[ATTR.SCREEN_NAME]).toBeUndefined();
  });

  it('a report sent again keeps its id and the context of its first send', async () => {
    // Launch 2 sends the crash and dies before the export is confirmed.
    const first = await makeScout(platformWithTrail('Checkout'));
    first.setUser('first-user');
    const store = fakeStore([jvm('r1', 31659), exitRecord('e1', 31659, t0 + 1000, 'TS')]);
    void installNativeCrashReader(first, store, {
      flushTraces: () => new Promise(() => {}),
    });
    await settle();
    const sentFirst = crashSpans()[0]!.attributes;
    expect(store.pending.has('r1')).toBe(true);
    expect(store.setPendingCrashContext).toHaveBeenCalledWith('r1', expect.any(String));

    // Launch 3: another trail, session and user; the exit record is gone.
    rec = makeRecorder();
    const third = await makeScout(platformWithTrail('Settings'));
    third.setUser('third-user');
    await installNativeCrashReader(third, store, { flushTraces: async () => {} });
    const again = crashSpans()[0]!.attributes;
    for (const k of [
      'crash.report_id',
      ATTR.BREADCRUMBS,
      'crash.last_screen',
      ATTR.SCREEN_NAME,
      ATTR.SESSION_ID,
      ATTR.SESSION_START_TIME,
      ATTR.USER_ID,
      ATTR.CRASH_USER_SOURCE,
      'crash.tombstone',
    ]) {
      expect(again[k], k).toEqual(sentFirst[k]);
    }
    expect(again['crash.report_id']).toBe('r1');
    expect(again[ATTR.SESSION_ID]).not.toBe(third.sessionId);
    expect(again['crash.tombstone']).toBe('TS');
    expect(store.pending.size).toBe(0);
  });

  it('a record sent once is sent again even though an earlier launch saw it', async () => {
    // An exit record of a crash no in-process report covers.
    const platform = memoryPlatform();
    const first = await makeScout(platform);
    const store = fakeStore([exitRecord('e1', 777, t0, 'TS')]);
    void installNativeCrashReader(first, store, {
      flushTraces: () => new Promise(() => {}),
    });
    await settle();
    expect(crashSpans()).toHaveLength(1);
    rec = makeRecorder();
    const again = await makeScout(platform);
    await installNativeCrashReader(again, store, { flushTraces: async () => {} });
    expect(crashSpans()).toHaveLength(1);
    expect(crashSpans()[0]!.attributes['crash.report_id']).toBe('e1');
  });

  it('falls back to clearing everything with an older native module', async () => {
    const s = await makeScout();
    const store = fakeStore([jvm('r1')]);
    const older = {
      getPendingCrashes: store.getPendingCrashes,
      clearPendingCrashes: store.clearPendingCrashes,
      isInstalled: store.isInstalled,
    };
    await installNativeCrashReader(s, older, { flushTraces: async () => {} });
    expect(crashSpans()).toHaveLength(1);
    expect(store.clearPendingCrashes).toHaveBeenCalled();
  });
});
