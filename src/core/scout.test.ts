import { beforeEach, describe, expect, it } from 'vitest';
import { Scout } from './scout';
import { ATTR } from './attributes';
import { SPAN } from './spans';
import { makeRecorder, memoryPlatform, type Recorder } from '../test/recorder';
async function makeScout(overrides: Record<string, unknown> = {}) {
  const platform = memoryPlatform();
  const s = new Scout(
    {
      serviceName: 'test-svc',
      endpoint: 'http://localhost:4318',
      secure: false,
      sessionSampleRate: 100,
      ...overrides,
    },
    platform,
  );
  await s.bootstrap();
  return s;
}
async function makeScoutOn(
  platformOverrides: Record<string, unknown>,
  configOverrides: Record<string, unknown> = {},
) {
  const platform = { ...memoryPlatform(), ...platformOverrides };
  const s = new Scout(
    {
      serviceName: 'test-svc',
      endpoint: 'http://localhost:4318',
      secure: false,
      sessionSampleRate: 100,
      ...configOverrides,
    } as never,
    platform as never,
  );
  await s.bootstrap();
  return s;
}
describe('Scout.commonAttributes', () => {
  beforeEach(() => {
    makeRecorder();
  });
  it('includes session.id, session.start_time, session.sample_rate (spec §3)', async () => {
    const s = await makeScout();
    const attrs = s.commonAttributes();
    expect(attrs[ATTR.SESSION_ID]).toMatch(/^[0-9a-f-]{36}$/i);
    expect(attrs[ATTR.SESSION_START_TIME]).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(typeof attrs[ATTR.SESSION_SAMPLE_RATE]).toBe('string');
    expect(attrs[ATTR.NETWORK_CONNECTION_TYPE]).toBeUndefined();
  });
  it('carries the live transport and network quality the platform reports', async () => {
    const s = await makeScoutOn({
      getConnectionType: () => 'cellular',
      getNetworkQuality: () => ({ effectiveType: '4g', rttMs: 150, downlinkMbps: 1.4 }),
    });
    const attrs = s.commonAttributes();
    expect(attrs[ATTR.NETWORK_CONNECTION_TYPE]).toBe('cellular');
    expect(attrs[ATTR.NETWORK_CONNECTION_EFFECTIVE_TYPE]).toBe('4g');
    expect(attrs[ATTR.NETWORK_CONNECTION_RTT_MS]).toBe(150);
    expect(attrs[ATTR.NETWORK_CONNECTION_DOWNLINK_MBPS]).toBe(1.4);
  });
  it('omits every network attribute when connectivity tracking is off', async () => {
    const s = await makeScoutOn(
      {
        getConnectionType: () => 'cellular',
        getNetworkQuality: () => ({ effectiveType: '4g', rttMs: 150, downlinkMbps: 1.4 }),
      },
      { enableConnectivityTracking: false },
    );
    const attrs = s.commonAttributes();
    expect(attrs[ATTR.NETWORK_CONNECTION_TYPE]).toBeUndefined();
    expect(attrs[ATTR.NETWORK_CONNECTION_EFFECTIVE_TYPE]).toBeUndefined();
    expect(attrs[ATTR.NETWORK_CONNECTION_RTT_MS]).toBeUndefined();
    expect(attrs[ATTR.NETWORK_CONNECTION_DOWNLINK_MBPS]).toBeUndefined();
  });
  it('includes user.id and user.* attrs once setUser is called', async () => {
    const s = await makeScout();
    s.setUser('u-123', { email: 'a@b.c', plan: 'pro' });
    const attrs = s.commonAttributes();
    expect(attrs[ATTR.USER_ID]).toBe('u-123');
    expect(attrs['user.email']).toBe('a@b.c');
    expect(attrs['user.plan']).toBe('pro');
  });
  it('passes through user attrs already prefixed with user.', async () => {
    const s = await makeScout();
    s.setUser('u-1', { 'user.email': 'a@b.c', plan: 'pro' });
    const attrs = s.commonAttributes();
    expect(attrs['user.email']).toBe('a@b.c');
    expect(attrs['user.user.email']).toBeUndefined();
    expect(attrs['user.plan']).toBe('pro');
  });
  it('drops user attrs after clearUser', async () => {
    const s = await makeScout();
    s.setUser('u-1', { email: 'a@b.c' });
    s.clearUser();
    const attrs = s.commonAttributes();
    expect(attrs[ATTR.USER_ID]).toBeUndefined();
    expect(attrs['user.email']).toBeUndefined();
  });
  it('lifts runtime attrs (battery, etc.) into common attrs', async () => {
    const s = await makeScout();
    s.setRuntimeAttribute(ATTR.DEVICE_BATTERY_LEVEL, 72);
    s.setRuntimeAttribute(ATTR.DEVICE_BATTERY_STATE, 'charging');
    const attrs = s.commonAttributes();
    expect(attrs[ATTR.DEVICE_BATTERY_LEVEL]).toBe(72);
    expect(attrs[ATTR.DEVICE_BATTERY_STATE]).toBe('charging');
  });
  it('clearing a runtime attribute by setting null removes it', async () => {
    const s = await makeScout();
    s.setRuntimeAttribute(ATTR.DEVICE_BATTERY_LEVEL, 50);
    s.setRuntimeAttribute(ATTR.DEVICE_BATTERY_LEVEL, null);
    expect(s.commonAttributes()[ATTR.DEVICE_BATTERY_LEVEL]).toBeUndefined();
  });
});
describe('Scout.emitSpan', () => {
  let recorder: Recorder;
  beforeEach(() => {
    recorder = makeRecorder();
  });
  it('emits a span with the right name and attributes', async () => {
    const s = await makeScout();
    s.emitSpan('demo', { foo: 'bar' });
    const spans = recorder.spans();
    expect(spans).toHaveLength(1);
    expect(spans[0]?.name).toBe('demo');
    expect(spans[0]?.attributes.foo).toBe('bar');
  });
  it('returns null when the session is not sampled', async () => {
    const s = await makeScout({ sessionSampleRate: 0 });
    const result = s.emitSpan('demo', {});
    expect(result).toBeNull();
    expect(recorder.spans()).toHaveLength(0);
  });
  it('skips the span when beforeSend returns null', async () => {
    const s = await makeScout({ beforeSend: () => null });
    s.emitSpan('demo', { foo: 'bar' });
    expect(recorder.spans()).toHaveLength(0);
  });
  it('passes type and name into beforeSend and strips them before export', async () => {
    let seen: any = null;
    const s = await makeScout({
      beforeSend: (e: any) => {
        seen = e;
        return e;
      },
    });
    s.emitSpan('foo', { keep: 1 });
    expect(seen?.type).toBe('span');
    expect(seen?.name).toBe('foo');
    const span = recorder.spans()[0];
    expect(span?.attributes.keep).toBe(1);
    expect(span?.attributes.type).toBeUndefined();
    expect(span?.attributes.name).toBeUndefined();
  });
  it('parents new spans under the current root span (shared trace id)', async () => {
    const s = await makeScout();
    s.startRootSpan(SPAN.SCREEN_VIEW, { [ATTR.SCREEN_NAME]: '/home' });
    s.emitSpan('user_interaction', {});
    s.emitSpan('http.request', {});
    s.setRootSpan(null);
    const all = recorder.spans();
    const rootTrace = all
      .find((sp) => sp.name === SPAN.SCREEN_VIEW)
      ?.spanContext().traceId;
    const interaction = all.find((sp) => sp.name === 'user_interaction');
    const http = all.find((sp) => sp.name === 'http.request');
    expect(rootTrace).toBeDefined();
    expect(interaction?.spanContext().traceId).toBe(rootTrace);
    expect(http?.spanContext().traceId).toBe(rootTrace);
  });
  it('rotates root span — new trace id on next root', async () => {
    const s = await makeScout();
    s.startRootSpan(SPAN.SCREEN_VIEW, { [ATTR.SCREEN_NAME]: '/a' });
    s.emitSpan('x', {});
    s.startRootSpan(SPAN.SCREEN_VIEW, { [ATTR.SCREEN_NAME]: '/b' });
    s.emitSpan('y', {});
    s.setRootSpan(null);
    const all = recorder.spans();
    const x = all.find((sp) => sp.name === 'x')?.spanContext().traceId;
    const y = all.find((sp) => sp.name === 'y')?.spanContext().traceId;
    expect(x).toBeDefined();
    expect(y).toBeDefined();
    expect(x).not.toBe(y);
  });
});
describe('Scout.startRootSpan', () => {
  let recorder: Recorder;
  beforeEach(() => {
    recorder = makeRecorder();
  });
  it('runs beforeSend on the root span and exports what it returns', async () => {
    let seen: any = null;
    const s = await makeScout({
      beforeSend: (e: any) => {
        if (e.name === SPAN.SCREEN_VIEW) seen = { ...e };
        e[ATTR.VIEW_URL] = String(e[ATTR.VIEW_URL]).split('?')[0];
        return e;
      },
    });
    s.startRootSpan(SPAN.SCREEN_VIEW, {
      [ATTR.SCREEN_NAME]: '/callback',
      [ATTR.VIEW_URL]: 'https://app.test/callback?code=secret&state=xyz',
    });
    s.setRootSpan(null);
    expect(seen?.type).toBe('span');
    expect(seen?.[ATTR.VIEW_URL]).toBe('https://app.test/callback?code=secret&state=xyz');
    expect(seen?.[ATTR.SESSION_ID]).toBeTruthy();
    const root = recorder.spans().find((sp) => sp.name === SPAN.SCREEN_VIEW);
    expect(root?.attributes[ATTR.VIEW_URL]).toBe('https://app.test/callback');
    expect(root?.attributes.type).toBeUndefined();
    expect(root?.attributes.name).toBeUndefined();
  });
  it('does not export a root span beforeSend drops, but still parents the screen on it', async () => {
    const s = await makeScout({
      beforeSend: (e: any) => (e.name === SPAN.SCREEN_VIEW ? null : e),
    });
    const root = s.startRootSpan(SPAN.SCREEN_VIEW, { [ATTR.SCREEN_NAME]: '/callback' });
    s.emitSpan('user_interaction', {});
    s.setRootSpan(null);
    const all = recorder.spans();
    expect(all.find((sp) => sp.name === SPAN.SCREEN_VIEW)).toBeUndefined();
    const interaction = all.find((sp) => sp.name === 'user_interaction');
    expect(root).not.toBeNull();
    expect(s.rootSpan).toBeNull();
    expect(interaction?.spanContext().traceId).toBe(root?.spanContext().traceId);
    expect(interaction?.parentSpanContext?.spanId).toBe(root?.spanContext().spanId);
  });
  it('gives each dropped root its own trace', async () => {
    const s = await makeScout({ beforeSend: () => null });
    const a = s.startRootSpan(SPAN.SCREEN_VIEW, { [ATTR.SCREEN_NAME]: '/a' });
    const b = s.startRootSpan(SPAN.SCREEN_VIEW, { [ATTR.SCREEN_NAME]: '/b' });
    expect(a?.spanContext().traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(a?.spanContext().spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(a?.spanContext().traceId).not.toBe(b?.spanContext().traceId);
  });
});
describe('Scout.reportError', () => {
  let recorder: Recorder;
  beforeEach(() => {
    recorder = makeRecorder();
  });
  it('emits an error span with handled=true by default', async () => {
    const s = await makeScout();
    s.reportError(new Error('kaboom'));
    const span = recorder.spans()[0];
    expect(span?.name).toBe(SPAN.ERROR);
    expect(span?.attributes[ATTR.ERROR_TYPE]).toBe('manual_error');
    expect(span?.attributes[ATTR.ERROR_MESSAGE]).toBe('kaboom');
    expect(span?.attributes[ATTR.ERROR_HANDLED]).toBe('true');
    expect(span?.attributes[ATTR.ERROR_STACK_TRACE]).toBeTruthy();
  });
  it('attaches the breadcrumb trail to the error span', async () => {
    const s = await makeScout();
    s.addBreadcrumb('tap', 'pressed Add');
    s.addBreadcrumb('navigation', 'screen: /cart');
    s.reportError(new Error('boom'));
    const span = recorder.spans()[0];
    const crumbs = JSON.parse(span?.attributes[ATTR.BREADCRUMBS] as string);
    expect(crumbs).toHaveLength(2);
    expect(crumbs[0].type).toBe('tap');
    expect(crumbs[1].type).toBe('navigation');
  });
});
describe('Scout.reportUncaught', () => {
  let recorder: Recorder;
  beforeEach(() => {
    recorder = makeRecorder();
  });
  it('emits an error span with handled=false and type uncaught_error', async () => {
    const s = await makeScout();
    s.reportUncaught(new Error('async fail'));
    const span = recorder.spans()[0];
    expect(span?.attributes[ATTR.ERROR_TYPE]).toBe('uncaught_error');
    expect(span?.attributes[ATTR.ERROR_HANDLED]).toBe('false');
  });
});
describe('errors bypass session sampling by default', () => {
  let recorder: Recorder;
  beforeEach(() => {
    recorder = makeRecorder();
  });
  it('reportError still emits when sessionSampleRate=0 and alwaysCaptureErrors defaults to true', async () => {
    const s = await makeScout({ sessionSampleRate: 0 });
    s.reportError(new Error('kaboom'));
    expect(recorder.spans()).toHaveLength(1);
    expect(recorder.spans()[0]?.name).toBe(SPAN.ERROR);
  });
  it('reportUncaught still emits when sessionSampleRate=0 and alwaysCaptureErrors defaults to true', async () => {
    const s = await makeScout({ sessionSampleRate: 0 });
    s.reportUncaught(new Error('async fail'));
    expect(recorder.spans()).toHaveLength(1);
    expect(recorder.spans()[0]?.attributes[ATTR.ERROR_TYPE]).toBe('uncaught_error');
  });
  it('logError still emits when sessionSampleRate=0 and alwaysCaptureErrors defaults to true', async () => {
    const s = await makeScout({ sessionSampleRate: 0 });
    s.logError('payment failed');
    expect(recorder.logs()).toHaveLength(1);
    expect(recorder.logs()[0]?.severityText).toBe('ERROR');
  });
  it('reportError respects sampling when alwaysCaptureErrors=false', async () => {
    const s = await makeScout({ sessionSampleRate: 0, alwaysCaptureErrors: false });
    s.reportError(new Error('kaboom'));
    expect(recorder.spans()).toHaveLength(0);
  });
  it('logError respects sampling when alwaysCaptureErrors=false', async () => {
    const s = await makeScout({ sessionSampleRate: 0, alwaysCaptureErrors: false });
    s.logError('payment failed');
    expect(recorder.logs()).toHaveLength(0);
  });
  it('native_crash span bypasses sampling by default', async () => {
    const s = await makeScout({ sessionSampleRate: 0 });
    s.emitSpan(SPAN.NATIVE_CRASH, { 'crash.type': 'SIGSEGV' });
    expect(recorder.spans()).toHaveLength(1);
    expect(recorder.spans()[0]?.name).toBe(SPAN.NATIVE_CRASH);
  });
  it('app_crash span bypasses sampling by default', async () => {
    const s = await makeScout({ sessionSampleRate: 0 });
    s.emitSpan(SPAN.APP_CRASH, { 'crash.reason': 'oom' });
    expect(recorder.spans()).toHaveLength(1);
    expect(recorder.spans()[0]?.name).toBe(SPAN.APP_CRASH);
  });
  it('anr span bypasses sampling by default', async () => {
    const s = await makeScout({ sessionSampleRate: 0 });
    s.emitSpan(SPAN.ANR, { 'anr.duration_ms': 6000 });
    expect(recorder.spans()).toHaveLength(1);
    expect(recorder.spans()[0]?.name).toBe(SPAN.ANR);
  });
  it('non-error spans still respect sampling when sessionSampleRate=0', async () => {
    const s = await makeScout({ sessionSampleRate: 0 });
    s.emitSpan(SPAN.USER_INTERACTION, { 'user_interaction.target': '#btn' });
    s.emitSpan(SPAN.HTTP_REQUEST, { 'http.url': 'https://api' });
    s.emitSpan(SPAN.LONG_TASK, { 'long_task.duration_ms': 200 });
    expect(recorder.spans()).toHaveLength(0);
  });
  it('all error-class spans respect sampling when alwaysCaptureErrors=false', async () => {
    const s = await makeScout({ sessionSampleRate: 0, alwaysCaptureErrors: false });
    s.emitSpan(SPAN.ERROR, {});
    s.emitSpan(SPAN.NATIVE_CRASH, {});
    s.emitSpan(SPAN.APP_CRASH, {});
    s.emitSpan(SPAN.ANR, {});
    expect(recorder.spans()).toHaveLength(0);
  });
});
describe('Scout log emission', () => {
  let recorder: Recorder;
  beforeEach(() => {
    recorder = makeRecorder();
  });
  it('writes a record with the right severityNumber and body for logInfo', async () => {
    const s = await makeScout();
    s.logInfo('hello world');
    const rec = recorder.logs()[0];
    expect(rec?.severityNumber).toBe(9);
    expect(rec?.severityText).toBe('INFO');
    expect(rec?.body).toBe('hello world');
  });
  it('emits DEBUG / INFO / WARN / ERROR with the spec severityNumbers', async () => {
    const s = await makeScout();
    s.logDebug('d');
    s.logInfo('i');
    s.logWarning('w');
    s.logError('e');
    const recs = recorder.logs();
    expect(recs.map((r) => r.severityNumber)).toEqual([5, 9, 13, 17]);
    expect(recs.map((r) => r.body)).toEqual(['d', 'i', 'w', 'e']);
  });
  it('logError accepts a Flutter-style { error, stackTrace, attributes } opts object', async () => {
    const s = await makeScout();
    const err = new Error('payment failed');
    s.logError('Payment gateway timeout', {
      error: err,
      stackTrace: 'at fakeFrame:1',
      attributes: { gateway: 'stripe' },
    });
    const rec = recorder.logs()[0];
    expect(rec?.attributes['error.message']).toBe('payment failed');
    expect(rec?.attributes['error.stack_trace']).toBe('at fakeFrame:1');
    expect(rec?.attributes.gateway).toBe('stripe');
  });
  it('logInfo accepts plain attributes (backward compatible)', async () => {
    const s = await makeScout();
    s.logInfo('hi', { count: 5 });
    const rec = recorder.logs()[0];
    expect(rec?.attributes.count).toBe(5);
  });
  it('respects enableLogging=false', async () => {
    const s = await makeScout({ enableLogging: false });
    s.logInfo('should not appear');
    expect(recorder.logs()).toHaveLength(0);
  });
});
describe('Scout.logEvent', () => {
  let recorder: Recorder;
  beforeEach(() => {
    recorder = makeRecorder();
  });
  it('emits a span carrying the given name and attributes', async () => {
    const s = await makeScout();
    s.logEvent('purchase_completed', { sku: 'SKU-1', amount: '49.99' });
    const span = recorder.spans()[0];
    expect(span?.name).toBe('purchase_completed');
    expect(span?.attributes.sku).toBe('SKU-1');
    expect(span?.attributes.amount).toBe('49.99');
  });
});
describe('sampling gates fail closed before the session is hydrated', () => {
  // An emit that reaches a gate before bootstrap() has resolved has no
  // sampling decision to consult. It must be dropped, not let through:
  // a gate that defaults open leaks startup telemetry past sampling for
  // every session, sampled or not.
  let recorder: Recorder;
  beforeEach(() => {
    recorder = makeRecorder();
  });
  function unbootstrapped(overrides: Record<string, unknown> = {}) {
    return new Scout(
      {
        serviceName: 'test-svc',
        endpoint: 'http://localhost:4318',
        secure: false,
        sessionSampleRate: 100,
        ...overrides,
      },
      memoryPlatform(),
    );
  }
  it('drops ordinary spans emitted before hydration', () => {
    const s = unbootstrapped();
    s.emitSpan(SPAN.LONG_TASK, { [ATTR.LONG_TASK_DURATION]: 1 });
    s.logEvent('too_early');
    expect(recorder.spans()).toHaveLength(0);
  });
  it('drops logs emitted before hydration', () => {
    const s = unbootstrapped();
    s.logInfo('too early');
    expect(recorder.logs()).toHaveLength(0);
  });
  it('returns null from startRootSpan before hydration', () => {
    const s = unbootstrapped();
    expect(s.startRootSpan(SPAN.VIEW_SESSION)).toBeNull();
  });
  it('still lets error-class spans through via alwaysCaptureErrors', () => {
    const s = unbootstrapped();
    s.emitSpan(SPAN.ERROR, {});
    const span = recorder.spans()[0];
    expect(span?.name).toBe(SPAN.ERROR);
    expect(span?.attributes[ATTR.SESSION_SAMPLED]).toBe('false');
  });
  it('drops error-class spans too when alwaysCaptureErrors is off', () => {
    const s = unbootstrapped({ alwaysCaptureErrors: false });
    s.emitSpan(SPAN.ERROR, {});
    expect(recorder.spans()).toHaveLength(0);
  });
});

describe('view counters', () => {
  let recorder: Recorder;
  beforeEach(() => {
    recorder = makeRecorder();
  });

  async function countersFor(name: string, attrs: Record<string, unknown> = {}) {
    const s = await makeScout();
    s.setCurrentScreen('/checkout');
    s.emitSpan(name, attrs as never);
    const resourceMetrics = await recorder.metrics();
    const out: Record<string, number> = {};
    for (const rm of resourceMetrics) {
      for (const sm of rm.scopeMetrics) {
        for (const m of sm.metrics) {
          for (const dp of m.dataPoints) {
            out[m.descriptor.name] = (out[m.descriptor.name] ?? 0) + Number(dp.value);
          }
        }
      }
    }
    return out;
  }

  it('counts a plain interaction as an action and nothing else', async () => {
    const counters = await countersFor(SPAN.USER_INTERACTION);
    expect(counters['view.action.count']).toBe(1);
    expect(counters['view.frustration.count'] ?? 0).toBe(0);
  });

  it('does not count a frustration as another action', async () => {
    // The frustration describes an interaction that was already counted;
    // counting it again inflated view.action.count by one per frustrated click.
    const counters = await countersFor(SPAN.USER_FRUSTRATION, {
      [ATTR.USER_INTERACTION_FRUSTRATION_TYPE]: 'dead_click',
    });
    expect(counters['view.action.count'] ?? 0).toBe(0);
    expect(counters['view.frustration.count']).toBe(1);
  });

  it('does not count an unclean exit as a crash', async () => {
    const counters = await countersFor(SPAN.APP_UNCLEAN_EXIT);
    expect(counters['view.crash.count'] ?? 0).toBe(0);
  });

  it('still counts a real crash', async () => {
    const counters = await countersFor(SPAN.APP_CRASH);
    expect(counters['view.crash.count']).toBe(1);
  });
});

// Stacks and causes are capped; the cut lands on whole frames and the causes
// stay valid JSON (it used to slice mid-frame and mid-JSON).
describe('Scout error truncation', () => {
  let recorder: Recorder;
  beforeEach(() => {
    recorder = makeRecorder();
  });
  const IOS_PATH =
    '/Users/me/Library/Developer/CoreSimulator/Devices/AFC5531E-01C5-4F71-B440-C1815A723FCA/data/Containers/Data/Application/3C459DDE-0038-4E74-8EDA-C75551138A1C/Documents/bundle-store/0193c0de-0000-7000-8000-00000000a010/main.jsbundle';
  const longError = (message: string, frames: number) => {
    const e = new Error(message);
    e.stack = [
      `Error: ${message}`,
      ...Array.from(
        { length: frames },
        (_, i) => `    at fn${i} (address at ${IOS_PATH}:1:${1000 + i})`,
      ),
    ].join('\n');
    return e;
  };
  const lastFrameIsWhole = (stack: string) =>
    /:1:\d+\)$/.test(stack.split('\n').pop() ?? '');

  it('a short error is reported exactly as before', async () => {
    const s = await makeScout();
    const inner = longError('db down', 2);
    s.reportError(new Error('Loading failed', { cause: inner } as ErrorOptions));
    const a = recorder.spans()[0]!.attributes;
    expect(a[ATTR.ERROR_WAS_TRUNCATED]).toBe(false);
    expect(a[ATTR.ERROR_CAUSES_JSON]).toBe(
      JSON.stringify([
        { message: 'db down', type: 'Error', stack: inner.stack, source: 'source' },
      ]),
    );
    expect(a[ATTR.ERROR_CAUSES_TRUNCATED]).toBeUndefined();
  });

  it('cuts a long main stack at a whole frame (reportError and reportUncaught)', async () => {
    const s = await makeScout();
    s.reportError(longError('deep', 80));
    s.reportUncaught(longError('deep uncaught', 80));
    for (const span of recorder.spans()) {
      const stack = String(span.attributes[ATTR.ERROR_STACK_TRACE]);
      expect(stack.length).toBeLessThanOrEqual(8000);
      expect(lastFrameIsWhole(stack)).toBe(true);
      expect(span.attributes[ATTR.ERROR_WAS_TRUNCATED]).toBe(true);
    }
  });

  it('keeps a long cause chain as valid JSON, marked as cut', async () => {
    const s = await makeScout();
    let err: Error | undefined;
    for (let i = 4; i >= 0; i--) {
      const e = longError(`level ${i}`, 30);
      if (err) (e as Error & { cause?: unknown }).cause = err;
      err = e;
    }
    s.reportError(new Error('top', { cause: err } as ErrorOptions));
    s.reportUncaught(new Error('top uncaught', { cause: err } as ErrorOptions));
    for (const span of recorder.spans()) {
      const json = String(span.attributes[ATTR.ERROR_CAUSES_JSON]);
      expect(json.length).toBeLessThanOrEqual(4000);
      const causes = JSON.parse(json) as Array<{ message: string; stack?: string }>;
      expect(causes[0]!.message).toBe('level 0');
      expect(lastFrameIsWhole(causes[0]!.stack!)).toBe(true);
      expect(span.attributes[ATTR.ERROR_CAUSES_TRUNCATED]).toBe(true);
    }
  });

  it('the fingerprint is the same for a cut and an uncut stack', async () => {
    const s = await makeScout();
    s.reportError(longError('same', 80));
    s.reportError(longError('same', 3));
    const [a, b] = recorder.spans();
    expect(a!.attributes[ATTR.ERROR_FINGERPRINT]).toBe(
      b!.attributes[ATTR.ERROR_FINGERPRINT],
    );
  });

  // normalizeError used to pass a non-string err.stack straight through.
  it('copes with an error whose stack is not a string', async () => {
    const s = await makeScout();
    const e = new Error('odd');
    (e as unknown as { stack: unknown }).stack = Array.from({ length: 9000 }, () => 'x');
    expect(() => s.reportError(e)).not.toThrow();
    expect(typeof recorder.spans()[0]!.attributes[ATTR.ERROR_STACK_TRACE]).toBe('string');
  });

  it('keeps the handling stack within its cap', async () => {
    const s = await makeScout();
    s.reportError(new Error('x'));
    const handling = String(recorder.spans()[0]!.attributes[ATTR.ERROR_HANDLING_STACK]);
    expect(handling.length).toBeLessThanOrEqual(2000);
    expect(handling.endsWith('\n')).toBe(false);
  });
});
