import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ExportResultCode, type ExportResult } from '@opentelemetry/core';
import {
  createOtlpTraceExporter,
  createOtlpLogExporter,
  createOtlpMetricExporter,
  sendOtlpJsonXhr,
} from './otlp-exporter';
import { AggregationTemporality, InstrumentType } from '@opentelemetry/sdk-metrics';

// The serializers only need enough shape to produce a non-empty payload;
// what these tests lock is delivery behaviour, not OTLP encoding.
vi.mock('@opentelemetry/otlp-transformer', () => ({
  JsonTraceSerializer: {
    serializeRequest: (items: unknown) =>
      new TextEncoder().encode(JSON.stringify({ kind: 'traces', n: len(items) })),
  },
  JsonLogsSerializer: {
    // `ISerializer.serializeRequest` may legally return undefined; the empty
    // array is this mock's way of reaching that branch.
    serializeRequest: (items: unknown) =>
      len(items) === 0
        ? undefined
        : new TextEncoder().encode(JSON.stringify({ kind: 'logs', n: len(items) })),
  },
  JsonMetricsSerializer: {
    serializeRequest: () => new TextEncoder().encode(JSON.stringify({ kind: 'metrics' })),
  },
}));

function len(items: unknown): number {
  return Array.isArray(items) ? items.length : 1;
}

const OPTS = { url: 'https://collector.test/v1/traces', timeoutMillis: 5000 };

function exportOnce(
  exporter: { export: (items: never, cb: (r: ExportResult) => void) => void },
  items: unknown = [{ a: 1 }],
): Promise<ExportResult> {
  return new Promise((resolve) => exporter.export(items as never, resolve));
}

describe('otlp-exporter — at-most-once delivery', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn(async () => new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends exactly one request per export and reports SUCCESS', async () => {
    const result = await exportOnce(createOtlpTraceExporter(OPTS));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.code).toBe(ExportResultCode.SUCCESS);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(OPTS.url);
    expect(init.method).toBe('POST');
    expect(init.headers['content-type']).toBe('application/json');
  });

  it('sends exactly one request on a 500 — no internal retry layer', async () => {
    fetchMock.mockResolvedValue(new Response('boom', { status: 500 }));
    const result = await exportOnce(createOtlpTraceExporter(OPTS));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.code).toBe(ExportResultCode.FAILED);
    // .status is what retry-exporter's isRetryableError classifies on.
    expect((result.error as { status?: number }).status).toBe(500);
  });

  it.each([429, 502, 503, 504])(
    'sends exactly one request on %i (the statuses the stock RetryingTransport retried)',
    async (status) => {
      fetchMock.mockResolvedValue(new Response('', { status }));
      const result = await exportOnce(createOtlpTraceExporter(OPTS));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(result.code).toBe(ExportResultCode.FAILED);
    },
  );

  it('never re-sends a batch under timeout-then-recover', async () => {
    // The duplicate-span case: the first export times out (the collector may
    // already have ingested it), the second succeeds. Each export must put
    // its own batch on the wire exactly once and never replay the first.
    fetchMock
      .mockRejectedValueOnce(new Error('Aborted due to timeout'))
      .mockResolvedValue(new Response('', { status: 200 }));
    const exporter = createOtlpTraceExporter(OPTS);
    const first = await exportOnce(exporter, [{ span: 'a' }]);
    const second = await exportOnce(exporter, [{ span: 'b' }]);
    expect(first.code).toBe(ExportResultCode.FAILED);
    expect(second.code).toBe(ExportResultCode.SUCCESS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const bodies = fetchMock.mock.calls.map((c) => c[1].body);
    expect(bodies).toEqual([
      JSON.stringify({ kind: 'traces', n: 1 }),
      JSON.stringify({ kind: 'traces', n: 1 }),
    ]);
    expect(new Set(bodies).size).toBe(1); // same shape, but two distinct exports
  });

  it('aborts the request when the timeout elapses', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          signal = init.signal as AbortSignal;
          signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    const exporter = createOtlpTraceExporter({ ...OPTS, timeoutMillis: 1000 });
    const pending = exportOnce(exporter);
    await vi.advanceTimersByTimeAsync(1001);
    const result = await pending;
    expect(signal!.aborted).toBe(true);
    expect(result.code).toBe(ExportResultCode.FAILED);
    vi.useRealTimers();
  });

  it('drops exports after shutdown without touching the network', async () => {
    const exporter = createOtlpTraceExporter(OPTS);
    await exporter.shutdown();
    const result = await exportOnce(exporter);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.code).toBe(ExportResultCode.FAILED);
  });

  it('does not hit the network when serialization yields no payload', async () => {
    const exporter = createOtlpLogExporter({ ...OPTS, url: 'https://c.test/v1/logs' });
    const result = await new Promise<ExportResult>((resolve) =>
      exporter.export([], resolve),
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.code).toBe(ExportResultCode.SUCCESS);
  });

  it('passes configured headers through alongside content-type', async () => {
    const exporter = createOtlpLogExporter({
      url: 'https://c.test/v1/logs',
      headers: { authorization: 'Bearer t' },
    });
    await exportOnce(exporter);
    expect(fetchMock.mock.calls[0]![1].headers).toEqual({
      'content-type': 'application/json',
      authorization: 'Bearer t',
    });
  });

  // Integrators whose ingest auth is a short-lived bearer token refresh it by
  // mutating the very object they passed to `Scout.initialize`. That only works
  // because the header map is read per export rather than snapshotted at
  // construction — a defensive copy anywhere along that path would strand every
  // exporter on the token the page was loaded with.
  it('reads the headers object per export, so in-place token refresh takes effect', async () => {
    const headers: Record<string, string> = { authorization: 'Bearer old' };
    const exporter = createOtlpTraceExporter({ ...OPTS, headers });
    await exportOnce(exporter);
    expect(fetchMock.mock.calls[0]![1].headers.authorization).toBe('Bearer old');
    headers.authorization = 'Bearer refreshed';
    await exportOnce(exporter);
    expect(fetchMock.mock.calls[1]![1].headers.authorization).toBe('Bearer refreshed');
  });

  it('keeps counters CUMULATIVE', () => {
    const exporter = createOtlpMetricExporter({ url: 'https://c.test/v1/metrics' });
    for (const t of [
      InstrumentType.COUNTER,
      InstrumentType.OBSERVABLE_GAUGE,
      InstrumentType.UP_DOWN_COUNTER,
    ]) {
      expect(exporter.selectAggregationTemporality!(t)).toBe(
        AggregationTemporality.CUMULATIVE,
      );
    }
  });

  it('exports histograms as DELTA so a one-shot vital is written once', () => {
    const exporter = createOtlpMetricExporter({ url: 'https://c.test/v1/metrics' });
    expect(exporter.selectAggregationTemporality!(InstrumentType.HISTOGRAM)).toBe(
      AggregationTemporality.DELTA,
    );
  });
});

/** A stand-in XHR that completes when the test says so, with no timers involved. */
class FakeXhr {
  static last: FakeXhr | null = null;
  method = '';
  url = '';
  timeout = 0;
  headers: Record<string, string> = {};
  body: unknown = null;
  status = 0;
  responseText = '';
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
  constructor() {
    FakeXhr.last = this;
  }
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(k: string, v: string) {
    this.headers[k] = v;
  }
  send(body: unknown) {
    this.body = body;
  }
  respond(status: number, text = '') {
    this.status = status;
    this.responseText = text;
    this.onload?.();
  }
}

describe('otlp-exporter — XHR transport (React Native)', () => {
  beforeEach(() => {
    FakeXhr.last = null;
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('POSTs the payload with the headers and the native timeout', async () => {
    const exporter = createOtlpTraceExporter({
      ...OPTS,
      headers: { authorization: 'Bearer t' },
      send: sendOtlpJsonXhr,
    });
    const done = exportOnce(exporter);
    const xhr = FakeXhr.last!;
    expect(xhr.method).toBe('POST');
    expect(xhr.url).toBe(OPTS.url);
    expect(xhr.timeout).toBe(5000);
    expect(xhr.headers).toEqual({
      'content-type': 'application/json',
      authorization: 'Bearer t',
    });
    expect(JSON.parse(String(xhr.body))).toEqual({ kind: 'traces', n: 1 });
    xhr.respond(200);
    expect((await done).code).toBe(ExportResultCode.SUCCESS);
  });

  // React Native's fetch settles from a setTimeout(0), and on Android timers
  // stop while the main thread is hung: the export must finish without one.
  it('completes with JS timers stopped', async () => {
    vi.useFakeTimers();
    const exporter = createOtlpTraceExporter({ ...OPTS, send: sendOtlpJsonXhr });
    const done = exportOnce(exporter);
    FakeXhr.last!.respond(200);
    expect((await done).code).toBe(ExportResultCode.SUCCESS);
  });

  it('fails a non-2xx response with its status', async () => {
    const done = exportOnce(createOtlpTraceExporter({ ...OPTS, send: sendOtlpJsonXhr }));
    FakeXhr.last!.respond(503, 'busy');
    const result = await done;
    expect(result.code).toBe(ExportResultCode.FAILED);
    expect((result.error as { status?: number }).status).toBe(503);
    expect(result.error?.message).toContain('busy');
  });

  it('fails network errors and timeouts with the messages fetch gives', async () => {
    let done = exportOnce(createOtlpTraceExporter({ ...OPTS, send: sendOtlpJsonXhr }));
    FakeXhr.last!.onerror!();
    expect((await done).error?.message).toBe('Network request failed');
    done = exportOnce(createOtlpTraceExporter({ ...OPTS, send: sendOtlpJsonXhr }));
    FakeXhr.last!.ontimeout!();
    expect((await done).error?.message).toBe('Network request timed out');
  });
});
