// BioBridge native location engine: biobridge-native-v2
package expo.modules.location.taskConsumers

import android.app.PendingIntent
import android.app.job.JobParameters
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.os.Looper
import android.os.PersistableBundle
import android.util.Log
import com.google.android.gms.location.FusedLocationProviderClient
import com.google.android.gms.location.LocationRequest
import com.google.android.gms.location.LocationResult
import com.google.android.gms.location.LocationServices
import expo.modules.core.arguments.MapArguments
import expo.modules.core.arguments.ReadableArguments
import expo.modules.core.interfaces.LifecycleEventListener
import expo.modules.interfaces.taskManager.TaskConsumer
import expo.modules.interfaces.taskManager.TaskConsumerInterface
import expo.modules.interfaces.taskManager.TaskExecutionCallback
import expo.modules.interfaces.taskManager.TaskInterface
import expo.modules.interfaces.taskManager.TaskManagerUtilsInterface
import expo.modules.location.AppForegroundedSingleton
import expo.modules.location.BIOBRIDGE_NATIVE_LOCATION_ENGINE
import expo.modules.location.LocationHelpers
import expo.modules.location.records.LocationOptions
import expo.modules.location.records.LocationResponse
import expo.modules.location.services.LocationTaskService
import expo.modules.location.services.LocationTaskService.ServiceBinder
import kotlin.math.abs

class LocationTaskConsumer(context: Context, taskManagerUtils: TaskManagerUtilsInterface?) : TaskConsumer(context, taskManagerUtils), TaskConsumerInterface, LifecycleEventListener {
  private var mTask: TaskInterface? = null
  private var mPendingIntent: PendingIntent? = null
  private var mService: LocationTaskService? = null
  private var mServiceConnection: ServiceConnection? = null
  private var mLocationRequest: LocationRequest? = null
  private var mLastReportedLocation: Location? = null
  private var mBestBackgroundFix: Location? = null
  private var mNativeListener: LocationListener? = null
  private var mDeferredDistance = 0.0
  private val mDeferredLocations: MutableList<Location> = ArrayList()
  private val mFixLock = Any()

  // Apps start in foreground state; lifecycle callbacks update this after initialization
  private var mIsHostPaused = false
  private val mLocationClient: FusedLocationProviderClient by lazy {
    LocationServices.getFusedLocationProviderClient(context)
  }

  //region TaskConsumerInterface
  override fun taskType(): String {
    return "location"
  }

  override fun didRegister(task: TaskInterface) {
    mTask = task
    startLocationUpdates()
    maybeStartForegroundService()
  }

  override fun didUnregister() {
    stopLocationUpdates()
    stopForegroundService()
    mTask = null
    mPendingIntent = null
    mLocationRequest = null
    synchronized(mFixLock) {
      mBestBackgroundFix = null
    }
    mLastReportedLocation = null
  }

  override fun setOptions(options: Map<String, Any>) {
    super.setOptions(options)

    // Restart location updates
    stopLocationUpdates()
    startLocationUpdates()

    // Restart foreground service if its option has changed.
    maybeStartForegroundService()
  }

  private fun acceptIfBetterBackgroundFixes(locations: List<Location>): List<Location> {
    if (locations.isEmpty()) return emptyList()
    return synchronized(mFixLock) {
      val accepted = ArrayList<Location>(locations.size)
      for (loc in locations) {
        if (LocationHelpers.isBetterLocation(loc, mBestBackgroundFix)) {
          mBestBackgroundFix = loc
          accepted.add(loc)
        }
      }
      accepted
    }
  }

  override fun didReceiveBroadcast(intent: Intent) {
    mTask ?: return
    val result = LocationResult.extractResult(intent)
    if (result != null) {
      val accepted = acceptIfBetterBackgroundFixes(result.locations)
      if (accepted.isNotEmpty()) {
        handleLocationUpdate(accepted)
      }
    } else if (LocationHelpers.isGooglePlayServicesAvailable(context)) {
      try {
        mLocationClient.lastLocation.addOnCompleteListener { task ->
          task.result?.let { loc ->
            val accepted = acceptIfBetterBackgroundFixes(listOf(loc))
            if (accepted.isNotEmpty()) handleLocationUpdate(accepted)
          }
        }
      } catch (e: Throwable) {
        Log.e(TAG, "Cannot get last location: " + e.message)
      }
    } else {
      LocationHelpers.getLastKnownLocationFromLocationManager(context)?.let { loc ->
        val accepted = acceptIfBetterBackgroundFixes(listOf(loc))
        if (accepted.isNotEmpty()) handleLocationUpdate(accepted)
      }
    }
  }

  /**
   * Handles incoming location updates by either reporting immediately (foreground)
   * or deferring for battery optimization (background).
   */
  private fun handleLocationUpdate(locations: List<Location>) {
    if (locations.isEmpty()) return

    // Foreground: report immediately for responsive UI (matches iOS behavior)
    if (!mIsHostPaused) {
      reportLocationsImmediately(locations)
      return
    }

    // Background: use deferred buffer for battery optimization
    deferLocations(locations)
    maybeReportDeferredLocations()
  }

  override fun didExecuteJob(jobService: JobService, params: JobParameters): Boolean {
    val data = taskManagerUtils.extractDataFromJobParams(params)
    val locationBundles = ArrayList<Bundle>()
    for (persistableLocationBundle in data) {
      val locationBundle = Bundle()
      val coordsBundle = Bundle()
      if (persistableLocationBundle != null) {
        coordsBundle.putAll(persistableLocationBundle.getPersistableBundle("coords"))
        locationBundle.putAll(persistableLocationBundle)
        locationBundle.putBundle("coords", coordsBundle)
        locationBundles.add(locationBundle)
      }
    }
    executeTaskWithLocationBundles(locationBundles) { jobService.jobFinished(params, false) }

    // Returning `true` indicates that the job is still running, but in async mode.
    // In that case we're obligated to call `jobService.jobFinished` as soon as the async block finishes.
    return true
  }

  //region private
  private fun startLocationUpdates() {
    val context = context ?: run {
      Log.w(TAG, "The context has been abandoned")
      return
    }

    if (!LocationHelpers.isAnyProviderAvailable(context)) {
      Log.w(TAG, "There is no location provider available")
      return
    }
    val task = mTask ?: run {
      Log.w(TAG, "Could not find a location task for the location update")
      return
    }
    mLocationRequest = LocationHelpers.prepareLocationRequest(LocationOptions(task.options))

    val locationRequest = mLocationRequest ?: run {
      Log.w(TAG, "Could not find a location request for the location update")
      return
    }

    // 1. Register native LocationManager listener (essential for Huawei/non-GMS and offline GPS)
    try {
      Log.i(TAG, "$BIOBRIDGE_NATIVE_LOCATION_ENGINE starting native provider stream")
      val lm = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager
      if (lm != null) {
        mNativeListener?.let { old ->
          try { lm.removeUpdates(old) } catch (_: Throwable) {}
        }
        val listener = object : LocationListener {
          override fun onLocationChanged(location: Location) {
            val accepted = acceptIfBetterBackgroundFixes(listOf(location))
            if (accepted.isNotEmpty()) {
              handleLocationUpdate(accepted)
            }
          }
          override fun onProviderDisabled(p: String) {}
          override fun onProviderEnabled(p: String) {}
          @Deprecated("Deprecated in Java")
          override fun onStatusChanged(p: String?, status: Int, extras: Bundle?) {}
        }
        mNativeListener = listener
        val all = try { lm.allProviders } catch (_: Throwable) { emptyList<String>() }
        val providers = (listOf(LocationManager.GPS_PROVIDER, "fused", LocationManager.NETWORK_PROVIDER) + all)
          .filter { it != LocationManager.PASSIVE_PROVIDER }
          .distinct()
        var registeredNative = false
        for (p in providers) {
          try {
            if (lm.isProviderEnabled(p)) {
              // minDistance = 0 is deliberate: Huawei and Samsung power managers
              // can withhold updates while stationary if minDistance > 0.
              lm.requestLocationUpdates(
                p,
                locationRequest.intervalMillis,
                0f,
                listener,
                Looper.getMainLooper()
              )
              registeredNative = true
            }
          } catch (_: Throwable) {}
        }
        if (!registeredNative) {
          try {
            if (lm.isProviderEnabled(LocationManager.PASSIVE_PROVIDER) || all.contains(LocationManager.PASSIVE_PROVIDER)) {
              lm.requestLocationUpdates(
                LocationManager.PASSIVE_PROVIDER,
                locationRequest.intervalMillis,
                0f,
                listener,
                Looper.getMainLooper()
              )
            }
          } catch (_: Throwable) {}
        }
      }
    } catch (e: Throwable) {
      Log.w(TAG, "Native LocationManager registration failed in task consumer", e)
    }

    // 2. Also register with Google Play Services FusedLocationProviderClient when available
    if (LocationHelpers.isGooglePlayServicesAvailable(context)) {
      mPendingIntent = preparePendingIntent()
      val intent = mPendingIntent
      if (intent != null) {
        try {
          mLocationClient.requestLocationUpdates(locationRequest, intent)
            .addOnFailureListener { err ->
              LocationHelpers.maybeMarkGmsUnavailable(context, err)
            }
        } catch (e: Throwable) {
          Log.w(TAG, "GMS Location request has been rejected.", e)
        }
      }
    }
  }

  private fun stopLocationUpdates() {
    try {
      val lm = context?.getSystemService(Context.LOCATION_SERVICE) as? LocationManager
      mNativeListener?.let { listener ->
        try { lm?.removeUpdates(listener) } catch (_: Throwable) {}
      }
      mNativeListener = null
    } catch (_: Throwable) {}

    mPendingIntent?.let {
      try {
        if (LocationHelpers.isGooglePlayServicesAvailable(context)) {
          mLocationClient.removeLocationUpdates(it)
        }
      } catch (_: Throwable) {}
      try {
        it.cancel()
      } catch (_: Throwable) {}
    }
  }

  private fun maybeStartForegroundService() {
    // Foreground service is available as of Android Oreo.
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
      return
    }
    if (!AppForegroundedSingleton.isForegrounded) {
      Log.i(TAG, "Attempting foreground location service from a background context")
    }
    val task = mTask ?: run {
      Log.w(TAG, "Location task is null")
      return
    }
    val options: ReadableArguments = MapArguments(task.options)
    val useForegroundService = shouldUseForegroundService(task.options)

    // Service is already running, but the task has been registered again without `foregroundService` option.
    if (mService != null && !useForegroundService) {
      stopForegroundService()
      return
    }

    // Service is not running and the user don't want to start foreground service.
    if (!useForegroundService) {
      return
    }

    val serviceOptions = options.getArguments(FOREGROUND_SERVICE_KEY).toBundle()

    // Foreground service is requested but not bound/running.
    if (mService == null && mServiceConnection == null) {
      try {
        val serviceIntent = Intent(context, LocationTaskService::class.java)
        val extras = Bundle()
        // extras param name is appId for legacy reasons
        extras.putString("appId", task.appScopeKey)
        extras.putString("taskName", task.name)
        extras.putBoolean("killService", serviceOptions.getBoolean("killServiceOnDestroy", false))
        extras.putBundle("serviceOptions", serviceOptions)
        serviceIntent.putExtras(extras)
        context.startForegroundService(serviceIntent)

        val connection = object : ServiceConnection {
          override fun onServiceConnected(name: ComponentName, service: IBinder) {
            mService = (service as? ServiceBinder)?.service
            mService?.let {
              it.setParentContext(context)
              it.startForeground(serviceOptions)
            }
          }

          override fun onServiceDisconnected(name: ComponentName) {
            mService = null
            mServiceConnection = null
          }
        }
        mServiceConnection = connection
        context.bindService(serviceIntent, connection, Context.BIND_AUTO_CREATE)
      } catch (e: Throwable) {
        mServiceConnection = null
        mService = null
        Log.w(TAG, "Could not start foreground location service", e)
      }
    } else {
      // Refresh notification with updated service options.
      try {
        mService?.startForeground(serviceOptions)
      } catch (e: Throwable) {
        Log.w(TAG, "Could not restart foreground location service", e)
      }
    }
  }

  private fun stopForegroundService() {
    mServiceConnection?.let { conn ->
      try {
        context?.unbindService(conn)
      } catch (_: Throwable) {}
    }
    mServiceConnection = null
    try {
      mService?.stop()
    } catch (_: Throwable) {}
    mService = null
  }

  private fun shouldEmitLocation(location: Location): Boolean {
    val timestamp = location.time
    if (timestamp > sLastTimestamp) {
      sLastTimestamp = timestamp
      return true
    }
    // Allow sharp accuracy upgrades even if GNSS vs Network clocks skew slightly.
    val prev = mLastReportedLocation
    val isAccuracyUpgrade = prev != null &&
      location.hasAccuracy() &&
      prev.hasAccuracy() &&
      location.accuracy <= 35f &&
      location.accuracy < prev.accuracy * 0.5f &&
      (sLastTimestamp - timestamp) < 15_000L
    return isAccuracyUpgrade
  }

  /**
   * Reports locations immediately without deferred batching.
   * Used in foreground mode to provide responsive location updates (matches iOS behavior).
   */
  private fun reportLocationsImmediately(locations: List<Location>) {
    if (locations.isEmpty()) return
    val context = context.applicationContext
    val data: MutableList<PersistableBundle> = ArrayList()
    var lastReported: Location? = null
    for (location in locations) {
      if (shouldEmitLocation(location)) {
        val bundle = LocationResponse(location).toBundle(PersistableBundle::class.java)
        data.add(bundle)
        lastReported = location
      }
    }
    if (data.isNotEmpty()) {
      mLastReportedLocation = lastReported
      taskManagerUtils.scheduleJob(context, mTask, data)
    }
  }

  private fun deferLocations(locations: List<Location>) {
    val size = mDeferredLocations.size
    var lastLocation = if (size > 0) mDeferredLocations[size - 1] else mLastReportedLocation
    for (location in locations) {
      if (lastLocation != null) {
        mDeferredDistance += abs(location.distanceTo(lastLocation)).toDouble()
      }
      lastLocation = location
    }
    mDeferredLocations.addAll(locations)
  }

  private fun maybeReportDeferredLocations() {
    if (!shouldReportDeferredLocations()) {
      return
    }
    val context = context.applicationContext
    val data: MutableList<PersistableBundle> = ArrayList()
    var lastAccepted: Location? = null
    for (location in mDeferredLocations) {
      if (shouldEmitLocation(location)) {
        val bundle = LocationResponse(location).toBundle(PersistableBundle::class.java)
        data.add(bundle)
        lastAccepted = location
      }
    }
    if (data.isNotEmpty()) {
      mLastReportedLocation = lastAccepted ?: mDeferredLocations[mDeferredLocations.size - 1]
      mDeferredDistance = 0.0
      mDeferredLocations.clear()

      taskManagerUtils.scheduleJob(context, mTask, data)
    }
  }

  private fun shouldReportDeferredLocations(): Boolean {
    val task = mTask ?: return false
    if (mDeferredLocations.isEmpty()) {
      return false
    }
    if (!mIsHostPaused) {
      // Don't defer location updates when the activity is in foreground state.
      return true
    }
    val oldestLocation = mLastReportedLocation ?: mDeferredLocations[0]
    val newestLocation = mDeferredLocations[mDeferredLocations.size - 1]
    val distance = (task.options["deferredUpdatesDistance"] as? Number)?.toDouble() ?: 0.0
    val interval = (task.options["deferredUpdatesInterval"] as? Number)?.toLong() ?: 0L
    return newestLocation.time - oldestLocation.time >= interval && mDeferredDistance >= distance
  }

  private fun preparePendingIntent(): PendingIntent {
    return taskManagerUtils.createTaskIntent(context, mTask)
  }

  private fun executeTaskWithLocationBundles(locationBundles: ArrayList<Bundle>, callback: TaskExecutionCallback) {
    if (locationBundles.isNotEmpty() && mTask != null) {
      val data = Bundle()
      data.putParcelableArrayList("locations", locationBundles)
      mTask?.execute(data, null, callback)
    } else {
      callback.onFinished(null)
    }
  }

  override fun onHostResume() {
    mIsHostPaused = false
    maybeReportDeferredLocations()
  }

  override fun onHostPause() {
    mIsHostPaused = true
  }

  override fun onHostDestroy() {
    mIsHostPaused = true
  } //endregion

  companion object {
    private const val TAG = "LocationTaskConsumer"
    private const val FOREGROUND_SERVICE_KEY = "foregroundService"
    private var sLastTimestamp: Long = 0
    fun shouldUseForegroundService(options: Map<String?, Any?>): Boolean {
      return options.containsKey(FOREGROUND_SERVICE_KEY)
    }
  }
}
