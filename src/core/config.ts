import type { Attributes, BeforeSendCallback } from './types';
import { normalizeOtaId } from './ota-id';
export interface CustomTargetInfo {
  elementName: string;
  searchForBetter?: boolean;
  searchForText?: boolean;
}
export type CustomTargetResolver = (node: unknown) => CustomTargetInfo | null;
/**
 * DOM events auto-tap tracking can emit `user_interaction` spans for. The value
 * lands on the span as `user_interaction.type`, so it is also the vocabulary
 * dashboards filter on.
 */
export type InteractionEvent = 'click' | 'change' | 'submit' | 'input';
export const DEFAULT_INTERACTION_EVENTS: InteractionEvent[] = [
  'click',
  'change',
  'submit',
  'input',
];
export type ThirdPartyResourceMode = 'sanitized' | 'off' | 'full';
export interface ScoutConfig {
  serviceName: string;
  endpoint: string;
  serviceVersion?: string;
  environment?: string;
  applicationId?: string;
  buildId?: string;
  /**
   * React Native: ID of the over-the-air (OTA) JS update the app is running,
   * e.g. `HotUpdater.getManifest()?.bundleId`, or Expo's
   * `Updates.isEmbeddedLaunch ? undefined : Updates.updateId`. Leave it unset
   * when the app runs the JS bundle shipped in the store build. Sent as
   * `scout.ota.id`, so JS errors from the update match the source map uploaded
   * with `scout artifacts upload --debug-id <the same ID>`. Can be set later
   * with `Scout.setOtaId`.
   */
  otaId?: string;
  secure?: boolean;
  headers?: Record<string, string>;
  resourceAttributes?: Attributes;
  enableAutoTapTracking?: boolean;
  /**
   * Which DOM events auto-tap tracking listens to. Web only; ignored when
   * `enableAutoTapTracking` is false. Narrow this on chatty UIs — `input` is
   * the usual first thing to drop.
   */
  interactionEvents?: InteractionEvent[];
  enableErrorTracking?: boolean;
  enableLifecycleTracking?: boolean;
  enableStartupTracking?: boolean;
  enableConnectivityTracking?: boolean;
  enablePerformanceMetrics?: boolean;
  /**
   * Web only: `long_task` spans (and `frozen_frame` for tasks ≥ 700 ms) from
   * the browser's Long Animation Frames / `longtask` entries. Ignored on React
   * Native. There, JS-thread stalls show up as `long_task` / `frozen_frame`
   * spans only with `enableFrameMetrics` (off by default), which times the
   * gaps between frames. Android also has the ANR watchdog
   * (`enableAnrDetection`), which watches the JS thread as well as the main
   * one. iOS has no JS-thread watchdog: its `ui_hang` spans and MetricKit hang
   * reports cover the main thread only.
   */
  enableLongTaskDetection?: boolean;
  enableAnrDetection?: boolean;
  enableFrameMetrics?: boolean;
  enableMemoryMetrics?: boolean;
  enableCpuMetrics?: boolean;
  enableWebVitals?: boolean;
  /**
   * Web: record page views from the browser's history (default `true`):
   * `screen_view`, `screen_load` and `view_session` spans, and the screen
   * name other events carry. `false` mounts no route tracker, so none of
   * those are sent. React Native page views come from
   * `Scout.attachNavigationContainer` instead.
   */
  enableRouteTracking?: boolean;
  /**
   * Report a session that ended without `pagehide` / a clean background
   * transition as an `app_unclean_exit` span on the next launch. Web
   * defaults this to `false` inside an embedded WebView (Android system
   * WebView, iOS WKWebView), where the host closes the page without any
   * unload signal and every routine close would be reported; `true`
   * everywhere else.
   */
  enableUncleanExitDetection?: boolean;
  maxTombstoneBytes?: number;
  enableBatteryTracking?: boolean;
  enableNetworkTracking?: boolean;
  enableLogging?: boolean;
  captureConsole?: boolean;
  capturePrintStatements?: boolean;
  longTaskThresholdMs?: number;
  /**
   * Upper bound for `frozen_frame.duration`, in ms (default 10000, min 700).
   * A frame longer than this is reported at the cap with
   * `frozen_frame.capped: true` — a renderer suspended by its host mid-task
   * can report one task spanning the whole suspension.
   */
  frozenFrameMaxMs?: number;
  anrThresholdMs?: number;
  iosHangThresholdMs?: number;
  sessionSampleRate?: number;
  sessionTimeoutMinutes?: number;
  maxSessionDurationMinutes?: number;
  alwaysCaptureErrors?: boolean;
  /**
   * Per-user sampling decided by your app, typically from your own remote
   * config or feature flags. `true` keeps this user's sessions, `false` drops
   * their spans (logs and metrics still flow), and `null`/omitted falls back
   * to `sessionSampleRate`. It applies from the next session start and is
   * persisted; see `Scout.setUserSampling`.
   */
  userSampling?: boolean | null;
  /**
   * Whether RUM runs at all for this launch (default `true`). `false` is a
   * kill switch: no session is created or resumed, nothing is exported (errors
   * and crashes included, whatever `alwaysCaptureErrors` says) and nothing is
   * buffered for later. Not persisted, so decide it on every launch; flip it
   * at runtime with `Scout.setEnabled`.
   */
  enabled?: boolean;
  firstPartyHosts?: Array<string | RegExp>;
  ignoreUrlPatterns?: RegExp[];
  /**
   * How much of a non-first-party request URL to record.
   *
   * - `sanitized` (default) — keep origin and path, drop the query string and
   *   fragment. Third-party beacons routinely encode the current page URL in
   *   their query (an analytics `collect` call carries the full dashboard URL,
   *   template variable values included), so the query is where the leak is.
   * - `off` — do not record third-party requests at all.
   * - `full` — record the URL verbatim, as before 0.1.17.
   *
   * Same-origin requests are always first-party, whatever `firstPartyHosts` says.
   */
  thirdPartyResources?: ThirdPartyResourceMode;
  maxOfflineStorageMb?: number;
  beforeSend?: BeforeSendCallback;
  customTargetResolver?: CustomTargetResolver;
  /**
   * Export cadence for traces, logs AND metrics (default 30, min 1).
   * The per-signal `*Ms` options below override it when explicitly set.
   */
  exportIntervalSeconds?: number;
  /** Metrics-only override; falls back to `exportIntervalSeconds`. */
  metricExportIntervalSeconds?: number;
  /** Applied to the trace + log batch processors (default 512). */
  maxExportBatchSize?: number;
  /** Applied to the trace + log batch processors (default 2048). */
  maxQueueSize?: number;
  /**
   * Sampling cadence for memory / CPU / frame / battery vitals
   * (default 60, min 1). Only in effect when those vitals are enabled.
   */
  vitalsCollectionIntervalSeconds?: number;
  traceExportIntervalMs?: number;
  traceMaxQueueSize?: number;
  traceMaxExportBatchSize?: number;
  metricExportIntervalMs?: number;
  logExportScheduledDelayMs?: number;
  logMaxQueueSize?: number;
  logMaxExportBatchSize?: number;
  exportTimeoutMs?: number;
  exportRetry?: {
    maxRetries?: number;
    initialDelayMs?: number;
    maxDelayMs?: number;
  };
  offlineBuffer?: {
    enabled?: boolean;
    maxItems?: {
      traces?: number;
      metrics?: number;
      logs?: number;
    };
  };
  debug?: boolean;
}
export interface ResolvedRetry {
  maxRetries: number;
  initialDelayMs: number;
  maxDelayMs: number;
}
export interface ResolvedOfflineBuffer {
  enabled: boolean;
  maxItems: {
    traces: number;
    metrics: number;
    logs: number;
  };
}
export interface ResolvedConfig extends Required<
  Omit<
    ScoutConfig,
    | 'environment'
    | 'headers'
    | 'resourceAttributes'
    | 'firstPartyHosts'
    | 'ignoreUrlPatterns'
    | 'beforeSend'
    | 'customTargetResolver'
    | 'applicationId'
    | 'buildId'
    | 'otaId'
    | 'exportRetry'
    | 'offlineBuffer'
  >
> {
  environment?: string;
  headers?: Record<string, string>;
  resourceAttributes?: Attributes;
  firstPartyHosts?: Array<string | RegExp>;
  ignoreUrlPatterns?: RegExp[];
  beforeSend?: BeforeSendCallback;
  customTargetResolver?: CustomTargetResolver;
  applicationId?: string;
  buildId?: string;
  otaId?: string;
  exportRetry: ResolvedRetry;
  offlineBuffer: ResolvedOfflineBuffer;
}
export function resolveConfig(config: ScoutConfig): ResolvedConfig {
  const longTaskThresholdMs = Math.max(20, config.longTaskThresholdMs ?? 100);
  const frozenFrameMaxMs = Math.max(700, config.frozenFrameMaxMs ?? 10000);
  const anrThresholdMs = Math.max(1000, config.anrThresholdMs ?? 5000);
  const iosHangRaw = config.iosHangThresholdMs ?? 250;
  const iosHangThresholdMs = iosHangRaw <= 0 ? 0 : Math.max(50, iosHangRaw);
  const sessionSampleRate = clamp(config.sessionSampleRate ?? 1, 0, 100);
  const captureConsole = config.captureConsole ?? config.capturePrintStatements ?? false;
  const exportIntervalSeconds = Math.max(1, config.exportIntervalSeconds ?? 30);
  const exportIntervalMs = exportIntervalSeconds * 1000;
  const metricIntervalMs =
    config.metricExportIntervalSeconds != null
      ? Math.max(1, config.metricExportIntervalSeconds) * 1000
      : exportIntervalMs;
  const maxExportBatchSize = Math.max(1, config.maxExportBatchSize ?? 512);
  const maxQueueSize = Math.max(1, config.maxQueueSize ?? 2048);
  const vitalsCollectionIntervalSeconds = Math.max(
    1,
    config.vitalsCollectionIntervalSeconds ?? 60,
  );
  return {
    serviceName: config.serviceName,
    endpoint: config.endpoint,
    serviceVersion: config.serviceVersion ?? '1.0.0',
    environment: config.environment,
    applicationId: config.applicationId,
    buildId: config.buildId,
    otaId: normalizeOtaId(config.otaId),
    secure: config.secure ?? true,
    headers: config.headers,
    resourceAttributes: config.resourceAttributes,
    enableAutoTapTracking: config.enableAutoTapTracking ?? true,
    interactionEvents: config.interactionEvents ?? DEFAULT_INTERACTION_EVENTS,
    enableErrorTracking: config.enableErrorTracking ?? true,
    enableLifecycleTracking: config.enableLifecycleTracking ?? true,
    enableStartupTracking: config.enableStartupTracking ?? true,
    enableConnectivityTracking: config.enableConnectivityTracking ?? true,
    enablePerformanceMetrics: config.enablePerformanceMetrics ?? true,
    enableLongTaskDetection: config.enableLongTaskDetection ?? true,
    enableAnrDetection: config.enableAnrDetection ?? true,
    // Opt-in: these are the highest-volume metrics the SDK can produce, and
    // at the inherited sampling rate they dwarf every other signal.
    enableFrameMetrics: config.enableFrameMetrics ?? false,
    enableMemoryMetrics: config.enableMemoryMetrics ?? false,
    enableCpuMetrics: config.enableCpuMetrics ?? false,
    maxTombstoneBytes: Math.max(4096, config.maxTombstoneBytes ?? 131072),
    enableWebVitals: config.enableWebVitals ?? true,
    enableRouteTracking: config.enableRouteTracking ?? true,
    enableUncleanExitDetection: config.enableUncleanExitDetection ?? true,
    enableBatteryTracking: config.enableBatteryTracking ?? true,
    enableNetworkTracking: config.enableNetworkTracking ?? true,
    enableLogging: config.enableLogging ?? true,
    captureConsole,
    capturePrintStatements: captureConsole,
    longTaskThresholdMs,
    frozenFrameMaxMs,
    anrThresholdMs,
    iosHangThresholdMs,
    sessionSampleRate,
    sessionTimeoutMinutes: config.sessionTimeoutMinutes ?? 30,
    maxSessionDurationMinutes: Math.max(0, config.maxSessionDurationMinutes ?? 60),
    alwaysCaptureErrors: config.alwaysCaptureErrors ?? true,
    userSampling: config.userSampling ?? null,
    enabled: config.enabled !== false,
    firstPartyHosts: config.firstPartyHosts,
    ignoreUrlPatterns: config.ignoreUrlPatterns,
    thirdPartyResources: config.thirdPartyResources ?? 'sanitized',
    maxOfflineStorageMb: config.maxOfflineStorageMb ?? 5,
    beforeSend: config.beforeSend,
    customTargetResolver: config.customTargetResolver,
    exportIntervalSeconds,
    // Resolved to the *effective* metric cadence — inherited from
    // exportIntervalSeconds unless explicitly overridden.
    metricExportIntervalSeconds: metricIntervalMs / 1000,
    maxExportBatchSize,
    maxQueueSize,
    vitalsCollectionIntervalSeconds,
    traceExportIntervalMs: config.traceExportIntervalMs ?? exportIntervalMs,
    traceMaxQueueSize: config.traceMaxQueueSize ?? maxQueueSize,
    traceMaxExportBatchSize: config.traceMaxExportBatchSize ?? maxExportBatchSize,
    metricExportIntervalMs: config.metricExportIntervalMs ?? metricIntervalMs,
    logExportScheduledDelayMs: config.logExportScheduledDelayMs ?? exportIntervalMs,
    logMaxQueueSize: config.logMaxQueueSize ?? maxQueueSize,
    logMaxExportBatchSize: config.logMaxExportBatchSize ?? maxExportBatchSize,
    exportTimeoutMs: config.exportTimeoutMs ?? 30000,
    // At-most-once by default: retrying an ambiguous failure (a timeout the
    // collector may already have ingested) re-delivers identical span IDs.
    exportRetry: {
      maxRetries: Math.max(0, config.exportRetry?.maxRetries ?? 0),
      initialDelayMs: Math.max(100, config.exportRetry?.initialDelayMs ?? 1000),
      maxDelayMs: Math.max(1000, config.exportRetry?.maxDelayMs ?? 30000),
    },
    offlineBuffer: {
      enabled: config.offlineBuffer?.enabled ?? false,
      maxItems: {
        traces: Math.max(0, config.offlineBuffer?.maxItems?.traces ?? 0),
        metrics: Math.max(0, config.offlineBuffer?.maxItems?.metrics ?? 0),
        logs: Math.max(0, config.offlineBuffer?.maxItems?.logs ?? 0),
      },
    },
    debug: config.debug ?? false,
  };
}
export function resolveEndpoint(endpoint: string, secure: boolean): string {
  if (endpoint.startsWith('http://') || endpoint.startsWith('https://')) {
    return endpoint;
  }
  return `${secure ? 'https' : 'http'}://${endpoint}`;
}
function clamp(n: number, lo: number, hi: number): number {
  return n < lo ? lo : n > hi ? hi : n;
}
