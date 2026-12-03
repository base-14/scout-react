import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGlobalErrorHandler, FATAL_FLUSH_TIMEOUT_MS } from './fatal-handler';

function deps(overrides: Partial<Parameters<typeof createGlobalErrorHandler>[0]> = {}) {
  const calls: string[] = [];
  let resolveFlush: () => void = () => {};
  const d = {
    report: vi.fn((_e: unknown, isFatal: boolean) => {
      calls.push(isFatal ? 'report-fatal' : 'report');
      return true;
    }),
    flush: vi.fn(
      () =>
        new Promise<void>((r) => {
          calls.push('flush');
          resolveFlush = () => {
            calls.push('flushed');
            r();
          };
        }),
    ),
    original: vi.fn((_e: unknown, isFatal?: boolean) => {
      calls.push(isFatal ? 'original-fatal' : 'original');
    }),
    suppress: vi.fn(() => false),
    ...overrides,
  };
  return { d, calls, finishFlush: () => resolveFlush() };
}

describe('global JS error handler', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // React Native's default handler ends the app on a fatal error, so the error
  // span (and anything still queued for export) must go out first.
  it('a fatal error is reported and flushed before React Native gets it', async () => {
    const { d, calls, finishFlush } = deps();
    const err = new Error('boom');
    createGlobalErrorHandler(d)(err, true);
    expect(calls).toEqual(['report-fatal']);
    await Promise.resolve();
    expect(calls).toEqual(['report-fatal', 'flush']);
    expect(d.original).not.toHaveBeenCalled();
    finishFlush();
    await vi.runAllTimersAsync();
    expect(calls).toEqual(['report-fatal', 'flush', 'flushed', 'original-fatal']);
    expect(d.original).toHaveBeenCalledWith(err, true);
  });

  it('a flush that hangs (offline, slow network) can hold the crash only so long', async () => {
    const { d } = deps();
    createGlobalErrorHandler(d)(new Error('boom'), true);
    await vi.advanceTimersByTimeAsync(FATAL_FLUSH_TIMEOUT_MS - 1);
    expect(d.original).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(d.original).toHaveBeenCalledTimes(1);
  });

  it('a failing flush still hands the error on, once', async () => {
    const { d } = deps({ flush: vi.fn(() => Promise.reject(new Error('network'))) });
    createGlobalErrorHandler(d)(new Error('boom'), true);
    await vi.runAllTimersAsync();
    expect(d.original).toHaveBeenCalledTimes(1);
  });

  it('a flush that throws synchronously still hands the error on', async () => {
    const { d } = deps({
      flush: vi.fn(() => {
        throw new Error('sync');
      }),
    });
    createGlobalErrorHandler(d)(new Error('boom'), true);
    await vi.runAllTimersAsync();
    expect(d.original).toHaveBeenCalledTimes(1);
  });

  it('a non-fatal error is handed on at once, without a flush (unchanged)', () => {
    const { d, calls } = deps();
    createGlobalErrorHandler(d)(new Error('soft'), false);
    expect(calls).toEqual(['report', 'original']);
    expect(d.flush).not.toHaveBeenCalled();
  });

  it('a fatal error before Scout is running is handed on at once (nothing to flush)', () => {
    const { d } = deps({ report: vi.fn(() => false) });
    createGlobalErrorHandler(d)(new Error('early'), true);
    expect(d.original).toHaveBeenCalledTimes(1);
    expect(d.flush).not.toHaveBeenCalled();
  });

  it('a second fatal error during the flush is reported but not handed on twice', async () => {
    const { d, finishFlush } = deps();
    const handler = createGlobalErrorHandler(d);
    handler(new Error('first'), true);
    handler(new Error('second'), true);
    expect(d.report).toHaveBeenCalledTimes(2);
    finishFlush();
    await vi.runAllTimersAsync();
    expect(d.original).toHaveBeenCalledTimes(1);
    expect((d.original.mock.calls[0]![0] as Error).message).toBe('first');
  });

  it('errors raised by the SDK itself go straight on, unreported', () => {
    const { d } = deps({ suppress: vi.fn(() => true) });
    createGlobalErrorHandler(d)(new Error('sdk'), true);
    expect(d.report).not.toHaveBeenCalled();
    expect(d.original).toHaveBeenCalledTimes(1);
  });

  it('a reporting failure never stops the error reaching React Native', () => {
    const { d } = deps({
      report: vi.fn(() => {
        throw new Error('report broke');
      }),
    });
    createGlobalErrorHandler(d)(new Error('boom'), true);
    expect(d.original).toHaveBeenCalledTimes(1);
  });

  it('works without an original handler', async () => {
    const { d, finishFlush } = deps({ original: undefined });
    createGlobalErrorHandler(d)(new Error('boom'), true);
    finishFlush();
    await vi.runAllTimersAsync();
    expect(d.flush).toHaveBeenCalledTimes(1);
  });
});
