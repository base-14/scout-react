import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Scout } from '../../core/scout';
import { ATTR } from '../../core/attributes';
import { SPAN } from '../../core/spans';
import { makeRecorder, memoryPlatform, type Recorder } from '../../test/recorder';
import { clearSavedAnrReports, installNativeAnrDetector, type AnrPayload } from './anr';
import { installUiHangDetector } from './ui-hang';

type Report = Record<string, unknown>;

async function makeScout() {
  const s = new Scout(
    {
      serviceName: 'test-svc',
      endpoint: 'http://localhost:4318',
      secure: false,
      sessionSampleRate: 100,
    } as never,
    memoryPlatform(),
  );
  await s.bootstrap();
  return s;
}

function fakeModule(pending: Report[] = []) {
  let listener: ((p: AnrPayload) => void) | null = null;
  const stored = [...pending];
  const mod = {
    startAnrDetection: vi.fn(async () => {}),
    stopAnrDetection: vi.fn(async () => {}),
    notifyJsAlive: vi.fn(async () => {}),
    getPendingAnrReports: vi.fn(async () => stored.map((r) => ({ ...r }))),
    ackAnrReport: vi.fn(async (_id: string) => {}),
    setAnrReportSent: vi.fn(async (_id: string, _sent: boolean) => {}),
    setAnrReportFields: vi.fn(async (id: string, json: string) => {
      const r = stored.find((x) => x['anr.report_id'] === id);
      if (r) Object.assign(r, JSON.parse(json));
    }),
    addListener: vi.fn((_event: string, cb: (p: AnrPayload) => void) => {
      listener = cb;
      return { remove: () => (listener = null) };
    }),
    fire(p: AnrPayload) {
      listener?.(p);
    },
  };
  return mod;
}

const flushed = () => new Promise((r) => setTimeout(r, 0));

function one<T>(items: T[]): T {
  expect(items).toHaveLength(1);
  return items[0]!;
}

describe('Android ANR spans', () => {
  let rec: Recorder;
  let dispose: (() => void) | null = null;
  beforeEach(() => {
    rec = makeRecorder();
  });
  afterEach(() => {
    dispose?.();
    dispose = null;
  });
  const anrSpans = () => rec.spans().filter((x) => x.name === SPAN.ANR);

  it('names the hang like the other SDKs so it has a title and a source', async () => {
    const s = await makeScout();
    const mod = fakeModule();
    dispose = await installNativeAnrDetector(s, 5000, {
      module: mod,
      platform: 'android',
    });
    mod.fire({ durationMs: 8000, source: 'main', mainThreadStack: 'at sleep' });
    mod.fire({ durationMs: 7000, source: 'js' });
    const [main, js] = anrSpans().map((x) => x.attributes);
    expect(main![ATTR.CRASH_TYPE]).toBe('anr');
    expect(main![ATTR.ERROR_MESSAGE]).toBe('Application Not Responding');
    expect(main![ATTR.ANR_SOURCE]).toBe('watchdog');
    expect(main!['anr.source_thread']).toBe('main');
    expect(js![ATTR.ERROR_MESSAGE]).toBe('Application Not Responding (JS thread)');
    expect(js!['anr.source_thread']).toBe('js');
  });

  it('says which thread the stack was read from', async () => {
    const s = await makeScout();
    const mod = fakeModule();
    dispose = await installNativeAnrDetector(s, 5000, {
      module: mod,
      platform: 'android',
    });
    // A JS hang whose JS thread could not be found: main was read instead.
    mod.fire({ durationMs: 7000, source: 'js', stackThread: 'main', threadsJson: '[]' });
    mod.fire({ durationMs: 7000, source: 'js', stackThread: 'js', threadsJson: '[]' });
    mod.fire({ durationMs: 7000, source: 'js', stackThread: 'other' });
    const [fallback, js, other] = anrSpans().map((x) => x.attributes);
    expect(fallback![ATTR.ANR_STACK_THREAD]).toBe('main');
    expect(js![ATTR.ANR_STACK_THREAD]).toBe('js');
    expect(other![ATTR.ANR_STACK_THREAD]).toBeUndefined();
  });

  it('spans the hang from its start to its end and keeps the detection time', async () => {
    const s = await makeScout();
    const mod = fakeModule();
    dispose = await installNativeAnrDetector(s, 5000, {
      module: mod,
      platform: 'android',
    });
    const start = Date.now() - 20_000;
    mod.fire({
      durationMs: 9000,
      detectionMs: 5040,
      durationSource: 'hang_end',
      hangStartEpochMs: start,
      hangEndEpochMs: start + 9000,
      reportId: 'r-1',
      source: 'main',
    });
    const span = anrSpans()[0]!;
    expect(span.attributes[ATTR.ANR_DURATION_MS]).toBe(9000);
    expect(span.attributes[ATTR.ANR_DETECTION_MS]).toBe(5040);
    expect(span.attributes[ATTR.ANR_DURATION_SOURCE]).toBe('hang_end');
    expect(span.attributes[ATTR.ANR_REPORT_ID]).toBe('r-1');
    const startMs = span.startTime[0] * 1000 + span.startTime[1] / 1e6;
    const endMs = span.endTime[0] * 1000 + span.endTime[1] / 1e6;
    expect(Math.round(startMs)).toBe(start);
    expect(Math.round(endMs - startMs)).toBe(9000);
  });

  it('still takes an older native payload, ending the hang now', async () => {
    const s = await makeScout();
    const mod = fakeModule();
    dispose = await installNativeAnrDetector(s, 5000, {
      module: mod,
      platform: 'android',
    });
    mod.fire({ durationMs: 5100, source: 'main' });
    const span = anrSpans()[0]!;
    expect(span.attributes[ATTR.ANR_DURATION_MS]).toBe(5100);
    expect(span.attributes[ATTR.ANR_DETECTION_MS]).toBeUndefined();
    expect(mod.ackAnrReport).not.toHaveBeenCalled();
  });

  it('acknowledges a saved report only once its span is exported', async () => {
    const s = await makeScout();
    const mod = fakeModule();
    let ok!: () => void;
    const flush = vi.fn(() => new Promise<void>((r) => (ok = r)));
    dispose = await installNativeAnrDetector(s, 5000, {
      module: mod,
      platform: 'android',
      flushTraces: flush,
    });
    mod.fire({ durationMs: 6000, source: 'main', reportId: 'r-1' });
    await flushed();
    expect(flush).toHaveBeenCalled();
    expect(mod.ackAnrReport).not.toHaveBeenCalled();
    // Marked sent before the export is confirmed: a kill now won't resend it.
    expect(mod.setAnrReportSent).toHaveBeenCalledWith('r-1', true);
    ok();
    await flushed();
    expect(mod.ackAnrReport).toHaveBeenCalledWith('r-1');
  });

  it('keeps the report for the next launch when the export fails', async () => {
    const s = await makeScout();
    const mod = fakeModule();
    dispose = await installNativeAnrDetector(s, 5000, {
      module: mod,
      platform: 'android',
      flushTraces: () => Promise.reject(new Error('offline')),
    });
    mod.fire({ durationMs: 6000, source: 'main', reportId: 'r-1' });
    await flushed();
    expect(mod.ackAnrReport).not.toHaveBeenCalled();
    expect(mod.setAnrReportSent).toHaveBeenLastCalledWith('r-1', false);
  });

  it('acknowledges after a failed export when the offline buffer kept it', async () => {
    const s = await makeScout();
    const mod = fakeModule();
    dispose = await installNativeAnrDetector(s, 5000, {
      module: mod,
      platform: 'android',
      flushTraces: () => Promise.reject(new Error('offline')),
      ackOnExportFailure: true,
    });
    mod.fire({ durationMs: 6000, source: 'main', reportId: 'r-1' });
    await flushed();
    expect(mod.ackAnrReport).toHaveBeenCalledWith('r-1');
  });

  it('sends anr.recovered and the JS-also-stuck flag', async () => {
    const s = await makeScout();
    const mod = fakeModule();
    dispose = await installNativeAnrDetector(s, 5000, {
      module: mod,
      platform: 'android',
    });
    mod.fire({
      durationMs: 6000,
      source: 'main',
      recovered: 'true',
      jsAlsoUnresponsive: true,
    });
    mod.fire({ durationMs: 15_000, source: 'main', recovered: 'false' });
    const [a, b] = anrSpans().map((x) => x.attributes);
    expect(a![ATTR.ANR_RECOVERED]).toBe('true');
    expect(a![ATTR.ANR_JS_ALSO_UNRESPONSIVE]).toBe('true');
    expect(b![ATTR.ANR_RECOVERED]).toBe('false');
    expect(b![ATTR.ANR_JS_ALSO_UNRESPONSIVE]).toBeUndefined();
  });

  it('keeps the saved report when the SDK was disabled before the hang ended', async () => {
    const s = await makeScout();
    const mod = fakeModule();
    dispose = await installNativeAnrDetector(s, 5000, {
      module: mod,
      platform: 'android',
    });
    await s.setEnabled(false);
    mod.fire({ durationMs: 6000, source: 'main', reportId: 'r-1' });
    await flushed();
    expect(anrSpans()).toHaveLength(0);
    expect(mod.ackAnrReport).not.toHaveBeenCalled();
  });

  it('clears saved reports when ANR detection is off', async () => {
    const mod = { ...fakeModule(), clearAnrReports: vi.fn(async () => {}) };
    await clearSavedAnrReports(mod);
    expect(mod.clearAnrReports).toHaveBeenCalled();
  });

  it('does nothing off Android', async () => {
    const s = await makeScout();
    const mod = fakeModule([{ 'anr.report_id': 'x' }]);
    dispose = await installNativeAnrDetector(s, 5000, { module: mod, platform: 'ios' });
    expect(mod.startAnrDetection).not.toHaveBeenCalled();
    expect(mod.getPendingAnrReports).not.toHaveBeenCalled();
  });
});

describe('ANR reports replayed on the next launch', () => {
  let rec: Recorder;
  let dispose: (() => void) | null = null;
  beforeEach(() => {
    rec = makeRecorder();
  });
  afterEach(() => {
    dispose?.();
    dispose = null;
  });
  const anrSpans = () => rec.spans().filter((x) => x.name === SPAN.ANR);

  const saved = (extra: Report = {}): Report => ({
    'anr.report_id': 'r-old',
    'anr.source_thread': 'js',
    'anr.threshold_ms': 5000,
    'anr.detection_ms': 5100,
    'anr.duration_ms': 12_000,
    'anr.duration_source': 'process_exit',
    'anr.hang_start_ms': Date.now() - 3_600_000,
    'anr.threads_json': '[{"name":"mqt_v_js"}]',
    'crash.timestamp': String(Date.now() - 3_600_000),
    'crash.pid': 4242,
    'crash.previous_session_id': 'hung-session',
    'crash.session_started_at': '2026-12-17T07:00:00.000Z',
    'crash.user_context': JSON.stringify({ 'user.id': 'hung-user' }),
    breadcrumbs: JSON.stringify([{ type: 'navigation', message: 'screen: Pokedex' }]),
    ...extra,
  });

  it('sends it under the session, user and screen it happened in', async () => {
    const s = await makeScout();
    s.setUser('someone-else');
    const mod = fakeModule([saved()]);
    dispose = await installNativeAnrDetector(s, 5000, {
      module: mod,
      platform: 'android',
    });
    const attrs = one(anrSpans()).attributes;
    expect(attrs[ATTR.SESSION_ID]).toBe('hung-session');
    expect(attrs[ATTR.SESSION_START_TIME]).toBe('2026-12-17T07:00:00.000Z');
    expect(attrs[ATTR.USER_ID]).toBe('hung-user');
    expect(attrs[ATTR.SCREEN_NAME]).toBe('Pokedex');
    expect(attrs[ATTR.ANR_DELIVERY]).toBe('next_launch');
    expect(attrs[ATTR.ANR_DURATION_SOURCE]).toBe('process_exit');
    expect(attrs[ATTR.ANR_DURATION_MS]).toBe(12_000);
    expect(attrs[ATTR.ERROR_MESSAGE]).toBe('Application Not Responding (JS thread)');
    expect(attrs[ATTR.CRASH_TYPE]).toBe('anr');
    expect(attrs[ATTR.ANR_SOURCE]).toBe('watchdog');
    expect(attrs['anr.hang_start_ms']).toBeUndefined();
    expect(attrs['crash.pid']).toBeUndefined();
    expect(mod.ackAnrReport).toHaveBeenCalledWith('r-old');
  });

  it("keeps the hang's screen, not the one this launch is on", async () => {
    const s = await makeScout();
    s.setCurrentScreen('Settings');
    const mod = fakeModule([
      saved(),
      saved({ 'anr.report_id': 'r-no-trail', breadcrumbs: undefined }),
    ]);
    dispose = await installNativeAnrDetector(s, 5000, {
      module: mod,
      platform: 'android',
    });
    const [withTrail, withoutTrail] = anrSpans().map((x) => x.attributes);
    expect(withTrail![ATTR.SCREEN_NAME]).toBe('Pokedex');
    expect(withoutTrail![ATTR.SCREEN_NAME]).toBeUndefined();
  });

  it("says which thread its stack is from and keeps the store's own fields off the span", async () => {
    const s = await makeScout();
    const mod = fakeModule([
      saved({
        'anr.stack_thread': 'main',
        'scout.reported_ongoing': true,
        'scout.hang_start_ms': Date.now() - 3_600_000,
        'scout.sent': true,
      }),
    ]);
    dispose = await installNativeAnrDetector(s, 5000, {
      module: mod,
      platform: 'android',
    });
    const attrs = one(anrSpans()).attributes;
    expect(attrs[ATTR.ANR_STACK_THREAD]).toBe('main');
    expect(Object.keys(attrs).filter((k) => k.startsWith('scout.'))).toEqual([]);
  });

  it('is replayed before detection starts, so it cannot be mistaken for a live one', async () => {
    const s = await makeScout();
    const mod = fakeModule([saved()]);
    const order: string[] = [];
    mod.getPendingAnrReports.mockImplementation(async () => {
      order.push('replay');
      return [saved()];
    });
    mod.startAnrDetection.mockImplementation(async () => {
      order.push('start');
    });
    dispose = await installNativeAnrDetector(s, 5000, {
      module: mod,
      platform: 'android',
    });
    expect(order).toEqual(['replay', 'start']);
  });

  it('drops one saved while RUM was disabled', async () => {
    const s = await makeScout();
    vi.spyOn(s, 'crashHappenedWhileDisabled').mockReturnValue(true);
    const mod = fakeModule([saved()]);
    dispose = await installNativeAnrDetector(s, 5000, {
      module: mod,
      platform: 'android',
    });
    expect(anrSpans()).toHaveLength(0);
    expect(mod.ackAnrReport).toHaveBeenCalledWith('r-old');
  });

  it('unmarks a report it drops while the SDK is disabled', async () => {
    const s = await makeScout();
    const mod = fakeModule();
    dispose = await installNativeAnrDetector(s, 5000, {
      module: mod,
      platform: 'android',
    });
    await s.setEnabled(false);
    mod.fire({
      durationMs: 6000,
      source: 'main',
      reportId: 'r-1',
      durationSource: 'ongoing',
    });
    await flushed();
    expect(anrSpans()).toHaveLength(0);
    expect(mod.ackAnrReport).not.toHaveBeenCalled();
    expect(mod.setAnrReportSent).toHaveBeenCalledWith('r-1', false);
  });

  it('leaves saved reports alone while the SDK is disabled, and sends them once enabled', async () => {
    const s = await makeScout();
    await s.setEnabled(false);
    const mod = fakeModule([saved()]);
    let off = await installNativeAnrDetector(s, 5000, {
      module: mod,
      platform: 'android',
    });
    expect(mod.getPendingAnrReports).not.toHaveBeenCalled();
    expect(mod.ackAnrReport).not.toHaveBeenCalled();
    off();
    await s.setEnabled(true);
    off = await installNativeAnrDetector(s, 5000, { module: mod, platform: 'android' });
    expect(anrSpans()).toHaveLength(1);
    expect(mod.ackAnrReport).toHaveBeenCalledWith('r-old');
    dispose = off;
  });

  it('carries the OS thread dump and the delivering session when none was saved', async () => {
    const s = await makeScout();
    const mod = fakeModule([
      saved({
        'crash.previous_session_id': undefined,
        'crash.session_started_at': undefined,
        'crash.tombstone': '----- pid 4242 -----',
        'anr.killed_by_os': 'true',
        'anr.recovered': 'false',
      }),
    ]);
    dispose = await installNativeAnrDetector(s, 5000, {
      module: mod,
      platform: 'android',
    });
    const attrs = one(anrSpans()).attributes;
    expect(attrs[ATTR.CRASH_TOMBSTONE]).toBe('----- pid 4242 -----');
    expect(attrs['anr.killed_by_os']).toBe('true');
    expect(attrs[ATTR.ANR_RECOVERED]).toBe('false');
    expect(attrs['crash.session_source']).toBe('delivery');
    expect(attrs[ATTR.SESSION_ID]).toBe(s.sessionId);
  });

  it('a report sent again keeps the session and user its first send stood in', async () => {
    const report = saved({
      'crash.previous_session_id': undefined,
      'crash.session_started_at': undefined,
      'crash.user_context': undefined,
    });
    const first = await makeScout();
    first.setUser('first-user');
    const mod = fakeModule([report]);
    dispose = await installNativeAnrDetector(first, 5000, {
      module: mod,
      platform: 'android',
      // The launch dies before the export is confirmed.
      flushTraces: () => new Promise(() => {}),
    });
    const sentFirst = one(anrSpans()).attributes;
    expect(sentFirst[ATTR.SESSION_ID]).toBe(first.sessionId);
    expect(sentFirst['crash.session_source']).toBe('delivery');
    dispose();
    rec = makeRecorder();
    const again = await makeScout();
    again.setUser('second-user');
    dispose = await installNativeAnrDetector(again, 5000, {
      module: mod,
      platform: 'android',
    });
    const resent = one(anrSpans()).attributes;
    expect(resent[ATTR.SESSION_ID]).toBe(sentFirst[ATTR.SESSION_ID]);
    expect(resent[ATTR.SESSION_START_TIME]).toBe(sentFirst[ATTR.SESSION_START_TIME]);
    expect(resent['crash.session_source']).toBe('delivery');
    expect(resent[ATTR.USER_ID]).toBe('first-user');
    expect(resent[ATTR.SESSION_ID]).not.toBe(again.sessionId);
  });

  it('passes a possible duplicate through with the same report id', async () => {
    const s = await makeScout();
    const mod = fakeModule([saved({ 'anr.possibly_duplicate': 'true' })]);
    dispose = await installNativeAnrDetector(s, 5000, {
      module: mod,
      platform: 'android',
    });
    const attrs = one(anrSpans()).attributes;
    expect(attrs['anr.possibly_duplicate']).toBe('true');
    expect(attrs[ATTR.ANR_REPORT_ID]).toBe('r-old');
  });

  it('skips a report without an id', async () => {
    const s = await makeScout();
    const mod = fakeModule([saved({ 'anr.report_id': '' })]);
    dispose = await installNativeAnrDetector(s, 5000, {
      module: mod,
      platform: 'android',
    });
    expect(anrSpans()).toHaveLength(0);
  });

  it('works against a native module without the replay calls', async () => {
    const s = await makeScout();
    const mod = fakeModule() as Partial<ReturnType<typeof fakeModule>>;
    delete mod.getPendingAnrReports;
    delete mod.ackAnrReport;
    dispose = await installNativeAnrDetector(s, 5000, {
      module: mod as never,
      platform: 'android',
    });
    mod.fire!({ durationMs: 6000, source: 'main', reportId: 'r-1' });
    expect(anrSpans()).toHaveLength(1);
  });
});

describe('iOS UI hang spans', () => {
  let rec: Recorder;
  beforeEach(() => {
    rec = makeRecorder();
  });

  function hangModule() {
    let listener: ((p: Record<string, unknown>) => void) | null = null;
    return {
      startHangDetection: vi.fn(async () => {}),
      stopHangDetection: vi.fn(async () => {}),
      addListener: (_e: string, cb: (p: Record<string, unknown>) => void) => {
        listener = cb;
        return { remove: () => (listener = null) };
      },
      fire: (p: Record<string, unknown>) => listener?.(p),
    };
  }

  it('reports the hang length and keeps the detection time apart', async () => {
    const s = await makeScout();
    const mod = hangModule();
    const dispose = await installUiHangDetector(s, 250, { module: mod, platform: 'ios' });
    const start = Date.now() - 5000;
    mod.fire({
      durationMs: 8018,
      thresholdMs: 250,
      detectionMs: 260,
      durationSource: 'hang_end',
      hangStartEpochMs: start,
      hangEndEpochMs: start + 8018,
    });
    const span = one(rec.spans().filter((x) => x.name === SPAN.UI_HANG));
    expect(span.attributes[ATTR.UI_HANG_DURATION]).toBe(8.018);
    expect(span.attributes[ATTR.UI_HANG_DETECTION_DURATION]).toBe(0.26);
    expect(span.attributes[ATTR.UI_HANG_DURATION_SOURCE]).toBe('hang_end');
    const startMs = span.startTime[0] * 1000 + span.startTime[1] / 1e6;
    expect(Math.round(startMs)).toBe(start);
    dispose();
  });

  it('still takes an older native payload', async () => {
    const s = await makeScout();
    const mod = hangModule();
    const dispose = await installUiHangDetector(s, 250, { module: mod, platform: 'ios' });
    mod.fire({ durationMs: 300, thresholdMs: 250 });
    const span = one(rec.spans().filter((x) => x.name === SPAN.UI_HANG));
    expect(span.attributes[ATTR.UI_HANG_DURATION]).toBe(0.3);
    expect(span.attributes[ATTR.UI_HANG_DETECTION_DURATION]).toBeUndefined();
    dispose();
  });
});
