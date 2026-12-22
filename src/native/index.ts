import { BasicTracerProvider, BatchSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { LoggerProvider, BatchLogRecordProcessor } from '@opentelemetry/sdk-logs';
import {
  createOtlpTraceExporter,
  createOtlpMetricExporter,
  createOtlpLogExporter,
  sendOtlpJsonXhr,
} from '../core/otlp-exporter';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { trace, metrics } from '@opentelemetry/api';
import { logs } from '@opentelemetry/api-logs';
import {
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from '@opentelemetry/semantic-conventions';
import { Scout as ScoutCore } from '../core/scout';
import {
  resolveConfig,
  resolveEndpoint,
  type ScoutConfig,
  type ResolvedConfig,
} from '../core/config';
import type { BreadcrumbManager } from '../core/breadcrumb-manager';
import { wrapWithRetry } from '../core/retry-exporter';
import { createReleaseTracers } from '../core/release-tracers';
import { BeforeSendSpanProcessor } from '../core/before-send-span-processor';
import { HeldOtaId } from '../core/ota-id';
import { createFatalFlush, createGlobalErrorHandler } from './fatal-handler';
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
import { SPAN, BREADCRUMB_TYPE } from '../core/spans';
import { NativePlatform } from './platform';
import { installNativeRejectionTracker } from './instrumentations/error';
import { installNativeLifecycleTracker } from './instrumentations/lifecycle';
import { installNativeNetworkTracker } from './instrumentations/network';
import { installNativeNavigationTracker } from './instrumentations/navigation';
import { installNativeCrashDetector } from './instrumentations/crash';
import { clearSavedAnrReports, installNativeAnrDetector } from './instrumentations/anr';
import { installNativeMemoryTracker } from './instrumentations/memory';
import { installNativeCpuTracker } from './instrumentations/cpu';
import { installOrientationTracker } from './instrumentations/orientation';
import { installBatteryDischargeTracker } from './instrumentations/battery-discharge';
import { installNativeFrameMetricsTracker } from './instrumentations/frame-metrics';
import { installNativeConsoleCapture } from './instrumentations/console';
import { installNativeScrollTracker } from './instrumentations/scroll';
import { installNativeTapTracker } from './instrumentations/tap';
import { installNativeCrashReader } from './instrumentations/native-crash';
import { installUiHangDetector } from './instrumentations/ui-hang';
import { installNativeContextTracker } from './instrumentations/context';
import { installCrashUserContext } from './crash-user-context';
import { emitScoutConfigLog, emitScoutUsageOnce } from '../core/telemetry';
import { ScoutRootBoundary } from './error-boundary';
import { withSuppression, isSuppressingSdkErrors } from './soft-load';
export { ATTR } from '../core/attributes';
export { SPAN, BREADCRUMB_TYPE } from '../core/spans';
export { METRIC } from '../core/metrics';
export { ScoutCore };
export { ScoutTouchBoundary } from './touch-boundary';
export { useScoutScrollTracking } from './scroll-observer';
export { ScoutErrorBoundary, ScoutRootBoundary } from './error-boundary';
export type {
  Attributes,
  AttributeValue,
  BeforeSendCallback,
  BeforeSendEvent,
  Breadcrumb,
  SeverityText,
} from '../core/types';
export type { ScoutConfig } from '../core/config';
let _instance: ScoutCore | null = null;
/** The core between construction and the end of bootstrap, so early runtime calls still reach it. */
let _bootingCore: ScoutCore | null = null;
/** A `setUserSampling` call made before `init()` constructed the core. */
let _pendingUserSampling: { value: boolean | null } | undefined;
/** A `setEnabled` call made before `init()` constructed the core; it wins over `config.enabled`. */
let _pendingEnabled: { value: boolean } | undefined;
/** Fatal-error flushes running now: exporters don't back off while any is. */
const _fatalExport = { active: 0 };
/** A `setOtaId` call made before `init()` constructed the core; an ID wins over `config.otaId`, a clear doesn't erase it. */
const _heldOtaId = new HeldOtaId();
const _disposers: Array<() => void> = [];
const _pendingNavigationRefs: any[] = [];
interface BufferedError {
  error: unknown;
  isFatal: boolean;
}

async function readNativeProcessStartMs(): Promise<number | null> {
  try {
    const ExpoModules = withSuppression(() => require('expo-modules-core'));
    const mod = ExpoModules?.requireOptionalNativeModule?.('ScoutCrash');
    if (typeof mod?.getProcessStartTimeMillis !== 'function') return null;
    const v = await mod.getProcessStartTimeMillis();
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}
export const Scout = {
  async initialize(config: ScoutConfig): Promise<void> {
    if (_instance) return;
    const g: any = globalThis as any;
    const ErrorUtils = g.ErrorUtils;
    const originalHandler = ErrorUtils?.getGlobalHandler?.();
    const earlyBuffer: BufferedError[] = [];
    let installedEarlyHandler = false;
    const wantsErrorTracking = config.enableErrorTracking !== false;
    if (ErrorUtils?.setGlobalHandler && wantsErrorTracking) {
      ErrorUtils.setGlobalHandler(
        createGlobalErrorHandler({
          suppress: isSuppressingSdkErrors,
          report: (error, isFatal) => {
            if (!_instance) {
              earlyBuffer.push({ error, isFatal });
              return false;
            }
            if (isFatal) _instance.reportUncaught(error);
            else _instance.reportError(error, { handled: false });
            return true;
          },
          // A fatal error is handed on only after this (or the timeout), so the
          // error span leaves the device, or reaches the offline buffer, before
          // React Native ends the app.
          flush: createFatalFlush({
            mode: _fatalExport,
            flushTraces: async () =>
              (Scout as any)._providers?.traceProvider.forceFlush(),
            flushOthers: async () => {
              const p = (Scout as any)._providers;
              if (!p) return;
              await Promise.allSettled([
                p.meterProvider.forceFlush(),
                p.loggerProvider.forceFlush(),
              ]);
            },
          }),
          original: originalHandler,
        }),
      );
      installedEarlyHandler = true;
    }
    const resolved = resolveConfig(config);
    const endpoint = resolveEndpoint(resolved.endpoint, resolved.secure);
    const platform = new NativePlatform();
    const offline = buildOfflineWiring(platform, endpoint, resolved.offlineBuffer);
    const meta = platform.readAppMetadata
      ? await platform.readAppMetadata()
      : { version: null, build: null, bundleId: null };
    if (config.serviceVersion === undefined && meta.version) {
      resolved.serviceVersion = meta.build
        ? `${meta.version}+${meta.build}`
        : meta.version;
    }
    const baseAttrs = await platform.collectResourceAttributes();
    const appAttrs: Record<string, string> = {};
    if (meta.version) appAttrs[ATTR.APP_VERSION] = meta.version;
    if (meta.build) appAttrs[ATTR.APP_BUILD] = meta.build;
    if (meta.bundleId) appAttrs[ATTR.APP_BUNDLE_ID] = meta.bundleId;
    const resource = resourceFromAttributes({
      [ATTR_SERVICE_NAME]: resolved.serviceName,
      [ATTR_SERVICE_VERSION]: resolved.serviceVersion,
      ...(resolved.environment ? { environment: resolved.environment } : {}),
      ...(resolved.applicationId
        ? { [ATTR.APPLICATION_ID]: resolved.applicationId }
        : {}),
      ...(resolved.buildId ? { [ATTR.APP_BUILD_ID]: resolved.buildId } : {}),
      ...appAttrs,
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
          // XHR, not fetch: an export finishes during a main-thread hang.
          send: sendOtlpJsonXhr,
        }),
        gate,
      ),
      resolved.exportRetry,
      {
        ...offline.hooks.traces,
        debug: !!resolved.debug,
        label: 'traces',
        retryAllowed: () => _fatalExport.active === 0,
      },
    );
    const spanProcessors = [
      new GatedSpanProcessor(
        new BeforeSendSpanProcessor(
          new BatchSpanProcessor(traceExporter, {
            scheduledDelayMillis: resolved.traceExportIntervalMs,
            maxQueueSize: resolved.traceMaxQueueSize,
            maxExportBatchSize: resolved.traceMaxExportBatchSize,
            exportTimeoutMillis: resolved.exportTimeoutMs,
          }),
        ),
        gate,
      ),
    ];
    const traceProvider = new BasicTracerProvider({ resource, spanProcessors });
    trace.setGlobalTracerProvider(traceProvider);
    const metricExporter = wrapWithRetry(
      gateExporter(
        createOtlpMetricExporter({
          url: `${endpoint}/v1/metrics`,
          headers,
          timeoutMillis: resolved.exportTimeoutMs,
          send: sendOtlpJsonXhr,
        }),
        gate,
      ),
      resolved.exportRetry,
      {
        ...offline.hooks.metrics,
        debug: !!resolved.debug,
        label: 'metrics',
        retryAllowed: () => _fatalExport.active === 0,
      },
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
          send: sendOtlpJsonXhr,
        }),
        gate,
      ),
      resolved.exportRetry,
      {
        ...offline.hooks.logs,
        debug: !!resolved.debug,
        label: 'logs',
        retryAllowed: () => _fatalExport.active === 0,
      },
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
    (Scout as any)._providers = { traceProvider, meterProvider, loggerProvider };
    const core = new ScoutCore(config, platform);
    // A crash replayed after an app update is labelled with the release that
    // crashed, through the same span pipeline. Only for a version the SDK
    // derived from the app's metadata, never one the app chose.
    const derivedServiceVersion =
      config.serviceVersion === undefined &&
      !!meta.version &&
      resource.attributes[ATTR_SERVICE_VERSION] === resolved.serviceVersion;
    if (derivedServiceVersion) {
      core.useReleaseTracers(createReleaseTracers(resource, spanProcessors));
    }
    // From here on, runtime calls reach the core instead of being held.
    _bootingCore = core;
    if (_pendingUserSampling) {
      core.setUserSampling(_pendingUserSampling.value);
      _pendingUserSampling = undefined;
    }
    if (_pendingEnabled) {
      core.setEnabled(_pendingEnabled.value);
      _pendingEnabled = undefined;
    }
    _heldOtaId.applyTo(core);
    gate.bind(core);
    gate.setExporting(core.enabled);
    const nativeStartMs = await readNativeProcessStartMs();
    core.processStartedAtMs = nativeStartMs;
    // The offline buffer POSTs on its own, outside the exporters.
    const drainOffline = () => {
      if (gate.exporting) void offline.drainAll(headers);
    };
    // Both read or arm crash state that must not be touched while disabled:
    // installed at the first enabled point, so a launch that starts disabled
    // keeps the previous run's pending reports and marker until then.
    let disposeCrashDetector: (() => void) | null = null;
    let crashReaderRan = false;
    const startCrashCapture = async () => {
      if (!disposeCrashDetector) {
        disposeCrashDetector = await installNativeCrashDetector(core);
        if (!core.enabled) stopCrashCapture();
      }
      if (!crashReaderRan && core.enabled) {
        crashReaderRan = true;
        // A report is deleted once its span is exported: one whose launch
        // dies first is sent again, with the same crash.report_id.
        void installNativeCrashReader(core, undefined, {
          flushTraces: () => traceProvider.forceFlush(),
          ackOnExportFailure: resolved.offlineBuffer.enabled,
        });
      }
    };
    const stopCrashCapture = () => {
      const dispose = disposeCrashDetector;
      disposeCrashDetector = null;
      dispose?.();
    };
    _disposers.push(stopCrashCapture);
    // The ANR watchdog saves reports to disk and its install replays earlier
    // ones: like crash capture, it runs only while enabled, from the first
    // enabled point after the session context is pushed (anrReady).
    let disposeAnr: (() => void) | null = null;
    let anrStarting: Promise<void> | null = null;
    let anrReady = false;
    const startAnr = async () => {
      if (!resolved.enableAnrDetection || !anrReady || disposeAnr || anrStarting) return;
      if (!core.enabled) return;
      anrStarting = (async () => {
        disposeAnr = await installNativeAnrDetector(core, resolved.anrThresholdMs, {
          flushTraces: () => traceProvider.forceFlush(),
          ackOnExportFailure: resolved.offlineBuffer.enabled,
        });
      })();
      try {
        await anrStarting;
      } finally {
        anrStarting = null;
      }
      if (!core.enabled) stopAnr();
    };
    const stopAnr = () => {
      const dispose = disposeAnr;
      disposeAnr = null;
      dispose?.();
    };
    _disposers.push(stopAnr);
    core.onEnabledChange(async (enabled) => {
      if (enabled) {
        gate.setExporting(true);
        drainOffline();
        await startCrashCapture();
        await startAnr();
        return;
      }
      // What was recorded while enabled still goes out; then nothing does.
      await Promise.allSettled([
        traceProvider.forceFlush(),
        meterProvider.forceFlush(),
        loggerProvider.forceFlush(),
      ]);
      gate.setExporting(false);
      stopCrashCapture();
      stopAnr();
    });
    try {
      await core.bootstrap();
    } finally {
      _bootingCore = null;
    }
    _instance = core;
    drainOffline();
    if (resolved.enableLifecycleTracking) {
      let lastState: string | undefined;
      try {
        const RN = require('react-native');
        const sub = RN?.AppState?.addEventListener?.('change', (state: string) => {
          if (lastState !== 'active' && state === 'active') {
            drainOffline();
          }
          lastState = state;
        });
        if (sub?.remove) _disposers.push(() => sub.remove());
      } catch {}
    }
    while (_pendingNavigationRefs.length > 0) {
      const navRef = _pendingNavigationRefs.shift();
      try {
        const dispose = installNativeNavigationTracker(core, navRef);
        _disposers.push(dispose);
      } catch {}
    }
    while (earlyBuffer.length > 0) {
      const item = earlyBuffer.shift()!;
      try {
        if (item.isFatal) core.reportUncaught(item.error);
        else core.reportError(item.error, { handled: false });
      } catch {}
    }
    if (resolved.enableErrorTracking)
      _disposers.push(installNativeRejectionTracker(core));
    if (resolved.enableLifecycleTracking)
      _disposers.push(installNativeLifecycleTracker(core, () => Scout.flush()));
    if (resolved.enableNetworkTracking)
      _disposers.push(installNativeNetworkTracker(core));
    const vitalsIntervalMs = resolved.vitalsCollectionIntervalSeconds * 1000;
    if (resolved.enableMemoryMetrics)
      _disposers.push(installNativeMemoryTracker(core, vitalsIntervalMs));
    if (resolved.enableCpuMetrics)
      _disposers.push(installNativeCpuTracker(core, vitalsIntervalMs));
    _disposers.push(installOrientationTracker(core));
    if (resolved.enableBatteryTracking)
      _disposers.push(installBatteryDischargeTracker(core, vitalsIntervalMs));
    if (resolved.enableFrameMetrics)
      _disposers.push(
        installNativeFrameMetricsTracker(
          core,
          resolved.longTaskThresholdMs,
          vitalsIntervalMs,
          {
            frozenFrameMaxMs: resolved.frozenFrameMaxMs,
          },
        ),
      );
    if (resolved.captureConsole) _disposers.push(installNativeConsoleCapture(core));
    _disposers.push(installNativeTapTracker(core));
    _disposers.push(installNativeScrollTracker(core));
    _disposers.push(installNativeContextTracker(core));
    // ANR detection off: saved reports go, and an OS exit record one had
    // taken in goes back to the pending crash reports, before the crash
    // reader reads them, so this launch sends it.
    if (!resolved.enableAnrDetection) await clearSavedAnrReports();
    if (core.enabled) await startCrashCapture();
    _disposers.push(await installUiHangDetector(core, resolved.iosHangThresholdMs));
    try {
      const ExpoModules = withSuppression(() => require('expo-modules-core'));
      const ScoutCrash: any = ExpoModules?.requireOptionalNativeModule?.('ScoutCrash');
      if (typeof ScoutCrash?.setBreadcrumbs === 'function') {
        core.breadcrumbsManager.setNativeSink((json) => {
          try {
            void ScoutCrash.setBreadcrumbs(json);
          } catch {}
        });
      }
      if (typeof ScoutCrash?.setMaxTombstoneBytes === 'function') {
        try {
          void ScoutCrash.setMaxTombstoneBytes(resolved.maxTombstoneBytes);
        } catch {}
      }
      const pushSessionContext = () => {
        if (typeof ScoutCrash?.setSessionContext !== 'function') return;
        const sid = core.sessionId;
        const sstart = core.sessionManager.startedAtIso;
        if (!sid || !sstart) return;
        try {
          void ScoutCrash.setSessionContext(sid, sstart);
        } catch {}
      };
      pushSessionContext();
      _disposers.push(installCrashUserContext(core, ScoutCrash ?? null));
      if (typeof ScoutCrash?.notifySessionRotated === 'function') {
        core.sessionManager.setRotationListener(() => {
          try {
            void ScoutCrash.notifySessionRotated();
          } catch {}
          pushSessionContext();
        });
      } else if (typeof ScoutCrash?.setSessionContext === 'function') {
        core.sessionManager.setRotationListener(() => {
          pushSessionContext();
        });
      }
    } catch {}
    // After the session context push: a hang detected from here on is saved
    // under the session it happened in.
    if (resolved.enableAnrDetection) {
      anrReady = true;
      await startAnr();
    }
    const coldDurationSec =
      nativeStartMs !== null
        ? (Date.now() - nativeStartMs) / 1000
        : core.timeSinceAppStartMs() / 1000;
    const fbcMs = Math.round(coldDurationSec * 1000);
    core.emitSpan(SPAN.APP_STARTUP, {
      [ATTR.APP_STARTUP_TYPE]: 'cold',
      [ATTR.APP_STARTUP_DURATION]: coldDurationSec,
      [ATTR.APP_STARTUP_DURATION_MS]: fbcMs,
      ...core.commonAttributes(),
    });
    core.emitSpan(SPAN.APP_VITAL, {
      [ATTR.VITAL_NAME]: 'fbc',
      [ATTR.VITAL_TYPE]: 'startup',
      [ATTR.VITAL_DURATION]: coldDurationSec,
      [ATTR.VITAL_DURATION_MS]: fbcMs,
      ...core.commonAttributes(),
    });
    core.addBreadcrumb(BREADCRUMB_TYPE.STARTUP, `cold_start: ${fbcMs}ms`);
    try {
      emitScoutConfigLog(core);
    } catch {}
    if (installedEarlyHandler) {
      _disposers.push(() => {
        try {
          ErrorUtils?.setGlobalHandler?.(originalHandler);
        } catch {}
      });
    }
  },
  attachNavigationContainer(navigationRef: any): () => void {
    if (!_instance) {
      _pendingNavigationRefs.push(navigationRef);
      return () => {
        const idx = _pendingNavigationRefs.indexOf(navigationRef);
        if (idx >= 0) _pendingNavigationRefs.splice(idx, 1);
      };
    }
    const dispose = installNativeNavigationTracker(_instance, navigationRef);
    _disposers.push(dispose);
    return dispose;
  },
  registerRootComponent(component: any): void {
    const RN = withSuppression(() => require('react-native'));
    const AppRegistry = RN?.AppRegistry;
    if (AppRegistry?.setWrapperComponentProvider) {
      try {
        AppRegistry.setWrapperComponentProvider(() => ScoutRootBoundary);
      } catch {}
    }
    const expoRegister = withSuppression(() => {
      try {
        return require('expo').registerRootComponent;
      } catch {
        return null;
      }
    });
    if (typeof expoRegister === 'function') {
      expoRegister(component);
      return;
    }
    AppRegistry?.registerComponent?.('main', () => component);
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
  get config(): ResolvedConfig | null {
    return _instance?.config ?? null;
  },
  get userAttributes(): Readonly<Attributes> {
    return _instance?.userAttributes ?? {};
  },
  get anonymousId(): string | null {
    return _instance?.anonymousId ?? null;
  },
  get breadcrumbsManager(): BreadcrumbManager | null {
    return _instance?.breadcrumbsManager ?? null;
  },
  logEvent(name: string, attributes?: Attributes): void {
    if (_instance) emitScoutUsageOnce(_instance, 'logEvent');
    _instance?.logEvent(name, attributes);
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
   * the session and then drops everything (errors and crashes included) until
   * switched back on; `true` starts a fresh session. Not persisted: pass
   * `enabled` to `initialize()` on every launch. A call made before
   * `initialize()` is held and wins over `config.enabled`. Resolves once the
   * transition has finished.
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
  /**
   * Sets the ID of the over-the-air (OTA) JS update the app is running, for an
   * OTA library that answers asynchronously; `null` / `undefined` clears it.
   * Same value as `config.otaId`, see there. Applies to spans emitted from
   * then on. A call made before `initialize()` is held and wins over
   * `config.otaId`.
   */
  setOtaId(id: string | null | undefined): void {
    const target = _instance ?? _bootingCore;
    if (_instance) emitScoutUsageOnce(_instance, 'setOtaId');
    if (target) {
      target.setOtaId(id);
    } else {
      _heldOtaId.hold(id);
    }
  },
  setSessionAttributes(attrs: Attributes): void {
    _instance?.setSessionAttributes(attrs);
  },
  clearSessionAttributes(): void {
    _instance?.clearSessionAttributes();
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
    _heldOtaId.clear();
  },
};
export default Scout;
