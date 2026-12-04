import { describe, it, expect } from 'vitest';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { buildOfflineWiring } from './offline-wiring';
import { SCOPE_NAME } from './scope';

function realSpan() {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  provider.getTracer(SCOPE_NAME).startSpan('error').end();
  return exporter.getFinishedSpans()[0]!;
}

// A fatal error's flush waits on this hook: it must resolve only once the
// batch is in storage, or the app can end before it is written.
describe('offline wiring', () => {
  it('resolves the trace hook only after the batch is stored', async () => {
    let release!: () => void;
    const stored: string[] = [];
    const storage = {
      getItem: async () => null,
      setItem: (key: string) =>
        new Promise<void>((r) => {
          release = () => {
            stored.push(key);
            r();
          };
        }),
      removeItem: async () => {},
    };
    const wiring = buildOfflineWiring(storage as never, 'https://x', {
      enabled: true,
      maxItems: { traces: 10, metrics: 10, logs: 10 },
    });
    let done = false;
    const p = Promise.resolve(
      wiring.hooks.traces.onFailedAfterRetries!([realSpan()]),
    ).then(() => {
      done = true;
    });
    for (let i = 0; i < 5 && !release; i++) await Promise.resolve();
    expect(done).toBe(false);
    release?.();
    await p;
    expect(done).toBe(true);
    expect(stored).toHaveLength(1);
  });
});
