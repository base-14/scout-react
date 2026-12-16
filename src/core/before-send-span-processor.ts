import type { Context } from '@opentelemetry/api';
import type { ReadableSpan, Span, SpanProcessor } from '@opentelemetry/sdk-trace-base';

/** Filters a span as it ends; false drops it. */
export type SpanFilter = (span: Span) => boolean;

let activeFilter: SpanFilter | null = null;

/**
 * Sets the filter every `BeforeSendSpanProcessor` runs. The Scout core sets
 * it when it is created, after the providers it exports through already
 * exist; null clears it.
 */
export function setSpanFilter(filter: SpanFilter | null): void {
  activeFilter = filter;
}

/**
 * Runs `beforeSend` on every span once, as it ends, and keeps a span it drops
 * from reaching the exporter.
 *
 * `onEnding` runs inside `span.end()` before the span is frozen, so the filter
 * sees, and can change, every attribute the span will be exported with:
 * values set while a page view was open, an HTTP call's status, and spans an
 * app creates itself. A dropped span still existed while it was open, so the
 * spans recorded under it keep its trace and parent; only it isn't exported.
 */
export class BeforeSendSpanProcessor implements SpanProcessor {
  private readonly dropped = new WeakSet<ReadableSpan>();

  constructor(private readonly inner: SpanProcessor) {}

  onStart(span: Span, parentContext: Context): void {
    this.inner.onStart(span, parentContext);
  }

  onEnding(span: Span): void {
    if (activeFilter && !activeFilter(span)) {
      this.dropped.add(span);
      return;
    }
    this.inner.onEnding?.(span);
  }

  onEnd(span: ReadableSpan): void {
    if (this.dropped.has(span)) return;
    this.inner.onEnd(span);
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush();
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }
}
