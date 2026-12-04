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
 *
 * The delay is deliberate: for up to that long the app keeps running after
 * the fatal error (a render error leaves the screen blank, timers still fire)
 * before React Native ends it.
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
  // Cleared once it is handed on: React Native doesn't always end the app (a
  // dismissed red screen in development, an app handler that shows an error
  // screen), and later fatal errors must still reach it.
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
      handingOnFatal = false;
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

/**
 * The flush for a fatal error. Traces go first and alone, so the error span
 * isn't competing with metrics and logs inside the timeout. While any such
 * flush runs (`mode.active` > 0), the exporters don't back off: a failed
 * export goes straight to the offline buffer (when enabled) instead of
 * waiting out a retry the app won't live to make. A count, not a flag: a
 * flush that timed out can still be running when the next fatal error starts
 * another, and its end must not turn retries back on for that one. A batch
 * already waiting out a retry delay keeps waiting; only batches exported from
 * here on skip it, the error span's among them.
 */
export function createFatalFlush(deps: {
  mode: { active: number };
  flushTraces(): Promise<unknown>;
  flushOthers(): Promise<unknown>;
}): () => Promise<void> {
  return async () => {
    deps.mode.active += 1;
    try {
      try {
        await deps.flushTraces();
      } catch {}
      try {
        await deps.flushOthers();
      } catch {}
    } finally {
      deps.mode.active -= 1;
    }
  };
}
