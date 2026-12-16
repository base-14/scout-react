import { beforeEach, describe, expect, it } from 'vitest';
import { Scout } from './scout';
import { ATTR } from './attributes';
import { SPAN } from './spans';
import { makeRecorder, memoryPlatform, type Recorder } from '../test/recorder';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { BeforeSendSpanProcessor } from './before-send-span-processor';
import { EnabledGate, GatedSpanProcessor } from './enabled-gate';
import { METRIC } from './metrics';
import { SCOPE_NAME, SCOPE_VERSION } from './scope';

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

  it('removes a value beforeSend replaced with one OTel cannot export, instead of keeping the original', async () => {
    const s = await makeScout({
      beforeSend: (e: any) => {
        const url = new URL(e[ATTR.HTTP_URL]);
        url.search = '';
        e[ATTR.HTTP_URL] = url;
        return e;
      },
    });
    s.startTrackedSpan(SPAN.HTTP_REQUEST, {
      [ATTR.HTTP_URL]: 'https://api.test/x?token=t',
    })?.end();
    const http = recorder.spans().find((sp) => sp.name === SPAN.HTTP_REQUEST);
    expect(http).toBeDefined();
    expect(http?.attributes[ATTR.HTTP_URL]).toBeUndefined();
  });

  it('does not export app attributes named type, name, message or severity, and shows the filter the real ones', async () => {
    let seen: any;
    const s = await makeScout({
      beforeSend: (e: any) => {
        if (e.name === 'checkout') seen = { ...e };
        return e;
      },
    });
    s.startChildSpan('checkout', {
      type: 'db',
      name: 'orders',
      message: 'bad password for a@b.test',
      severity: 'low',
      keep: 1,
    })?.end();
    expect(seen?.type).toBe('span');
    expect(seen?.name).toBe('checkout');
    expect(seen?.message).toBeUndefined();
    const checkout = recorder.spans().find((sp) => sp.name === 'checkout');
    expect(checkout?.attributes).toEqual({ keep: 1 });
  });

  it('exports app attributes named type, name, message or severity when no beforeSend is set', async () => {
    const s = await makeScout();
    s.startChildSpan('checkout', { type: 'db', message: 'hi' })?.end();
    const checkout = recorder.spans().find((sp) => sp.name === 'checkout');
    expect(checkout?.attributes).toMatchObject({ type: 'db', message: 'hi' });
  });

  it('filters a core’s spans with its own beforeSend when another core was created after it', async () => {
    const sent: any[] = [];
    const a = await makeScout({ beforeSend: stripQuery });
    a.setWebViewBridge({ send: (p: any) => sent.push(p) });
    await makeScout();
    a.emitSpan(SPAN.USER_INTERACTION, { 'user.email': 'a@b.test' });
    const tap = recorder.spans().find((sp) => sp.name === SPAN.USER_INTERACTION);
    expect(tap?.attributes['user.email']).toBeUndefined();
    expect(
      sent.find((p) => p.type === SPAN.USER_INTERACTION)?.attributes['user.email'],
    ).toBeUndefined();
  });

  it('exports a key a filter adds in place of one it removed, even at the attribute limit', async () => {
    const s = await makeScout({
      beforeSend: (e: any) => {
        if (e.name !== 'big') return e;
        delete e.k0;
        e.k0_hash = 'h';
        return e;
      },
    });
    const attrs: Record<string, number> = {};
    for (let i = 0; i < 128; i++) attrs[`k${i}`] = i;
    s.startChildSpan('big', attrs)?.end();
    const big = recorder.spans().find((sp) => sp.name === 'big');
    expect(big?.attributes.k0).toBeUndefined();
    expect(big?.attributes.k0_hash).toBe('h');
  });

  it('exports a span unchanged when beforeSend throws, as it does for other items', async () => {
    const s = await makeScout({
      beforeSend: () => {
        throw new Error('bad filter');
      },
    });
    s.startTrackedSpan(SPAN.HTTP_REQUEST, {
      [ATTR.HTTP_URL]: 'https://api.test/x',
    })?.end();
    expect(
      recorder.spans().find((sp) => sp.name === SPAN.HTTP_REQUEST)?.attributes[
        ATTR.HTTP_URL
      ],
    ).toBe('https://api.test/x');
  });

  it('does not count a span beforeSend drops in the view counters', async () => {
    const s = await makeScout({
      beforeSend: (e: any) => (e.name === SPAN.USER_INTERACTION ? null : e),
    });
    s.startRootSpan(SPAN.SCREEN_VIEW, { [ATTR.SCREEN_NAME]: '/a' });
    s.emitSpan(SPAN.USER_INTERACTION, {});
    const names = (await recorder.metrics()).flatMap((rm) =>
      rm.scopeMetrics.flatMap((sm) =>
        sm.metrics.filter((m) => m.dataPoints.length > 0).map((m) => m.descriptor.name),
      ),
    );
    expect(names).not.toContain(METRIC.VIEW_ACTION_COUNT);
  });

  it('relays the attributes a span is exported with, whether or not beforeSend is set', async () => {
    const sent: any[] = [];
    const s = await makeScout();
    s.setWebViewBridge({ send: (p: any) => sent.push(p) });
    const tracked = s.startTrackedSpan(SPAN.HTTP_REQUEST, {
      [ATTR.HTTP_URL]: 'https://api.test/x',
    });
    tracked?.span.setAttributes({ [ATTR.HTTP_STATUS_CODE]: 200 });
    tracked?.end();
    expect(
      sent.find((p) => p.type === SPAN.HTTP_REQUEST)?.attributes[ATTR.HTTP_STATUS_CODE],
    ).toBe(200);
  });
});

// The order the SDK builds: the kill switch gate, then beforeSend, then export.
describe('BeforeSendSpanProcessor behind the kill switch gate', () => {
  it('does not run beforeSend on a span that ends while RUM is off', async () => {
    makeRecorder();
    let calls = 0;
    await makeScout({
      beforeSend: (e: any) => {
        calls++;
        return e.name === 'drop' ? null : e;
      },
    });
    const source = { enabled: false };
    const gate = new EnabledGate(false);
    gate.bind(source);
    const exporter = new InMemorySpanExporter();
    const tracer = new BasicTracerProvider({
      spanProcessors: [
        new GatedSpanProcessor(
          new BeforeSendSpanProcessor(new SimpleSpanProcessor(exporter)),
          gate,
        ),
      ],
    }).getTracer(SCOPE_NAME, SCOPE_VERSION);
    tracer.startSpan('off').end();
    expect(calls).toBe(0);
    source.enabled = true;
    tracer.startSpan('keep').end();
    tracer.startSpan('drop').end();
    expect(calls).toBe(2);
    expect(exporter.getFinishedSpans().map((sp) => sp.name)).toEqual(['keep']);
  });
});
