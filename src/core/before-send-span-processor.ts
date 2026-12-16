import type { Context } from '@opentelemetry/api';
import type { ReadableSpan, Span, SpanProcessor } from '@opentelemetry/sdk-trace-base';
import type { Attributes } from './types';

/**
 * Filters a span as it ends: returns the attributes it is exported with, or
 * null to drop it.
 */
export type SpanFilter = (span: Span) => Attributes | null;

let activeFilter: SpanFilter | null = null;
const owners = new WeakMap<object, SpanFilter>();
const outcomes = new WeakMap<object, Attributes | null>();

/**
 * Sets the filter for spans no Scout core claimed (the public tracer, other
 * libraries on the global provider). The core sets it when it is created,
 * after the providers it exports through already exist. Returns a function
 * that clears it, if it is still the one set. With two cores, the last one
 * created sets it; shutting that one down leaves no fallback (the other
 * core's filter isn't restored), so unclaimed spans go out unfiltered.
 */
export function setSpanFilter(filter: SpanFilter | null): () => void {
  activeFilter = filter;
  return () => {
    if (activeFilter === filter) activeFilter = null;
  };
}

/** Filters `span` with `filter` when it ends, whichever core set the default. */
export function claimSpan(span: object, filter: SpanFilter): void {
  owners.set(span, filter);
}

/**
 * The attributes an ended span was exported with, null if it was dropped, or
 * undefined if no filter ran on it (it never recorded, or no core is set).
 */
export function sentAttributesOf(span: object): Attributes | null | undefined {
  return outcomes.get(span);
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
    const filter = owners.get(span) ?? activeFilter;
    if (filter) {
      const sent = filter(span);
      outcomes.set(span, sent);
      if (!sent) {
        this.dropped.add(span);
        return;
      }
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
