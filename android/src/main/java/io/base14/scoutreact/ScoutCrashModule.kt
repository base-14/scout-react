package io.base14.scoutreact

import android.app.Activity
import android.app.ActivityManager
import android.app.Application
import android.app.ApplicationExitInfo
import android.content.Context
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.Process
import android.os.SystemClock
import android.provider.Settings
import android.view.accessibility.AccessibilityManager
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.PrintWriter
import java.io.StringWriter
import java.security.MessageDigest
import java.util.UUID

class ScoutCrashModule : Module() {
  private var anrWatchdog: ScoutAnrWatchdog? = null
  /** Stopped from JS, still following a hang open when it was stopped. */
  private var drainingWatchdog: ScoutAnrWatchdog? = null

  /** The host's last pause/resume this module saw; null before the first. */
  @Volatile private var hostResumedSeen: Boolean? = null

  /**
   * Whether the React host is resumed (in the foreground), so a watchdog
   * started in the background begins with JS tracking paused. The pause and
   * resume this module has seen win; before the first, the React context's
   * lifecycle state, read reflectively since the module doesn't depend on
   * react-android. Unknown counts as resumed, as before.
   */
  private fun hostResumed(): Boolean {
    hostResumedSeen?.let { return it }
    return try {
      val rc = appContext.reactContext ?: return true
      val state = rc.javaClass.getMethod("getLifecycleState").invoke(rc) ?: return true
      state.toString() == "RESUMED"
    } catch (_: Throwable) {
      true
    }
  }

  private fun anrStore(): ScoutAnrReportStore? =
    appContext.reactContext?.let { ScoutAnrStores.get(it) }

  override fun definition() = ModuleDefinition {
    Name("ScoutCrash")

    Events("ScoutAnr")

    OnCreate {
      val ctx = appContext.reactContext ?: return@OnCreate
      ScoutCrashInstaller.installIfNeeded(ctx)
      val dir = java.io.File(ctx.filesDir, "scout-crash/pending").apply { mkdirs() }
      ScoutNdkSignalHandler.installIfNeeded(dir.absolutePath)
      ScoutNativeContextPusher.install(ctx)
      ScoutExitInfoCollector.drain(ctx, dir, ScoutAnrStores.get(ctx))
    }

    // React Native stops JS timers in the background, the JS heartbeat
    // included: the JS thread isn't judged until the app is back.
    OnActivityEntersBackground {
      hostResumedSeen = false
      anrWatchdog?.setJsPaused(true)
    }

    OnActivityEntersForeground {
      hostResumedSeen = true
      anrWatchdog?.setJsPaused(false)
    }

    OnDestroy {
      anrWatchdog?.stop()
      anrWatchdog = null
    }

    AsyncFunction("startAnrDetection") { thresholdMs: Int ->
      android.util.Log.i("ScoutAnrWatchdog", "startAnrDetection JS->native thresholdMs=$thresholdMs")
      if (thresholdMs <= 0) return@AsyncFunction
      // Turned on again while the last watchdog still follows a hang: it
      // carries on, so that hang isn't detected a second time.
      val draining = drainingWatchdog
      drainingWatchdog = null
      if (draining != null && draining.thresholdMs == thresholdMs.toLong() &&
        draining.resumeIfDraining()
      ) {
        anrWatchdog?.stop()
        draining.setJsPaused(!hostResumed())
        anrWatchdog = draining
        return@AsyncFunction
      }
      draining?.stop()
      anrWatchdog?.stop()
      val reporter = ScoutAnrReporter(
        store = anrStore(),
        thresholdMs = thresholdMs.toLong(),
        release = appContext.reactContext?.let { ScoutAppRelease.current(it) },
        pid = Process.myPid(),
        uptimeMs = SystemClock::uptimeMillis,
        wallMs = System::currentTimeMillis,
        captureStack = ScoutThreadDumpCollector::capture,
      ) { payload ->
        try {
          this@ScoutCrashModule.sendEvent("ScoutAnr", payload)
          android.util.Log.i("ScoutAnrWatchdog", "sendEvent OK source=${payload["source"]}")
        } catch (t: Throwable) {
          android.util.Log.e("ScoutAnrWatchdog", "sendEvent FAILED: $t")
        }
      }
      val wd = ScoutAnrWatchdog(thresholdMs.toLong(), reporter::onEvent)
      // Started while the app is in the background (a headless task, a
      // restart after a kill): JS timers are paused from the outset.
      wd.setJsPaused(!hostResumed())
      anrWatchdog = wd
      wd.start()
    }

    // ANR reports a previous process saved and never confirmed sent: replayed
    // by JS, then acknowledged one by one.
    AsyncFunction("getPendingAnrReports") { ->
      val store = anrStore() ?: return@AsyncFunction emptyList<Map<String, Any?>>()
      store.takePending(Process.myPid()).map { ScoutAnrReporter.toMap(it) }
    }

    // JS has the report's span out (or in the offline buffer): forget it.
    AsyncFunction("ackAnrReport") { reportId: String ->
      anrStore()?.acknowledge(reportId)
    }

    // The report's span went to the exporter (true), or its export failed (false).
    AsyncFunction("setAnrReportSent") { reportId: String, sent: Boolean ->
      anrStore()?.setSent(reportId, sent)
    }

    // The session and user a replay took from this launch, saved so a later
    // launch that sends it again sends the same.
    AsyncFunction("setAnrReportFields") { reportId: String, json: String ->
      val obj = try { JSONObject(json) } catch (_: Throwable) { return@AsyncFunction }
      val fields = HashMap<String, Any>()
      for (k in obj.keys()) fields[k] = obj.optString(k)
      anrStore()?.update(reportId, fields)
    }

    // ANR detection is off: reports saved earlier will never be sent.
    AsyncFunction("clearAnrReports") { ->
      val ctx = appContext.reactContext
      if (ctx != null) anrStore()?.clear(File(ctx.filesDir, "scout-crash/pending"))
    }

    // JS turned detection off (the SDK was disabled): a hang open now is
    // still followed to its end, so its saved report has its real length.
    AsyncFunction("stopAnrDetection") { ->
      anrWatchdog?.let {
        it.stopAfterOpenHangs()
        drainingWatchdog = it
      }
      anrWatchdog = null
    }

    AsyncFunction("notifyJsAlive") { ->
      anrWatchdog?.notifyJsAlive()
    }

    AsyncFunction("setMaxTombstoneBytes") { bytes: Int ->
      ScoutExitInfoCollector.maxTombstoneBytes = bytes.coerceAtLeast(4096)
    }

    AsyncFunction("__debugBlockMainThread") { durationMs: Int ->
      val ms = durationMs.coerceIn(0, 30_000).toLong()
      android.os.Handler(android.os.Looper.getMainLooper()).post {
        try {
          Thread.sleep(ms)
        } catch (_: InterruptedException) {
        }
      }
    }

    AsyncFunction("getCpuTicks") { ->
      try {
        val pid = android.os.Process.myPid()
        val statLine = java.io.File("/proc/$pid/stat").readText().trim().split(" ")
        val utime = statLine[13].toLong()
        val stime = statLine[14].toLong()
        (utime + stime).toDouble()
      } catch (_: Throwable) {
        -1.0
      }
    }

    AsyncFunction("isDeviceCompromised") { ->
      try {
        if (android.os.Build.TAGS?.contains("test-keys") == true) return@AsyncFunction true
        val rootPaths = arrayOf(
          "/system/bin/su", "/system/xbin/su", "/sbin/su",
          "/system/app/Superuser.apk", "/data/local/su",
          "/data/local/bin/su", "/data/local/xbin/su",
          "/system/sd/xbin/su", "/system/bin/failsafe/su",
          "/su/bin/su", "/sbin/.magisk", "/cache/.disable_magisk",
          "/dev/.magisk.unblock",
        )
        for (path in rootPaths) {
          if (java.io.File(path).exists()) return@AsyncFunction true
        }
        val ctx = appContext.reactContext
        if (ctx != null) {
          val pm = ctx.packageManager
          val rootPackages = arrayOf(
            "com.devadvance.rootcloak", "com.devadvance.rootcloakplus",
            "com.koushikdutta.superuser", "com.thirdparty.superuser",
            "eu.chainfire.supersu", "com.noshufou.android.su",
            "com.topjohnwu.magisk",
          )
          for (pkg in rootPackages) {
            try {
              pm.getPackageInfo(pkg, 0)
              return@AsyncFunction true
            } catch (_: Throwable) {
            }
          }
        }
        false
      } catch (_: Throwable) {
        false
      }
    }

    AsyncFunction("getBatteryDischargeRate") { ->
      try {
        val ctx = appContext.reactContext ?: return@AsyncFunction null
        val bm = ctx.getSystemService(android.content.Context.BATTERY_SERVICE)
          as? android.os.BatteryManager ?: return@AsyncFunction null
        val current = bm.getLongProperty(android.os.BatteryManager.BATTERY_PROPERTY_CURRENT_NOW)
        if (current == Long.MIN_VALUE || current == 0L) null else current
      } catch (_: Throwable) {
        null
      }
    }

    AsyncFunction("getNdkBuildId") { ->
      try {
        val ctx = appContext.reactContext ?: return@AsyncFunction null
        val abi = android.os.Build.SUPPORTED_ABIS?.firstOrNull() ?: return@AsyncFunction null
        val libDir = ctx.applicationInfo.nativeLibraryDir
        val soFile = java.io.File(libDir, "libscout_signal_handler.so")
        if (soFile.exists()) {
          val viaFile = ScoutNdkBuildId.readFile(soFile.absolutePath)
          if (viaFile != null) return@AsyncFunction viaFile
        }
        val apkPath = ctx.applicationInfo.sourceDir ?: return@AsyncFunction null
        ScoutNdkBuildId.readFromApk(apkPath, "lib/$abi/libscout_signal_handler.so")
      } catch (_: Throwable) {
        null
      }
    }

    // Saved crash reports this process hasn't handed out, each with its
    // crash.report_id. They stay until JS acknowledges them.
    AsyncFunction("getPendingCrashes") { ->
      ScoutCrashInstaller.takePendingReports()
    }

    AsyncFunction("clearPendingCrashes") { ->
      ScoutCrashInstaller.clearPendingReports()
    }

    // The reports' spans are exported (or they were dropped): delete them.
    AsyncFunction("ackPendingCrashes") { reportIds: List<String> ->
      ScoutCrashInstaller.acknowledgePendingReports(reportIds)
    }

    // What a report's first send took from this launch, for a later resend.
    AsyncFunction("setPendingCrashContext") { reportId: String, json: String ->
      ScoutCrashInstaller.setPendingReportContext(reportId, json)
    }

    AsyncFunction("isInstalled") { ->
      ScoutCrashInstaller.isInstalled
    }

    AsyncFunction("getAccessibilitySnapshot") { ->
      val ctx = appContext.reactContext ?: return@AsyncFunction emptyMap<String, Any>()
      ScoutAccessibilityQueries.snapshot(ctx)
    }

    AsyncFunction("setBreadcrumbs") { json: String ->
      ScoutCrashContext.current.breadcrumbs = json
      ScoutNdkSignalHandler.setBreadcrumbsIfLoaded(json)
    }

    AsyncFunction("notifySessionRotated") { ->
      ScoutNativeContextPusher.notifySessionRotated()
    }

    AsyncFunction("setSessionContext") { sessionId: String, sessionStartedAt: String ->
      ScoutCrashContext.current.setSession(sessionId, sessionStartedAt)
      ScoutNdkSignalHandler.setSessionContextIfLoaded(sessionId, sessionStartedAt)
    }

    // The user.* attributes current now, as JSON: saved with a crash so it is
    // sent under the user it happened to, not whoever is logged in later.
    AsyncFunction("setUserContext") { json: String ->
      ScoutCrashContext.current.setUser(json)
      ScoutNdkSignalHandler.setUserContextIfLoaded(json)
    }


    AsyncFunction("getProcessStartTimeMillis") { ->
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
        val uptimeAtStart = Process.getStartUptimeMillis()
        val bootEpoch = System.currentTimeMillis() - SystemClock.uptimeMillis()
        (bootEpoch + uptimeAtStart).toDouble()
      } else {
        System.currentTimeMillis().toDouble()
      }
    }
  }
}

private object ScoutNativeContextPusher {
  private const val PREFS = "scout_crash_state"
  private const val KEY_APP_UUID = "app_uuid"
  private const val KEY_LAUNCHES_SINCE_CRASH = "launches_since_last_crash"
  private const val KEY_SESSIONS_SINCE_CRASH = "sessions_since_last_crash"
  private const val KEY_ACTIVE_SINCE_CRASH = "active_since_last_crash_secs"
  private const val KEY_BG_SINCE_CRASH = "bg_since_last_crash_secs"
  @Volatile private var installed = false
  @Volatile private var appCtx: Context? = null

  private val activeTimeMs = java.util.concurrent.atomic.AtomicLong(0L)
  private val backgroundTimeMs = java.util.concurrent.atomic.AtomicLong(0L)
  private val activeSinceLastCrashMs = java.util.concurrent.atomic.AtomicLong(0L)
  private val backgroundSinceLastCrashMs = java.util.concurrent.atomic.AtomicLong(0L)
  private var launchesSinceLastCrash = 0
  private var sessionsSinceLaunch = 0
  private var currentlyForeground = false
  private var lastTransitionElapsedMs = 0L

  fun install(ctx: Context) {
    if (installed) return
    installed = true
    appCtx = ctx.applicationContext
    try {
      pushStaticContext(ctx)
      pushExtendedContext(ctx)
      primeLaunchCounter(ctx)
      primeSessionCounters(ctx)
      registerForegroundTracking(ctx)
    } catch (_: Throwable) {
    }
  }

  fun notifySessionRotated() {
    val ctx = appCtx ?: return
    val prefs = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    val sinceLastCrash = prefs.getInt(KEY_SESSIONS_SINCE_CRASH, 0) + 1
    prefs.edit().putInt(KEY_SESSIONS_SINCE_CRASH, sinceLastCrash).apply()
    sessionsSinceLaunch += 1
    ScoutNdkSignalHandler.setSessionCountersIfLoaded(sessionsSinceLaunch, sinceLastCrash)
  }

  private fun primeLaunchCounter(ctx: Context) {
    val prefs = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    launchesSinceLastCrash = prefs.getInt(KEY_LAUNCHES_SINCE_CRASH, 0) + 1
    activeSinceLastCrashMs.set(prefs.getInt(KEY_ACTIVE_SINCE_CRASH, 0).toLong() * 1000L)
    backgroundSinceLastCrashMs.set(prefs.getInt(KEY_BG_SINCE_CRASH, 0).toLong() * 1000L)
    prefs.edit().putInt(KEY_LAUNCHES_SINCE_CRASH, launchesSinceLastCrash).apply()
    pushActivityTimers()
  }

  private fun primeSessionCounters(ctx: Context) {
    val prefs = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    val sinceLastCrash = prefs.getInt(KEY_SESSIONS_SINCE_CRASH, 0) + 1
    prefs.edit().putInt(KEY_SESSIONS_SINCE_CRASH, sinceLastCrash).apply()
    sessionsSinceLaunch = 1
    ScoutNdkSignalHandler.setSessionCountersIfLoaded(sessionsSinceLaunch, sinceLastCrash)
  }

  private fun pushActivityTimers() {
    ScoutNdkSignalHandler.setActivityTimersIfLoaded(
      activeSecs = (activeTimeMs.get() / 1000L).toInt(),
      backgroundSecs = (backgroundTimeMs.get() / 1000L).toInt(),
      activeSinceLastCrashSecs = (activeSinceLastCrashMs.get() / 1000L).toInt(),
      backgroundSinceLastCrashSecs = (backgroundSinceLastCrashMs.get() / 1000L).toInt(),
      launchesSinceLastCrash = launchesSinceLastCrash,
    )
  }

  @Synchronized
  private fun transitionTo(foreground: Boolean) {
    val now = SystemClock.elapsedRealtime()
    val elapsed = (now - lastTransitionElapsedMs).coerceAtLeast(0)
    if (currentlyForeground) {
      activeTimeMs.addAndGet(elapsed)
      activeSinceLastCrashMs.addAndGet(elapsed)
    } else {
      backgroundTimeMs.addAndGet(elapsed)
      backgroundSinceLastCrashMs.addAndGet(elapsed)
    }
    appCtx?.getSharedPreferences(PREFS, Context.MODE_PRIVATE)?.edit()
      ?.putInt(KEY_ACTIVE_SINCE_CRASH, (activeSinceLastCrashMs.get() / 1000L).toInt())
      ?.putInt(KEY_BG_SINCE_CRASH, (backgroundSinceLastCrashMs.get() / 1000L).toInt())
      ?.apply()
    currentlyForeground = foreground
    lastTransitionElapsedMs = now
    ScoutNdkSignalHandler.setForegroundIfLoaded(foreground, foreground)
    pushActivityTimers()
  }

  private fun pushStaticContext(ctx: Context) {
    val pm = ctx.packageManager
    val pkg = ctx.packageName ?: ""
    val info = try { pm.getPackageInfo(pkg, 0) } catch (_: Throwable) { null }
    val bundleVer = info?.versionName ?: ""
    // The build (versionCode) goes with the version so a native crash replayed
    // after an update is counted under the release that crashed.
    ScoutAppRelease.current(ctx)?.let { ScoutNdkSignalHandler.setAppBuildIfLoaded(it.build) }
    val osVer = Build.VERSION.RELEASE ?: ""
    val osBuild = Build.DISPLAY ?: Build.ID ?: ""
    val model = Build.MODEL ?: ""
    val abi = Build.SUPPORTED_ABIS?.firstOrNull() ?: ""
    val buildType = if ((ctx.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
      "debug"
    } else {
      "release"
    }
    ScoutNdkSignalHandler.setContextIfLoaded(
      model = model,
      osVersion = osVer,
      osBuild = osBuild,
      bundleVersion = bundleVer,
      packageName = pkg,
      buildType = buildType,
      abi = abi,
    )
    val fingerprint = Build.FINGERPRINT ?: ""
    if (fingerprint.isNotEmpty()) {
      ScoutNdkSignalHandler.setBuildFingerprintIfLoaded(fingerprint)
    }
  }

  private fun pushExtendedContext(ctx: Context) {
    val pm = ctx.packageManager
    val appName = try {
      pm.getApplicationLabel(ctx.applicationInfo).toString()
    } catch (_: Throwable) { "" }
    val deviceAppHash = computeDeviceAppHash(ctx)
    val appUuid = persistedAppUuid(ctx)
    val processName = try { readProcSelfCmdline() } catch (_: Throwable) { "" }
    val appExecutable = ctx.applicationInfo.processName ?: ""
    val executablePath = ctx.applicationInfo.nativeLibraryDir ?: ""
    val timeZone = try { java.util.TimeZone.getDefault().id ?: "" } catch (_: Throwable) { "" }
    val parentPid = try { android.os.Process.myPid() } catch (_: Throwable) { -1 }
    val parentProcName = ""
    val appStartTimeSecs = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
      (System.currentTimeMillis() - SystemClock.uptimeMillis() + android.os.Process.getStartUptimeMillis()) / 1000L
    } else {
      System.currentTimeMillis() / 1000L
    }
    val systemBootTimeSecs = (System.currentTimeMillis() / 1000L) - (SystemClock.elapsedRealtime() / 1000L)
    ScoutNdkSignalHandler.setExtendedContextIfLoaded(
      appName = appName,
      deviceAppHash = deviceAppHash,
      appUuid = appUuid,
      processName = processName,
      appExecutable = appExecutable,
      executablePath = executablePath,
      timeZone = timeZone,
      parentProcName = parentProcName,
      parentPid = parentPid,
      appStartTimeSecs = appStartTimeSecs,
      systemBootTimeSecs = systemBootTimeSecs,
    )
    pushMemoryAndStorage(ctx)
  }

  private fun readProcSelfCmdline(): String = try {
    java.io.File("/proc/self/cmdline").readBytes()
      .takeWhile { it != 0.toByte() }
      .toByteArray()
      .toString(Charsets.UTF_8)
  } catch (_: Throwable) { "" }

  private fun pushMemoryAndStorage(ctx: Context) {
    val rt = Runtime.getRuntime()
    val memorySize = try {
      rt.maxMemory()
    } catch (_: Throwable) { -1L }
    val stat = try {
      android.os.StatFs(ctx.filesDir.absolutePath)
    } catch (_: Throwable) { null }
    val storageSize = stat?.let { it.blockCountLong * it.blockSizeLong } ?: -1L
    val storageFree = stat?.let { it.availableBlocksLong * it.blockSizeLong } ?: -1L
    ScoutNdkSignalHandler.setMemoryInfoIfLoaded(memorySize, storageSize, storageFree)
  }

  private fun persistedAppUuid(ctx: Context): String {
    val prefs = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    val existing = prefs.getString(KEY_APP_UUID, null)
    if (!existing.isNullOrEmpty()) return existing
    val fresh = UUID.randomUUID().toString()
    prefs.edit().putString(KEY_APP_UUID, fresh).apply()
    return fresh
  }

  private fun computeDeviceAppHash(ctx: Context): String {
    return try {
      val androidId = Settings.Secure.getString(ctx.contentResolver, Settings.Secure.ANDROID_ID) ?: ""
      val seed = "${ctx.packageName}:$androidId"
      val md = MessageDigest.getInstance("SHA-256")
      val digest = md.digest(seed.toByteArray(Charsets.UTF_8))
      digest.joinToString("") { "%02x".format(it) }.substring(0, 32)
    } catch (_: Throwable) {
      ""
    }
  }

  private fun registerForegroundTracking(ctx: Context) {
    val app = ctx.applicationContext as? Application ?: return
    lastTransitionElapsedMs = SystemClock.elapsedRealtime()
    app.registerActivityLifecycleCallbacks(object : Application.ActivityLifecycleCallbacks {
      private var started = 0
      override fun onActivityStarted(a: Activity) {
        started += 1
        if (started == 1) transitionTo(foreground = true)
      }
      override fun onActivityStopped(a: Activity) {
        if (started > 0) started -= 1
        if (started == 0) transitionTo(foreground = false)
      }
      override fun onActivityCreated(a: Activity, b: Bundle?) {}
      override fun onActivityResumed(a: Activity) {}
      override fun onActivityPaused(a: Activity) {}
      override fun onActivitySaveInstanceState(a: Activity, b: Bundle) {}
      override fun onActivityDestroyed(a: Activity) {}
    })
  }
}

/** One ANR report store per process, shared by the watchdog, JS and the exit-info drain. */
private object ScoutAnrStores {
  @Volatile private var store: ScoutAnrReportStore? = null

  @Synchronized
  fun get(ctx: Context): ScoutAnrReportStore =
    store ?: ScoutAnrReportStore(File(ctx.filesDir, "scout-crash/anr")).also { store = it }
}

private object ScoutExitInfoCollector {
  private const val PREFS = "scout_exit_info"
  private const val KEY_LAST_TIMESTAMP = "last_timestamp"
  private const val KEY_PROCESS_RELEASES = "process_releases"
  @Volatile var maxTombstoneBytes: Int = 131072

  fun drain(ctx: Context, dir: File, anrStore: ScoutAnrReportStore? = null) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return
    val am = ctx.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
      ?: return
    val prefs = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    val lastTs = prefs.getLong(KEY_LAST_TIMESTAMP, 0L)
    val processReleases = ScoutProcessReleases.decode(prefs.getString(KEY_PROCESS_RELEASES, null))
    recordThisProcess(ctx, prefs, processReleases)
    val infos = try {
      am.getHistoricalProcessExitReasons(null, 0, 50)
    } catch (_: Throwable) {
      return
    }
    val deaths = infos.map { ScoutProcessReleases.Death(it.pid, it.timestamp) }
    // First launch with no watermark (fresh install, or an upgrade from an
    // SDK that kept none): the OS history predates this SDK. Nothing in it
    // can be attributed to a session we know about, and dumping up to 50 old
    // deaths into the session that just started made it look crashed. Record
    // the watermark and report nothing (see initialWatermark).
    if (lastTs == 0L) {
      val newestSeen = infos.maxOfOrNull { it.timestamp } ?: 0L
      val startMs = System.currentTimeMillis() - SystemClock.uptimeMillis() +
        Process.getStartUptimeMillis()
      val mark = ScoutExitInfoClassifier.initialWatermark(newestSeen, startMs)
      if (mark > 0L) prefs.edit().putLong(KEY_LAST_TIMESTAMP, mark).apply()
      return
    }
    var newest = lastTs
    for (info in infos) {
      if (info.timestamp <= lastTs) continue
      // The watermark advances over every record, benign ones included, so a
      // dropped exit is never re-examined on the next launch.
      if (info.timestamp > newest) newest = info.timestamp
      val reason = reasonName(info.reason)
      val crashType = ScoutExitInfoClassifier.crashTypeFor(reason)
      val exitReason = if (crashType == null) ScoutExitInfoClassifier.exitReasonFor(reason) else null
      if (crashType == null && exitReason == null) continue
      try {
        val release = ScoutProcessReleases.releaseFor(
          processReleases,
          info.pid,
          info.processName ?: "",
          info.timestamp,
          deaths,
        )
        // An ANR kill a saved watchdog report already covers is sent once,
        // as that report, which takes the OS's thread dump along.
        if (crashType == "anr" && anrStore != null &&
          anrStore.coverExitAnr(info.pid, info.timestamp, readTrace(info), info.description)
        ) {
          continue
        }
        writeReport(dir, info, crashType ?: exitReason!!, isExit = crashType == null, release = release)
      } catch (_: Throwable) {

      }
    }
    if (newest > lastTs) {
      prefs.edit().putLong(KEY_LAST_TIMESTAMP, newest).apply()
    }
  }

  /**
   * Remembers which release this process runs, keyed by pid, name and start
   * time, so the exit record the OS writes when it dies can be matched back to
   * it on a later launch (possibly by a newer release). Committed
   * synchronously: a process that crashes right after start must still leave
   * its record behind.
   */
  private fun recordThisProcess(
    ctx: Context,
    prefs: SharedPreferences,
    known: List<ScoutProcessRelease>,
  ) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return
    try {
      val release = ScoutAppRelease.current(ctx) ?: return
      val name = Application.getProcessName() ?: return
      val startMs = System.currentTimeMillis() - SystemClock.uptimeMillis() +
        Process.getStartUptimeMillis()
      val updated = ScoutProcessReleases.record(
        known,
        ScoutProcessRelease(Process.myPid(), name, startMs, release),
      )
      // Already recorded (a JS reload): skip the synchronous write.
      if (updated == known) return
      prefs.edit().putString(KEY_PROCESS_RELEASES, ScoutProcessReleases.encode(updated)).commit()
    } catch (_: Throwable) {
    }
  }

  private fun writeReport(
    dir: File,
    info: ApplicationExitInfo,
    crashType: String,
    isExit: Boolean = false,
    release: ScoutRelease? = null,
  ) {
    val obj = JSONObject().apply {
      // Same `crash.*` shape for both; the JS side renames to `exit.*` and
      // emits `app_exit` when the span marker says so.
      if (isExit) put(ScoutExitInfoClassifier.SPAN_KEY, ScoutExitInfoClassifier.APP_EXIT)
      put("crash.type", crashType)
      put("crash.source", ScoutExitInfoClassifier.SOURCE)
      put("crash.os_reason_code", info.reason)
      put("crash.os_reason_name", reasonName(info.reason))
      
      
      
      try {
        val m = info.javaClass.getMethod("getSubReason")
        val sub = m.invoke(info) as? Int
        if (sub != null) put("crash.subreason", sub)
      } catch (_: Throwable) {
        
      }
      put("crash.exit_status", info.status)
      put("crash.death_timestamp_ms", info.timestamp)
      put("crash.process_name", info.processName ?: "")
      put("crash.pid", info.pid)
      put("crash.importance", info.importance)
      put("crash.pss_kb", info.pss)
      put("crash.rss_kb", info.rss)
      put("crash.reason", info.description ?: "")
      // Only when the dead process recorded its own release; otherwise unset.
      for ((k, v) in ScoutCrashRelease.attributes(release)) put(k, v)
      
      
      val trace = readTrace(info)
      if (trace.isNotEmpty()) put("crash.tombstone", trace)
      // ISO-8601 for parity with every other crash path (the numeric form
      // stays available as crash.death_timestamp_ms).
      put("crash.timestamp", ScoutTimeFormat.isoUtc(info.timestamp))
    }
    val out = File(dir, "exit_${info.pid}_${info.timestamp}.json")
    out.writeText(obj.toString())
  }

  /** The record's trace (the tombstone or ANR thread dump), capped; empty when none. */
  private fun readTrace(info: ApplicationExitInfo): String {
    val trace = try {
      info.traceInputStream?.use { stream ->
        stream.readBytes().toString(Charsets.UTF_8)
      } ?: ""
    } catch (_: Throwable) {
      ""
    }
    val cap = maxTombstoneBytes
    return if (cap > 0 && trace.length > cap) trace.substring(0, cap) else trace
  }

  private fun reasonName(reason: Int): String = when (reason) {
    ApplicationExitInfo.REASON_CRASH -> "crash"
    ApplicationExitInfo.REASON_CRASH_NATIVE -> "crash_native"
    ApplicationExitInfo.REASON_ANR -> "anr"
    ApplicationExitInfo.REASON_LOW_MEMORY -> "low_memory"
    ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE -> "excessive_resource_usage"
    ApplicationExitInfo.REASON_INITIALIZATION_FAILURE -> "initialization_failure"
    ApplicationExitInfo.REASON_SIGNALED -> "signaled"
    ApplicationExitInfo.REASON_USER_REQUESTED -> "user_requested"
    ApplicationExitInfo.REASON_PACKAGE_UPDATED -> "package_updated"
    ApplicationExitInfo.REASON_DEPENDENCY_DIED -> "dependency_died"
    ApplicationExitInfo.REASON_OTHER -> "other"
    else -> "reason_$reason"
  }
}

private object ScoutAccessibilityQueries {
  fun snapshot(context: Context): Map<String, Any> {
    val out = HashMap<String, Any>()
    try {
      val am = context.getSystemService(Context.ACCESSIBILITY_SERVICE) as? AccessibilityManager
      val srEnabled = am?.isTouchExplorationEnabled == true || am?.isEnabled == true
      out["assistive_switch_enabled"] = srEnabled
      val any = am?.getEnabledAccessibilityServiceList(android.accessibilityservice.AccessibilityServiceInfo.FEEDBACK_ALL_MASK)
      if (any != null && any.isNotEmpty()) {
        out["assistive_switch_enabled"] = true
      }
    } catch (_: Throwable) {
      
    }
    try {
      val r = context.resources
      val ratio = Settings.System.getFloat(context.contentResolver, Settings.System.FONT_SCALE, r.configuration.fontScale)
      out["text_size_scale"] = ratio
    } catch (_: Throwable) {
      
    }
    try {
      
      val high = Settings.Secure.getInt(context.contentResolver, "high_text_contrast_enabled", 0) == 1
      out["increase_contrast_enabled"] = high
    } catch (_: Throwable) {
      
    }
    try {
      
      val inverted = Settings.Secure.getInt(context.contentResolver, "accessibility_display_inversion_enabled", 0) == 1
      out["invert_colors_enabled"] = inverted
    } catch (_: Throwable) {
      
    }
    try {
      
      val anim = Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f)
      out["reduced_animations_enabled"] = anim == 0f
    } catch (_: Throwable) {
      
    }
    try {
      val am = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
      val isLowRam = am?.isLowRamDevice == true
      out["is_low_ram"] = isLowRam
    } catch (_: Throwable) {
      
    }
    return out
  }
}

private object ScoutCrashInstaller {
  @Volatile var isInstalled: Boolean = false
  private var pending: ScoutPendingReports? = null
  // Read once at install: the uncaught-exception path must not depend on the
  // PackageManager while the process is dying.
  private var release: ScoutRelease? = null
  private var previousHandler: Thread.UncaughtExceptionHandler? = null

  @Synchronized
  fun installIfNeeded(context: Context) {
    if (isInstalled) return
    val dir = File(context.filesDir, "scout-crash/pending").apply { mkdirs() }
    pending = ScoutPendingReports(dir)
    release = ScoutAppRelease.current(context)

    previousHandler = Thread.getDefaultUncaughtExceptionHandler()
    Thread.setDefaultUncaughtExceptionHandler { thread, throwable ->
      try {
        writeReport(dir, thread, throwable)
      } catch (_: Throwable) {
        
      }
      
      previousHandler?.uncaughtException(thread, throwable)
    }
    isInstalled = true
  }

  fun takePendingReports(): List<Map<String, Any?>> =
    pending?.take()?.map { it.toMap() } ?: emptyList()

  /** Deletes every report the last take handed out: JS without acknowledgements. */
  fun clearPendingReports() {
    pending?.clearTaken()
  }

  fun acknowledgePendingReports(ids: List<String>) {
    pending?.acknowledge(ids)
  }

  fun setPendingReportContext(id: String, json: String) {
    pending?.setReplayContext(id, json)
  }

  private fun writeReport(dir: File, thread: Thread, throwable: Throwable) {
    val sw = StringWriter()
    throwable.printStackTrace(PrintWriter(sw))
    val obj = JSONObject().apply {
      put(ScoutPendingReports.REPORT_ID, UUID.randomUUID().toString())
      put("crash.type", "uncaught_exception")
      put("crash.reason", throwable.message ?: throwable.javaClass.simpleName)
      put("crash.nsexception_name", throwable.javaClass.name)
      put("crash.stack_trace", sw.toString())
      put("crash.thread", thread.name ?: "unknown")
      // Lets the JS side match the OS exit-info record of this death.
      put("crash.pid", android.os.Process.myPid())
      put("crash.timestamp", System.currentTimeMillis().toString())
      for ((k, v) in ScoutCrashRelease.attributes(release)) put(k, v)
      // The session and user it crashed under, for a replay on a later launch.
      for ((k, v) in ScoutCrashContext.current.reportFields()) put(k, v)
    }
    val out = File(dir, "java_${System.currentTimeMillis()}_${Thread.currentThread().id}.json")
    out.writeText(obj.toString())
  }

  private fun JSONObject.toMap(): Map<String, Any?> {
    val map = HashMap<String, Any?>()
    val keys = keys()
    while (keys.hasNext()) {
      val key = keys.next()
      map[key] = when (val v = get(key)) {
        is JSONObject -> v.toMap()
        is JSONArray -> v.toList()
        JSONObject.NULL -> null
        else -> v
      }
    }
    return map
  }

  private fun JSONArray.toList(): List<Any?> {
    val list = ArrayList<Any?>(length())
    for (i in 0 until length()) {
      list += when (val v = get(i)) {
        is JSONObject -> v.toMap()
        is JSONArray -> v.toList()
        JSONObject.NULL -> null
        else -> v
      }
    }
    return list
  }
}

/** This process's release, as the running app reports it in `app.version` / `app.build`. */
internal object ScoutAppRelease {
  @Volatile private var cached: ScoutRelease? = null

  fun current(ctx: Context): ScoutRelease? {
    cached?.let { return it }
    val release = try {
      val info = ctx.packageManager.getPackageInfo(ctx.packageName, 0)
      val code = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        info.longVersionCode
      } else {
        @Suppress("DEPRECATION")
        info.versionCode.toLong()
      }
      ScoutCrashRelease.of(info.versionName, code)
    } catch (_: Throwable) {
      null
    }
    cached = release
    return release
  }
}
