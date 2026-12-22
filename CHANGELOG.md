# Changelog

All notable changes to this package will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Upgrading

- `anr.duration_ms` and `ui_hang.duration` now mean the hang's length, not the
  time at detection (see Changed). The old value is in `anr.detection_ms` /
  `ui_hang.detection_duration`.
- RN ANRs now have a crash-group title. JS-thread hangs are titled
  `Application Not Responding (JS thread)` and form their own group, apart
  from main-thread ANRs (`Application Not Responding`).

### Added

- **Android: an ANR the app dies in is no longer lost.** The watchdog saves
  each ANR to disk when it detects it, with the session, user, release and
  breadcrumbs current then, and deletes it once its span is exported. A hang
  that ends with the process dying (the user closing the "isn't responding"
  dialog, the OS killing a JS-thread hang) or whose export failed is sent on
  the next launch, under the session and user it happened in, with
  `anr.delivery` = `next_launch` (and `crash.session_source` = `delivery` when
  it saved no session). A report is tried on three launches at most, once per
  process, dropped after seven days, and at most 20 are kept. With the offline
  buffer on, a failed export is left to it instead. A report whose span was
  handed to the exporter but whose export was not confirmed when the process
  died is sent again with the same `anr.report_id` and
  `anr.possibly_duplicate` = `"true"`: an ANR may then appear twice, but is
  not lost. JS marks a report handed over when it exports the span; a report
  sent while the main thread is still hung (`ongoing`) is marked natively as
  it is sent, in case the app is killed before the export is confirmed.
- **Android: an ANR the OS kills the app for counts once.** The OS's
  ApplicationExitInfo record of the kill (Android 11+) used to arrive as a
  `native_crash` next to the ANR. When a saved report of the same process
  covers it, the record is dropped and the OS's thread dump moves onto the
  ANR span as `crash.tombstone`, with `anr.killed_by_os` = `"true"`. Only a
  main-thread hang that never recovered covers a kill, the latest one that
  started before it (within 30 minutes, and within 10 s of its end if it
  ended after being reported as `ongoing`); a delivered one covers it through
  a short ledger of the last 20. With ANR detection turned off later, a
  report holding such a record gives it back as the exit record, before the
  crash reader runs, so the kill is still sent. A hang reported as `ongoing`
  that ends later updates its saved report to its real length (`hang_end`).
  The 30 minutes count from when the hang began, even when a freeze of the
  whole process was left out of its length (which moves the span's start).
- ANR spans carry `crash.type` = `anr`, `error.message` and `anr.source` =
  `watchdog`, as the native Android and iOS SDKs send them, so they get a
  crash-group title and show up in `scout rum crashes --kind anr`.
  `anr.source_thread` is still sent. The OS's own ANR record (exit info)
  carries `anr.source` = `exit_info`.
- `crash.report_id` on every `native_crash` (`exit.report_id` on `app_exit`):
  the same on every launch that sends a report. NDK and KSCrash reports
  already had one; JVM crashes, exit-info records and MetricKit reports now
  get one too, saved with the report.
- `anr.recovered`: `"true"` when the thread answered again, `"false"` when the
  report went out while it was still hung or the process ended in the hang.
- `anr.js_also_unresponsive` = `"true"` on a main-thread ANR whose JS
  heartbeat had already stopped before the main thread did; the JS thread's
  stack is then in `anr.threads_json` too.
- `anr.stack_thread` (Android): whose stack `anr.threads_json` /
  `anr.main_thread_stack` hold, `main` or `js`. A JS-thread hang reads the JS
  thread and says `main` when it fell back to the main thread because the JS
  thread could not be found.

### Changed

- **`anr.duration_ms` and `ui_hang.duration` are the hang's length**, measured
  until the thread answers again, and the span runs from the hang's start to
  its end. They used to be the time at detection (about the threshold: a 10 s
  hang read 5 s). The detection time moves to `anr.detection_ms` /
  `ui_hang.detection_duration`. `anr.duration_source` / `ui_hang.duration_source`
  says how the length was measured: `hang_end`, `ongoing` (a main-thread hang
  still going 10 s after detection is sent as it stands) or `process_exit`
  (sent on the next launch; the length last seen). The span is now sent when
  the hang ends rather than at detection. A JS hang's length leaves out time
  the main thread was blocked.
- **Android: the ANR watchdog runs only while the SDK is enabled**, like crash
  capture: it starts at the first enabled point, after the session context is
  pushed, and stops when the SDK is disabled (a hang open then is followed to
  its end), so nothing new is saved while disabled and saved reports wait for
  an enabled launch. With `enableAnrDetection: false`, saved reports are
  deleted.
- `enableLongTaskDetection` is documented as web-only: React Native ignores
  it. Docs say how JS-thread stalls are reported there (`enableFrameMetrics`,
  and on Android the ANR watchdog); iOS has no JS-thread watchdog.
- The `scout.config` diagnostic log's `scout.config.track_long_task`,
  `track_native_long_tasks` and `track_cross_platform_long_tasks` say what is
  in effect: on React Native they follow `enableFrameMetrics`, since
  `enableLongTaskDetection` does nothing there.
  `scout.config.enable_long_task_detection` still reports the flag as given.
- The native crash reader reads and writes its duplicate-matching state in
  parallel: on a busy startup each storage call could take a second or more,
  which delayed the crash spans.

### Fixed

- **Crash reports are kept until their export is confirmed (Android and
  iOS).** The next launch deleted a saved crash report (JVM, NDK, exit-info,
  KSCrash, MetricKit) as soon as it emitted its span, before the export was
  confirmed. If that launch died first, often within seconds, the crash was
  lost. A report is now deleted once the export carrying its span succeeds
  (or right away when it isn't sent: a duplicate, or from a disabled
  stretch). If the export fails it stays for the next launch, unless the
  offline buffer holds the spans. A report sent again keeps its
  `crash.report_id`, and the breadcrumbs, screen, session and user its first
  send took from the launch before it, so both copies match and the backend
  can drop one. A process hands each report out once, so a JS reload doesn't
  send it again.
- **Android: an ANR reported while the main thread is still hung is no
  longer sent again on the next launch.** React Native's `fetch` settles its
  promise from a JS timer, and on Android JS timers run off the main thread's
  frames. The export of an `ongoing` ANR was therefore confirmed only once
  the main thread was free. When the app died in the hang first (the user
  closing the "isn't responding" dialog, the OS killing it), the next launch
  sent the same report again with `anr.possibly_duplicate` = `"true"`. On
  React Native the SDK now exports with `XMLHttpRequest`, whose completion
  needs no timer, so the report is deleted as soon as its export succeeds. A
  kill while the upload is in flight can still send it twice, with one
  `anr.report_id`. As for any delivered report, the OS's record of a later
  kill for that hang is then dropped, so `crash.tombstone` and
  `anr.killed_by_os` no longer arrive for an ANR already sent as `ongoing`.
- **Android: the first ANR or crash after a fresh install is matched to its
  exit record.** With no exit-info history at all (a fresh install) no
  watermark was saved, so the next launch took the first death for history
  and dropped its record. An ANR the OS killed the app for then arrived
  without `anr.killed_by_os` and `crash.tombstone`. The first watermark is now
  this process's start when the OS has no records.
- **Replayed ANRs and native crashes carry the screen they happened on.** A
  report sent on a later launch had `screen.name` overwritten with the screen
  the delivering launch was on (often its first). It is now the last screen
  in the report's breadcrumbs (`crash.last_screen` for crashes), and left out
  when the breadcrumbs name none.
- **Android: disabling the SDK during a hang no longer mislabels it.**
  `Scout.setEnabled(false)` stopped the ANR watchdog at once, so a hang open
  then kept its "process ended" defaults and was sent on a later launch as
  `anr.recovered` = `"false"`, `anr.duration_source` = `process_exit` even
  though the app lived. The watchdog now follows a hang that is open when
  it is stopped to its end (opening no new one), so the saved report has its
  real length and says it recovered. Turning the SDK on again while that
  hang is still open hands it back to the same watchdog, so it is reported
  once instead of being detected a second time.
- **Android: a replayed ANR sent again keeps the session and user it was
  first sent under.** A saved ANR without a session or user takes the
  delivering launch's (`crash.session_source` = `delivery`). That stand-in
  is now saved into the report before it is sent, so a later launch that
  sends it again (the first one died before the export was confirmed) sends
  the same session, user and `crash.session_source`.
- **Android: the crash reader no longer deletes reports written after it
  read.** Clearing the pending crash reports deleted the whole directory,
  including a crash (or handed-back exit record) written between the read
  and the clear. It now deletes only the files it read.
- **Android: NDK crash binary images arrive as JSON.** The NDK handler writes
  `crash.binary_images_json` as a JSON array; the reader turned it into
  `"[object Object],[object Object],…"`, so the RUM UI had no images and
  showed no Symbolicate button for RN NDK crashes. Nested report values are
  now kept as JSON.
- **Android: a main-thread hang no longer also reports a JS-thread ANR.** The
  JS heartbeat is a JS timer, and React Native runs timers off the main
  thread's frames, so every main hang silenced it too and produced a second
  `anr` span (`anr.source_thread` = `js`) showing an idle JS thread. Time the
  main thread was blocked no longer counts against the JS thread.
- **Android: backgrounding the app no longer produces a JS-thread ANR.**
  React Native pauses JS timers in the background, the heartbeat included.
  No new JS hang is opened while the app is in the background (also when the
  watchdog starts there, read from the React host's lifecycle), and the time
  away isn't counted when it returns. A JS hang already detected when the app
  goes to the background is still reported, as `ongoing`, and if it is still
  going after the return it is not reported again. Right after a return, JS
  silence and main-blocked time count from the return, so neither a JS hang
  nor a main hang then picks up the time away.
- **No false ANRs after the whole app was frozen.** When the process is
  frozen or starved (the cached-app freezer, a debugger pause, an overloaded
  device, an iOS app resumed from the background), the watchdog stops too, and
  on waking it saw heartbeats many seconds old from threads that were idle.
  After the watchdog oversleeps by more than 500 ms, detection now waits one
  recovery window: a thread that answers in it was not hung, and one that
  does not is judged on its silence. The oversleep is subtracted from that
  silence only when the silence started before the sleep began (the thread
  last answered, or the app returned from the background, before it); a
  silence that started during or after the sleep doesn't contain the freeze
  and is judged whole. The window and the subtraction are granted at most
  once per heartbeat, so a device starved for good still reports a real
  hang. On Android and for iOS UI hangs.

- **Android: the ANR watchdog no longer crashes the app it is watching.** When
  it detected a hang it read every thread's stack (`Thread.getAllStackTraces()`),
  which makes ART suspend every thread. If one did not suspend in time (seen
  with ART's own Profile Saver thread on an Android 10 emulator), ART aborted
  the process with "Thread suspension timed out". The watchdog now reads one
  thread's stack. A main-thread hang carries `anr.main_thread_stack` and an
  `anr.threads_json` holding the main thread alone. A JS-thread hang
  (`anr.source_thread` = `js`) carries the JS thread alone in
  `anr.threads_json` and no `anr.main_thread_stack`; if the JS thread cannot be
  found it falls back to the main thread. A stack cut at 64 frames ends with
  a `...` entry in `anr.threads_json` too, as in `anr.main_thread_stack` and
  the Scout Android SDK. `anr.thread_count` is no longer sent. When the OS kills the app for an ANR, the full thread dump still
  arrives on the next launch as `crash.tombstone` on the ApplicationExitInfo
  ANR record (Android 11+).

## [0.1.29] - 2026-12-16

### Upgrading

If you set `beforeSend`, check it against the changes below before upgrading:

- It now also sees spans from `startChildSpan` / `withSpan`, `Scout.tracer`
  and other libraries; a filter that keeps only Scout's span names drops them.
- A call you drop by URL has already sent its `traceparent`. To keep a call out
  of tracing entirely, move it to `ignoreUrlPatterns`.
- Rename span attributes named `type`, `name`, `message` or `severity`.

### Changed

- **`beforeSend` runs on a span when it ends, with every attribute it is
  exported with.** It ran when a span started, so a span that stays open was
  exported with values the filter never saw: on `screen_view`, the web vitals
  (including `web.vital.lcp.resource_url`), scroll depth, page states and
  custom timings added while the page was open; on `http.request`, the status
  code, duration, resource timings and GraphQL errors. Spans created with
  `startChildSpan` / `withSpan`, through `Scout.tracer`, or by another library
  on the global OpenTelemetry provider were not filtered at all; now they are.
  Spans created and ended in one step (taps, errors, vitals) are filtered as
  before. The filter still runs once per span, and what it returns is what is
  exported and what the WebView bridge relays. A filter can now drop calls by
  status (`event['http.response.status_code'] === 404`). Because it runs at
  the end, anything it reads from your app (a consent flag, say) is read then.
  A value it sets that OpenTelemetry can't export (an object, a `URL`) removes
  the attribute.
- **With `beforeSend` set, a span attribute named `type`, `name`, `message` or
  `severity` is not exported.** Those are the event's own fields, so such an
  attribute shadowed them (a filter checking `event.type === 'span'` saw your
  value) and couldn't be told apart to redact. The filter now always sees the
  real fields. Spans `emitSpan` creates already dropped these; spans now
  filtered for the first time (`startChildSpan`, `withSpan`, `Scout.tracer`)
  drop them too. Rename them (`db.type`, `error.message`) to keep them.
- **`Scout.startRootSpan` always returns a recording span.** A page view
  `beforeSend` drops is now dropped when it ends, so `isRecording()` no longer
  tells you it will be dropped.
- **The WebView bridge relays every attribute a span is exported with**,
  including those set on `tracked.span` after it started, whether or not
  `beforeSend` is set.
- **A first-party `http.request` dropped by `beforeSend` has already sent its
  `traceparent`.** The filter now runs after the response, so the header has
  gone out; your backend's spans for that call point to a parent that never
  arrives. To keep a call out of tracing entirely, list it in
  `ignoreUrlPatterns`. `Scout.startTrackedSpan` no longer returns `null` for a
  span `beforeSend` will drop.
- **Anything sent to Scout from inside `beforeSend` is dropped.** A filter that
  logs, or emits a span, through Scout recursed until the stack overflowed. A
  span the filter ends itself is dropped too; work it starts asynchronously
  isn't affected.

## [0.1.28] - 2026-12-15

### Added

- **`enableRouteTracking` (web, default `true`).** `false` mounts no route
  tracker, so no `screen_view`, `screen_load` or `view_session` spans are
  sent. Route tracking was the one web tracker that could not be turned off.

### Fixed

- **React Native: a native crash is credited to the user it happened to.** A
  native crash is sent on the next launch, and it took its user (`user.id`,
  `user.anonymous_id` and the `setUser` attributes) from whoever was logged in
  then. If another user had logged in on the device first, the crash was
  credited to them: in per-user crash counts, Affected Users and that user's
  sessions. The SDK now saves the user with the report when the crash
  happens (Android NDK and JVM handlers, iOS KSCrash) and sends it under that
  user; a crash while no user was set is sent with no user. Android JVM
  crashes now also keep the session they happened in, which they lacked. A
  user context over 4 KB is not saved by the NDK handler, and MetricKit and
  Android exit-info reports, and reports written by earlier SDK versions,
  are still sent under the user current at that time. Every replayed crash
  now says which: `crash.user_source` is `crash_time` when the report saved
  its user and `delivery` when it fell back (`exit.user_source` on
  `app_exit`).
- **`beforeSend` now runs on page views.** `screen_view` spans (web and React
  Native) were created without it, so a filter that scrubbed `view.url`
  everywhere else still exported the full page URL on page views, query
  string included: after an OAuth sign-in, the `code` and `state`. The filter
  now sees the attributes a `screen_view` starts with, and what it returns is
  what is exported. Values the SDK adds while the page is open (web vitals,
  scroll depth, page states, custom timings) are not filtered. Returning
  `null` drops it: the screen's other spans still share one trace, under a
  parent that is not exported. If your `beforeSend` keeps only the span names
  it lists, add `screen_view` to that list, or the screen's spans lose their
  parent.
- **Hash-routed pages are named without their query.** A `#/callback?code=…`
  route was named `/callback?code=…`, and the screen name is on every event,
  in breadcrumbs, in `view.referrer` and a metric dimension, so the code
  leaked there too and each code made a new metric series. The query is now
  cut, as it already was for path routes; a change of query alone no longer
  starts a new page view.

## [0.1.27] - 2026-12-08

### Fixed

- **Error stacks and causes are cut at whole frames, and `error.causes_json`
  is always valid JSON within its cap.** The caps (8,000 characters for
  `error.stack_trace`, 2,000 per cause stack, 4,000 for `error.causes_json`,
  2,000 for `error.handling_stack`) were applied at an exact character
  count. The last frame was cut mid-line, so it could not be symbolicated,
  and `error.causes_json` was cut mid-JSON, so the whole cause list failed
  to parse and none was shown. On iOS, where each frame carries the bundle's
  full path, that happened after a dozen frames. Cuts now land on the last
  whole line. An over-long cause chain gives frames priority: when there are
  frames to make room for, messages are cut to a quarter of the cap; the
  direct cause keeps as many frames as fit, then as many deeper causes as
  fit, then their frames; a cause's type is capped too.
  `error.causes_truncated: true` says something in the causes was cut (a
  cause stack over its cap, or the chain shortened); it is absent otherwise.
  Errors under the caps are reported exactly as before, and the error
  fingerprint (computed from the full stack) is unchanged.
- **iOS: a crash after a launch that sent an earlier crash report keeps its
  OS, device and memory details.** After sending pending reports, the SDK
  called KSCrash's `deleteAllReports`, which in KSCrash 2.6 also deletes the
  running process's sidecar files: the `system` section (OS and app version,
  device, memory), app memory and app state that KSCrash fills into a report
  when it is read. Any later crash in that session arrived without them; in
  a crash loop, every crash after the first. The SDK now deletes only the
  reports it drained (keeping one it couldn't write, for the next launch), and
  runs KSCrash's cleanup of old runs' sidecar files, which keeps the current
  run's, on every launch, off the launch path (KSCrash 2.6+; earlier
  versions have no sidecars).
- **iOS: a crash report keeps the release that crashed even without its
  system section.** KSCrash fills in a report's `system` section (app
  version and build) on the next launch from the crashing run's sidecar
  files. Those were deleted whenever the session had started by sending an
  earlier report (fixed above), so the crash was counted under the release
  that delivered it. The running release is now also recorded in KSCrash's
  user info (written by the crashing process itself) before KSCrash
  installs, and a report without a system section takes `crash.app_version`,
  `crash.application_version` and `crash.application_build_version` from
  there, as a backstop. The keys stay out of `crash.user_info_json`.
  `crash.release_source` (`system` or `user_info`) says where a report's
  release came from; `user_info` should now be rare.
- **React Native: fatal JS errors now reach Scout.** React Native ends the app
  right after a fatal error, so the `error` span (the only report with the
  Hermes stack and `scout.ota.id`) and every span still queued for export were
  lost; only a native crash report without JS frames arrived. A fatal error is
  now reported and the queue flushed before React Native's own handler runs,
  traces first, waiting at most 2 seconds; an offline or slow network delays
  the crash by no more than that. Without a network the error span is lost,
  unless the offline buffer (`offlineBuffer`) is enabled: then a failed export
  goes straight to it, with no retry backoff, and the flush waits for the
  write. Later fatal errors still reach React Native's handler when the app
  survives one (a dismissed red screen in development). Non-fatal errors are
  handed on at once, as before.

### Added

- **React Native: report which over-the-air (OTA) JS update is running, so its
  errors are symbolicated against that update's source map.** New config
  `otaId` and `Scout.setOtaId(id)` (for libraries that answer asynchronously;
  `null` clears it, and a call before `initialize()` is held). The ID goes on
  every span as `scout.ota.id`; upload the update's map with
  `scout artifacts upload --debug-id <the same ID>`. Blank values and the
  all-zero UUID count as no update. A held "no update" from before
  `initialize()` doesn't erase `config.otaId`. An `app_unclean_exit` carries the
  OTA ID of the launch that died (kept in the session marker, saved as soon as
  the ID is set); native crash
  reports read at the next launch carry none. Apps that don't set it are
  unchanged.

### Fixed

- **Android: a crash the SDK caught is no longer counted again from exit
  info.** On the next launch, Android's `ApplicationExitInfo` record of the
  same death was reported as a second crash (`native_crash` / `jvm_crash`
  with `crash.source=exit_info`) next to the in-process report (`ndk_signal`
  / `uncaught_exception`), in the same session. Such a record is now dropped
  when an in-process crash of the same kind, from the same process where both
  name one, happened up to 10 seconds before the recorded death (60 seconds
  when both name the same process); its OS tombstone (`crash.tombstone`)
  moves onto the in-process crash. Exit-info crashes with no in-process
  report are still reported. An exit record delivered again on a later launch
  is reported once. JVM crash reports now carry `crash.pid`. If the app is
  reopened before Android has recorded the exit, the record arrives a launch
  later: it is still dropped, but its tombstone can no longer be attached to
  the crash already sent.

## [0.1.26] - 2026-11-27

### Fixed

- **iOS: MetricKit crashes and hangs show up in RUM again.** 0.1.25 sent them
  without a session, and RUM's rollup tables leave out crash, error and ANR
  events that have no `session.id`, so they were missing from the crash list
  and counts. They now carry the session that was running at their payload
  window (`crash.session_source=crash_time`): the latest session started by
  then that hadn't been idle for longer than the session timeout. The SDK
  keeps a short history of recent sessions for this
  (`scout.session.history`: id, start, last activity, up to 30 sessions or
  7 days, written when a session starts and at most once a minute after,
  removed when RUM is disabled). When no recorded session covers the window,
  for example a launch killed before the SDK started, or the window is wider
  than 5 minutes, the session reading the report is used and marked
  `crash.session_source=delivery`.
- **iOS: MetricKit crash titles stay the same for every report of one cause.**
  0.1.25 used the full termination reason, which holds the bundle id, process
  id, a per-launch UUID and measured times, so each report became its own
  issue. Watchdog terminations (`0x8BADF00D`) are now titled by cause:
  `Watchdog: scene-create timeout`, `Watchdog: scene-update timeout`,
  `Watchdog: failed to terminate`, else `Watchdog termination`. Other
  termination reasons keep their first non-blank line without bundle and
  process ids, UUIDs, long hex values and measured times. The full text stays
  in `crash.termination_reason`. Because the titles change, MetricKit crashes
  reported after the upgrade start new crash groups: existing groups stop
  growing, and alerts on new crash groups may fire once for them.

## [0.1.25] - 2026-11-25

### Fixed

- **iOS: MetricKit crashes no longer inflate crash counts.** MetricKit
  delivers its crash reports late, usually on the next launch, and they were
  counted on top of the crashes the in-process handlers had already caught,
  stamped with the delivery time and session, and all grouped as one issue.
  - A MetricKit crash that matches an in-process crash (crash time inside the
    MetricKit payload window, same app version and signal where both sides
    know them) is dropped, also when it arrives on a later launch. Each
    in-process crash absorbs one MetricKit report, preferring one with the
    same signal. SIGKILL and watchdog terminations, which no in-process
    handler can catch, are always reported.
  - A MetricKit crash is placed at the start of its payload window instead of
    the delivery time (`crash.timestamp_source=metric_kit_payload_begin`), and
    isn't attached to the session that read it.
  - `crash.reason` is set from the termination reason, else the exception type
    and signal (for example `EXC_BAD_ACCESS (SIGSEGV)`), so different causes
    group separately.
  - MetricKit hangs (`metric_kit_hang`) are sent as `anr` spans
    (`anr.source=metric_kit`) instead of `native_crash`.
- **Crashes reported after an app update count under the release that
  crashed.** A crash replayed on a later launch was sent with the running
  app's resource, so a crash in the previous version showed up under the new
  one. When the report names its own version and build and they differ from
  the running app's, its `native_crash` or `app_exit` span now carries
  `service.version` (`version+build`), `app.version` and `app.build` from the
  crash; every other resource attribute and every other span is unchanged.
  It goes through the same export pipeline (kill switch, sampling,
  `beforeSend`, retries, offline buffer). Applies only when the SDK derived
  `service.version` from the app's metadata, not when `serviceVersion` is set
  in the config, and when the running app has a build number. Reports
  without a build keep the running release.
  Such a span starts its own trace instead of sitting inside the current
  launch's trace.
- **Every crash writer records the release that crashed.** The release
  correction above needs a report to name its own version and build; the
  Android writers recorded only the version, or neither, so their crashes
  were still counted under the release that delivered them. Reports now carry
  `crash.app_version`, `crash.application_version` and
  `crash.application_build_version` of the process that crashed, with the
  build in the same format as the running app's `app.build`:
  - Android NDK signal handler: adds the build (`versionCode`, cached at
    install like the version, written by the handler without allocating).
  - Android uncaught JVM exceptions: version and build, read once at install.
  - Android `ApplicationExitInfo` (`jvm_crash`, `native_crash`, `anr`,
    `app_exit`): each process records its pid, name, start time and release
    when the SDK starts, and an exit record gets the release of the process
    it describes. Exits with no record of their own (a process that died
    before the SDK started, or history from before this version) keep the
    running release instead of guessing.
  - iOS: KSCrash reports also set `crash.app_version`; the bundled signal
    handler and NSException writer (not installed, KSCrash handles both)
    record version and build too.

## [0.1.24] - 2026-11-17

### Fixed

- **Android: the native crash handler now supports 16 KB memory pages.**
  `libscout_signal_handler.so` is compiled in the app's own build, and with
  NDK r27 (the React Native default) it was linked with 4 KB page alignment,
  so Google Play rejected apps targeting Android 15+ with "Your app does not
  support 16 KB memory page sizes". It is now linked with
  `-z max-page-size=16384` on every NDK version.

## [0.1.23] - 2026-11-13

### Added

- **Runtime kill switch: `enabled` / `Scout.setEnabled()` / `Scout.enabled`.**
  `setUserSampling(false)` only drops spans, from the next session on. An app
  that must not record at certain times (outside working hours, say) can now
  pass `enabled: false` to `initialize()` and flip `Scout.setEnabled()` at
  runtime in the same process. While disabled no session is created, resumed
  or extended, and nothing is exported or buffered: no spans, logs, metrics,
  errors or crash reports (overriding `alwaysCaptureErrors`), and no request to
  the collector at all. Disabling flushes what was already recorded, then ends
  the session; enabling always starts a fresh, normally sampled session. The
  value is not persisted, and a call made before `initialize()` is held and
  wins over the config value. Also on `useScout()`.
- Crashes that happen while disabled are never reported by a later launch.
  The native handlers persist reports on their own, so Scout records when it
  was disabled (`scout.disabled_periods`, written only once the switch is
  used) and drops pending reports dated inside those periods at drain time. A
  crash from an earlier enabled run is kept until the next enabled point.
  iOS MetricKit diagnostics, which carry only a 24-hour window, are dropped
  when that window overlaps disabled time. The unclean-exit marker is armed
  only while enabled and disarmed on disable or shutdown.

### Follow-ups

- A WebView page bridged with `setWebViewBridge` does not follow the native
  host's switch yet; call `Scout.setEnabled` in the page as well.

## [0.1.22] - 2026-11-05

### Added

- **User-based sampling: `userSampling` / `Scout.setUserSampling()`.**
  Previously every session was sampled independently, so one user ended up with
  some sessions kept and others dropped. Your app can now decide per user,
  typically from its own remote config: `true` keeps all of that user's
  sessions, `false` drops their spans, and `null` (the default) keeps today's
  roll at `sessionSampleRate`. The value is decided once per session, applies
  from the next session start, and is persisted. A "no" user still sends logs
  and metrics, and error-class spans still pass while `alwaysCaptureErrors` is
  on. `clearUser()` resets the value. With user sampling in play, `clearUser()`
  and `setUser()` with a different id start a new session. Spans, logs and
  metrics carry `session.sampling_source` (`user` | `fallback`).
- **WebView pages follow the host's sampling decision.**
  `setWebViewBridge({ sampled, samplingSource })` binds the page to the host's
  decision, so a host "no" stops the page's spans too, including in
  session-only mode. Hosts that send no `sampled` keep the old forced-sampled
  behaviour.

### Changed

- **`session.sampling_source` is a new metric dimension.** It has two values, so
  cardinality stays bounded.

## [0.1.21] - 2026-09-30

### Added

- **Network quality on every span.** `network.connection.effective_type`
  (`slow-2g` / `2g` / `3g` / `4g`), `network.connection.rtt_ms` and
  `network.connection.downlink_mbps` are read from the Network Information API
  per span, so a connection that degrades mid-session is visible. Chromium
  only; Safari and Firefox do not implement the API and report nothing.
  Suppressed by `enableConnectivityTracking: false`. (B14-1928)

### Fixed

- **`network.connection.type` reports the real transport instead of the literal
  `"unknown"`.** The web resource attribute was hard-coded, so every browser
  session shipped `unknown` while the SDK already held the live value. It now
  carries the transport the browser reports (`cellular` / `wifi` / `ethernet`
  / ...), matching the value space the native SDKs emit, and is also stamped
  per span. `effectiveType` no longer leaks into this attribute: it is a
  round-trip-time estimate, not a transport, and now has its own key.
  (B14-1928)

## [0.1.20] - 2026-09-22

Five RUM accuracy defects found in a page embedded in an Android app's WebView.
Unclean exits, SDK-internal errors and frozen frames were all over-counted
there; none of the fixes change what a correctly reported session looks like.

### Fixed

- **The web session marker no longer re-arms itself while the page is
  hidden.** `visibilitychange: hidden` cleared the marker, but the 10 s
  heartbeat wrote it back as active regardless of visibility. An embedded
  WebView keeps running timers after the host pauses it and is then destroyed
  without `pagehide`, so every routine close was reported as an
  `app_unclean_exit` on the next open (one such app reported ~8× more of them
  than `app_startup`). The heartbeat now writes the current visibility, and the
  Page Lifecycle `freeze` / `resume` events clear and re-arm it. The native
  marker's heartbeat likewise writes the current `AppState`. (B14-2079)
- **Unclean-exit reports follow the dead session's sampling decision.** The
  marker now records whether its session was sampled, and an unsampled
  session's exit is not reported: it exported nothing else, and the lone span
  escaped `sessionSampleRate` for 100 % of sessions. (B14-2080)
- **One report per terminated session.** A session resumed within
  `sessionTimeoutMinutes` keeps its id, and the fresh marker named it again,
  so kill → reopen → kill filed the same session once per reopen (up to 7
  times in the field). The marker remembers the last session it reported.
  (B14-2081)
- **`web-vitals` no longer throws on Chrome < 92 WebViews.** web-vitals 5
  calls `Array.prototype.at()` while tracking CLS and INP; on an Android 8.1
  system WebView (Chrome 87) that is `TypeError: this.o.at is not a function`
  on every layout shift, for the life of the page, filed by our own error
  tracker as an application error. CLS and INP are now registered only where
  `Array.prototype.at` exists; LCP, FCP and TTFB still report there. The
  package ships no polyfill — `web-vitals` is a runtime dependency that your
  bundler inlines next to the SDK, which is why the stack named a
  `scout-<hash>.js` chunk. (B14-2082)
- **Errors thrown inside the SDK bundle are no longer counted as application
  errors.** An uncaught error whose top frame is in the SDK (or `web-vitals`)
  carries `error.origin: sdk` and `error.category: sdk_internal`, is reported
  once per distinct failure per page, and is excluded from `error.count`,
  `view.error.count` and `error_click` frustration detection. Every other
  error now carries `error.origin: app`. (B14-2082)
- **One failing instrumentation can no longer abort `Scout.initialize()`.**
  Each installer is mounted in its own guard; before, a synchronous throw left
  the providers unregistered so `flush()` / `shutdown()` were no-ops and every
  later instrumentation was skipped.
- **`frozen_frame` / `long_task` no longer charge time the page spent in the
  background.** Web long tasks come from `PerformanceObserver` entries, and a
  WebView renderer suspended by its host mid-task reports one task spanning
  the whole suspension when it resumes — 25 s "frozen frames" were reported
  that were really the user switching apps. Entries overlapping a hidden,
  frozen or
  suspended interval are dropped, buffered entries from before the SDK
  installed are ignored, and `frozen_frame.duration` is capped at the new
  `frozenFrameMaxMs` (default 10 s) with `frozen_frame.capped: true`. The
  React Native rAF loop likewise skips frames that span a background
  `AppState` and applies the cap. (B14-2083)
- **One stall, one span.** Where the browser has Long Animation Frames
  (Chrome 123+) the tracker no longer also observes `longtask`, which
  described the same stall a second time — two `long_task`, two
  `frozen_frame`, two counter increments. (B14-2083)

### Added

- `enableUncleanExitDetection` config flag. Defaults to `true`, and on web to
  `false` inside an embedded WebView (Android system WebView `wv` UA token, or
  an iOS WKWebView UA with no `Safari/` product), where the host closes the
  page without any unload signal. Pass it explicitly to override the
  heuristic. Also reported in the `scout.config` log. (B14-2079)
- `frozenFrameMaxMs` config (default `10000`, min `700`) and the
  `frozen_frame.capped` attribute. (B14-2083)
- `error.origin` (`app` or `sdk`) on every error span, and
  `error.category: sdk_internal` on the SDK's own. (B14-2082)
- Browser floor: web builds are checked against Chrome / Android System
  WebView 87 and Safari 14. `make check-compat` (part of `make ci`) fails the
  build when `dist/` calls a runtime API newer than that floor.

## [0.1.19] - 2026-09-19

### Changed

- **Android low-memory kills are no longer crashes.** `ApplicationExitInfo`
  `REASON_LOW_MEMORY` (the OS reclaiming a cached background process) was
  written as a `native_crash` report with `crash.type: low_memory`. Play
  Console and Crashlytics don't count it, and on aggressive OEMs it outnumbers
  real crashes several times over, dragging crash-free rates far below the
  store's. It is now an `app_exit` span (`exit.reason: low_memory`,
  `exit.description`, `exit.importance`, `exit.pss_kb`, …) that never counts
  as a crash. Crash counts will drop; re-baseline any alert on `native_crash`.
  Parity with scout-flutter 0.3.0.
- **First launch with no exit-info watermark reports nothing.** Fresh installs
  used to drain the OS's exit history (up to 50 records, days old) into the
  session that had just started. The watermark is now recorded and the backlog
  skipped.

### Added

- `SPAN.APP_EXIT` (`app_exit`) and the `scout.span` marker the Android
  collector puts on a pending report to route it there.

## [0.1.18] - 2026-09-18

### Added

- **`app_startup.duration_ms`** on every `app_startup` span (native cold and
  warm, web cold and bfcache warm), next to the seconds-valued
  `app_startup.duration`. The unsuffixed key gave no unit and produced the same
  1000x display bug `anr.duration` did (fixed in 0.1.17 by renaming). Unlike
  ANR, the seconds key is *kept*: RUM plugins before 0.1.34 read only
  `app_startup.duration`, so dropping it would blank their startup panels.
  Backends coalesce `app_startup.duration_ms` over `app_startup.duration * 1000`.

### Fixed

- `docs/configuration.md` claimed `enableStartupTracking` measured a "hot" start
  and the 0.1.8 changelog entry named attribute keys that were never emitted.

## [0.1.17] - 2026-09-07

Eight data-quality defects found validating browser RUM against live data. Four
of them changed what the SDK writes to the wire; see **Breaking** below.

### Fixed

- **ANR detection no longer reports background-tab timer throttling as a hang**
  (B14-1858). Browsers clamp timers in hidden tabs to roughly once a minute, and
  the detector read its own throttled lateness as a blocked main thread — one
  false `anr` span per minute, indefinitely, from every backgrounded tab. The
  main thread now stops beating while hidden and resets the worker's baseline
  before it resumes, so neither the throttled interval nor the gap on return is
  charged as a hang. Spans carry `anr.visibility_state`; the SDK previously
  recorded no visibility signal at all.

- **`anr` spans now carry the hang in the span's own duration** (B14-1862).
  They were emitted as zero-duration markers, so the trace waterfall, p95
  duration panels and anything else generic over spans saw `0`; the real value
  was reachable only through a bespoke string attribute.

- **A deferred crash marker can no longer be attributed to a different tenant**
  (B14-1860). The marker lived under one unscoped `localStorage` key, and a
  single origin can serve many tenants — so a tab that died in one tenant was
  filed against whichever tenant the browser opened next, carrying its URLs and
  screen names across. The key is now scoped by service name and environment.
  The marker also records the originating `service.name`, `service.version` and
  `environment`, reported as `crash.service.name`, `crash.service.version` and
  `crash.environment`, and the span's `screen.name` is the dead session's rather
  than the detecting page's.

- **An ordinary tab close is no longer counted as a crash** (B14-1861).
  `pagehide` does not fire on force-quit, OS shutdown, tab discard or
  task-switcher eviction, so its absence is not evidence of a crash. These
  markers were written as `app_crash`, which feeds crash counters — routine user
  behaviour was depressing crash-free rate.

- **Web-vital histograms no longer have unbounded attribute cardinality**
  (B14-1859). `web.vital.id` (unique per measurement), `web.vital.value`
  (already the histogram's sum) and `web.vital.target_selector` (a ~250-character
  CSS chain) were metric *dimensions*, so every measurement became its own time
  series. They remain on the `web_vital` span, which is where dashboards read
  them.

- **One-shot web vitals are exported once instead of every interval**
  (B14-1859). FCP, LCP and TTFB fire once per page load, but histograms were
  cumulative with a fixed start time, so the same `count=1` point was re-exported
  every 30 seconds for the life of the page — roughly 180 rows for 3 real
  measurements in a 30-minute session. Histograms are now delta; counters remain
  cumulative.

- **`user.id` is no longer written into metric dimensions** (B14-1865). It is
  frequently an email address, and metric attributes are retained longer, rolled
  up harder and far more expensive to delete selectively than spans. It stays on
  spans and logs, where session correlation actually needs it.

- **A frustrated click no longer double-counts as two interactions**
  (B14-1863). A dead or rage click emitted a second `user_interaction` span
  rather than a distinct event, inflating `view.action.count` by one for every
  frustration — skewing engagement metrics by exactly the users having the worst
  experience. Frustrations now emit `user_frustration` and carry the originating
  `user_interaction.id`, `user_interaction.target` and
  `user_interaction.target.type` so the two can be joined.

- **A rage episode reports once, not once per click in the run** — the 120ms
  rage timer and the 600ms dead-click timer were independent, so one gesture
  could produce three spans.

- **Clicks in the first 100ms of a page are no longer classified as
  `error_click`.** The "last error seen" sentinel was `0`, which
  `performance.now()` is also close to just after load.

- **Third-party request URLs are sanitized by default** (B14-1864). Analytics
  beacons encode the current page URL in their query string, so a captured
  `collect` call carried an entire dashboard URL — template variable values, and
  with them a tenant's Kubernetes pod name — into stored traces. Query string
  and fragment are now dropped for non-first-party hosts. See
  `thirdPartyResources`.

### Added

- `thirdPartyResources: 'sanitized' | 'off' | 'full'` (default `'sanitized'`)
  controls how much of a non-first-party request URL is recorded. Same-origin
  requests are always treated as first-party, whatever `firstPartyHosts` says.

### Breaking

- `anr.duration` and `anr.threshold` are replaced by **`anr.duration_ms`** and
  **`anr.threshold_ms`**. The old keys carried *seconds* under names that gave
  no unit, while the SDK's own option is `anrThresholdMs` — an inconsistency
  that already produced a 1000x display bug downstream. The keys are renamed
  rather than silently redefined so old and new rows stay distinguishable:
  read `coalesce(anr.duration_ms, anr.duration * 1000)` while both exist.
  Applies to web and React Native.

- Unclean terminations are emitted as **`app_unclean_exit`**, not `app_crash`.
  Consumers that count crashes need no change; consumers that want to see
  unclean exits must add the new span name.

- Frustration signals are emitted as **`user_frustration`**, not
  `user_interaction`. Aggregations over `user_interaction` become correct
  automatically; anything that specifically wanted frustration spans must add
  the new name.

- Metric attributes are now a bounded set — `session.id`, `session.type`,
  `session.sample_rate` and `screen.name`. Attributes set via
  `setRuntimeAttribute()` / `setSessionAttributes()` and all `user.*` attributes
  no longer appear on metrics. They are unchanged on spans and logs.

## [0.1.16] - 2026-08-11

### Added

- `setWebViewBridge({ relay: true })` — a native host embedding this page (for
  example a Flutter app using `scout_flutter`'s `ScoutWebViewBridge`) can now
  take over span delivery. With `relay` set the page stops POSTing spans to the
  collector and hands them to the host's `send` callback instead.

  Previously `send` only ever *mirrored*: the page exported the span **and**
  passed a copy to the host, so every bridged interaction reached the backend
  twice — once under the web service name, once re-emitted natively. That
  duplication is now opt-in (`send` without `relay`) rather than unavoidable.

  Gating happens at the span exporter, not the emit path, so spans are still
  created, sampled and parented in relay mode and `firstPartyHosts`
  `traceparent` injection keeps working. Logs and metrics continue to export
  over HTTP in every mode, because the host-side re-emit accepts spans only.

- `Scout.isExportingSpans` — reports whether the page still owns span delivery.
  Useful for diagnosing a mis-wired bridge, which is otherwise silently lossy.

- `WebViewBridgeOptions` is now an exported type, and `setWebViewBridge`
  documents its three modes: session-adoption-only (recommended), relay, and
  mirror.

- Test coverage for the WebView bridge, which previously had none: session and
  anonymous-id adoption, sampling behaviour, forwarding from both `emitSpan`
  and `startTrackedSpan`, pre-`initialize()` injection, and relay gating.

## [0.1.15] - 2026-08-10

### Fixed

- Web Vitals now emit their core attributes under the `web.vital.*` namespace.
  `vital.name`, `vital.value`, `vital.rating`, `vital.id` and
  `vital.target_selector` were missing the `web.` prefix that every sibling
  attribute (`web.vital.cls.*`, `web.vital.inp.*`, `web.vital.lcp.*`), the
  emitted metrics (`web.vital.lcp`, `web.vital.fcp`, …) and the root-span
  rollups (`web.vital.<name>.value`) already used. Backends projecting
  `web.vital.name`/`value`/`rating` read empty values, so `web_vital` events
  rendered without a name or a measurement. The old keys also collided with
  the mobile `app_vital` schema, which owns `vital.name` and `vital.type`.

  **Breaking for consumers of the old keys:** the previous `vital.*` names are
  no longer emitted. Telemetry already ingested keeps the old attribute names.

## [0.1.14] - 2026-08-05

### Fixed

- `Scout.shutdown()` now genuinely stops Web Vitals. `installWebVitalsTracker`
  returned a no-op disposer, so the `web-vitals` observers — which have no
  unsubscribe API — kept reporting after shutdown, and every re-`initialize()`
  stacked another live callback. Registration is now once per document, routed
  to whichever instance is currently installed.
- `installStartupTracker` no longer re-emits a `cold` `app_startup` span when
  the SDK is re-initialized on the same document. Navigation timing describes
  the document, so the repeat carried byte-identical timings and skewed startup
  percentiles.
- `installRouteTracker` now restores the real `history.pushState` /
  `history.replaceState` on dispose. It captured `history.pushState.bind(history)`
  and restored that wrapper instead of the original, so every install/uninstall
  cycle left another `bind` layer on `history` — an unbounded chain for a host
  that mounts the SDK on every visit.

### Added

- `src/web/lifecycle.test.ts` covers `Scout.initialize` / `Scout.shutdown`,
  which had no tests: that shutdown restores every patched page global, and that
  install/uninstall cycles neither stack patches nor wedge re-initialization.

Both matter to hosts that mount and unmount the SDK rather than initializing
once per page load — Grafana app plugins and micro-frontends, where scoping
capture to the host's own lifetime is the only way to keep `service.name`
meaning what it says.

## [0.1.13] - 2026-08-05

Web interaction coverage and a distributed-tracing correctness fix. No default
turns anything off; `input` tracking is new and on by default — narrow it with
`interactionEvents` if your UI is text-heavy.

### Added

- **Interaction coverage beyond `click`.** Auto-tap tracking now also emits
  `user_interaction` spans for `change` (select / checkbox / radio / file /
  date / time / range), `submit` (form submission *and* Enter in a text entry,
  which React handlers routinely swallow), and `input` (debounced 500 ms after
  typing stops, one span per settled edit). `user_interaction.type` carries
  which one it was; existing `click` spans are unchanged.
- `interactionEvents` config option — the subset of
  `['click','change','submit','input']` to listen to. Defaults to all four;
  `[]` disables interaction tracking without touching `enableAutoTapTracking`.
- `user_interaction.trigger` attribute (`pointer` | `keyboard` | `unknown`),
  which distinguishes Enter-to-search from clicking a search button.
- `user_interaction.value` attribute, set only for controls with a closed value
  space (selected option label, `checked`/`unchecked`). Free text is never
  captured, and `password`/`email`/`tel`/`hidden` fields emit no `input` span at
  all and report their description as `redacted` rather than falling through to
  neighbouring text content.
- `Scout.startTrackedSpan()` — starts a span the caller ends later, applying the
  same `beforeSend`, sampling and view-counter bookkeeping as `emitSpan`. Needed
  wherever a span's ids must be known before the work it measures completes.

### Fixed

- **`XMLHttpRequest` sent a fabricated `traceparent`.** The header was built
  from fresh random ids rather than the emitted `http.request` span's, so XHR
  calls never correlated with their own span or with the backend, and the
  backend saw a parent span id it would never receive. Both `fetch` and XHR now
  derive the header from the span they actually export.
- A failed `XMLHttpRequest` emitted **two** `http.request` spans, because both
  the `error` and `loadend` listeners ran the finalizer.
- `fetch` spans were bypassing `beforeSend` and were not counted in
  `view.resource.count`; only the XHR path was. Both now behave identically.
- XHR `http.request` spans had a near-zero duration, since the span was created
  after the request finished. They now span the request.

### Changed

- XHR `http.request` spans now carry `http.provider.*` classification, which
  previously only `fetch` spans had.
- Documented that `headers` is read per export, so an expiring bearer token can
  be rotated by mutating the object passed to `initialize` — no re-init, no
  dropped batches. Locked by tests in `otlp-exporter.test.ts` / `config.test.ts`.

## [0.1.12] - 2026-08-03

Brings scout-react to parity with scout-flutter 0.1.23's production-hardening
work. **This release changes defaults.** Upgrading without action silently
turns off periodic vitals metrics, export retries and offline buffering, and
slows trace/log export from 5s to 30s. All of it is opt-in-able — see below.

### Changed — behavior (action required)

- **Vitals metrics are now opt-in.** `enableFrameMetrics`, `enableMemoryMetrics`
  and `enableCpuMetrics` default to `false` (were `true`). These are the
  highest-volume signals the SDK produces. A default `Scout.initialize()` now
  emits **no periodic metrics at all**. Restore with
  `{ enableFrameMetrics: true, enableMemoryMetrics: true, enableCpuMetrics: true }`.
- **Delivery is at-most-once.** `exportRetry.maxRetries` defaults to `0` (was
  `3`) and `offlineBuffer.enabled` to `false` (was `true`, with 5000/2000/5000
  item caps now `0`). Retrying an ambiguous failure — a timeout the collector
  may already have ingested — re-delivers identical span IDs; no duplicates is
  worth more than lossless delivery for RUM data. Restore with
  `{ exportRetry: { maxRetries: 3 }, offlineBuffer: { enabled: true, maxItems: {...} } }`.
- **Export cadence is 30s for all signals** (traces and logs were 5s; metrics
  unchanged at 30s). Tune with `exportIntervalSeconds`.
- **Vitals sampling is 60s** (memory/CPU/frame were 10s). Tune with
  `vitalsCollectionIntervalSeconds`.
- **Android exit-info records are no longer all crashes.** Only `REASON_CRASH`,
  `REASON_CRASH_NATIVE`, `REASON_ANR` and `REASON_LOW_MEMORY` are reported.
  Swipe-from-recents, Force Stop, self-exit, `REASON_SIGNALED`,
  `REASON_EXCESSIVE_RESOURCE_USAGE` and `REASON_INITIALIZATION_FAILURE` are
  normal process exits and are dropped — they were inflating crash counts with
  ordinary user actions.
- **`crash.type` on exit-info records now carries the real reason**
  (`jvm_crash`, `native_crash`, `anr`, `low_memory`) instead of the constant
  `"exit_info"`. **Dashboards filtering `crash.type = 'exit_info'` must move to
  the new `crash.source = 'exit_info'` attribute.**
- **Breadcrumbs are session-scoped.** A relaunched session no longer inherits
  the previous session's breadcrumb trail; those crumbs are attached to crash
  reports drained from the session that died instead.
- **`app_crash` is attributed to the crashed session.** `session.id` and
  `session.start_time` on the span are now the dead session's, and
  `crash.timestamp` is when the app was last known alive rather than when the
  crash was noticed on relaunch.

### Added

- `exportIntervalSeconds` (default 30, min 1) — one cadence for traces, logs
  and metrics. Per-signal `traceExportIntervalMs` / `logExportScheduledDelayMs`
  / `metricExportIntervalMs` still win when set explicitly.
- `metricExportIntervalSeconds` — metrics-only override.
- `maxExportBatchSize` (512) and `maxQueueSize` (2048) — applied to the trace
  and log processors.
- `vitalsCollectionIntervalSeconds` (default 60, min 1) — sampling cadence for
  memory, CPU, frame and battery vitals.
- `scout.react.version` resource attribute on every span, metric and log, on
  both web and native. Pinned to `package.json` by a CI contract test and not
  overridable via `resourceAttributes`.
- `crash.source` — which detection path produced a crash record.
- `crash.drain_app_state`, `crash.drain_process_start_time` and
  `crash.drain_uptime_secs` on drained native crash reports.
- Kotlin unit tests (`android/unit-tests`, `make test-android`) covering the
  exit-info classification and ANR hang-detection rules, plus a CI job.
- `make check-exports` (`publint` + `arethetypeswrong`), wired into `make ci`.
  Both pack the real tarball, so the exports map and the type-resolution matrix
  are checked as consumers see them.

### Fixed

- **Duplicate exports.** The stock `@opentelemetry/exporter-*-otlp-http`
  exporters wrap their transport in `RetryingTransport`, which re-sends up to
  five more times on 429/502/503/504 and on network errors — stacked under the
  SDK's own retry wrapper, one batch could reach the collector ~20 times.
  Replaced with a fetch-based OTLP/JSON exporter where one export is exactly
  one request; retry policy now lives in one place and is off by default.
- **Offline buffering was silently dead at zero retries.** The retry wrapper
  returned the exporter untouched when `maxRetries <= 0`, so the hook that
  feeds the offline buffer never ran. It now wraps whenever a buffer or debug
  logging is wired up.
- **Console-capture feedback loop.** With `captureConsole` + `debug`, the SDK's
  own `[scout]` diagnostics were captured as logs, which produced more exports,
  which logged again. `[scout]`-prefixed lines are no longer captured.
- **Web `crash.started_at` was the marker's write time**, not the session's
  start time.
- ANR detection latency: the watchdog polls every 100ms instead of
  `threshold/10` (500ms at the default threshold), so a hang is reported at
  threshold + ~0.1s.
- **Subpath types were unresolvable under classic `moduleResolution: "node"`.**
  `@base-14/scout-react/native`, `/react` and `/babel-plugin` all failed to
  resolve types — which covers most React Native tsconfigs. Added
  `typesVersions` mappings.
- **CJS consumers got ESM types.** The single top-level `types` condition was
  reused for `require`, so a CJS `import` saw ESM declarations ("masquerading
  as ESM"). `import` and `require` now carry their own `types` pointing at
  `.d.ts` / `.d.cts` respectively.
- **`./native` was unloadable from Node.** `tsconfig.native.json` emits
  CommonJS, but the root package is `"type": "module"`, so Node read
  `dist/native/**` and `dist/core/**` as ESM and every `require` threw. Both
  directories now carry a `{"type":"commonjs"}` marker. Metro was unaffected
  either way; this fixes Jest, SSR and other Node-based consumers.
- **`./babel-plugin` shipped no type declarations at all.** Added
  `babel-plugin/index.d.cts`, including the `components` / `handlers` options.

### Removed

- Dependencies on `@opentelemetry/exporter-trace-otlp-http`,
  `@opentelemetry/exporter-metrics-otlp-http` and
  `@opentelemetry/exporter-logs-otlp-http`, replaced by a direct dependency on
  `@opentelemetry/otlp-transformer`.

## [0.1.11] - 2026-06-30

### Added

- **`crash.build_fingerprint` on Android NDK signal-handler crashes.**
  Captures `Build.FINGERPRINT` (ROM identifier) via JNI from the Java
  layer; emitted on every `native_crash` span produced from the NDK
  signal handler. Matches scout-flutter's NDK report.
- **`crash.exception_register` on Android NDK signal-handler crashes
  (arm64).** Dumps `x16` and `x17` from `ucontext->uc_mcontext.regs`
  in the signal handler so PAC/BTI faults and indirect-branch failures
  can be diagnosed. Other architectures emit no `exception_register`.
- **`crash.app_id` on iOS KSCrash reports.** Aliases the existing
  `crash.bundle_id` to the `crash.app_id` attribute KSCrash already
  exposes, so downstream consumers can read either name. Matches
  scout-flutter's KSCrash mapping.
- **`crash.stack_trace` and `crash.app_version` on iOS MetricKit
  crash/hang reports.** Mirrors `crash.callstack_tree_json` and the
  existing application-version attribute under canonical names used
  by the dashboard.

### Changed

- **`crash.type` on iOS KSCrash reports now carries the actual error
  type** (`mach`, `signal`, `nsexception`, `cppexception`) instead of
  the literal `"kscrash"`. The previous value was an internal source
  tag rather than a useful diagnostic.

### Fixed

- **NDK signal-handler crash reports were silently dropped on Android
  when breadcrumbs filled the 32 KiB write buffer.** The handler used
  `safe_append` to write the breadcrumb blob, which truncated mid-string
  and produced invalid JSON; Android's `JSONObject` parse then failed
  and the entire report was dropped on the next launch. The handler
  now skips the breadcrumbs field entirely when it would not fit,
  preserving the rest of the report (signal context, register dump,
  binary images, session id, etc.).

## [0.1.10] - 2026-06-29

### Added

- **`screen_load` span on React Native navigation transitions.** Emitted
  by `installNativeNavigationTracker` on every screen change (and on
  initial mount when React Navigation's `getCurrentRoute()` returns a
  name), carrying `screen.name`, `screen.load_time` (seconds), and
  `view.loading_time_ms` (int). Backs the dashboard's per-screen
  Avg/P95 Load Time, Load Time Trend, and Slowest Loads panels.
  Mirrors scout-flutter's `onScreenLoadTime` callback.
  Note: the span is emitted as instantaneous (no OTel `Duration`);
  dashboard queries should read `SpanAttributes['screen.load_time']`
  (multiplied by 1000 for ms) rather than `Duration/1e6`. Explicit
  `startTime`/`endTime` on `emitSpan` triggered an OTel JS quirk that
  silently dropped the span.
- **`Scout.setCurrentScreen(name)` public API.** Lets host code (or the
  built-in route trackers) set the active screen so every subsequent
  span/metric/log carries `screen.name` via `commonAttributes()`.
- **`Scout.setSessionAttributes(attrs)` / `clearSessionAttributes()` API.**
  Integrator-supplied attributes stamped on every span in the current
  session, alongside the `user.*` namespace. Survives session rotations
  until explicitly cleared. Matches scout-flutter v0.1.19.
- **`react_native.cpu.usage` gauge.** Periodic CPU usage sample (every
  10s). Android reads `/proc/<pid>/stat` ticks and computes percentage
  via wall-clock delta; iOS sums `cpu_usage` across all task threads
  via Mach `thread_basic_info`. Disabled by `enableCpuMetrics: false`.
- **Native ANR detection (Android + iOS) with main-thread + JS-thread
  heartbeats.** Android `ScoutAnrWatchdog` runs on a dedicated
  background thread, posts heartbeat runnables to `Looper.getMainLooper()`
  AND tracks a JS-thread heartbeat via `notifyJsAlive()`; on either
  silence past `anrThresholdMs` it captures a full thread dump via
  `ScoutThreadDumpCollector` (`Thread.getAllStackTraces()` capped at
  32 KB / 64 frames per thread) and ships it through a new `ScoutAnr`
  Expo event. iOS uses the existing `AppHangWatchdog`, extended to
  also track the JS heartbeat; captures the main thread's backtrace
  via `ScoutThreadBacktrace` (Mach `thread_suspend` + frame-pointer
  walking + `dladdr()` symbolication, arm64 + x86_64). The `anr` span
  now carries `anr.main_thread_stack`, `anr.threads_json`,
  `anr.thread_count`, `anr.source_thread` (`main` / `js`), plus
  `breadcrumbs`. The `ui_hang` span (iOS) gets
  `ui_hang.main_thread_stack` + breadcrumbs.
- **Resource attrs: `device.orientation`, `device.is_jail_broken`,
  `ndk.build_id`.** Orientation is auto-updated on `Dimensions.change`
  events. Jailbreak/root check runs once at init (root-package +
  binary path probes on Android; Cydia-style path probes on iOS,
  always returns false on the simulator). `ndk.build_id` reads the
  ELF `.note.gnu.build-id` from `libscout_signal_handler.so` so the
  backend can match native crash stacks against the correct stripped
  binary.
- **`device.battery.discharge_rate` runtime attribute.** Sampled every
  60s via `BatteryManager.BATTERY_PROPERTY_CURRENT_NOW` on Android
  (µA); not available on iOS (Flutter doesn't expose this either).
- **`maxTombstoneBytes` config (default `131072`, min `4096`).** Caps
  the size of the `crash.tombstone` attribute on Android `ExitInfo`
  crashes — Android tombstones can be multi-megabyte; this prevents
  span-payload bloat.
- **Diagnostics panel buttons** in the example app: `anr (JS thread, 6s)`,
  `anr (UI thread, 6s)`, `anr (JS thread, 12s long freeze)`,
  `ui_hang (UI thread, 500ms)`, `manual breadcrumb`,
  `log info / warn / error`.
- **Per-emit + per-export debug logs when `debug: true`.** `[scout] emit
  <span> <screen>` for every emitted span and `[scout] <traces|metrics|logs>
  attempt N items=K → OK/FAIL ...` for every export attempt. Helps confirm
  the SDK is actually exporting to the configured endpoint.
- **Native ANR detection with thread dumps (Android).** New
  `ScoutAnrWatchdog` runs on a background `HandlerThread`, posts heartbeat
  runnables to the main `Looper`, and if the main thread doesn't respond
  within the configured threshold (default 5000ms, `anrThresholdMs`
  config) it captures a full thread dump via the new
  `ScoutThreadDumpCollector` (`Thread.getAllStackTraces()` with per-thread
  64-frame cap + 32 KB total cap) and ships it through a new
  `ScoutAnr` Expo event to JS. The `anr` span now carries
  `anr.main_thread_stack`, `anr.threads_json`, `anr.thread_count`, plus
  `breadcrumbs` — previously had only duration + threshold.
  Replaces the prior JS `setInterval` detector (which fired AFTER the
  block ended, so couldn't observe the blocked main thread).
- **Native ANR detection with main-thread backtrace (iOS).** Uses the
  existing `AppHangWatchdog` with a longer threshold for the `anr` tier
  (5000ms by default) and captures the main thread's backtrace via the
  new `ScoutThreadBacktrace` (Mach APIs `thread_suspend` +
  `thread_get_state` + frame-pointer walking + `dladdr()` symbolication —
  arm64 + x86_64). Frames are shipped via a `ScoutAnr` Expo event;
  the span carries `anr.main_thread_stack` + breadcrumbs.
- **`ui_hang.main_thread_stack` on iOS UI hang spans.** Same
  `ScoutThreadBacktrace` capture, attached to the existing `ui_hang`
  span (fired at the lower `iosHangThresholdMs` default 250 ms).
- **`breadcrumbs` attribute on `anr` and `ui_hang` spans.** Was missing
  from both span types; now stamped from `breadcrumbsManager.serialize()`
  at emit time so the trail leading up to the hang is preserved.

### Fixed

- **Every span and metric now carries `screen.name` when a screen is
  active.** Previously, the closure-local `currentScreen` in
  `navigation.ts` / `route.ts` was inaccessible to other instrumentations,
  so `long_task` (1849 affected per dashboard analysis), `user_interaction`
  (126), `http.request` (334), `app_startup` (39), `error` (66),
  `frozen_frame` (186), `ui_hang`, `anr` (153), and `native_crash` spans
  all emitted without screen attribution. Same for `react_native.frame.*`
  metrics. Fixed centrally: `Scout.setCurrentScreen(name)` is called by
  `installNativeNavigationTracker` / `installRouteTracker` on every screen
  transition; `Scout.commonAttributes()` stamps `screen.name` on every
  span/metric/log spread automatically. Mirrors scout-flutter's
  `_currentScreenName` static field pattern.
- **`anr.ts` was reading screen name from `commonAttributes()` which never
  carried it.** The lookup at `(common as any)[ATTR.SCREEN_NAME]` was
  always undefined. Now obsolete — `commonAttributes()` carries it
  natively.

## [0.1.9] - 2026-06-15

### Added

- **RUM telemetry-semantics spec compliance.** Every span now carries
  `session.start_time` (RFC3339+Z, identical for the whole session),
  `session.sample_rate` (the configured rate as a `LowCardinality(String)` for
  ClickHouse rollups), and — on error/crash-class spans bypassed from unsampled
  sessions — `session.sampled = "false"`. Backend distinct counts can now treat
  per-session rows as sampled population while keeping crash counts
  population-complete.
- **`crash.previous_session_id` + `crash.session_started_at` on native crash
  spans.** New `setSessionContext(sessionId, sessionStartIso)` bridge on both
  platforms — wired into the NDK signal handler (Android) and KSCrash userInfo
  (iOS) at init and on every session rotation. On relaunch, the drain code
  emits the crashed session's id/start_time as `crash.previous_session_id` and
  `crash.session_started_at` regardless of relaunch delay, so next-launch
  `native_crash` spans attribute to the correct session.
- **`crash.last_screen` on `app_crash` spans.** Derived from the most recent
  `navigation` breadcrumb at drain time (mirroring the existing `native_crash`
  path), so the JS-side unclean-termination spans surface the screen the user
  was on when the marker last persisted.
- **Resource attrs: `app.bundle_id`, `app.version`, `app.build` (split from
  `service.version`).** `service.version` continues to carry the semver-only
  build; `app.build` carries the build number; `app.bundle_id` carries the
  reverse-DNS identifier. Web falls back to `location.origin` for
  `app.bundle_id`.
- **Resource attrs: `os.name` normalized to `"iOS"` / `"Android"`,
  `host.arch` lowercased** (`arm64`, `amd64`) per OTel semconv; new
  `os.build`, `device.name` resource attrs on both platforms.

### Changed

- **BREAKING (wire format): HTTP semconv migration.** `http.method` →
  `http.request.method`, `http.url` → `url.full`, `http.status_code` →
  `http.response.status_code`, `http.response_content_length` →
  `http.response.body.size`. Matches scout-flutter v0.1.15 and the RUM ClickHouse
  rollup contract.
- **Breadcrumb buffer capacity raised from 20 to 100 entries** so the trail
  surviving a crash carries enough navigation/HTTP/error context for the
  backend's last-screen and journey reconstruction.
- **iOS KSCrash `userInfo` is now a thread-safe merged dict** instead of being
  overwritten on every `setBreadcrumbs` call. Coexisting `scout.breadcrumbs` +
  `scout.session_id` + `scout.session_started_at` keys are preserved across
  push events; the drain falls back to parsing KSCrash's `json_data` envelope
  when the dict exceeds KSCrash's size limit.
- **`app_crash` marker `startedAt` now reads from the session manager** instead
  of the marker-write time. Previously, `crash.started_at` on relaunch was the
  AppState transition time, not the session start — backend joins on
  `(SessionId, SessionStart)` would mis-attribute.

### Removed

- **`Scout.crashNow()`, `Scout.simulateCrash()`, `Scout.setTestApisEnabled()`,
  and the `enableTestApis` config flag.** Test-only crash trigger APIs have no
  place in a production SDK — they're an injection footgun and no commercial
  RUM provider ships them. Apps that want a "force crash" button can implement
  it inline in their dev panel via `throw new Error()` /
  `ErrorUtils.reportFatalError()`. The corresponding native exports
  (`Java_..._simulateCrash`, `ScoutCrashTestApis.crashNow`,
  `ScoutNdkSignalHandler.simulateCrash`) are gone.

### Earlier unreleased additions

- **`maxSessionDurationMinutes`** (default `60`). Caps the lifetime of a session.
  When the lifetime is exceeded the next `sessionId` read rotates to a fresh
  session. Pass `0` to disable the cap.
- **`iosHangThresholdMs`** (default `250`, min `50`, `0` disables). Drives a new
  iOS `AppHangWatchdog` that emits a `ui_hang` span whenever the main thread is
  blocked past the threshold. The span carries `ui_hang.duration` and
  `ui_hang.threshold` (seconds) and bypasses session sampling (it's in
  `ERROR_CLASS_SPANS`). Disabled on Android.
- **`customTargetResolver`** config hook. Lets the host app override how
  `ScoutTouchBoundary` describes a tap target — the resolver receives the
  React fiber/host node and returns `{ elementName, searchForBetter?,
  searchForText? } | null`. Falls back to the existing fiber walk when the
  resolver returns null or asks to search further.
- **Auto-detect `serviceVersion` from the host app.** If `Scout.initialize`
  isn't given a `serviceVersion`, the SDK reads it from `CFBundleShortVersionString`
  / `versionName` (via `react-native-device-info`), falling back to `'1.0.0'`.
- **Breadcrumbs are now persisted into native crash reports.** On iOS the
  serialized trail is written into `KSCrash.userInfo`; on Android it's pushed
  into the JNI signal handler via `nativeSetBreadcrumbs`. Pending native crashes
  emit `crash.breadcrumbs` so the trail survives even when the JS bridge dies.
- **`UI_HANG` span constant** in `src/core/spans.ts`, added to
  `ERROR_CLASS_SPANS` so it bypasses session sampling like other error-class
  spans.
- **Extensive iOS KSCrash field coverage.** New `crash.*` attributes on
  KSCrash reports including `crash.os_build`, `crash.boot_time`,
  `crash.memory_footprint`, `crash.app_transition_state`,
  `crash.termination_flags/code/namespace/indicator/byProc/byPid`,
  `crash.thread_count`, `crash.thread_name`, `crash.diagnosis`,
  `crash.crashing_thread_index`, full `crash.application_stats.*`. Plus
  drain-time context (`crash.idfv`, `crash.uid`, `crash.gid`,
  `crash.system_boot_time_iso`, `crash.time_since_boot_secs`,
  `crash.drain_uptime_secs`, `crash.drain_app_state`, `crash.environment`,
  `crash.build_configuration`) and sysctl-derived context
  (`crash.translated` for Rosetta, `crash.parent_pid`,
  `crash.parent_proc_name`).
- **Android NDK signal handler now bakes in static context.** Static buffers
  populated at init via `ScoutNdkSignalHandler.setContextIfLoaded` and
  `setExtendedContextIfLoaded` emit `crash.device_model`, `crash.os_version`,
  `crash.os_build`, `crash.application_version`, `crash.bundle_id`,
  `crash.app_name`, `crash.build_type`, `crash.device_app_hash`,
  `crash.app_uuid`, `crash.cpu_arch`, `crash.app_in_foreground`, and
  `crash.app_active` directly into the signal-time JSON.

### Earlier unreleased changes

- **BREAKING (wire format): user attributes moved from `enduser.*` to `user.*`
  namespace.** `setUser(id, attrs)` API is unchanged, but emitted keys are now
  `user.id`, `user.anonymous_id`, and `user.<custom>` (auto-prefixed unless the
  caller already prefixed with `user.`). `ATTR.ENDUSER_ID` /
  `ATTR.ENDUSER_ANONYMOUS_ID` constants renamed to `ATTR.USER_ID` /
  `ATTR.USER_ANONYMOUS_ID`. Backend dashboards keyed on `enduser.*` must be
  updated. `account.*` keys unchanged.
- **BREAKING (wire format): MetricKit callstack trees are now base64-encoded.**
  `crash.callstack_tree_json` on `crash.type` `metric_kit` and `metric_kit_hang`
  reports is now the base64 of the raw `MXCallStackTree.jsonRepresentation()`
  bytes rather than truncated UTF-8 plaintext. A companion attribute
  `crash.callstack_tree_encoding = "base64"` flags the new format.
- **Crash payload truncation caps removed.** `crash.registers_json`,
  `crash.callstack_tree_json`, `crash.binary_images_json` (iOS KSCrash) and
  Android `crash.tombstone` from ExitInfo ANR traces now ship full content
  instead of being truncated to 16KB/32KB.

## [0.1.8] - 2026-05-27

### Added

- **Cold and warm `app_startup` spans (native).** A new native
  `getProcessStartTimeMillis` is exposed by `ScoutCrash` on Android and iOS so
  the cold-start duration is measured from the OS process start, not from
  `Scout.initialize`. On background-to-active transitions, a `warm`
  `app_startup` span is emitted with duration measured to the next animation
  frame. Both carry `app_startup.type` (`cold` | `warm`) and
  `app_startup.duration` (seconds). *(Corrected 2026-09-18: this entry
  originally named the keys `app.startup.type` / `app.startup.duration_seconds`,
  which were never what the SDK emitted.)*

## [0.1.6] - 2026-05-22

### Changed

- **`sessionSampleRate` default lowered from `100` to `1`** (1% of sessions). Production
  default that bounds telemetry volume; set explicitly to `100` for development. See
  the README "Sampling" section.

### Added

- **`alwaysCaptureErrors` (default `true`)** — error- and crash-class spans (`error`,
  `native_crash`, `app_crash`, `anr`) and `ERROR`-severity logs now bypass
  `sessionSampleRate` and are always exported. Set to `false` to subject errors to
  the same sampling decision as other telemetry.
- `ERROR_CLASS_SPANS` constant exported from `src/core/spans.ts` enumerates the span
  names that participate in the bypass.

### Added — RUM parity additions

**Web — deep Performance API capture**

- `http.request` spans now carry the full PerformanceResourceTiming phase
  breakdown — `http.phase.dns.{start,duration}_ms`,
  `http.phase.connect.{start,duration}_ms`,
  `http.phase.ssl.{start,duration}_ms`,
  `http.phase.first_byte.{start,duration}_ms`,
  `http.phase.download.{start,duration}_ms`,
  `http.phase.redirect.{start,duration}_ms`,
  `http.phase.worker.{start,duration}_ms` — plus
  `http.response.body.encoded_size`, `http.response.body.decoded_size`,
  `http.transfer_size`, `network.protocol.name`, `http.delivery_type`,
  `http.render_blocking_status`, `http.resource.type`.
- `long_task` spans subscribe to **`long-animation-frame`** entries
  (Chrome 123+) in addition to `longtask`. Adds
  `long_task.blocking_duration_ms`, `long_task.render_start_ms`,
  `long_task.style_and_layout_start_ms`,
  `long_task.first_ui_event_timestamp_ms`, and a JSON-encoded
  `long_task.scripts_json` describing every script that executed during
  the frame.
- `app_startup` (cold) now carries `browser.navigation.dom_complete_ms`,
  `browser.navigation.dom_content_loaded_ms`,
  `browser.navigation.dom_interactive_ms`,
  `browser.navigation.load_event_ms`, `browser.navigation.first_byte_ms`
  from `PerformanceNavigationTiming`.
- CLS layout-shift rects (`web.vital.cls.previous_rect.{x,y,width,height}`
  + `current_rect.*`), INP sub-parts (`web.vital.inp.input_delay_ms`,
  `processing_duration_ms`, `presentation_delay_ms`), LCP sub-parts
  (`web.vital.lcp.load_delay_ms`, `load_time_ms`, `render_delay_ms`,
  `resource_url`), plus `web.vital.target_selector` on CLS / FID / INP /
  LCP.

**React Native — device context + accessibility**

- `network.connectivity.status` / `network.effective_type` /
  `network.interfaces` / `network.cellular.carrier_name` flow through
  NetInfo, refreshed on every change.
- Resource attributes now include `device.architecture`, `device.locale`,
  `device.locales`, `device.time_zone`, `device.power_saving_mode`,
  `device.total_ram`, `device.logical_cpu_count`, `device.is_low_ram`,
  `device.type`.
- 22 `a11y.*` attributes (`screen_reader_enabled`, `bold_text_enabled`,
  `reduce_motion_enabled`, `invert_colors_enabled`, `grayscale_enabled`,
  `assistive_touch_enabled`, `closed_captioning_enabled`, etc.) read from
  `AccessibilityInfo` and a new `ScoutCrash.getAccessibilitySnapshot`
  native bridge — `UIAccessibility` queries on iOS, `Settings.*` queries
  on Android. Refreshed on `app_resumed`.

**Per-view counters + Web Vitals as screen_view attrs**

- `view.action.count`, `view.error.count`, `view.crash.count`,
  `view.long_task.count`, `view.frozen_frame.count`,
  `view.resource.count`, `view.frustration.count` — Counter metrics
  attributed by `screen.name`.
- Web Vitals also decorate the current `screen_view` span as
  `web.vital.<name>.value` / `.rating` plus the sub-parts above.

**Frustration detection on web**

- `user_interaction` spans now tagged with `action.frustration.type`:
  `rage_click` (≥3 clicks within 1s on the same selector), `dead_click`
  (no DOM mutation within 600ms of the click), `error_click` (uncaught
  error within ±100ms of the click). New `view.frustration.count` metric
  rolls these up per screen.

**GraphQL + provider classification**

- `http.request` body inspected at call-time for GraphQL operations.
  Adds `graphql.operation.type` (query/mutation/subscription),
  `graphql.operation.name`, `graphql.variables` (capped),
  `graphql.error.count`, `graphql.errors_json` (capped).
- URL → provider lookup table classifies third-party requests:
  `http.provider.name` (`google-fonts`, `stripe`, `cloudfront`, etc.),
  `http.provider.type` (`cdn`, `analytics`, `ad`, `tag-manager`,
  `social`, `content`, `customer-success`, `utility`, `hosting`),
  `http.provider.domain`.

**New public APIs**

- `Scout.addTiming(name)` — user-defined named timing relative to current
  screen_view start. Emits `custom_timing` span and decorates the active
  root span with `view.custom_timings.<name>`.
- `Scout.startVital(name)` / `Scout.endVital(name)` — user-defined named
  durations. Emits `custom_vital` span with `vital.type = "duration"`.
- `Scout.recordOperationStep(name, "start"|"update"|"retry"|"end", opts)`
  — multi-step business-operation tracking. Emits `operation_step` span.
- `Scout.setFeatureFlag(name, value)` / `clearFeatureFlags()` — attach
  `feature_flag.<name>` to every subsequent span/metric/log via runtime
  attributes, so error spans automatically carry the flag values that
  were active at error time.
- `Scout.setAccount(id, name?)` / `clearAccount()` — B2B SaaS account
  identifier alongside `setUser` (sessions groupable by tenant).

**SDK self-telemetry logs**

- `scout.config` log emitted once at session start with ~30 SDK config
  fields as attributes (`scout.config.session_sample_rate`,
  `scout.config.long_task_threshold_ms`, `scout.config.capture_console`,
  `scout.config.use_before_send`, `scout.config.first_party_hosts_count`,
  etc.). Tagged with `scout.diag = true` so users can filter telemetry
  out of business dashboards.
- `scout.usage` log emitted the first time each public API is called per
  session (`logEvent`, `setUser`, `setAccount`, `setFeatureFlag`,
  `addTiming`, `startVital`, `endVital`, `recordOperationStep`,
  `reportError`).

**Native signal-based crash capture**

- **iOS — KSCrash 2.5+** wired as the primary native-crash subsystem.
  Additionally extracts the ARM64 exception-state registers — `far` and
  `esr` — into `crash.fault_address_register` and
  `crash.exception_syndrome_register` so the OTLP span matches the
  bottom two lines of Apple's `.ips` report exactly.
  Replaces the hand-rolled `NSSetUncaughtExceptionHandler` and POSIX
  signal handler with KSCrash's mach-exception / signal / NSException /
  C++ exception / main-thread-deadlock / user-reported monitors. The
  `native_crash` span now carries the same data Apple's `.ips` files do:
  mach exception type + code (`crash.mach_exception = "EXC_BAD_ACCESS"`,
  `crash.mach_code`), all threads' stacks (symbolicated where KSCrash can
  via `dladdr`; raw addresses for the host app's own frames which the
  backend symbolicates via uploaded `.dSYM`), full register dump for the
  crashed thread (`crash.registers_json`), binary images with UUIDs
  (`crash.binary_images_json`), OS / kernel / device / CPU / build-type
  metadata. The hand-rolled `ScoutSignalHandler.{h,m}` and POSIX
  signal handler remain in the tree as a fallback but are not installed
  by default.
- **Android — NDK signal handler:** `cpp/scout_signal_handler.c` + JNI
  bridge — 6 signals via `sigaction`, stack via `_Unwind_Backtrace`.
  Linked as a shared library (`libscout_signal_handler.so`) and loaded
  lazily from `ScoutNdkSignalHandler.kt`. Reports tagged
  `crash.type = "ndk_signal"`. (No KSCrash equivalent on Android —
  `ApplicationExitInfo` covers the bulk of native deaths via tombstone
  retrieval on next launch.)

**Apple-grade crash diagnostics via MetricKit (iOS)**

- New `ScoutMetricKitCollector` (iOS 14+) subscribes to
  `MXMetricManager`. On `didReceive(_ payloads:)` writes one report per
  `MXCrashDiagnostic` (`mxc_*.json`) and per `MXHangDiagnostic`
  (`mxh_*.json`). Carries `crash.exception_type`, `crash.exception_code`,
  `crash.termination_reason`, `crash.application_version`,
  `crash.application_build_version`, `crash.os_version`,
  `crash.device_type`, `crash.region_format`,
  `crash.callstack_tree_json` (full multi-thread tree from
  `MXCallStackTree.jsonRepresentation()`, truncated at 32KB), and for
  hangs `crash.hang_duration_ms`. Reports arrive ~24h after the crash;
  the existing signal-handler path remains for next-launch coverage.

**OS-recorded process deaths via ApplicationExitInfo (Android)**

- New `ScoutExitInfoCollector` (API 30+, Android 11+) — polls
  `ActivityManager.getHistoricalProcessExitReasons` on every SDK init,
  emits one report (`exit_*.json`) per OS-recorded process death newer
  than the persisted watermark. Persists `last_timestamp` in a
  SharedPreferences file so the same death isn't reported twice.
  Captures `crash.os_reason_code` / `crash.os_reason_name` (`crash`,
  `crash_native`, `anr`, `low_memory`, `excessive_resource_usage`,
  `initialization_failure`, `signaled`), `crash.exit_status`,
  `crash.death_timestamp_ms`, `crash.process_name`, `crash.pid`,
  `crash.importance`, `crash.pss_kb`, `crash.rss_kb`, plus the full
  thread dump or tombstone in `crash.tombstone` (capped at 32KB).

### Changed

- `crash-test` local Expo module added inside
  `examples/platform-design-mobile/modules/crash-test/` (NOT part of the
  SDK). Provides `crashWithSignal("SIGSEGV" | "SIGABRT" | …)` so the
  diagnostics panel can verify native-signal capture end-to-end.

### Tests

- 107 tests pass (up from 90). New contract tests for resource-timing
  attribute mapping, GraphQL request/response parsing, and provider
  classification.

---

## [0.1.1] - 2026-05-13

### Changed

- **InstrumentationScope name is now `base14.scout.react`** (was
  `@base-14/scout-react`). Every span, metric, and log emitted by the SDK
  carries this scope, enforced by a CI guard test that fails the build if
  any code path mints a different scope name. Backend queries filtering on
  `scope.name` must be updated.

### Added

- **`react_native.memory.usage`** (gauge, bytes) on RN — polls
  `react-native-device-info`'s `getUsedMemory()` every 10 seconds. Reaches
  parity with the existing `web.memory.usage` metric on the web side.
- **`react_native.frame.build_time`** (histogram, ms) on RN — samples
  `requestAnimationFrame` deltas and emits any frame longer than 50 ms.
- **`react_native.frame.dropped`** (gauge, count) on RN — emitted every
  10 seconds with the count of frames exceeding the 60Hz vsync budget
  (~32 ms) since the last report.
- **`long_task`** + **`frozen_frame`** spans on RN — derived from the
  same rAF loop. Threshold from `longTaskThresholdMs` (default 100 ms);
  frames ≥ 700 ms additionally emit `frozen_frame`. Matches the web shape.
- **`captureConsole`** instrumentation wired on RN — calls to
  `console.debug/log/info/warn/error` become OTLP log records with the
  appropriate severity. Already shipped on web.
- **`native_crash`** capture on iOS — `NSSetUncaughtExceptionHandler`
  catches uncaught `NSException`s on any thread. Reports persist to
  `caches/scout-crash/pending/`; next launch emits a `native_crash` span
  carrying `crash.type`, `crash.reason`, `crash.nsexception_name`,
  `crash.stack_trace` (from `callStackSymbols`), `crash.thread`, and the
  prior session's breadcrumbs.
- **`native_crash`** capture on Android — uncaught Java/Kotlin
  exceptions via `Thread.setDefaultUncaughtExceptionHandler`. Same
  on-disk persistence + on-launch span shape as iOS.
- New **Expo Module** (`ScoutCrash`) bundled inside the package
  (`ios/ScoutCrashModule.swift` + `android/.../ScoutCrashModule.kt` +
  `expo-module.config.json`). Auto-links via `expo install`. Requires a
  development build (`npx expo prebuild && expo run:ios|android`) — not
  available on Expo Go.

### Fixed

- `beforeSend` now actually applies its returned attributes to metric
  emissions (`emitGauge`, `emitHistogram`). Previously the filtered
  attributes were computed and discarded — PII scrubbing worked on spans
  and logs but leaked into metrics.

### Known limitations

- **iOS signal-based crashes (SIGSEGV/SIGABRT/SIGBUS/etc.) and mach
  exceptions** are not yet captured will integrate KSCrash
  (2.5+) for the full coverage. The persisted-report shape is already
  compatible.
- **Android native signal crashes (NDK code)** are not yet captured.
  will add a C signal handler with libunwind, writing into the
  same directory.

Now both web and RN emit memory and frame metrics under platform-prefixed
names (`web.*` / `react_native.*`) so a single dashboard can filter by
`os.name` resource attribute and chart memory / frame timings uniformly.

## [0.1.0] - 2026-05-13

Initial release.

### Added

- **Web entry (`@base-14/scout-react`)** — bundled via tsup, ESM + CJS + d.ts.
  - Auto-captures: clicks (`user_interaction`), route changes (`screen_view`,
    `screen_load`, `view_session`), uncaught errors, unhandled rejections,
    fetch + XHR (`http.request`), lifecycle (visibilitychange), app startup
    (cold / warm via bfcache), long tasks, frozen frames (≥ 700 ms), memory
    (`Performance.memory`, Chromium), frame build time (`Long Animation Frame`),
    web vitals (LCP / FID / CLS / INP / TTFB / FCP), battery
    (`navigator.getBattery`), session marker crashes (`app_crash` on next load).
  - ANR detection via Web Worker watchdog.
  - W3C `traceparent` header injection on `firstPartyHosts` — backend spans
    parent under the browser's `http.request` span.
  - Per-screen trace propagation: each `screen_view` is a long-lived root
    span; every span on that screen shares its trace id.
- **React subpath (`@base-14/scout-react/react`)** — `ScoutProvider`,
  `useScout` hook, `ScoutErrorBoundary`, `ScoutAction` annotation wrapper.
- **Native entry (`@base-14/scout-react/native`)** — compiled via `tsc` (no
  bundling) so Metro's static analyzer sees literal `require("react-native")`
  and bundles peer deps correctly.
  - `Scout.registerRootComponent(App)` — installs a root-level wrapper via
    `AppRegistry.setWrapperComponentProvider` that combines error capture
    (every render error → `error` span with `error.component_stack`) and
    touch capture (every tap → `user_interaction` span). No per-button
    wrapping or boundaries needed in the host app.
  - Auto-captures: ErrorUtils-level uncaught + fatal errors, Hermes-based
    unhandled rejection tracker, AppState lifecycle, fetch (RN),
    `@react-navigation/native` integration via
    `Scout.attachNavigationContainer(navRef)`.
  - ANR detection via timer-drift watchdog.
  - Crash detection via persistent AsyncStorage session marker.
  - Optional peer deps soft-loaded with a suppression guard:
    `react-native-device-info`, `@react-native-community/netinfo`,
    `expo-battery`.
- **Battery** — `device.battery.level` (0–100) and `device.battery.state`
  (`charging` / `discharging` / `full` / `unknown`) on both web and RN.
- **Device / OS context** — captured once at session start and attached as
  resource attributes: `device.model.name`, `device.manufacturer`,
  `device.brand`, `device.is_physical`, `os.name`, `os.version`,
  `screen.width`, `screen.height`, `screen.pixel_ratio`.
- **Custom resource attributes** — `config.resourceAttributes` merges into
  every `ResourceSpans` / `ResourceMetrics` / `ResourceLogs` batch.
- **`beforeSend` filter** — drop or modify any span / metric / log before
  export.
- **OTLP/HTTP exporters** for traces, metrics, and logs. Configurable export
  intervals (`metricExportIntervalMs`, `logExportScheduledDelayMs`).
- **OAuth2-aware collector pipeline** — works end-to-end with the
  `oauth2client` extension in `otelcol-contrib`, gzip-compressed export.
- **`firstPartyHosts`** — accepts exact hosts, `*.example.com` wildcards, or
  RegExps.
- **CI workflow** (`.github/workflows/ci.yml`) — Node 20 + 22 matrix,
  `fmt:check → lint → typecheck → test:coverage → build → npm audit`.
- **88 tests** across 13 files: core orchestrator, before-send, session +
  breadcrumb managers, config, attribute contract lock-in, web tap / route /
  error / network jsdom integration tests.

### Known limitations

- Native signal crashes (SIGSEGV / NSException) are out of scope — those
  require a native crash module. JS-fatal errors still flow through
  `ErrorUtils` → `error.handled=false`.

[Unreleased]: https://github.com/base-14/scout-react/compare/v0.1.24...HEAD
[0.1.24]: https://github.com/base-14/scout-react/compare/v0.1.23...v0.1.24
[0.1.23]: https://github.com/base-14/scout-react/compare/v0.1.22...v0.1.23
[0.1.22]: https://github.com/base-14/scout-react/compare/v0.1.21...v0.1.22
[0.1.21]: https://github.com/base-14/scout-react/compare/v0.1.20...v0.1.21
[0.1.20]: https://github.com/base-14/scout-react/compare/v0.1.19...v0.1.20
[0.1.19]: https://github.com/base-14/scout-react/compare/v0.1.17...v0.1.19
[0.1.18]: https://github.com/base-14/scout-react/commit/8990d6eda2dea16faa8270f0dad4c7b54e92b78b
[0.1.17]: https://github.com/base-14/scout-react/compare/v0.1.16...v0.1.17
[0.1.16]: https://github.com/base-14/scout-react/compare/v0.1.15...v0.1.16
[0.1.15]: https://github.com/base-14/scout-react/compare/v0.1.14...v0.1.15
[0.1.14]: https://github.com/base-14/scout-react/compare/v0.1.13...v0.1.14
[0.1.13]: https://github.com/base-14/scout-react/compare/v0.1.12...v0.1.13
[0.1.12]: https://github.com/base-14/scout-react/compare/v0.1.11...v0.1.12
[0.1.11]: https://github.com/base-14/scout-react/compare/v0.1.10...v0.1.11
[0.1.10]: https://github.com/base-14/scout-react/compare/v0.1.9...v0.1.10
[0.1.9]: https://github.com/base-14/scout-react/compare/v0.1.8...v0.1.9
[0.1.8]: https://github.com/base-14/scout-react/compare/v0.1.7...v0.1.8
[0.1.6]: https://github.com/base-14/scout-react/compare/v0.1.5...v0.1.6
[0.1.1]: https://github.com/base-14/scout-react/releases/tag/v0.1.1
