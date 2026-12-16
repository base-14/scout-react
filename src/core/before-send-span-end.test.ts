import { beforeEach, describe, expect, it } from 'vitest';
import { Scout } from './scout';
import { ATTR } from './attributes';
import { SPAN } from './spans';
import { makeRecorder, memoryPlatform, type Recorder } from '../test/recorder';

async function makeScout(overrides: Record<string, unknown> = {}) {
  const s = new Scout(
    {
      serviceName: 'test-svc',
      endpoint: 'http://localhost:4318',
      secure: false,
      sessionSampleRate: 100,
      ...overrides,
    },
    memoryPlatform(),
  );
  await s.bootstrap();
  return s;
}

const stripQuery = (e: any) => {
  for (const [k, v] of Object.entries(e)) {
    if (typeof v === 'string' && v.startsWith('https://')) e[k] = v.split(/[?#]/)[0];
  }
  delete e['user.email'];
  return e;
};

// beforeSend runs once on a span, when it ends, with every attribute it will
// be exported with — not only the ones it started with.
describe('beforeSend on spans that stay open', () => {
  let recorder: Recorder;
  beforeEach(() => {
    recorder = makeRecorder();
  });

  it('filters attributes set on a page view after it starts', async () => {
    const s = await makeScout({ beforeSend: stripQuery });
    const root = s.startRootSpan(SPAN.SCREEN_VIEW, { [ATTR.SCREEN_NAME]: '/callback' });
    root?.setAttribute(
      ATTR.WEB_VITAL_LCP_RESOURCE_URL,
      'https://cdn.test/hero.jpg?sig=secret',
    );
    s.setRootSpan(null);
    const view = recorder.spans().find((sp) => sp.name === SPAN.SCREEN_VIEW);
    expect(view?.attributes[ATTR.WEB_VITAL_LCP_RESOURCE_URL]).toBe(
      'https://cdn.test/hero.jpg',
    );
  });

  it('sees HTTP end attributes and can drop a call by them', async () => {
    let seenStatus: unknown;
    const s = await makeScout({
      beforeSend: (e: any) => {
        seenStatus = e[ATTR.HTTP_STATUS_CODE];
        return e[ATTR.HTTP_STATUS_CODE] === 404 ? null : e;
      },
    });
    const tracked = s.startTrackedSpan(SPAN.HTTP_REQUEST, {
      [ATTR.HTTP_URL]: 'https://api.test/x',
    });
    tracked?.span.setAttributes({ [ATTR.HTTP_STATUS_CODE]: 404 });
    tracked?.end();
    expect(seenStatus).toBe(404);
    expect(recorder.spans().find((sp) => sp.name === SPAN.HTTP_REQUEST)).toBeUndefined();
  });

  it('still returns a tracked span with a traceparent when beforeSend will drop it', async () => {
    const s = await makeScout({ beforeSend: () => null });
    const tracked = s.startTrackedSpan(SPAN.HTTP_REQUEST, {
      [ATTR.HTTP_URL]: 'https://api.test/x',
    });
    expect(tracked).not.toBeNull();
    const ctx = tracked!.span.spanContext();
    expect(tracked!.traceparent()).toBe(`00-${ctx.traceId}-${ctx.spanId}-01`);
    tracked!.end();
    expect(recorder.spans()).toHaveLength(0);
  });

  it('filters end attributes passed to a tracked span', async () => {
    const s = await makeScout({ beforeSend: stripQuery });
    const tracked = s.startTrackedSpan(SPAN.HTTP_REQUEST, {
      [ATTR.HTTP_URL]: 'https://api.test/x?token=t',
    });
    tracked?.end({ 'user.email': 'a@b.test', [ATTR.HTTP_STATUS_CODE]: 200 });
    const http = recorder.spans().find((sp) => sp.name === SPAN.HTTP_REQUEST);
    expect(http?.attributes[ATTR.HTTP_URL]).toBe('https://api.test/x');
    expect(http?.attributes['user.email']).toBeUndefined();
    expect(http?.attributes[ATTR.HTTP_STATUS_CODE]).toBe(200);
  });

  it('filters spans the app creates with startChildSpan and withSpan', async () => {
    const s = await makeScout({ beforeSend: stripQuery });
    s.startChildSpan('checkout', { 'user.email': 'a@b.test', keep: 'yes' })?.end();
    s.withSpan('pay', { 'user.email': 'a@b.test' }, (span) => span.end());
    const checkout = recorder.spans().find((sp) => sp.name === 'checkout');
    const pay = recorder.spans().find((sp) => sp.name === 'pay');
    expect(checkout?.attributes['user.email']).toBeUndefined();
    expect(checkout?.attributes.keep).toBe('yes');
    expect(pay?.attributes['user.email']).toBeUndefined();
  });

  it('runs beforeSend once per span', async () => {
    const seen: string[] = [];
    const s = await makeScout({
      beforeSend: (e: any) => {
        seen.push(e.name);
        return e;
      },
    });
    s.startRootSpan(SPAN.SCREEN_VIEW, { [ATTR.SCREEN_NAME]: '/a' });
    s.emitSpan(SPAN.USER_INTERACTION, {});
    s.startTrackedSpan(SPAN.HTTP_REQUEST, {})?.end({ [ATTR.HTTP_STATUS_CODE]: 200 });
    s.setRootSpan(null);
    expect(seen.sort()).toEqual(
      [SPAN.HTTP_REQUEST, SPAN.SCREEN_VIEW, SPAN.USER_INTERACTION].sort(),
    );
  });

  it('still parents the page on a page view beforeSend drops when it ends', async () => {
    const s = await makeScout({
      beforeSend: (e: any) => (e.name === SPAN.SCREEN_VIEW ? null : e),
    });
    const root = s.startRootSpan(SPAN.SCREEN_VIEW, { [ATTR.SCREEN_NAME]: '/callback' });
    s.emitSpan(SPAN.USER_INTERACTION, {});
    s.setRootSpan(null);
    const all = recorder.spans();
    expect(all.find((sp) => sp.name === SPAN.SCREEN_VIEW)).toBeUndefined();
    const tap = all.find((sp) => sp.name === SPAN.USER_INTERACTION);
    expect(tap?.parentSpanContext?.spanId).toBe(root?.spanContext().spanId);
  });

  it('hands the WebView bridge the attributes beforeSend returned', async () => {
    const sent: any[] = [];
    const s = await makeScout({ beforeSend: stripQuery });
    s.setWebViewBridge({ send: (p: any) => sent.push(p) });
    s.startTrackedSpan(SPAN.HTTP_REQUEST, {
      [ATTR.HTTP_URL]: 'https://api.test/x?token=t',
    })?.end({
      'user.email': 'a@b.test',
    });
    const http = sent.find((p) => p.type === SPAN.HTTP_REQUEST);
    expect(http?.attributes[ATTR.HTTP_URL]).toBe('https://api.test/x');
    expect(http?.attributes['user.email']).toBeUndefined();
  });

  it('does not relay or count a span beforeSend drops', async () => {
    const sent: any[] = [];
    const s = await makeScout({ beforeSend: () => null });
    s.setWebViewBridge({ send: (p: any) => sent.push(p) });
    expect(s.emitSpan(SPAN.USER_INTERACTION, {})).toBeNull();
    s.startTrackedSpan(SPAN.HTTP_REQUEST, {})?.end();
    expect(
      sent.filter(
        (p) => p.type === SPAN.USER_INTERACTION || p.type === SPAN.HTTP_REQUEST,
      ),
    ).toEqual([]);
  });

  it('drops what a filter sends to Scout from inside itself, instead of recursing', async () => {
    let calls = 0;
    let s!: Scout;
    s = await makeScout({
      beforeSend: (e: any) => {
        calls++;
        s.logInfo('from inside beforeSend');
        s.emitSpan('inside', {});
        return e;
      },
    });
    s.emitSpan(SPAN.USER_INTERACTION, {});
    expect(recorder.spans().map((sp) => sp.name)).toEqual([SPAN.USER_INTERACTION]);
    expect(recorder.logs().map((l) => l.body)).not.toContain('from inside beforeSend');
    expect(calls).toBe(1);
  });
});
