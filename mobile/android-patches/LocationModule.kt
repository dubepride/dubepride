// BioBridge native location engine: biobridge-native-v2
package expo.modules.location

import android.Manifest
import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.hardware.GeomagneticField
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.location.Geocoder
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.util.Log
import androidx.core.app.ActivityCompat
import androidx.core.location.LocationManagerCompat
import androidx.core.os.bundleOf
import com.google.android.gms.common.api.ApiException
import com.google.android.gms.common.api.CommonStatusCodes
import com.google.android.gms.common.api.ResolvableApiException
import com.google.android.gms.location.ActivityRecognition
import com.google.android.gms.location.ActivityRecognitionResult
import com.google.android.gms.location.DetectedActivity
import com.google.android.gms.location.FusedLocationProviderClient
import com.google.android.gms.location.LocationAvailability
import com.google.android.gms.location.LocationCallback
import com.google.android.gms.location.LocationRequest
import com.google.android.gms.location.LocationResult
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.LocationSettingsRequest
import expo.modules.core.interfaces.ActivityEventListener
import expo.modules.core.interfaces.services.UIManager
import expo.modules.interfaces.taskManager.TaskManagerInterface
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.location.records.GeocodeResponse
import expo.modules.location.records.GeofencingOptions
import expo.modules.location.records.Heading
import expo.modules.location.records.HeadingEventResponse
import expo.modules.location.records.LocationLastKnownOptions
import expo.modules.location.records.LocationOptions
import expo.modules.location.records.LocationProviderStatus
import expo.modules.location.records.LocationResponse
import expo.modules.location.records.LocationTaskOptions
import expo.modules.location.records.MotionActivitiesRecord
import expo.modules.location.records.MotionActivityConfidence
import expo.modules.location.records.MotionActivityObjectRecord
import expo.modules.location.records.MotionActivityStateRecord
import expo.modules.location.records.MotionActivityType
import expo.modules.location.records.PermissionDetailsLocationAndroid
import expo.modules.location.records.PermissionRequestResponse
import expo.modules.location.records.ReverseGeocodeLocation
import expo.modules.location.records.ReverseGeocodeResponse
import expo.modules.location.taskConsumers.GeofencingTaskConsumer
import expo.modules.location.taskConsumers.LocationTaskConsumer
import java.util.Locale
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlin.coroutines.suspendCoroutine
import kotlin.math.abs

class LocationModule : Module(), SensorEventListener, ActivityEventListener {
  private var mGeofield: GeomagneticField? = null
  private val mLocationCallbacks = HashMap<Int, LocationCallback>()
  private val mLocationRequests = HashMap<Int, LocationRequest>()
  private val mNativeLocationListeners = HashMap<Int, LocationListener>()
  private val mBestStreamFixes = HashMap<Int, Location>()
  private val mStreamLock = Any()
  private var mPendingLocationRequests = ArrayList<LocationActivityResultListener>()
  private lateinit var mContext: Context
  private lateinit var mSensorManager: SensorManager
  private lateinit var mUIManager: UIManager
  private lateinit var mLocationProvider: FusedLocationProviderClient

  private var mGravity: FloatArray = FloatArray(9)
  private var mGeomagnetic: FloatArray = FloatArray(9)
  private var mHeadingId = 0
  private var mLastAzimuth = 0f
  private var mAccuracy = 0
  private var mLastUpdate: Long = 0
  private var mGeocoderPaused = false

  // Motion activity
  private val mMotionActivityWatchIds = mutableSetOf<Int>()
  private var mMotionActivityPendingIntent: PendingIntent? = null
  private var mMotionActivityReceiverRegistered = false
  private val mMotionActivityReceiver = object : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
      val result = ActivityRecognitionResult.extractResult(intent) ?: return

      // When multiple Android types map to the same unified type
      // (e.g. WALKING + ON_FOOT -> walking), take the highest confidence.
      val confidenceByType = result.probableActivities
        .groupBy { it.toMotionActivityType() }
        .mapValues { (_, activities) -> activities.maxOf { it.confidence } }

      val activity = MotionActivityObjectRecord(
        activities = MotionActivitiesRecord(
          automotive = confidenceByType.stateFor(MotionActivityType.AUTOMOTIVE),
          cycling = confidenceByType.stateFor(MotionActivityType.CYCLING),
          running = confidenceByType.stateFor(MotionActivityType.RUNNING),
          walking = confidenceByType.stateFor(MotionActivityType.WALKING),
          stationary = confidenceByType.stateFor(MotionActivityType.STATIONARY),
          unknown = confidenceByType.stateFor(MotionActivityType.UNKNOWN)
        ),
        timestamp = System.currentTimeMillis().toDouble()
      )
      for (id in mMotionActivityWatchIds) {
        sendEvent(MOTION_ACTIVITY_EVENT_NAME, mapOf("watchId" to id, "activity" to activity))
      }
    }
  }

  private val mTaskManager: TaskManagerInterface by lazy {
    return@lazy appContext.legacyModule<TaskManagerInterface>()
      ?: throw TaskManagerNotFoundException()
  }

  override fun definition() = ModuleDefinition {
    Name("ExpoLocation")

    OnCreate {
      mContext = appContext.reactContext ?: throw Exceptions.ReactContextLost()
      mUIManager = appContext.legacyModule<UIManager>() ?: throw MissingUIManagerException()
      mLocationProvider = LocationServices.getFusedLocationProviderClient(mContext)
      mSensorManager = mContext.getSystemService(Context.SENSOR_SERVICE) as? SensorManager
        ?: throw SensorManagerUnavailable()
      if (appContext.currentActivity != null) {
        AppForegroundedSingleton.isForegrounded = true
      }
    }

    Events(HEADING_EVENT_NAME, LOCATION_EVENT_NAME, MOTION_ACTIVITY_EVENT_NAME)

    // Deprecated
    AsyncFunction("requestPermissionsAsync") Coroutine { ->
      val permissionsManager = appContext.permissions ?: throw NoPermissionsModuleException()

      return@Coroutine if (Build.VERSION.SDK_INT == Build.VERSION_CODES.Q) {
        LocationHelpers.askForPermissionsWithPermissionsManager(
          permissionsManager,
          Manifest.permission.ACCESS_FINE_LOCATION,
          Manifest.permission.ACCESS_COARSE_LOCATION,
          Manifest.permission.ACCESS_BACKGROUND_LOCATION
        )
      } else {
        LocationHelpers.askForPermissionsWithPermissionsManager(permissionsManager, Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)
      }
    }

    // Deprecated
    AsyncFunction("getPermissionsAsync") Coroutine { ->
      val permissionsManager = appContext.permissions ?: throw NoPermissionsModuleException()

      return@Coroutine if (Build.VERSION.SDK_INT == Build.VERSION_CODES.Q) {
        LocationHelpers.getPermissionsWithPermissionsManager(
          permissionsManager,
          Manifest.permission.ACCESS_FINE_LOCATION,
          Manifest.permission.ACCESS_COARSE_LOCATION,
          Manifest.permission.ACCESS_BACKGROUND_LOCATION
        )
      } else {
        getForegroundPermissionsAsync()
      }
    }

    AsyncFunction("requestForegroundPermissionsAsync") Coroutine { ->
      val permissionsManager = appContext.permissions ?: throw NoPermissionsModuleException()

      LocationHelpers.askForPermissionsWithPermissionsManager(
        permissionsManager,
        Manifest.permission.ACCESS_FINE_LOCATION,
        Manifest.permission.ACCESS_COARSE_LOCATION
      )
      // We aren't using the values returned above, because we need to check if the user has provided fine location permissions
      return@Coroutine getForegroundPermissionsAsync()
    }

    AsyncFunction("requestBackgroundPermissionsAsync") Coroutine { ->
      return@Coroutine requestBackgroundPermissionsAsync()
    }

    AsyncFunction("getForegroundPermissionsAsync") Coroutine { ->
      return@Coroutine getForegroundPermissionsAsync()
    }

    AsyncFunction("getBackgroundPermissionsAsync") Coroutine { ->
      return@Coroutine getBackgroundPermissionsAsync()
    }

    AsyncFunction("getMotionActivityPermissionsAsync") Coroutine { ->
      return@Coroutine getMotionActivityPermissionsAsync()
    }

    AsyncFunction("requestMotionActivityPermissionsAsync") Coroutine { ->
      return@Coroutine requestMotionActivityPermissionsAsync()
    }

    AsyncFunction("getLastKnownPositionAsync") Coroutine { options: LocationLastKnownOptions ->
      return@Coroutine getLastKnownPositionAsync(options)
    }

    AsyncFunction("getCurrentPositionAsync") { options: LocationOptions, promise: Promise ->
      return@AsyncFunction getCurrentPositionAsync(options, promise)
    }

    AsyncFunction<LocationProviderStatus>("getProviderStatusAsync") {
      return@AsyncFunction getProviderStatus()
    }

    // ── BioBridge device-health helpers (Huawei / non-GMS onboarding) ──
    AsyncFunction<Map<String, Any?>>("biobridgeGetNativeInfo") {
      return@AsyncFunction mapOf(
        "marker" to BIOBRIDGE_NATIVE_LOCATION_ENGINE,
        "nativeFallback" to BIOBRIDGE_NATIVE_FALLBACK_ENABLED,
        "manufacturer" to Build.MANUFACTURER,
        "model" to Build.MODEL,
        "sdk" to Build.VERSION.SDK_INT,
        "googlePlayServices" to LocationHelpers.isGooglePlayServicesAvailable(mContext)
      )
    }

    AsyncFunction<Boolean>("biobridgeIsIgnoringBatteryOptimizations") {
      return@AsyncFunction isIgnoringBatteryOptimizations()
    }

    AsyncFunction<Boolean>("biobridgeOpenBatteryOptimizationSettings") {
      return@AsyncFunction openBatteryOptimizationSettings()
    }

    AsyncFunction<Boolean>("biobridgeOpenLocationSettings") {
      return@AsyncFunction tryStartIntent(Intent(Settings.ACTION_LOCATION_SOURCE_SETTINGS))
    }

    AsyncFunction<Boolean>("biobridgeOpenAppSettings") {
      return@AsyncFunction openAppSettings()
    }

    AsyncFunction<Boolean>("biobridgeOpenHuaweiStartupSettings") {
      return@AsyncFunction openHuaweiStartupSettings()
    }

    AsyncFunction("watchDeviceHeading") { watchId: Int ->
      mHeadingId = watchId
      return@AsyncFunction startHeadingUpdate()
    }

    AsyncFunction("watchPositionImplAsync") { watchId: Int, options: LocationOptions, promise: Promise ->
      if (isMissingForegroundPermissions()) {
        promise.reject(LocationUnauthorizedException())
        return@AsyncFunction
      }

      val locationRequest = LocationHelpers.prepareLocationRequest(options)
      LocationHelpers.requestContinuousUpdates(this@LocationModule, locationRequest, watchId, promise)
    }

    AsyncFunction("watchMotionActivityImplAsync") Coroutine { watchId: Int ->
      if (isMissingActivityRecognitionPermission()) {
        throw MotionActivityUnauthorizedException()
      }
      startMotionActivityWatch(watchId)
    }

    AsyncFunction("removeWatchAsync") { watchId: Int ->
      // Motion activity does not require location permissions - check it first.
      if (mMotionActivityWatchIds.contains(watchId)) {
        mMotionActivityWatchIds.remove(watchId)
        if (mMotionActivityWatchIds.isEmpty()) {
          stopMotionActivityWatch()
        }
        return@AsyncFunction
      }

      if (isMissingForegroundPermissions()) {
        throw LocationUnauthorizedException()
      }

      // Check if we want to stop watching location or compass
      if (watchId == mHeadingId) {
        destroyHeadingWatch()
      } else {
        removeLocationUpdatesForRequest(watchId)
      }
    }

    AsyncFunction("geocodeAsync") Coroutine { address: String ->
      return@Coroutine geocode(address)
    }

    AsyncFunction("reverseGeocodeAsync") Coroutine { location: ReverseGeocodeLocation ->
      return@Coroutine reverseGeocode(location)
    }

    AsyncFunction("enableNetworkProviderAsync") Coroutine { ->
      if (!LocationHelpers.isGooglePlayServicesAvailable(mContext)) {
        if (LocationHelpers.hasNetworkProviderEnabled(mContext)) {
          return@Coroutine null
        }
        throw LocationSettingsUnsatisfiedException()
      }

      val locationRequest = LocationHelpers.prepareLocationRequest(
        LocationOptions(accuracy = ACCURACY_HIGH)
      )

      return@Coroutine suspendCoroutine<String?> { continuation ->
        addPendingLocationRequest(
          locationRequest,
          object : LocationActivityResultListener {
            override fun onResult(resultCode: Int) {
              if (resultCode == Activity.RESULT_OK) {
                continuation.resume(null)
              } else {
                continuation.resumeWithException(LocationSettingsUnsatisfiedException())
              }
            }
          }
        )
      }
    }

    AsyncFunction<Boolean>("hasServicesEnabledAsync") {
      return@AsyncFunction LocationHelpers.isAnyProviderAvailable(mContext)
    }

    AsyncFunction("startLocationUpdatesAsync") { taskName: String, options: LocationTaskOptions ->
      val shouldUseForegroundService = options.foregroundService != null

      if (isMissingForegroundPermissions()) {
        throw LocationBackgroundUnauthorizedException()
      }
      // There are two ways of starting this service.
      // 1. As a background location service, this requires the background location permission.
      // 2. As a user-initiated foreground service with notification, this does NOT require the background location permission.
      if (!shouldUseForegroundService && isMissingBackgroundPermissions()) {
        throw LocationBackgroundUnauthorizedException()
      }
      if (!AppForegroundedSingleton.isForegrounded && appContext.currentActivity != null) {
        AppForegroundedSingleton.isForegrounded = true
      }
      val alreadyRunning = try {
        mTaskManager.taskHasConsumerOfClass(taskName, LocationTaskConsumer::class.java)
      } catch (_: Throwable) {
        false
      }
      if (!AppForegroundedSingleton.isForegrounded && options.foregroundService != null && !alreadyRunning) {
        throw ForegroundServiceStartNotAllowedException()
      }

      if (shouldUseForegroundService && !hasForegroundServicePermissions()) {
        throw ForegroundServicePermissionsException()
      }

      mTaskManager.registerTask(taskName, LocationTaskConsumer::class.java, options.toMutableMap())
      return@AsyncFunction
    }

    AsyncFunction("stopLocationUpdatesAsync") { taskName: String ->
      mTaskManager.unregisterTask(taskName, LocationTaskConsumer::class.java)
      return@AsyncFunction
    }

    AsyncFunction("hasStartedLocationUpdatesAsync") { taskName: String ->
      return@AsyncFunction mTaskManager.taskHasConsumerOfClass(taskName, LocationTaskConsumer::class.java)
    }

    AsyncFunction("startGeofencingAsync") { taskName: String, options: GeofencingOptions ->
      if (isMissingBackgroundPermissions()) {
        throw LocationBackgroundUnauthorizedException()
      }

      mTaskManager.registerTask(taskName, GeofencingTaskConsumer::class.java, options.toMap())
      return@AsyncFunction
    }

    AsyncFunction("hasStartedGeofencingAsync") { taskName: String ->
      if (isMissingBackgroundPermissions()) {
        return@AsyncFunction false
      }
      return@AsyncFunction mTaskManager.taskHasConsumerOfClass(taskName, GeofencingTaskConsumer::class.java)
    }

    AsyncFunction("stopGeofencingAsync") { taskName: String ->
      try {
        mTaskManager.unregisterTask(taskName, GeofencingTaskConsumer::class.java)
      } catch (_: Throwable) {}
      return@AsyncFunction
    }

    OnActivityEntersForeground {
      AppForegroundedSingleton.isForegrounded = true
      resumeGeocoder()
      resumeLocationUpdates()
      resumeHeadingWatch()
      resumeMotionActivityWatch()
    }

    OnActivityEntersBackground {
      AppForegroundedSingleton.isForegrounded = false
      stopWatching()
      stopHeadingWatch()
      pauseMotionActivityWatch()
    }

    OnDestroy {
      stopWatching()
      stopHeadingWatch()
      stopMotionActivityWatch()
    }
  }

  private suspend fun getForegroundPermissionsAsync(): PermissionRequestResponse {
    appContext.permissions?.let {
      val locationPermission = LocationHelpers.getPermissionsWithPermissionsManager(it, Manifest.permission.ACCESS_COARSE_LOCATION)
      val fineLocationPermission = LocationHelpers.getPermissionsWithPermissionsManager(it, Manifest.permission.ACCESS_FINE_LOCATION)

      var accuracy = "none"
      if (locationPermission.granted) {
        accuracy = "coarse"
      }
      if (fineLocationPermission.granted) {
        accuracy = "fine"
      }

      locationPermission.android = PermissionDetailsLocationAndroid(
        accuracy = accuracy
      )

      return locationPermission
    } ?: throw NoPermissionsModuleException()
  }

  private fun getProviderStatus(): LocationProviderStatus {
    val manager = mContext.getSystemService(Context.LOCATION_SERVICE) as LocationManager

    val isGpsAvailable = manager.isProviderEnabled(LocationManager.GPS_PROVIDER)
    val isNetworkAvailable = manager.isProviderEnabled(LocationManager.NETWORK_PROVIDER)
    val isLocationServicesEnabled = LocationManagerCompat.isLocationEnabled(manager)
    val isPassiveAvailable = manager.isProviderEnabled(LocationManager.PASSIVE_PROVIDER)

    return LocationProviderStatus().apply {
      backgroundModeEnabled = isLocationServicesEnabled
      gpsAvailable = isGpsAvailable
      networkAvailable = isNetworkAvailable
      locationServicesEnabled = isLocationServicesEnabled
      passiveAvailable = isPassiveAvailable
    }
  }

  private fun isIgnoringBatteryOptimizations(): Boolean {
    return try {
      val powerManager = mContext.getSystemService(Context.POWER_SERVICE) as? PowerManager
      powerManager?.isIgnoringBatteryOptimizations(mContext.packageName) ?: true
    } catch (_: Throwable) {
      true
    }
  }

  private fun openBatteryOptimizationSettings(): Boolean {
    if (tryStartIntent(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))) {
      return true
    }
    return openAppSettings()
  }

  private fun openAppSettings(): Boolean {
    val intent = Intent(
      Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
      Uri.fromParts("package", mContext.packageName, null)
    )
    return tryStartIntent(intent)
  }

  /**
   * Huawei / Honor hide auto-launch, secondary-launch and run-in-background
   * behind proprietary System Manager screens. Try the known activities in
   * order; every OEM path is guarded so a non-Huawei phone simply falls back to
   * the standard app-details page instead of crashing.
   */
  private fun openHuaweiStartupSettings(): Boolean {
    val components = listOf(
      "com.huawei.systemmanager" to "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity",
      "com.huawei.systemmanager" to "com.huawei.systemmanager.optimize.process.ProtectActivity",
      "com.huawei.systemmanager" to "com.huawei.systemmanager.appcontrol.activity.StartupAppControlActivity",
      "com.hihonor.systemmanager" to "com.hihonor.systemmanager.startupmgr.ui.StartupNormalAppListActivity"
    )
    for ((packageName, className) in components) {
      if (tryStartIntent(Intent().setComponent(ComponentName(packageName, className)))) {
        return true
      }
    }
    return openAppSettings()
  }

  private fun tryStartIntent(intent: Intent): Boolean {
    return try {
      intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      mContext.startActivity(intent)
      true
    } catch (_: Throwable) {
      false
    }
  }

  private suspend fun requestBackgroundPermissionsAsync(): PermissionRequestResponse {
    if (!isBackgroundPermissionInManifest()) {
      throw NoPermissionInManifestException("ACCESS_BACKGROUND_LOCATION")
    }
    if (!shouldAskBackgroundPermissions()) {
      return getForegroundPermissionsAsync()
    }
    return appContext.permissions?.let {
      val permissionResponseBundle = LocationHelpers.askForPermissionsWithPermissionsManager(it, Manifest.permission.ACCESS_BACKGROUND_LOCATION)
      PermissionRequestResponse(permissionResponseBundle)
    } ?: throw NoPermissionsModuleException()
  }

  private suspend fun getBackgroundPermissionsAsync(): PermissionRequestResponse {
    if (!isBackgroundPermissionInManifest()) {
      throw NoPermissionInManifestException("ACCESS_BACKGROUND_LOCATION")
    }
    if (!shouldAskBackgroundPermissions()) {
      return getForegroundPermissionsAsync()
    }
    appContext.permissions?.let {
      return LocationHelpers.getPermissionsWithPermissionsManager(it, Manifest.permission.ACCESS_BACKGROUND_LOCATION)
    } ?: throw NoPermissionsModuleException()
  }

  /**
   * Resolves to the last known position if it is available and matches given requirements or null otherwise.
   */
  private suspend fun getLastKnownPositionAsync(options: LocationLastKnownOptions): LocationResponse? {
    // Check for permissions
    if (isMissingForegroundPermissions()) {
      throw LocationUnauthorizedException()
    }
    val lastKnownLocation = getLastKnownLocation() ?: return null

    if (LocationHelpers.isLocationValid(lastKnownLocation, options)) {
      return LocationResponse(lastKnownLocation)
    }
    return null
  }

  /**
   * Requests for the current position. Depending on given accuracy, it may take some time to resolve.
   * If you don't need an up-to-date location see `getLastKnownPosition`.
   */
  private fun getCurrentPositionAsync(options: LocationOptions, promise: Promise) {
    // Check for permissions
    if (isMissingForegroundPermissions()) {
      promise.reject(LocationUnauthorizedException())
      return
    }

    if (!LocationHelpers.isGooglePlayServicesAvailable(mContext)) {
      LocationHelpers.requestSingleLocationFromLocationManager(mContext, promise)
      return
    }

    // Read options
    val currentLocationRequest = LocationHelpers.prepareCurrentLocationRequest(options)
    LocationHelpers.requestSingleLocation(mContext, mLocationProvider, currentLocationRequest, promise)
  }

  private fun emitIfBetterStreamFix(requestId: Int?, location: Location, callbacks: LocationRequestCallbacks) {
    val accepted = if (requestId == null) {
      true
    } else {
      synchronized(mStreamLock) {
        val current = mBestStreamFixes[requestId]
        if (LocationHelpers.isBetterLocation(location, current)) {
          mBestStreamFixes[requestId] = location
          true
        } else {
          false
        }
      }
    }
    if (accepted) {
      callbacks.onLocationChanged(location)
    }
  }

  fun requestLocationUpdates(locationRequest: LocationRequest, requestId: Int?, callbacks: LocationRequestCallbacks) {
    if (requestId != null) {
      mLocationRequests[requestId] = locationRequest
      synchronized(mStreamLock) {
        mBestStreamFixes.remove(requestId)
      }
    }

    // Attach native LocationManager listeners (GPS, Network, Fused) so offline
    // handsets and non-GMS / HMS devices always receive hardware fixes.
    requestNativeLocationUpdates(locationRequest, requestId, callbacks)

    if (!LocationHelpers.isGooglePlayServicesAvailable(mContext)) {
      return
    }

    val locationProvider: FusedLocationProviderClient = mLocationProvider
    val locationCallback: LocationCallback = object : LocationCallback() {
      override fun onLocationResult(locationResult: LocationResult) {
        val location = locationResult.lastLocation
        if (location != null) {
          emitIfBetterStreamFix(requestId, location, callbacks)
        }
      }
    }

    if (requestId != null) {
      mLocationCallbacks[requestId] = locationCallback
    }

    try {
      locationProvider.requestLocationUpdates(locationRequest, locationCallback, Looper.getMainLooper())
        .addOnFailureListener { err ->
          LocationHelpers.maybeMarkGmsUnavailable(mContext, err)
        }
        .addOnSuccessListener {
          callbacks.onRequestSuccess()
        }
    } catch (err: Throwable) {
      LocationHelpers.maybeMarkGmsUnavailable(mContext, err)
    }
  }

  fun requestNativeLocationUpdates(locationRequest: LocationRequest, requestId: Int?, callbacks: LocationRequestCallbacks) {
    val lm = mContext.getSystemService(Context.LOCATION_SERVICE) as? LocationManager
    if (lm == null) {
      if (!LocationHelpers.isGooglePlayServicesAvailable(mContext)) {
        callbacks.onRequestFailed(LocationUnavailableException())
      }
      return
    }

    if (requestId != null) {
      mLocationRequests[requestId] = locationRequest
    }

    val nativeListener = object : LocationListener {
      override fun onLocationChanged(location: Location) {
        emitIfBetterStreamFix(requestId, location, callbacks)
      }
      override fun onProviderDisabled(p: String) {}
      override fun onProviderEnabled(p: String) {}
      @Deprecated("Deprecated in Java")
      override fun onStatusChanged(p: String?, status: Int, extras: Bundle?) {}
    }

    if (requestId != null) {
      mNativeLocationListeners[requestId]?.let { old ->
        try { lm.removeUpdates(old) } catch (_: Throwable) {}
      }
      mNativeLocationListeners[requestId] = nativeListener
    }

    try {
      val lastKnown = LocationHelpers.getLastKnownLocationFromLocationManager(mContext)
      if (lastKnown != null && (System.currentTimeMillis() - lastKnown.time) < 30_000L && lastKnown.accuracy <= 50f) {
        emitIfBetterStreamFix(requestId, lastKnown, callbacks)
      }

      val all = try { lm.allProviders } catch (_: Throwable) { emptyList<String>() }
      val providers = (listOf(LocationManager.GPS_PROVIDER, "fused", LocationManager.NETWORK_PROVIDER) + all)
        .filter { it != LocationManager.PASSIVE_PROVIDER }
        .distinct()

      var registeredAny = false
      for (p in providers) {
        try {
          if (lm.isProviderEnabled(p)) {
            lm.requestLocationUpdates(
              p,
              locationRequest.intervalMillis,
              locationRequest.minUpdateDistanceMeters,
              nativeListener,
              Looper.getMainLooper()
            )
            registeredAny = true
          }
        } catch (_: Throwable) {}
      }

      if (!registeredAny) {
        try {
          if (lm.isProviderEnabled(LocationManager.PASSIVE_PROVIDER) || all.contains(LocationManager.PASSIVE_PROVIDER)) {
            lm.requestLocationUpdates(
              LocationManager.PASSIVE_PROVIDER,
              locationRequest.intervalMillis,
              locationRequest.minUpdateDistanceMeters,
              nativeListener,
              Looper.getMainLooper()
            )
            registeredAny = true
          }
        } catch (_: Throwable) {}
      }

      if (registeredAny) {
        callbacks.onRequestSuccess()
      } else if (!LocationHelpers.isGooglePlayServicesAvailable(mContext)) {
        callbacks.onRequestFailed(LocationUnavailableException())
      }
    } catch (e: SecurityException) {
      if (!LocationHelpers.isGooglePlayServicesAvailable(mContext)) {
        callbacks.onRequestFailed(LocationRequestRejectedException(e))
      }
    } catch (e: Throwable) {
      if (!LocationHelpers.isGooglePlayServicesAvailable(mContext)) {
        callbacks.onRequestFailed(LocationUnavailableException())
      }
    }
  }

  private fun addPendingLocationRequest(locationRequest: LocationRequest, listener: LocationActivityResultListener) {
    // Add activity result listener to an array of pending requests.
    mPendingLocationRequests.add(listener)

    // If it's the first pending request, let's ask the user to turn on high accuracy location.
    if (mPendingLocationRequests.size == 1) {
      resolveUserSettingsForRequest(locationRequest)
    }
  }

  /**
   * Triggers system's dialog to ask the user to enable settings required for given location request.
   */
  private fun resolveUserSettingsForRequest(locationRequest: LocationRequest) {
    val builder = LocationSettingsRequest.Builder().addLocationRequest(locationRequest)
    val client = LocationServices.getSettingsClient(mContext)
    val task = client.checkLocationSettings(builder.build())
    task.addOnSuccessListener {
      // All location settings requirements are satisfied.
      executePendingRequests(Activity.RESULT_OK)
    }
    task.addOnFailureListener { e: Exception ->
      val statusCode = (e as? ApiException)?.statusCode
      if (statusCode == CommonStatusCodes.RESOLUTION_REQUIRED) {
        val activity = appContext.currentActivity
        if (activity == null) {
          executePendingRequests(Activity.RESULT_CANCELED)
          return@addOnFailureListener
        }
        try {
          val resolvable = e as ResolvableApiException
          mUIManager.registerActivityEventListener(this@LocationModule)
          resolvable.startResolutionForResult(activity, CHECK_SETTINGS_REQUEST_CODE)
        } catch (_: Throwable) {
          try {
            mUIManager.unregisterActivityEventListener(this@LocationModule)
          } catch (_: Throwable) {}
          executePendingRequests(Activity.RESULT_CANCELED)
        }
      } else {
        executePendingRequests(Activity.RESULT_CANCELED)
      }
    }
  }

  private fun executePendingRequests(resultCode: Int) {
    // Propagate result to pending location requests.
    for (listener in mPendingLocationRequests) {
      listener.onResult(resultCode)
    }
    mPendingLocationRequests.clear()
  }

  private fun startHeadingUpdate() {
    val locationManager = mContext.getSystemService(Context.LOCATION_SERVICE) as LocationManager
    if (ActivityCompat.checkSelfPermission(mContext, Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED &&
      ActivityCompat.checkSelfPermission(mContext, Manifest.permission.ACCESS_COARSE_LOCATION) != PackageManager.PERMISSION_GRANTED
    ) {
      return
    }
    val lastLocation =
      locationManager.getLastKnownLocation(LocationManager.GPS_PROVIDER)
        ?: locationManager.getLastKnownLocation(LocationManager.NETWORK_PROVIDER)

    if (lastLocation != null) {
      mGeofield = GeomagneticField(
        lastLocation.latitude.toFloat(),
        lastLocation.longitude.toFloat(),
        lastLocation.altitude.toFloat(),
        System.currentTimeMillis()
      )
    } else {
      val locationRequest = LocationRequest.Builder(
        LocationRequest.PRIORITY_HIGH_ACCURACY,
        0L
      ).setMaxUpdates(1)
        .build()

      val locationCallback = object : LocationCallback() {
        override fun onLocationResult(locationResult: LocationResult) {
          locationResult.lastLocation?.let {
            mGeofield = GeomagneticField(
              it.latitude.toFloat(),
              it.longitude.toFloat(),
              it.altitude.toFloat(),
              System.currentTimeMillis()
            )
          }
        }
      }
      if (LocationHelpers.isGooglePlayServicesAvailable(mContext)) {
        try {
          mLocationProvider.requestLocationUpdates(locationRequest, locationCallback, Looper.getMainLooper())
        } catch (_: Throwable) {}
      }
    }
    mSensorManager.registerListener(
      this,
      mSensorManager.getDefaultSensor(Sensor.TYPE_MAGNETIC_FIELD),
      SensorManager.SENSOR_DELAY_NORMAL
    )
    mSensorManager.registerListener(
      this,
      mSensorManager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER),
      SensorManager.SENSOR_DELAY_NORMAL
    )
  }

  private fun sendUpdate() {
    val rotationMatrix = FloatArray(9)
    val inclinationMatrix = FloatArray(9)
    val success = SensorManager.getRotationMatrix(rotationMatrix, inclinationMatrix, mGravity, mGeomagnetic)
    if (success) {
      val orientation = FloatArray(3)
      SensorManager.getOrientation(rotationMatrix, orientation)

      // Make sure Delta is big enough to warrant an update
      // Currently: 50ms and ~2 degrees of change (android has a lot of useless updates block up the sending)
      if (abs(orientation[0] - mLastAzimuth) > DEGREE_DELTA && System.currentTimeMillis() - mLastUpdate > TIME_DELTA) {
        mLastAzimuth = orientation[0]
        mLastUpdate = System.currentTimeMillis()
        val magneticNorth: Float = calcMagNorth(orientation[0])
        val trueNorth: Float = calcTrueNorth(magneticNorth)

        // Write data to send back to React
        val response = HeadingEventResponse(
          watchId = mHeadingId,
          heading = Heading(
            trueHeading = trueNorth,
            magHeading = magneticNorth,
            accuracy = mAccuracy
          )
        )
        sendEvent(HEADING_EVENT_NAME, response.toBundle())
      }
    }
  }

  internal fun sendLocationResponse(watchId: Int, response: LocationResponse) {
    val responseBundle = bundleOf()
    responseBundle.putBundle("location", response.toBundle(Bundle::class.java))
    responseBundle.putInt("watchId", watchId)
    sendEvent(LOCATION_EVENT_NAME, responseBundle)
  }

  private fun calcMagNorth(azimuth: Float): Float {
    val azimuthDeg = Math.toDegrees(azimuth.toDouble()).toFloat()
    return (azimuthDeg + 360) % 360
  }

  private fun calcTrueNorth(magNorth: Float): Float {
    // Need to request geo location info to calculate true north
    val geofield = mGeofield.takeIf { !isMissingForegroundPermissions() } ?: return -1f
    return (magNorth + geofield.declination) % 360
  }

  private fun stopHeadingWatch() {
    mSensorManager.unregisterListener(this)
  }

  private fun destroyHeadingWatch() {
    stopHeadingWatch()
    mGravity = FloatArray(9)
    mGeomagnetic = FloatArray(9)
    mGeofield = null
    mHeadingId = 0
    mLastAzimuth = 0f
    mAccuracy = 0
  }

  private fun resumeGeocoder() {
    // if permissions not granted it won't work anyway, but this can be invoked when permission dialog disappears
    if (!isMissingForegroundPermissions()) {
      mGeocoderPaused = false
    }
  }

  private fun resumeHeadingWatch() {
    if (mHeadingId == 0) {
      return
    }
    startHeadingUpdate()
  }

  private fun stopWatching() {
    // if permissions not granted it won't work anyway, but this can be invoked when permission dialog appears
    if (Geocoder.isPresent() && !isMissingForegroundPermissions()) {
      mGeocoderPaused = true
    }
    for (requestId in mLocationCallbacks.keys.toList()) {
      pauseLocationUpdatesForRequest(requestId)
    }
    for (requestId in mNativeLocationListeners.keys.toList()) {
      pauseLocationUpdatesForRequest(requestId)
    }
    synchronized(mStreamLock) {
      mBestStreamFixes.clear()
    }
  }

  private fun pauseLocationUpdatesForRequest(requestId: Int) {
    val locationCallback = mLocationCallbacks[requestId]
    if (locationCallback != null) {
      try {
        mLocationProvider.removeLocationUpdates(locationCallback)
      } catch (_: Throwable) {}
    }
    val nativeListener = mNativeLocationListeners[requestId]
    if (nativeListener != null) {
      val lm = mContext.getSystemService(Context.LOCATION_SERVICE) as? LocationManager
      try {
        lm?.removeUpdates(nativeListener)
      } catch (_: Throwable) {}
    }
  }

  private fun removeLocationUpdatesForRequest(requestId: Int) {
    pauseLocationUpdatesForRequest(requestId)
    mLocationCallbacks.remove(requestId)
    mLocationRequests.remove(requestId)
    mNativeLocationListeners.remove(requestId)
    synchronized(mStreamLock) {
      mBestStreamFixes.remove(requestId)
    }
  }

  private fun resumeLocationUpdates() {
    if (LocationHelpers.isGooglePlayServicesAvailable(mContext)) {
      for (requestId in mLocationCallbacks.keys.toList()) {
        val locationCallback = mLocationCallbacks[requestId] ?: continue
        val locationRequest = mLocationRequests[requestId] ?: continue
        try {
          mLocationProvider.requestLocationUpdates(locationRequest, locationCallback, Looper.getMainLooper())
            .addOnFailureListener { err ->
              LocationHelpers.maybeMarkGmsUnavailable(mContext, err)
            }
        } catch (e: Throwable) {
          Log.e(TAG, "Error occurred while resuming GMS location updates: $e")
        }
      }
    }

    val lm = mContext.getSystemService(Context.LOCATION_SERVICE) as? LocationManager
    if (lm != null) {
      val all = try { lm.allProviders } catch (_: Throwable) { emptyList<String>() }
      val providers = (listOf(LocationManager.GPS_PROVIDER, "fused", LocationManager.NETWORK_PROVIDER) + all)
        .filter { it != LocationManager.PASSIVE_PROVIDER }
        .distinct()

      for (requestId in mNativeLocationListeners.keys.toList()) {
        val nativeListener = mNativeLocationListeners[requestId] ?: continue
        val locationRequest = mLocationRequests[requestId] ?: continue
        var registeredAny = false
        for (p in providers) {
          try {
            if (lm.isProviderEnabled(p)) {
              lm.requestLocationUpdates(
                p,
                locationRequest.intervalMillis,
                locationRequest.minUpdateDistanceMeters,
                nativeListener,
                Looper.getMainLooper()
              )
              registeredAny = true
            }
          } catch (_: Throwable) {}
        }
        if (!registeredAny) {
          try {
            if (lm.isProviderEnabled(LocationManager.PASSIVE_PROVIDER) || all.contains(LocationManager.PASSIVE_PROVIDER)) {
              lm.requestLocationUpdates(
                LocationManager.PASSIVE_PROVIDER,
                locationRequest.intervalMillis,
                locationRequest.minUpdateDistanceMeters,
                nativeListener,
                Looper.getMainLooper()
              )
            }
          } catch (_: Throwable) {}
        }
      }
    }
  }

  /**
   * Gets the best most recent location found by the provider.
   */
  private suspend fun getLastKnownLocation(): Location? {
    if (LocationHelpers.isGooglePlayServicesAvailable(mContext)) {
      val gmsLocation = suspendCoroutine<Location?> { continuation ->
        try {
          mLocationProvider.lastLocation
            .addOnSuccessListener { location: Location? -> continuation.resume(location) }
            .addOnCanceledListener { continuation.resume(null) }
            .addOnFailureListener { continuation.resume(null) }
        } catch (_: Throwable) {
          continuation.resume(null)
        }
      }
      if (gmsLocation != null) {
        return gmsLocation
      }
    }
    return LocationHelpers.getLastKnownLocationFromLocationManager(mContext)
  }

  private suspend fun geocode(address: String): List<GeocodeResponse> {
    if (mGeocoderPaused) {
      throw GeocodeException("Geocoder is not running")
    }

    if (isMissingForegroundPermissions()) {
      throw LocationUnauthorizedException()
    }

    if (!Geocoder.isPresent()) {
      throw NoGeocodeException()
    }

    return suspendCoroutine { continuation ->
      val locations = Geocoder(mContext, Locale.getDefault()).getFromLocationName(address, 1)
      locations?.let { location ->
        location.let {
          val results = it.mapNotNull { address ->
            val newLocation = Location(LocationManager.GPS_PROVIDER)
            newLocation.latitude = address.latitude
            newLocation.longitude = address.longitude
            GeocodeResponse.from(newLocation)
          }
          continuation.resume(results)
        }
      } ?: continuation.resume(emptyList())
    }
  }

  private suspend fun reverseGeocode(location: ReverseGeocodeLocation): List<ReverseGeocodeResponse> {
    if (mGeocoderPaused) {
      throw GeocodeException("Geocoder is not running")
    }

    if (isMissingForegroundPermissions()) {
      throw LocationUnauthorizedException()
    }

    if (!Geocoder.isPresent()) {
      throw NoGeocodeException()
    }

    val androidLocation = Location("").apply {
      latitude = location.latitude
      longitude = location.longitude
    }

    return suspendCoroutine { continuation ->
      val locations = Geocoder(mContext, Locale.getDefault()).getFromLocation(androidLocation.latitude, androidLocation.longitude, 1)
      locations?.let { addresses ->
        val results = addresses.mapNotNull { address ->
          address?.let {
            ReverseGeocodeResponse(it)
          }
        }
        continuation.resume(results)
      } ?: continuation.resume(emptyList())
    }
  }

  // region motion activity

  private suspend fun startMotionActivityWatch(watchId: Int) {
    val alreadyRunning = mMotionActivityWatchIds.isNotEmpty()
    mMotionActivityWatchIds.add(watchId)
    if (alreadyRunning) {
      return
    }
    registerMotionActivityReceiver()
    val pendingIntent = getOrCreateMotionActivityPendingIntent()
    suspendCoroutine { continuation ->
      ActivityRecognition.getClient(mContext)
        .requestActivityUpdates(MOTION_ACTIVITY_INTERVAL_MS, pendingIntent)
        .addOnSuccessListener { continuation.resume(Unit) }
        .addOnFailureListener { e ->
          mMotionActivityWatchIds.remove(watchId)
          if (mMotionActivityWatchIds.isEmpty()) {
            stopMotionActivityWatch()
          }
          continuation.resumeWithException(MotionActivityUnavailableException(e))
        }
    }
  }

  private fun stopMotionActivityWatch() {
    val pendingIntent = mMotionActivityPendingIntent ?: return
    ActivityRecognition.getClient(mContext)
      .removeActivityUpdates(pendingIntent)
      .addOnFailureListener { e ->
        Log.e(TAG, "Failed to remove activity updates: ${e.message}")
      }
    unregisterMotionActivityReceiver()
    mMotionActivityPendingIntent = null
    mMotionActivityWatchIds.clear()
  }

  private fun pauseMotionActivityWatch() {
    if (mMotionActivityWatchIds.isEmpty()) {
      return
    }
    val pendingIntent = mMotionActivityPendingIntent ?: return
    ActivityRecognition.getClient(mContext)
      .removeActivityUpdates(pendingIntent)
      .addOnFailureListener { e ->
        Log.w(TAG, "Failed to pause activity updates: ${e.message}")
      }
    unregisterMotionActivityReceiver()
  }

  private fun resumeMotionActivityWatch() {
    if (mMotionActivityWatchIds.isEmpty()) {
      return
    }
    registerMotionActivityReceiver()
    val pendingIntent = getOrCreateMotionActivityPendingIntent()
    ActivityRecognition.getClient(mContext)
      .requestActivityUpdates(MOTION_ACTIVITY_INTERVAL_MS, pendingIntent)
      .addOnFailureListener { e ->
        Log.w(TAG, "Failed to resume activity updates: ${e.message}")
      }
  }

  private fun registerMotionActivityReceiver() {
    if (mMotionActivityReceiverRegistered) {
      return
    }
    val filter = IntentFilter(MOTION_ACTIVITY_INTENT_ACTION)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      mContext.registerReceiver(mMotionActivityReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
    } else {
      mContext.registerReceiver(mMotionActivityReceiver, filter)
    }
    mMotionActivityReceiverRegistered = true
  }

  private fun unregisterMotionActivityReceiver() {
    if (!mMotionActivityReceiverRegistered) {
      return
    }
    try {
      mContext.unregisterReceiver(mMotionActivityReceiver)
    } catch (e: IllegalArgumentException) {
      Log.w(TAG, "Motion activity receiver was already unregistered: ${e.message}")
    }
    mMotionActivityReceiverRegistered = false
  }

  private fun getOrCreateMotionActivityPendingIntent(): PendingIntent {
    return mMotionActivityPendingIntent ?: PendingIntent.getBroadcast(
      mContext,
      MOTION_ACTIVITY_REQUEST_CODE,
      Intent(MOTION_ACTIVITY_INTENT_ACTION).apply { setPackage(mContext.packageName) },
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
    ).also { mMotionActivityPendingIntent = it }
  }

  private suspend fun getMotionActivityPermissionsAsync(): PermissionRequestResponse {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
      return PermissionRequestResponse(
        canAskAgain = true,
        expires = "never",
        granted = true,
        status = "granted",
        android = null
      )
    }
    appContext.permissions?.let {
      return LocationHelpers.getPermissionsWithPermissionsManager(it, Manifest.permission.ACTIVITY_RECOGNITION)
    } ?: throw NoPermissionsModuleException()
  }

  private suspend fun requestMotionActivityPermissionsAsync(): PermissionRequestResponse {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
      return PermissionRequestResponse(
        canAskAgain = true,
        expires = "never",
        granted = true,
        status = "granted",
        android = null
      )
    }
    appContext.permissions?.let {
      val bundle = LocationHelpers.askForPermissionsWithPermissionsManager(it, Manifest.permission.ACTIVITY_RECOGNITION)
      return PermissionRequestResponse(bundle)
    } ?: throw NoPermissionsModuleException()
  }

  private fun isMissingActivityRecognitionPermission(): Boolean {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      return appContext.permissions?.let {
        !it.hasGrantedPermissions(Manifest.permission.ACTIVITY_RECOGNITION)
      } ?: true
    }
    return false
  }

  private fun DetectedActivity.toMotionActivityType(): MotionActivityType = when (type) {
    DetectedActivity.IN_VEHICLE -> MotionActivityType.AUTOMOTIVE
    DetectedActivity.ON_BICYCLE -> MotionActivityType.CYCLING
    DetectedActivity.RUNNING -> MotionActivityType.RUNNING
    DetectedActivity.WALKING, DetectedActivity.ON_FOOT -> MotionActivityType.WALKING
    DetectedActivity.STILL -> MotionActivityType.STATIONARY
    else -> MotionActivityType.UNKNOWN
  }

  private fun Map<MotionActivityType, Int>.stateFor(type: MotionActivityType): MotionActivityStateRecord {
    val raw = getOrDefault(type, 0)
    return MotionActivityStateRecord(
      detected = raw >= 50,
      confidence = when {
        raw >= 75 -> MotionActivityConfidence.HIGH
        raw >= 50 -> MotionActivityConfidence.MEDIUM
        else -> MotionActivityConfidence.LOW
      }
    )
  }

  // endregion

  //region private methods
  /**
   * Checks whether all required permissions have been granted by the user.
   */
  private fun isMissingForegroundPermissions(): Boolean {
    appContext.permissions?.let {
      val canAccessFineLocation = it.hasGrantedPermissions(Manifest.permission.ACCESS_FINE_LOCATION)
      val canAccessCoarseLocation = it.hasGrantedPermissions(Manifest.permission.ACCESS_COARSE_LOCATION)
      return !canAccessFineLocation && !canAccessCoarseLocation
    } ?: throw Exceptions.AppContextLost()
  }

  private fun hasForegroundServicePermissions(): Boolean {
    appContext.permissions?.let {
      return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        val canAccessForegroundServiceLocation = it.hasGrantedPermissions(Manifest.permission.FOREGROUND_SERVICE_LOCATION)
        val canAccessForegroundService = it.hasGrantedPermissions(Manifest.permission.FOREGROUND_SERVICE)
        canAccessForegroundService && canAccessForegroundServiceLocation
      } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        val canAccessForegroundService = it.hasGrantedPermissions(Manifest.permission.FOREGROUND_SERVICE)
        canAccessForegroundService
      } else {
        true
      }
    } ?: throw Exceptions.AppContextLost()
  }

  /**
   * Checks if the background location permission is granted by the user.
   */
  private fun isMissingBackgroundPermissions(): Boolean {
    appContext.permissions?.let {
      return Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && !it.hasGrantedPermissions(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
    }
    return true
  }

  /**
   * Check if we need to request background location permission separately.
   *
   * @see `https://medium.com/swlh/request-location-permission-correctly-in-android-11-61afe95a11ad`
   */
  private fun shouldAskBackgroundPermissions(): Boolean {
    return Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
  }

  private fun isBackgroundPermissionInManifest(): Boolean {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      appContext.permissions?.let {
        return it.isPermissionPresentInManifest(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
      }
      throw NoPermissionsModuleException()
    } else {
      true
    }
  }

  /**
   * Helper method that lazy-loads the location provider for the context that the module was created.
   */

  companion object {
    internal val TAG = LocationModule::class.java.simpleName
    private const val LOCATION_EVENT_NAME = "Expo.locationChanged"
    private const val HEADING_EVENT_NAME = "Expo.headingChanged"
    private const val MOTION_ACTIVITY_EVENT_NAME = "Expo.motionActivityChanged"
    private const val MOTION_ACTIVITY_INTENT_ACTION = "expo.modules.location.MOTION_ACTIVITY_UPDATE"
    private const val MOTION_ACTIVITY_REQUEST_CODE = 43
    private const val MOTION_ACTIVITY_INTERVAL_MS = 0L
    private const val CHECK_SETTINGS_REQUEST_CODE = 42

    const val ACCURACY_LOWEST = 1
    const val ACCURACY_LOW = 2
    const val ACCURACY_BALANCED = 3
    const val ACCURACY_HIGH = 4
    const val ACCURACY_HIGHEST = 5
    const val ACCURACY_BEST_FOR_NAVIGATION = 6

    const val GEOFENCING_EVENT_ENTER = 1
    const val GEOFENCING_EVENT_EXIT = 2

    const val DEGREE_DELTA = 0.0355 // in radians, about 2 degrees
    const val TIME_DELTA = 50f // in milliseconds
  }

  override fun onSensorChanged(event: SensorEvent?) {
    event ?: return
    if (event.sensor.type == Sensor.TYPE_ACCELEROMETER) {
      mGravity = event.values
    } else if (event.sensor.type == Sensor.TYPE_MAGNETIC_FIELD) {
      mGeomagnetic = event.values
    }
    sendUpdate()
  }

  override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) {
    mAccuracy = accuracy
  }

  override fun onActivityResult(activity: Activity?, requestCode: Int, resultCode: Int, data: Intent?) {
    if (requestCode != CHECK_SETTINGS_REQUEST_CODE) {
      return
    }
    executePendingRequests(resultCode)
    mUIManager.unregisterActivityEventListener(this)
  }

  override fun onNewIntent(intent: Intent?) {}
}
