/**
 * The global JS error handler (`ErrorUtils.setGlobalHandler`).
 *
 * On a fatal error React Native's own handler ends the app (Android throws a
 * JavascriptException, iOS raises an NSException), so the `error` span — the
 * only report with the Hermes stack and `scout.ota.id` — and everything else
 * still queued for export would die with it, leaving just a native crash
 * report that can't be symbolicated. So a fatal error is reported, the queue is
 * flushed, and only then handed to React Native: bounded by a timeout, so an
 * offline or slow network delays the crash by at most that long. Non-fatal
 * errors are handed on at once, as before. The same approach as Sentry's
 * React Native SDK.
 */

/** Longest a fatal error waits for the flush before React Native gets it. */
export const FATAL_FLUSH_TIMEOUT_MS = 2000;

export interface GlobalErrorHandlerDeps {
  /**
   * Reports the error; true when a running Scout took it, false when it was
   * only buffered for later (nothing to flush yet).
   */
  report(error: unknown, isFatal: boolean): boolean;
  /** Exports everything queued (traces, metrics, logs). */
  flush(): Promise<unknown>;
  /** The handler that was installed before Scout's (React Native's). */
  original?: (error: unknown, isFatal?: boolean) => void;
  /** True while the SDK itself is running code whose errors must not be reported. */
  suppress(): boolean;
  timeoutMs?: number;
}

export function createGlobalErrorHandler(
  deps: GlobalErrorHandlerDeps,
): (error: unknown, isFatal?: boolean) => void {
  // A fatal error being flushed: React Native gets it once the flush ends, and
  // a second fatal error in the meantime must not end the app a second way.
  let handingOnFatal = false;
  return (error, isFatal) => {
    const forward = () => {
      try {
        deps.original?.(error, isFatal);
      } catch {}
    };
    if (deps.suppress()) {
      forward();
      return;
    }
    let reported = false;
    try {
      reported = deps.report(error, !!isFatal);
    } catch {}
    if (!isFatal || !reported) {
      forward();
      return;
    }
    if (handingOnFatal) return;
    handingOnFatal = true;
    let done = false;
    const handOn = () => {
      if (done) return;
      done = true;
      forward();
    };
    const timer = setTimeout(handOn, deps.timeoutMs ?? FATAL_FLUSH_TIMEOUT_MS);
    Promise.resolve()
      .then(() => deps.flush())
      .catch(() => {})
      .then(() => {
        clearTimeout(timer);
        handOn();
      });
  };
}
