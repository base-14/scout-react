import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ExportResultCode, type ExportResult } from '@opentelemetry/core';
import { wrapWithRetry } from './retry-exporter';
interface MockExporter {
  export(items: unknown, cb: (r: ExportResult) => void): void;
}
const RETRY_OPTS = { maxRetries: 3, initialDelayMs: 10, maxDelayMs: 100 };
describe('wrapWithRetry', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  it('passes SUCCESS through immediately', () => {
    const inner = vi.fn((_items: unknown, cb: (r: ExportResult) => void) =>
      cb({ code: ExportResultCode.SUCCESS }),
    );
    const exporter: MockExporter = { export: inner };
    const wrapped = wrapWithRetry(exporter, RETRY_OPTS);
    const cb = vi.fn();
    wrapped.export([{}], cb);
    expect(inner).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith({ code: ExportResultCode.SUCCESS });
  });
  it('retries on transient network error, then succeeds', async () => {
    let calls = 0;
    const inner = vi.fn((_items: unknown, cb: (r: ExportResult) => void) => {
      calls += 1;
      if (calls < 3) {
        cb({ code: ExportResultCode.FAILED, error: new Error('network timeout') });
      } else {
        cb({ code: ExportResultCode.SUCCESS });
      }
    });
    const exporter: MockExporter = { export: inner };
    const wrapped = wrapWithRetry(exporter, RETRY_OPTS);
    const cb = vi.fn();
    wrapped.export([{}], cb);
    await vi.runAllTimersAsync();
    expect(inner).toHaveBeenCalledTimes(3);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith({ code: ExportResultCode.SUCCESS });
  });
  it('retries on 503 / 5xx', async () => {
    let calls = 0;
    const inner = vi.fn((_items: unknown, cb: (r: ExportResult) => void) => {
      calls += 1;
      if (calls === 1) {
        cb({ code: ExportResultCode.FAILED, error: { status: 503 } as Error });
      } else {
        cb({ code: ExportResultCode.SUCCESS });
      }
    });
    const exporter: MockExporter = { export: inner };
    const wrapped = wrapWithRetry(exporter, RETRY_OPTS);
    const cb = vi.fn();
    wrapped.export([{}], cb);
    await vi.runAllTimersAsync();
    expect(inner).toHaveBeenCalledTimes(2);
    expect(cb).toHaveBeenCalledWith({ code: ExportResultCode.SUCCESS });
  });
  it('does NOT retry on 4xx (other than 408 / 429)', () => {
    const inner = vi.fn((_items: unknown, cb: (r: ExportResult) => void) =>
      cb({ code: ExportResultCode.FAILED, error: { status: 400 } as Error }),
    );
    const exporter: MockExporter = { export: inner };
    const wrapped = wrapWithRetry(exporter, RETRY_OPTS);
    const cb = vi.fn();
    wrapped.export([{}], cb);
    expect(inner).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith({
      code: ExportResultCode.FAILED,
      error: { status: 400 } as Error,
    });
  });
  it('retries on 408 and 429', async () => {
    for (const status of [408, 429]) {
      let calls = 0;
      const inner = vi.fn((_items: unknown, cb: (r: ExportResult) => void) => {
        calls += 1;
        if (calls === 1)
          cb({ code: ExportResultCode.FAILED, error: { status } as Error });
        else cb({ code: ExportResultCode.SUCCESS });
      });
      const wrapped = wrapWithRetry({ export: inner } as MockExporter, RETRY_OPTS);
      wrapped.export([{}], () => {});
      await vi.runAllTimersAsync();
      expect(inner).toHaveBeenCalledTimes(2);
    }
  });
  it('gives up after maxRetries', async () => {
    const inner = vi.fn((_items: unknown, cb: (r: ExportResult) => void) =>
      cb({ code: ExportResultCode.FAILED, error: new Error('network error') }),
    );
    const wrapped = wrapWithRetry({ export: inner } as MockExporter, RETRY_OPTS);
    const cb = vi.fn();
    wrapped.export([{}], cb);
    await vi.runAllTimersAsync();
    expect(inner).toHaveBeenCalledTimes(4);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb.mock.calls[0]![0].code).toBe(ExportResultCode.FAILED);
  });
  it('makes exactly 3 attempts at maxRetries=2, then drops', async () => {
    const inner = vi.fn((_items: unknown, cb: (r: ExportResult) => void) =>
      cb({ code: ExportResultCode.FAILED, error: new Error('network error') }),
    );
    const wrapped = wrapWithRetry({ export: inner } as MockExporter, {
      maxRetries: 2,
      initialDelayMs: 10,
      maxDelayMs: 100,
    });
    const cb = vi.fn();
    wrapped.export([{}], cb);
    await vi.runAllTimersAsync();
    expect(inner).toHaveBeenCalledTimes(3);
    expect(cb).toHaveBeenCalledTimes(1);
  });
  it('still wraps at maxRetries=0 when an offline hook is present, and feeds it', () => {
    // Regression: the wrapper used to return the exporter untouched at zero
    // retries, so `onFailedAfterRetries` never fired — which silently killed
    // offline buffering once at-most-once became the default.
    const inner = vi.fn((_items: unknown, cb: (r: ExportResult) => void) =>
      cb({ code: ExportResultCode.FAILED, error: { status: 503 } as Error }),
    );
    const onFailedAfterRetries = vi.fn();
    const exporter: MockExporter = { export: inner };
    const wrapped = wrapWithRetry(
      exporter,
      { maxRetries: 0, initialDelayMs: 10, maxDelayMs: 100 },
      { onFailedAfterRetries },
    );
    const cb = vi.fn();
    wrapped.export([{ span: 1 }], cb);
    expect(inner).toHaveBeenCalledTimes(1);
    expect(onFailedAfterRetries).toHaveBeenCalledTimes(1);
    expect(onFailedAfterRetries).toHaveBeenCalledWith([{ span: 1 }]);
    expect(cb.mock.calls[0]![0].code).toBe(ExportResultCode.FAILED);
  });
  // On a fatal error the app is about to end: backing off would outlast it,
  // so a failed export goes straight to the offline buffer.
  it('skips retries while retryAllowed says no, and feeds the offline hook at once', () => {
    const inner = vi.fn((_items: unknown, cb: (r: ExportResult) => void) =>
      cb({ code: ExportResultCode.FAILED, error: new Error('network down') }),
    );
    const onFailedAfterRetries = vi.fn();
    let allowed = false;
    const wrapped = wrapWithRetry({ export: inner } as MockExporter, RETRY_OPTS, {
      onFailedAfterRetries,
      retryAllowed: () => allowed,
    });
    const cb = vi.fn();
    wrapped.export([{}], cb);
    expect(inner).toHaveBeenCalledTimes(1);
    expect(onFailedAfterRetries).toHaveBeenCalledTimes(1);
    expect(cb.mock.calls[0]![0].code).toBe(ExportResultCode.FAILED);
    allowed = true;
  });

  it('retries as before while retryAllowed says yes', async () => {
    const inner = vi.fn((_items: unknown, cb: (r: ExportResult) => void) =>
      cb({ code: ExportResultCode.FAILED, error: new Error('network down') }),
    );
    const wrapped = wrapWithRetry({ export: inner } as MockExporter, RETRY_OPTS, {
      retryAllowed: () => true,
    });
    wrapped.export([{}], vi.fn());
    await vi.runAllTimersAsync();
    expect(inner).toHaveBeenCalledTimes(RETRY_OPTS.maxRetries + 1);
  });

  // flush() resolves on the export callback: holding it until the batch is
  // saved means a flush on a fatal error covers the offline write too.
  it('completes the export only once an async offline hook has saved the batch', async () => {
    const inner = vi.fn((_items: unknown, cb: (r: ExportResult) => void) =>
      cb({ code: ExportResultCode.FAILED, error: { status: 503 } as Error }),
    );
    let saved!: () => void;
    const onFailedAfterRetries = vi.fn(() => new Promise<void>((r) => (saved = r)));
    const wrapped = wrapWithRetry(
      { export: inner } as MockExporter,
      { maxRetries: 0, initialDelayMs: 10, maxDelayMs: 100 },
      { onFailedAfterRetries },
    );
    const cb = vi.fn();
    wrapped.export([{}], cb);
    await Promise.resolve();
    expect(cb).not.toHaveBeenCalled();
    saved();
    await vi.waitFor(() => expect(cb).toHaveBeenCalledTimes(1));
    expect(cb.mock.calls[0]![0].code).toBe(ExportResultCode.FAILED);
  });

  it('completes the export even when an async offline hook fails', async () => {
    const inner = vi.fn((_items: unknown, cb: (r: ExportResult) => void) =>
      cb({ code: ExportResultCode.FAILED, error: { status: 503 } as Error }),
    );
    const wrapped = wrapWithRetry(
      { export: inner } as MockExporter,
      { maxRetries: 0, initialDelayMs: 10, maxDelayMs: 100 },
      { onFailedAfterRetries: () => Promise.reject(new Error('disk full')) },
    );
    const cb = vi.fn();
    wrapped.export([{}], cb);
    await vi.waitFor(() => expect(cb).toHaveBeenCalledTimes(1));
  });

  it('is a no-op pass-through when maxRetries=0', () => {
    const inner = vi.fn((_items: unknown, cb: (r: ExportResult) => void) =>
      cb({ code: ExportResultCode.FAILED, error: new Error('network error') }),
    );
    const exporter: MockExporter = { export: inner };
    const wrapped = wrapWithRetry(exporter, {
      maxRetries: 0,
      initialDelayMs: 10,
      maxDelayMs: 100,
    });
    expect(wrapped).toBe(exporter);
    const cb = vi.fn();
    wrapped.export([{}], cb);
    expect(inner).toHaveBeenCalledTimes(1);
    expect(cb.mock.calls[0]![0].code).toBe(ExportResultCode.FAILED);
  });
});
