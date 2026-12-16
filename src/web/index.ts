import {
  WebTracerProvider,
  BatchSpanProcessor,
  type SpanExporter,
} from '@opentelemetry/sdk-trace-web';
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { LoggerProvider, BatchLogRecordProcessor } from '@opentelemetry/sdk-logs';
import {
  createOtlpTraceExporter,
  createOtlpMetricExporter,
  createOtlpLogExporter,
} from '../core/otlp-exporter';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { trace, metrics } from '@opentelemetry/api';
import { logs } from '@opentelemetry/api-logs';
import {
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from '@opentelemetry/semantic-conventions';
import { Scout as ScoutCore, type WebViewBridgeOptions } from '../core/scout';
import { resolveConfig, resolveEndpoint, type ScoutConfig } from '../core/config';
import { wrapWithRetry } from '../core/retry-exporter';
import { GatedSpanExporter } from '../core/gated-span-exporter';
import { BeforeSendSpanProcessor } from '../core/before-send-span-processor';
import { buildOfflineWiring } from '../core/offline-wiring';
import {
  EnabledGate,
  GatedLogRecordProcessor,
  GatedSpanProcessor,
  gateExporter,
} from '../core/enabled-gate';
import type { Attributes, AttributeValue } from '../core/types';
import { ATTR } from '../core/attributes';
import { SCOPE_VERSION } from '../core/scope';
import { WebPlatform, isEmbeddedWebView } from './platform';
import { installTapTracker } from './instrumentations/tap';
import { installErrorTracker } from './instrumentations/error';
import { installLifecycleTracker } from './instrumentations/lifecycle';
import { installRouteTracker } from './instrumentations/route';
import { installStartupTracker } from './instrumentations/startup';
import { installLongTaskTracker } from './instrumentations/long-task';
import { installMemoryTracker } from './instrumentations/memory';
import { installWebVitalsTracker } from './instrumentations/web-vitals';
import { installNetworkTracker } from './instrumentations/network';
import { installCrashDetector } from './instrumentations/crash';
import { installConsoleCapture } from './instrumentations/console';
import { installAnrDetector } from './instrumentations/anr';
import { installFrameMetricsTracker } from './instrumentations/frame-metrics';
import { installBatteryTracker } from './instrumentations/battery';
import { emitScoutConfigLog, emitScoutUsageOnce } from '../core/telemetry';
import { installFrustrationTracker } from './instrumentations/frustration';
import { installScrollDepthTracker } from './instrumentations/scroll';
import { installPageStateTracker } from './instrumentations/page-states';
import { installCspViolationTracker } from './instrumentations/csp';
import { startPerformanceBuffer } from './performance-buffer';
export { ATTR } from '../core/attributes';
export { SPAN, BREADCRUMB_TYPE } from '../core/spans';
export { METRIC } from '../core/metrics';
export { ScoutCore };
export type {
  Attributes,
  AttributeValue,
  BeforeSendCallback,
  BeforeSendEvent,
  Breadcrumb,
  SeverityText,
} from '../core/types';
export type { ScoutConfig } from '../core/config';
export type { WebViewBridgeOptions } from '../core/scout';
let _instance: ScoutCore | null = null;
/** The core between construction and the end of bootstrap, so early runtime calls still reach it. */
let _bootingCore: ScoutCore | null = null;
/** A `setUserSampling` call made before `init()` constructed the core. */
let _pendingUserSampling: { value: boolean | null } | undefined;
/** A `setEnabled` call made before `init()` constructed the core; it wins over `config.enabled`. */
let _pendingEnabled: { value: boolean } | undefined;
const _disposers: Array<() => void> = [];
// Closed while a native host relays this page's spans, so the same span is
// not delivered twice. Assigned during initialize(); null before that.
let _traceGate: GatedSpanExporter<SpanExporter> | null = null;
export const Scout = {
  async initialize(config: ScoutConfig): Promise<void> {
    if (_instance) return;
    // A host app closes its WebView without pagehide, so the session marker
    // would report every routine close. Off there unless the integrator asks
    // for it. The effective config also feeds the core, so `Scout.instance
    // .config` and the scout.config log report what actually ran.
    config = {
      ...config,
      enableUncleanExitDetection:
        config.enableUncleanExitDetection ?? !isEmbeddedWebView(),
    };
    const resolved = resolveConfig(config);
    const endpoint = resolveEndpoint(resolved.endpoint, resolved.secure);
    const platform = new WebPlatform();
    const offline = buildOfflineWiring(platform, endpoint, resolved.offlineBuffer);
    const baseAttrs = await platform.collectResourceAttributes();
    const resource = resourceFromAttributes({
      [ATTR_SERVICE_NAME]: resolved.serviceName,
      [ATTR_SERVICE_VERSION]: resolved.serviceVersion,
      ...(resolved.environment ? { environment: resolved.environment } : {}),
      ...(resolved.applicationId
        ? { [ATTR.APPLICATION_ID]: resolved.applicationId }
        : {}),
      ...(resolved.buildId ? { [ATTR.APP_BUILD_ID]: resolved.buildId } : {}),
      ...baseAttrs,
      ...((resolved.resourceAttributes as Record<string, any>) ?? {}),
      // Last: the SDK's own version must not be shadowable by integrator
      // resource attributes — the backend uses it to attribute every signal.
      [ATTR.SCOUT_REACT_VERSION]: SCOPE_VERSION,
    });
    const headers = resolved.headers ?? {};
    // The kill switch's pipeline half. Innermost on the exporters, so a closed
    // gate never reaches the network, the retry layer or the offline buffer.
    const gate = new EnabledGate(_pendingEnabled?.value ?? resolved.enabled);
    const traceExporter = wrapWithRetry(
      gateExporter(
        createOtlpTraceExporter({
          url: `${endpoint}/v1/traces`,
          headers,
          timeoutMillis: resolved.exportTimeoutMs,
        }),
        gate,
      ),
      resolved.exportRetry,
      { ...offline.hooks.traces, debug: !!resolved.debug, label: 'traces' },
    );
    // Wrapped outside the retry layer: a relayed span should be dropped
    // outright, not retried or spilled into the offline buffer.
    const gatedTraceExporter = new GatedSpanExporter(traceExporter);
    _traceGate = gatedTraceExporter;
    const traceProvider = new WebTracerProvider({
      resource,
      spanProcessors: [
        new GatedSpanProcessor(
          new BeforeSendSpanProcessor(
            new BatchSpanProcessor(gatedTraceExporter, {
              scheduledDelayMillis: resolved.traceExportIntervalMs,
              maxQueueSize: resolved.traceMaxQueueSize,
              maxExportBatchSize: resolved.traceMaxExportBatchSize,
              exportTimeoutMillis: resolved.exportTimeoutMs,
            }),
          ),
          gate,
        ),
      ],
    });
    traceProvider.register();
    trace.setGlobalTracerProvider(traceProvider);
    const metricExporter = wrapWithRetry(
      gateExporter(
        createOtlpMetricExporter({
          url: `${endpoint}/v1/metrics`,
          headers,
          timeoutMillis: resolved.exportTimeoutMs,
        }),
        gate,
      ),
      resolved.exportRetry,
      { ...offline.hooks.metrics, debug: !!resolved.debug, label: 'metrics' },
    );
    const meterProvider = new MeterProvider({
      resource,
      readers: [
        new PeriodicExportingMetricReader({
          exporter: metricExporter,
          exportIntervalMillis: resolved.metricExportIntervalMs,
          exportTimeoutMillis: Math.min(
            resolved.exportTimeoutMs,
            resolved.metricExportIntervalMs,
          ),
        }),
      ],
    });
    metrics.setGlobalMeterProvider(meterProvider);
    const logExporter = wrapWithRetry(
      gateExporter(
        createOtlpLogExporter({
          url: `${endpoint}/v1/logs`,
          headers,
          timeoutMillis: resolved.exportTimeoutMs,
        }),
        gate,
      ),
      resolved.exportRetry,
      { ...offline.hooks.logs, debug: !!resolved.debug, label: 'logs' },
    );
    const loggerProvider = new LoggerProvider({
      resource,
      processors: [
        new GatedLogRecordProcessor(
          new BatchLogRecordProcessor(logExporter, {
            scheduledDelayMillis: resolved.logExportScheduledDelayMs,
            maxQueueSize: resolved.logMaxQueueSize,
            maxExportBatchSize: resolved.logMaxExportBatchSize,
            exportTimeoutMillis: resolved.exportTimeoutMs,
          }),
          gate,
        ),
      ],
    });
    logs.setGlobalLoggerProvider(loggerProvider);
    const core = new ScoutCore(config, platform);
    _bootingCore = core;
    if (_pendingUserSampling) {
      core.setUserSampling(_pendingUserSampling.value);
      _pendingUserSampling = undefined;
    }
    if (_pendingEnabled) {
      core.setEnabled(_pendingEnabled.value);
      _pendingEnabled = undefined;
    }
    gate.bind(core);
    gate.setExporting(core.enabled);
    // The offline buffer POSTs on its own, outside the exporters.
    const drainOffline = () => {
      if (gate.exporting) void offline.drainAll(headers);
    };
    // The unclean-exit marker is armed only while enabled, so a page that
    // loads disabled leaves the previous page's marker for a later enabled
    // load to report.
    let disposeCrashDetector: (() => void) | null = null;
    const startCrashDetector = () => {
      if (disposeCrashDetector || !resolved.enableUncleanExitDetection) return;
      try {
        disposeCrashDetector = installCrashDetector(core);
      } catch (e) {
        if (resolved.debug)
          console.warn('[scout] failed to install installCrashDetector', e);
      }
    };
    const stopCrashDetector = () => {
      const dispose = disposeCrashDetector;
      disposeCrashDetector = null;
      dispose?.();
    };
    _disposers.push(stopCrashDetector);
    core.onEnabledChange(async (enabled) => {
      if (enabled) {
        gate.setExporting(true);
        drainOffline();
        startCrashDetector();
        return;
      }
      // What was recorded while enabled still goes out; then nothing does.
      await Promise.allSettled([
        traceProvider.forceFlush(),
        meterProvider.forceFlush(),
        loggerProvider.forceFlush(),
      ]);
      gate.setExporting(false);
      stopCrashDetector();
    });
    try {
      await core.bootstrap();
    } finally {
      _bootingCore = null;
    }
    _instance = core;
    // A host that injected its bridge before the page finished booting had
    // its call parked; apply it now, gate included.
    const pending = (
      Scout as unknown as {
        _pendingWebViewBridge?: WebViewBridgeOptions;
      }
    )._pendingWebViewBridge;
    if (pending) {
      core.setWebViewBridge(pending);
      gatedTraceExporter.setOpen(!ScoutCore.isRelaying(pending));
      (
        Scout as unknown as {
          _pendingWebViewBridge?: unknown;
        }
      )._pendingWebViewBridge = undefined;
    }
    drainOffline();
    if (typeof document !== 'undefined') {
      const onVisible = () => {
        if (document.visibilityState === 'visible') drainOffline();
      };
      document.addEventListener('visibilitychange', onVisible);
      _disposers.push(() => document.removeEventListener('visibilitychange', onVisible));
    }
    if (typeof window !== 'undefined') {
      const onOnline = () => drainOffline();
      window.addEventListener('online', onOnline);
      _disposers.push(() => window.removeEventListener('online', onOnline));
    }
    // One failing installer must not abort the rest of initialize(): a
    // synchronous throw here used to leave `_providers` unset, so flush() and
    // shutdown() became no-ops and every later instrumentation was skipped.
    const mount = (label: string, install: () => () => void) => {
      try {
        _disposers.push(install());
      } catch (e) {
        if (resolved.debug) console.warn('[scout] failed to install', label, e);
      }
    };
    if (resolved.enableErrorTracking)
      mount('installErrorTracker', () => installErrorTracker(core));
    if (resolved.enableLifecycleTracking)
      mount('installLifecycleTracker', () =>
        installLifecycleTracker(core, () => Scout.flush()),
      );
    if (resolved.enableStartupTracking)
      mount('installStartupTracker', () => installStartupTracker(core));
    if (resolved.enableAutoTapTracking) {
      mount('installTapTracker', () => installTapTracker(core));
      mount('installFrustrationTracker', () => installFrustrationTracker(core));
    }
    if (resolved.enableLongTaskDetection) {
      mount('installLongTaskTracker', () =>
        installLongTaskTracker(core, resolved.longTaskThresholdMs, {
          frozenFrameMaxMs: resolved.frozenFrameMaxMs,
        }),
      );
    }
    if (resolved.enableMemoryMetrics)
      mount('installMemoryTracker', () =>
        installMemoryTracker(core, resolved.vitalsCollectionIntervalSeconds * 1000),
      );
    if (resolved.enableFrameMetrics)
      mount('installFrameMetricsTracker', () => installFrameMetricsTracker(core));
    if (resolved.enableWebVitals)
      mount('installWebVitalsTracker', () => installWebVitalsTracker(core));
    if (resolved.enableBatteryTracking)
      mount('installBatteryTracker', () => installBatteryTracker(core));
    if (resolved.enableAnrDetection)
      mount('installAnrDetector', () =>
        installAnrDetector(core, resolved.anrThresholdMs),
      );
    if (resolved.enableNetworkTracking) {
      mount('startPerformanceBuffer', () => startPerformanceBuffer());
      mount('installNetworkTracker', () => installNetworkTracker(core));
    }
    if (resolved.captureConsole)
      mount('installConsoleCapture', () => installConsoleCapture(core));
    if (resolved.enableRouteTracking)
      mount('installRouteTracker', () => installRouteTracker(core));
    if (core.enabled) startCrashDetector();
    mount('installScrollDepthTracker', () => installScrollDepthTracker(core));
    mount('installPageStateTracker', () => installPageStateTracker(core));
    if (resolved.enableErrorTracking)
      mount('installCspViolationTracker', () => installCspViolationTracker(core));
    try {
      emitScoutConfigLog(core);
    } catch {}
    (Scout as any)._providers = { traceProvider, meterProvider, loggerProvider };
  },
  get isInitialized(): boolean {
    return _instance !== null;
  },
  get sessionId(): string | null {
    return _instance?.sessionId ?? null;
  },
  get userId(): string | null {
    return _instance?.userId ?? null;
  },
  get tracer() {
    return _instance?.otelTracer;
  },
  get instance(): ScoutCore | null {
    return _instance;
  },
  logEvent(name: string, attributes?: Attributes): void {
    if (_instance) emitScoutUsageOnce(_instance, 'logEvent');
    _instance?.logEvent(name, attributes);
  },
  /**
   * Adopt a native host's session so an embedded WebView and the app around
   * it report as one session. Safe to call before `initialize()` — the call
   * is parked and applied once the SDK is up, which is what lets a host
   * inject its bridge the moment the page starts loading.
   *
   * See {@link WebViewBridgeOptions} for the three modes. In short: pass
   * `sessionId` + `anonymousId` alone for unified sessions with no
   * duplication, and add `send` + `relay: true` only when the WebView cannot
   * reach the collector on its own.
   */
  setWebViewBridge(bridge: WebViewBridgeOptions): void {
    if (_instance) {
      _instance.setWebViewBridge(bridge);
      _traceGate?.setOpen(!ScoutCore.isRelaying(bridge));
    } else {
      (
        Scout as unknown as {
          _pendingWebViewBridge?: WebViewBridgeOptions;
        }
      )._pendingWebViewBridge = bridge;
    }
  },
  /**
   * Whether the page is still exporting spans over HTTP. False once a host
   * has taken over delivery via `setWebViewBridge({ send, relay: true })`.
   * Exposed for host-side diagnostics — the bridge is easy to mis-wire and
   * silently lossy when it is.
   */
  get isExportingSpans(): boolean {
    return _traceGate?.isOpen ?? true;
  },
  addBreadcrumb(type: string, message: string): void {
    _instance?.addBreadcrumb(type, message);
  },
  reportError(
    error: unknown,
    opts?: {
      handled?: boolean;
      library?: string;
    },
  ): void {
    if (_instance) emitScoutUsageOnce(_instance, 'reportError');
    _instance?.reportError(error, opts);
  },
  setUser(id: string, attributes?: Attributes): void {
    if (_instance) emitScoutUsageOnce(_instance, 'setUser');
    _instance?.setUser(id, attributes);
  },
  clearUser(): void {
    _instance?.clearUser();
  },
  /**
   * Per-user sampling decided by your app, typically from your own remote
   * config. `true` keeps this user's sessions, `false` drops their spans
   * (logs and metrics still flow), and `null` falls back to
   * `sessionSampleRate`. The value applies from the next session start,
   * never mid-session, and is persisted. A call made before `init()`
   * completes is held and applied before the first session is decided.
   */
  setUserSampling(value: boolean | null): void {
    const target = _instance ?? _bootingCore;
    if (target) target.setUserSampling(value);
    else _pendingUserSampling = { value };
  },

  /**
   * The runtime kill switch. `false` flushes what was already recorded, ends
   * the session and then drops everything (errors included) until switched
   * back on; `true` starts a fresh session. Not persisted: pass `enabled` to
   * `initialize()` on every load. A call made before `initialize()` is held
   * and wins over `config.enabled`. Resolves once the transition has finished.
   */
  setEnabled(value: boolean): Promise<void> {
    const target = _instance ?? _bootingCore;
    if (target) return target.setEnabled(value);
    if (typeof value === 'boolean') _pendingEnabled = { value };
    return Promise.resolve();
  },
  /**
   * Whether RUM is switched on. Before `initialize()` it reports a held
   * `setEnabled` value, else `true`.
   */
  get enabled(): boolean {
    const target = _instance ?? _bootingCore;
    if (target) return target.enabled;
    return _pendingEnabled?.value ?? true;
  },
  setAccount(id: string, name?: string): void {
    if (_instance) emitScoutUsageOnce(_instance, 'setAccount');
    _instance?.setAccount(id, name);
  },
  clearAccount(): void {
    _instance?.clearAccount();
  },
  setFeatureFlag(name: string, value: AttributeValue): void {
    if (_instance) emitScoutUsageOnce(_instance, 'setFeatureFlag');
    _instance?.setFeatureFlag(name, value);
  },
  clearFeatureFlags(): void {
    _instance?.clearFeatureFlags();
  },
  addTiming(name: string): void {
    if (_instance) emitScoutUsageOnce(_instance, 'addTiming');
    _instance?.addTiming(name);
  },
  startVital(name: string, description?: string): void {
    if (_instance) emitScoutUsageOnce(_instance, 'startVital');
    _instance?.startVital(name, description);
  },
  endVital(name: string): void {
    if (_instance) emitScoutUsageOnce(_instance, 'endVital');
    _instance?.endVital(name);
  },
  recordOperationStep(
    name: string,
    stepType: 'start' | 'update' | 'retry' | 'end',
    opts?: {
      key?: string;
      failureReason?: 'error' | 'abandoned' | 'other';
    },
  ): void {
    if (_instance) emitScoutUsageOnce(_instance, 'recordOperationStep');
    _instance?.recordOperationStep(name, stepType, opts);
  },
  logDebug(message: string, attributes?: Attributes): void {
    _instance?.logDebug(message, attributes);
  },
  logInfo(message: string, attributes?: Attributes): void {
    _instance?.logInfo(message, attributes);
  },
  logWarning(message: string, attributes?: Attributes): void {
    _instance?.logWarning(message, attributes);
  },
  logError(message: string, attributes?: Attributes): void {
    _instance?.logError(message, attributes);
  },
  async flush(): Promise<void> {
    const p = (Scout as any)._providers;
    if (!p) return;
    await Promise.allSettled([
      p.traceProvider.forceFlush(),
      p.meterProvider.forceFlush(),
      p.loggerProvider.forceFlush(),
    ]);
  },
  async shutdown(): Promise<void> {
    for (const d of _disposers.splice(0)) d();
    const p = (Scout as any)._providers;
    if (p) {
      await Promise.allSettled([
        p.traceProvider.shutdown(),
        p.meterProvider.shutdown(),
        p.loggerProvider.shutdown(),
      ]);
    }
    await _instance?.shutdown();
    _instance = null;
    _pendingUserSampling = undefined;
    _pendingEnabled = undefined;
    _traceGate = null;
  },
};
export default Scout;
if (typeof globalThis !== 'undefined' && typeof window !== 'undefined') {
  try {
    (
      window as unknown as {
        Scout?: typeof Scout;
      }
    ).Scout = Scout;
  } catch {}
}
