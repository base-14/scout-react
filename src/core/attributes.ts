export const ATTR = {
  /** Resource attribute: the scout-react version that produced the signal. */
  SCOUT_REACT_VERSION: 'scout.react.version',
  SESSION_ID: 'session.id',
  SESSION_TYPE: 'session.type',
  SESSION_START_TIME: 'session.start_time',
  SESSION_SAMPLE_RATE: 'session.sample_rate',
  SESSION_SAMPLED: 'session.sampled',
  SESSION_SAMPLING_SOURCE: 'session.sampling_source',
  USER_ID: 'user.id',
  USER_ANONYMOUS_ID: 'user.anonymous_id',
  ACCOUNT_ID: 'account.id',
  ACCOUNT_NAME: 'account.name',
  APPLICATION_ID: 'application.id',
  APPLICATION_LOCALE: 'application.current_locale',
  APP_BUILD_ID: 'app.build_id',
  APP_BUNDLE_ID: 'app.bundle_id',
  APP_VERSION: 'app.version',
  APP_BUILD: 'app.build',
  /**
   * ID of the over-the-air JS update the app is running (see core/ota-id.ts).
   *
   * Named under `scout.`, not `app.`, on purpose: OpenTelemetry owns the
   * `app.*` namespace and recommends custom attributes stay out of
   * convention namespaces, so a later `app.ota.*` convention can't clash
   * with ours (https://opentelemetry.io/docs/specs/semconv/general/naming/).
   * The older `app.version` / `app.build` / `app.bundle_id` predate that rule
   * and stay as they are: renaming them would break every consumer.
   */
  SCOUT_OTA_ID: 'scout.ota.id',
  ENVIRONMENT: 'environment',
  NETWORK_CONNECTION_TYPE: 'network.connection.type',
  NETWORK_CONNECTION_EFFECTIVE_TYPE: 'network.connection.effective_type',
  NETWORK_CONNECTION_RTT_MS: 'network.connection.rtt_ms',
  NETWORK_CONNECTION_DOWNLINK_MBPS: 'network.connection.downlink_mbps',
  TAB_ID: 'browser.tab_id',
  VIEWPORT_WIDTH: 'viewport.width',
  VIEWPORT_HEIGHT: 'viewport.height',
  VIEW_ID: 'view.id',
  TIMING_NAME: 'timing.name',
  TIMING_DURATION_MS: 'timing.duration_ms',
  VITAL_NAME: 'vital.name',
  VITAL_FROM_SCREEN: 'vital.from_screen',
  VITAL_TO_SCREEN: 'vital.to_screen',
  VITAL_DESCRIPTION: 'vital.description',
  VITAL_DURATION: 'vital.duration',
  VITAL_DURATION_MS: 'vital.duration_ms',
  VITAL_TYPE: 'vital.type',
  OPERATION_NAME: 'operation.name',
  OPERATION_KEY: 'operation.key',
  OPERATION_STEP_TYPE: 'operation.step_type',
  OPERATION_FAILURE_REASON: 'operation.failure_reason',
  USER_INTERACTION_ID: 'user_interaction.id',
  USER_INTERACTION_TYPE: 'user_interaction.type',
  /** How the interaction was produced: `pointer` | `keyboard` | `unknown`. */
  USER_INTERACTION_TRIGGER: 'user_interaction.trigger',
  /**
   * The committed value, but only for controls with a closed value space
   * (checkbox state, selected option label). Never free text.
   */
  USER_INTERACTION_VALUE: 'user_interaction.value',
  USER_INTERACTION_TARGET: 'user_interaction.target',
  USER_INTERACTION_TARGET_TYPE: 'user_interaction.target.type',
  USER_INTERACTION_TARGET_NAME_SOURCE: 'user_interaction.target.name_source',
  USER_INTERACTION_TARGET_SELECTOR: 'user_interaction.target.selector',
  USER_INTERACTION_TARGET_COMPOSED_PATH_SELECTOR:
    'user_interaction.target.composed_path_selector',
  USER_INTERACTION_TARGET_PERMANENT_ID: 'user_interaction.target.permanent_id',
  USER_INTERACTION_TARGET_X: 'user_interaction.target.x',
  USER_INTERACTION_TARGET_Y: 'user_interaction.target.y',
  USER_INTERACTION_TARGET_WIDTH: 'user_interaction.target.width',
  USER_INTERACTION_TARGET_HEIGHT: 'user_interaction.target.height',
  USER_INTERACTION_LOADING_TIME_MS: 'user_interaction.loading_time_ms',
  USER_INTERACTION_ERROR_COUNT: 'user_interaction.error.count',
  USER_INTERACTION_RESOURCE_COUNT: 'user_interaction.resource.count',
  USER_INTERACTION_LONG_TASK_COUNT: 'user_interaction.long_task.count',
  USER_INTERACTION_CRASH_COUNT: 'user_interaction.crash.count',
  USER_INTERACTION_FRUSTRATION_TYPE: 'action.frustration.type',
  SCREEN_NAME: 'screen.name',
  SCREEN_LOAD_TIME: 'screen.load_time',
  VIEW_TIME_SPENT: 'view.time_spent',
  VIEW_URL: 'view.url',
  VIEW_REFERRER: 'view.referrer',
  VIEW_LOADING_TYPE: 'view.loading_type',
  VIEW_LOADING_TIME_MS: 'view.loading_time_ms',
  VIEW_NETWORK_SETTLED_TIME_MS: 'view.network_settled_time_ms',
  VIEW_INTERACTION_TO_NEXT_VIEW_TIME_MS: 'view.interaction_to_next_view_time_ms',
  VIEW_IS_ACTIVE: 'view.is_active',
  VIEW_IS_SLOW_RENDERED: 'view.is_slow_rendered',
  VIEW_DOCUMENT_VERSION: 'view.document_version',
  VIEW_IN_FOREGROUND_PERIODS_JSON: 'view.in_foreground_periods_json',
  VIEW_SLOW_FRAMES_JSON: 'view.slow_frames_json',
  VIEW_PAGE_STATES_JSON: 'view.page_states_json',
  DISPLAY_SCROLL_MAX_DEPTH: 'display.scroll.max_depth',
  DISPLAY_SCROLL_MAX_DEPTH_SCROLL_TOP: 'display.scroll.max_depth_scroll_top',
  DISPLAY_SCROLL_MAX_SCROLL_HEIGHT: 'display.scroll.max_scroll_height',
  DISPLAY_SCROLL_MAX_SCROLL_HEIGHT_TIME_MS: 'display.scroll.max_scroll_height_time_ms',
  APP_STARTUP_TYPE: 'app_startup.type',
  APP_STARTUP_DURATION: 'app_startup.duration',
  /** Milliseconds. Pairs with the seconds-valued `app_startup.duration`
   *  the way `anr.duration_ms` replaced `anr.duration`; readers coalesce
   *  this over the legacy key while both exist. */
  APP_STARTUP_DURATION_MS: 'app_startup.duration_ms',
  APP_STARTUP_METRIC: 'app_startup.metric',
  APP_STARTUP_IS_PREWARMED: 'app_startup.is_prewarmed',
  APP_STARTUP_HAS_SAVED_INSTANCE_STATE_BUNDLE:
    'app_startup.has_saved_instance_state_bundle',
  APP_LIFECYCLE_ID: 'app_lifecycle.id',
  APP_LIFECYCLE_STATE: 'app_lifecycle.state',
  APP_LIFECYCLE_PREVIOUS_STATE: 'app_lifecycle.previous_state',
  APP_LIFECYCLE_STATE_ID: 'app_lifecycle.state_id',
  APP_LIFECYCLE_PREVIOUS_STATE_ID: 'app_lifecycle.previous_state_id',
  APP_LIFECYCLE_TIMESTAMP: 'app_lifecycle.timestamp',
  APP_LIFECYCLE_DURATION: 'app_lifecycle.duration',
  ERROR_ID: 'error.id',
  ERROR_TYPE: 'error.type',
  ERROR_MESSAGE: 'error.message',
  ERROR_STACK_TRACE: 'error.stack_trace',
  ERROR_COMPONENT_STACK: 'error.component_stack',
  ERROR_LIBRARY: 'error.library',
  ERROR_HANDLED: 'error.handled',
  ERROR_HANDLING: 'error.handling',
  ERROR_HANDLING_STACK: 'error.handling_stack',
  ERROR_SOURCE: 'error.source',
  ERROR_SOURCE_TYPE: 'error.source_type',
  ERROR_CATEGORY: 'error.category',
  ERROR_FINGERPRINT: 'error.fingerprint',
  /** `app` or `sdk` — whether the error came from application code or from inside the SDK bundle. */
  ERROR_ORIGIN: 'error.origin',
  ERROR_CAUSES_JSON: 'error.causes_json',
  ERROR_WAS_TRUNCATED: 'error.was_truncated',
  /**
   * True when anything in error.causes_json was cut: a cause's stack over its
   * cap (at whole frames), or the chain shortened to fit the JSON cap. Set only
   * when true; absent otherwise (unlike error.was_truncated, always a boolean).
   */
  ERROR_CAUSES_TRUNCATED: 'error.causes_truncated',
  ERROR_TIME_SINCE_APP_START_MS: 'error.time_since_app_start_ms',
  ERROR_CSP_DISPOSITION: 'error.csp.disposition',
  ERROR_CSP_VIOLATED_DIRECTIVE: 'error.csp.violated_directive',
  ERROR_CSP_BLOCKED_URI: 'error.csp.blocked_uri',
  BREADCRUMBS: 'breadcrumbs',
  CRASH_PREVIOUS_SESSION_ID: 'crash.previous_session_id',
  CRASH_STARTED_AT: 'crash.started_at',
  /**
   * Set by the native crash writers, never exported: a JSON object of the
   * `user.*` attributes current when the crash happened. A report sent on a
   * later launch is credited to that user, not to whoever is logged in then.
   */
  CRASH_USER_CONTEXT: 'crash.user_context',
  /**
   * Where a replayed crash's `user.*` attributes come from: `crash_time` when
   * the report saved them, `delivery` when they are the user current at drain
   * (reports from older SDKs, OS records, unreadable notes).
   */
  CRASH_USER_SOURCE: 'crash.user_source',
  CRASH_TIMESTAMP: 'crash.timestamp',
  CRASH_STATUS: 'crash.status',
  CRASH_LAST_SCREEN: 'crash.last_screen',
  CRASH_TYPE: 'crash.type',
  CRASH_REASON: 'crash.reason',
  /** Where the session actually died. Resource attributes are frozen at
   *  provider construction, so a deferred marker cannot restate them; these
   *  carry the originating identity as span attributes instead. */
  CRASH_SERVICE_NAME: 'crash.service.name',
  CRASH_SERVICE_VERSION: 'crash.service.version',
  CRASH_ENVIRONMENT: 'crash.environment',
  /** Which detection path produced the record: exit_info, ndk_signal, ... */
  CRASH_SOURCE: 'crash.source',
  CRASH_DRAIN_APP_STATE: 'crash.drain_app_state',
  CRASH_DRAIN_PROCESS_START_TIME: 'crash.drain_process_start_time',
  CRASH_DRAIN_UPTIME_SECS: 'crash.drain_uptime_secs',
  LONG_TASK_ID: 'long_task.id',
  LONG_TASK_DURATION: 'long_task.duration',
  LONG_TASK_THRESHOLD: 'long_task.threshold',
  LONG_TASK_ENTRY_TYPE: 'long_task.entry_type',
  LONG_TASK_BLOCKING_DURATION_MS: 'long_task.blocking_duration_ms',
  LONG_TASK_RENDER_START_MS: 'long_task.render_start_ms',
  LONG_TASK_STYLE_AND_LAYOUT_START_MS: 'long_task.style_and_layout_start_ms',
  LONG_TASK_FIRST_UI_EVENT_TIMESTAMP_MS: 'long_task.first_ui_event_timestamp_ms',
  LONG_TASK_SCRIPTS_JSON: 'long_task.scripts_json',
  /** Milliseconds. Named for its unit so it can never be confused with the
   *  pre-0.1.17 `anr.duration`, which carried seconds under an unsuffixed key. */
  ANR_DURATION_MS: 'anr.duration_ms',
  ANR_THRESHOLD_MS: 'anr.threshold_ms',
  /** `visible` on every span the detector emits — hidden tabs are not sampled. */
  ANR_VISIBILITY_STATE: 'anr.visibility_state',
  ANR_MAIN_THREAD_STACK: 'anr.main_thread_stack',
  ANR_THREADS_JSON: 'anr.threads_json',
  ANR_THREAD_COUNT: 'anr.thread_count',
  /** Whose stack `anr.threads_json` / `anr.main_thread_stack` hold: `main` or
   *  `js`. A JS-thread hang reads the JS thread's stack on Android and says
   *  `main` when that thread could not be found (or, on iOS, always). */
  ANR_STACK_THREAD: 'anr.stack_thread',
  /** What detected the hang: `watchdog` (in-process) or `metric_kit` (iOS), as
   *  the other Scout SDKs send it. Android ANRs also carry `anr.source_thread`. */
  ANR_SOURCE: 'anr.source',
  /** Milliseconds the thread had been unresponsive when the hang was detected
   *  (what `anr.duration_ms` meant before it became the hang's length). */
  ANR_DETECTION_MS: 'anr.detection_ms',
  /** How `anr.duration_ms` was measured: `hang_end` (the thread answered
   *  again), `ongoing` (still hung when reported) or `process_exit` (the
   *  process ended mid-hang; the length last seen). */
  ANR_DURATION_SOURCE: 'anr.duration_source',
  /** Id of the saved native report the span came from. */
  ANR_REPORT_ID: 'anr.report_id',
  /** `next_launch` when a later launch sent the report; absent when live. */
  ANR_DELIVERY: 'anr.delivery',
  /** `"true"` when the thread answered again, `"false"` when the report went
   *  out while it was still hung or the process ended in the hang. */
  ANR_RECOVERED: 'anr.recovered',
  /** The OS's ANR thread dump, on an ANR report the OS killed the app for. */
  CRASH_TOMBSTONE: 'crash.tombstone',
  /** `"true"` on a main-thread hang when the JS thread had not answered for
   *  the threshold either; its stack is then in `anr.threads_json` too. */
  ANR_JS_ALSO_UNRESPONSIVE: 'anr.js_also_unresponsive',
  UI_HANG_DURATION: 'ui_hang.duration',
  UI_HANG_THRESHOLD: 'ui_hang.threshold',
  UI_HANG_MAIN_THREAD_STACK: 'ui_hang.main_thread_stack',
  /** Seconds the main thread had been unresponsive when the hang was detected
   *  (what `ui_hang.duration` meant before it became the hang's length). */
  UI_HANG_DETECTION_DURATION: 'ui_hang.detection_duration',
  /** As `anr.duration_source`, for `ui_hang.duration`. */
  UI_HANG_DURATION_SOURCE: 'ui_hang.duration_source',
  FROZEN_FRAME_DURATION: 'frozen_frame.duration',
  /** `true` when the duration was clamped to `frozenFrameMaxMs`. */
  FROZEN_FRAME_CAPPED: 'frozen_frame.capped',
  HTTP_RESOURCE_ID: 'http.resource.id',
  HTTP_METHOD: 'http.request.method',
  HTTP_URL: 'url.full',
  HTTP_STATUS_CODE: 'http.response.status_code',
  HTTP_RESPONSE_CONTENT_LENGTH: 'http.response.body.size',
  HTTP_DURATION_MS: 'http.duration_ms',
  HTTP_ERROR: 'http.error',
  HTTP_REQUEST_ENCODED_BODY_SIZE: 'http.request.body.encoded_size',
  HTTP_REQUEST_DECODED_BODY_SIZE: 'http.request.body.decoded_size',
  HTTP_RESPONSE_ENCODED_BODY_SIZE: 'http.response.body.encoded_size',
  HTTP_RESPONSE_DECODED_BODY_SIZE: 'http.response.body.decoded_size',
  HTTP_TRANSFER_SIZE: 'http.transfer_size',
  HTTP_DELIVERY_TYPE: 'http.delivery_type',
  HTTP_RENDER_BLOCKING_STATUS: 'http.render_blocking_status',
  HTTP_RESOURCE_TYPE: 'http.resource.type',
  NETWORK_PROTOCOL_NAME: 'network.protocol.name',
  HTTP_PROVIDER_DOMAIN: 'http.provider.domain',
  HTTP_PROVIDER_NAME: 'http.provider.name',
  HTTP_PROVIDER_TYPE: 'http.provider.type',
  GRAPHQL_OPERATION_TYPE: 'graphql.operation.type',
  GRAPHQL_OPERATION_NAME: 'graphql.operation.name',
  GRAPHQL_VARIABLES: 'graphql.variables',
  GRAPHQL_ERROR_COUNT: 'graphql.error.count',
  GRAPHQL_ERRORS_JSON: 'graphql.errors_json',
  HTTP_PHASE_REDIRECT_DURATION_MS: 'http.phase.redirect.duration_ms',
  HTTP_PHASE_REDIRECT_START_MS: 'http.phase.redirect.start_ms',
  HTTP_PHASE_WORKER_DURATION_MS: 'http.phase.worker.duration_ms',
  HTTP_PHASE_WORKER_START_MS: 'http.phase.worker.start_ms',
  HTTP_PHASE_DNS_DURATION_MS: 'http.phase.dns.duration_ms',
  HTTP_PHASE_DNS_START_MS: 'http.phase.dns.start_ms',
  HTTP_PHASE_CONNECT_DURATION_MS: 'http.phase.connect.duration_ms',
  HTTP_PHASE_CONNECT_START_MS: 'http.phase.connect.start_ms',
  HTTP_PHASE_SSL_DURATION_MS: 'http.phase.ssl.duration_ms',
  HTTP_PHASE_SSL_START_MS: 'http.phase.ssl.start_ms',
  HTTP_PHASE_FIRST_BYTE_DURATION_MS: 'http.phase.first_byte.duration_ms',
  HTTP_PHASE_FIRST_BYTE_START_MS: 'http.phase.first_byte.start_ms',
  HTTP_PHASE_DOWNLOAD_DURATION_MS: 'http.phase.download.duration_ms',
  HTTP_PHASE_DOWNLOAD_START_MS: 'http.phase.download.start_ms',
  DEVICE_MODEL_NAME: 'device.model.name',
  DEVICE_MANUFACTURER: 'device.manufacturer',
  DEVICE_BRAND: 'device.brand',
  DEVICE_IS_PHYSICAL: 'device.is_physical',
  DEVICE_BATTERY_LEVEL: 'device.battery.level',
  DEVICE_BATTERY_STATE: 'device.battery.state',
  DEVICE_ARCHITECTURE: 'host.arch',
  DEVICE_LOCALE: 'device.locale',
  DEVICE_LOCALES: 'device.locales',
  DEVICE_TIMEZONE: 'device.timezone',
  DEVICE_POWER_SAVING_MODE: 'device.power_saving_mode',
  DEVICE_BRIGHTNESS_LEVEL: 'device.brightness_level',
  DEVICE_TOTAL_RAM: 'device.total_ram',
  DEVICE_LOGICAL_CPU_COUNT: 'device.logical_cpu_count',
  DEVICE_IS_LOW_RAM: 'device.is_low_ram',
  DEVICE_TYPE: 'device.type',
  NETWORK_CONNECTIVITY_STATUS: 'network.connectivity.status',
  NETWORK_EFFECTIVE_TYPE: 'network.effective_type',
  NETWORK_INTERFACES: 'network.interfaces',
  NETWORK_CELLULAR_TECHNOLOGY: 'network.cellular.technology',
  NETWORK_CELLULAR_CARRIER_NAME: 'network.cellular.carrier_name',
  A11Y_TEXT_SIZE: 'a11y.text_size',
  A11Y_SCREEN_READER_ENABLED: 'a11y.screen_reader_enabled',
  A11Y_BOLD_TEXT_ENABLED: 'a11y.bold_text_enabled',
  A11Y_REDUCE_TRANSPARENCY_ENABLED: 'a11y.reduce_transparency_enabled',
  A11Y_REDUCE_MOTION_ENABLED: 'a11y.reduce_motion_enabled',
  A11Y_BUTTON_SHAPES_ENABLED: 'a11y.button_shapes_enabled',
  A11Y_INVERT_COLORS_ENABLED: 'a11y.invert_colors_enabled',
  A11Y_INCREASE_CONTRAST_ENABLED: 'a11y.increase_contrast_enabled',
  A11Y_ASSISTIVE_SWITCH_ENABLED: 'a11y.assistive_switch_enabled',
  A11Y_ASSISTIVE_TOUCH_ENABLED: 'a11y.assistive_touch_enabled',
  A11Y_VIDEO_AUTOPLAY_ENABLED: 'a11y.video_autoplay_enabled',
  A11Y_CLOSED_CAPTIONING_ENABLED: 'a11y.closed_captioning_enabled',
  A11Y_MONO_AUDIO_ENABLED: 'a11y.mono_audio_enabled',
  A11Y_SHAKE_TO_UNDO_ENABLED: 'a11y.shake_to_undo_enabled',
  A11Y_REDUCED_ANIMATIONS_ENABLED: 'a11y.reduced_animations_enabled',
  A11Y_DIFFERENTIATE_WITHOUT_COLOR: 'a11y.differentiate_without_color',
  A11Y_GRAYSCALE_ENABLED: 'a11y.grayscale_enabled',
  A11Y_SINGLE_APP_MODE_ENABLED: 'a11y.single_app_mode_enabled',
  A11Y_ON_OFF_SWITCH_LABELS_ENABLED: 'a11y.on_off_switch_labels_enabled',
  A11Y_SPEAK_SCREEN_ENABLED: 'a11y.speak_screen_enabled',
  A11Y_SPEAK_SELECTION_ENABLED: 'a11y.speak_selection_enabled',
  A11Y_RTL_ENABLED: 'a11y.rtl_enabled',
  OS_NAME: 'os.name',
  OS_VERSION: 'os.version',
  OS_VERSION_MAJOR: 'os.version_major',
  OS_BUILD: 'os.build',
  DEVICE_NAME: 'device.name',
  SERVICE_NAME: 'service.name',
  SERVICE_VERSION: 'service.version',
  WEB_VITAL_NAME: 'web.vital.name',
  WEB_VITAL_VALUE: 'web.vital.value',
  WEB_VITAL_RATING: 'web.vital.rating',
  WEB_VITAL_ID: 'web.vital.id',
  WEB_VITAL_TARGET_SELECTOR: 'web.vital.target_selector',
  WEB_VITAL_CLS_PREVIOUS_RECT_X: 'web.vital.cls.previous_rect.x',
  WEB_VITAL_CLS_PREVIOUS_RECT_Y: 'web.vital.cls.previous_rect.y',
  WEB_VITAL_CLS_PREVIOUS_RECT_WIDTH: 'web.vital.cls.previous_rect.width',
  WEB_VITAL_CLS_PREVIOUS_RECT_HEIGHT: 'web.vital.cls.previous_rect.height',
  WEB_VITAL_CLS_CURRENT_RECT_X: 'web.vital.cls.current_rect.x',
  WEB_VITAL_CLS_CURRENT_RECT_Y: 'web.vital.cls.current_rect.y',
  WEB_VITAL_CLS_CURRENT_RECT_WIDTH: 'web.vital.cls.current_rect.width',
  WEB_VITAL_CLS_CURRENT_RECT_HEIGHT: 'web.vital.cls.current_rect.height',
  WEB_VITAL_INP_INPUT_DELAY_MS: 'web.vital.inp.input_delay_ms',
  WEB_VITAL_INP_PROCESSING_DURATION_MS: 'web.vital.inp.processing_duration_ms',
  WEB_VITAL_INP_PRESENTATION_DELAY_MS: 'web.vital.inp.presentation_delay_ms',
  WEB_VITAL_LCP_LOAD_DELAY_MS: 'web.vital.lcp.load_delay_ms',
  WEB_VITAL_LCP_LOAD_TIME_MS: 'web.vital.lcp.load_time_ms',
  WEB_VITAL_LCP_RENDER_DELAY_MS: 'web.vital.lcp.render_delay_ms',
  WEB_VITAL_LCP_RESOURCE_URL: 'web.vital.lcp.resource_url',
  BROWSER_NAV_DOM_COMPLETE_MS: 'browser.navigation.dom_complete_ms',
  BROWSER_NAV_DOM_CONTENT_LOADED_MS: 'browser.navigation.dom_content_loaded_ms',
  BROWSER_NAV_DOM_INTERACTIVE_MS: 'browser.navigation.dom_interactive_ms',
  BROWSER_NAV_LOAD_EVENT_MS: 'browser.navigation.load_event_ms',
  BROWSER_NAV_FIRST_BYTE_MS: 'browser.navigation.first_byte_ms',
  SEVERITY_NUMBER: 'severity_number',
  SEVERITY_TEXT: 'severity_text',
} as const;
export type AttrKey = (typeof ATTR)[keyof typeof ATTR];
