// BioBridge native location engine: biobridge-native-v2
package expo.modules.location

import android.content.Context
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.core.location.LocationManagerCompat
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailability
import com.google.android.gms.common.api.ApiException
import com.google.android.gms.location.CurrentLocationRequest
import com.google.android.gms.location.FusedLocationProviderClient
import com.google.android.gms.location.Granularity
import com.google.android.gms.location.LocationRequest
import com.google.android.gms.location.Priority
import com.google.android.gms.tasks.CancellationTokenSource
import expo.modules.interfaces.permissions.Permissions
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.location.records.LocationLastKnownOptions
import expo.modules.location.records.LocationOptions
import expo.modules.location.records.LocationResponse
import expo.modules.location.records.PermissionRequestResponse
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlin.coroutines.suspendCoroutine

/**
 * Markers stamped into the compiled APK. The JavaScript layer reads these via
 * `biobridgeGetNativeInfo()` so an old APK can never silently claim to have the
 * Huawei / non-GMS native fallback.
 */
const val BIOBRIDGE_NATIVE_LOCATION_ENGINE = "biobridge-native-v2"
const val BIOBRIDGE_NATIVE_FALLBACK_ENABLED = true

class LocationHelpers {
  companion object {
    @Volatile
    var sGooglePlayServicesBroken: Boolean = false

    @Volatile
    private var sGmsBrokenCheckedAt: Long = 0L

    /**
     * Checks whether Google Play Services is available and working on the device.
     * Transient failures are re-checked after 60s so temporary GMS restarts on
     * GMS devices (such as Samsung Galaxy A14) never lock out FusedLocation forever.
     */
    fun isGooglePlayServicesAvailable(context: Context?): Boolean {
      if (context == null) return false
      if (sGooglePlayServicesBroken) {
        val elapsed = System.currentTimeMillis() - sGmsBrokenCheckedAt
        if (elapsed in 0L..60_000L) return false
        sGooglePlayServicesBroken = false
      }
      return try {
        val availability = GoogleApiAvailability.getInstance()
        val resultCode = availability.isGooglePlayServicesAvailable(context)
        resultCode == ConnectionResult.SUCCESS
      } catch (_: Throwable) {
        false
      }
    }

    /**
     * Records GMS as unavailable only when Play Services reports a permanent
     * service-missing / invalid / disabled failure rather than a transient error.
     */
    fun maybeMarkGmsUnavailable(context: Context?, error: Throwable?) {
      val code = (error as? ApiException)?.statusCode
      val permanentCode = code == ConnectionResult.SERVICE_MISSING ||
        code == ConnectionResult.SERVICE_INVALID ||
        code == ConnectionResult.SERVICE_DISABLED
      if (permanentCode) {
        sGmsBrokenCheckedAt = System.currentTimeMillis()
        sGooglePlayServicesBroken = true
        return
      }
      if (code == 17 && context != null) {
        try {
          val ok = GoogleApiAvailability.getInstance().isGooglePlayServicesAvailable(context) == ConnectionResult.SUCCESS
          if (!ok) {
            sGmsBrokenCheckedAt = System.currentTimeMillis()
            sGooglePlayServicesBroken = true
          }
        } catch (_: Throwable) {}
      }
    }

    /**
     * Determines whether one Location reading is better than the current Location fix.
     * Prevents low-accuracy cell tower fixes (>100m) from overriding precise GPS fixes (<=35m),
     * while accepting sharp GPS accuracy upgrades even with slight provider clock skew.
     */
    fun isBetterLocation(location: Location, currentBestLocation: Location?): Boolean {
      if (currentBestLocation == null) return true

      val timeDelta = location.time - currentBestLocation.time
      val newAcc = if (location.hasAccuracy() && location.accuracy > 0f) location.accuracy else 999f
      val curAcc = if (currentBestLocation.hasAccuracy() && currentBestLocation.accuracy > 0f) currentBestLocation.accuracy else 999f

      // Never allow a coarse cellular fix (>100m) to replace a recent precise GPS lock (<=35m)
      // unless 45 seconds have elapsed with no sharp fix at all.
      if (curAcc <= 35f && newAcc > 100f && timeDelta < 45_000L) {
        return false
      }

      // Accept a major precision upgrade even if provider clocks skew by a few seconds.
      if (newAcc <= 35f && curAcc > newAcc * 1.8f && timeDelta > -10_000L) {
        return true
      }

      val isSignificantlyNewer = timeDelta > 20_000L
      val isSignificantlyOlder = timeDelta < -15_000L
      val isNewer = timeDelta >= 0L

      if (isSignificantlyNewer) return true
      if (isSignificantlyOlder) return false

      val accuracyDelta = (newAcc - curAcc).toInt()
      val isMoreAccurate = accuracyDelta <= 0
      val isNotMuchWorse = accuracyDelta <= 35

      return when {
        isMoreAccurate -> true
        isNewer && isNotMuchWorse -> true
        else -> false
      }
    }

    /**
     * Obtains the most recent location known to the device's native LocationManager (GPS, Network, Passive, Fused).
     */
    fun getLastKnownLocationFromLocationManager(context: Context?): Location? {
      if (context == null) return null
      val locationManager = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager ?: return null
      var best: Location? = null
      val all = try { locationManager.allProviders } catch (_: Throwable) { emptyList<String>() }
      val providers = (all + listOf(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER, LocationManager.PASSIVE_PROVIDER, "fused")).distinct()
      for (provider in providers) {
        try {
          val loc = locationManager.getLastKnownLocation(provider)
          if (loc != null && isBetterLocation(loc, best)) {
            best = loc
          }
        } catch (_: Throwable) {}
      }
      return best
    }

    private fun resolveActiveProviders(locationManager: LocationManager): List<String> {
      val all = try { locationManager.allProviders } catch (_: Throwable) { emptyList<String>() }
      val ordered = (listOf(LocationManager.GPS_PROVIDER, "fused", LocationManager.NETWORK_PROVIDER) + all)
        .filter { it != LocationManager.PASSIVE_PROVIDER }
        .distinct()
      val active = ordered.filter { p ->
        try {
          locationManager.isProviderEnabled(p)
        } catch (_: Throwable) {
          false
        }
      }
      return active.ifEmpty { listOf(LocationManager.PASSIVE_PROVIDER) }
    }

    private fun isAcceptableImmediateFix(location: Location, targetAccuracyM: Float): Boolean {
      val ageMs = System.currentTimeMillis() - location.time
      if (ageMs < -5_000L || ageMs > 30_000L) return false
      return location.hasAccuracy() && location.accuracy > 0f && location.accuracy <= targetAccuracyM
    }

    /**
     * Unified single-fix resolver shared by GMS+Native race and non-GMS fallback.
     * Prevents coarse PASSIVE / cell-tower fixes from cancelling an active High Accuracy
     * GPS/Fused fix, while keeping fallback fast on indoor handsets (e.g. Samsung A14).
     */
    private fun acquireSingleLocation(
      context: Context?,
      locationProvider: FusedLocationProviderClient?,
      locationRequest: CurrentLocationRequest?,
      promise: Promise
    ) {
      if (context == null) {
        promise.reject(CurrentLocationIsUnavailableException())
        return
      }
      val locationManager = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager
      if (locationManager == null) {
        promise.reject(CurrentLocationIsUnavailableException())
        return
      }

      val priority = locationRequest?.priority ?: Priority.PRIORITY_HIGH_ACCURACY
      val targetAccuracyM = when (priority) {
        Priority.PRIORITY_HIGH_ACCURACY -> 35f
        Priority.PRIORITY_BALANCED_POWER_ACCURACY -> 120f
        else -> 500f
      }
      val graceWindowMs = when (priority) {
        Priority.PRIORITY_HIGH_ACCURACY -> 4_000L
        Priority.PRIORITY_BALANCED_POWER_ACCURACY -> 2_000L
        else -> 1_000L
      }
      val totalTimeoutMs = when (priority) {
        Priority.PRIORITY_HIGH_ACCURACY -> 12_000L
        Priority.PRIORITY_BALANCED_POWER_ACCURACY -> 10_000L
        else -> 8_000L
      }

      val bestLastKnown = getLastKnownLocationFromLocationManager(context)
      if (bestLastKnown != null &&
        bestLastKnown.hasAccuracy() &&
        bestLastKnown.accuracy <= minOf(30f, targetAccuracyM) &&
        (System.currentTimeMillis() - bestLastKnown.time) in 0L..5_000L
      ) {
        promise.resolve(LocationResponse(bestLastKnown))
        return
      }

      val isLocEnabled = isAnyProviderAvailable(context)
      val providersToTry = resolveActiveProviders(locationManager)
      val mainHandler = Handler(Looper.getMainLooper())
      val hasResolved = AtomicBoolean(false)
      val cancellationSource = CancellationTokenSource()
      val stateLock = Any()
      var bestFix: Location? = null
      var graceScheduled = false

      lateinit var nativeListener: LocationListener
      val graceRunnableRef = arrayOfNulls<Runnable>(1)
      val timeoutRunnableRef = arrayOfNulls<Runnable>(1)

      fun finishWithLocation(location: Location) {
        if (hasResolved.compareAndSet(false, true)) {
          graceRunnableRef[0]?.let { mainHandler.removeCallbacks(it) }
          timeoutRunnableRef[0]?.let { mainHandler.removeCallbacks(it) }
          try {
            locationManager.removeUpdates(nativeListener)
          } catch (_: Throwable) {}
          try {
            cancellationSource.cancel()
          } catch (_: Throwable) {}
          promise.resolve(LocationResponse(location))
        }
      }

      val graceRunnable = Runnable {
        val candidate = synchronized(stateLock) { bestFix }
        if (candidate != null) {
          finishWithLocation(candidate)
        }
      }
      graceRunnableRef[0] = graceRunnable

      fun considerLocation(location: Location) {
        if (hasResolved.get()) return
        if (isAcceptableImmediateFix(location, targetAccuracyM)) {
          finishWithLocation(location)
          return
        }
        val shouldScheduleGrace = synchronized(stateLock) {
          if (isBetterLocation(location, bestFix)) {
            bestFix = location
          }
          val cur = bestFix
          val goodEnoughForGrace = cur != null &&
            (System.currentTimeMillis() - cur.time) < 60_000L &&
            (!cur.hasAccuracy() || cur.accuracy <= 150f || priority != Priority.PRIORITY_HIGH_ACCURACY)
          if (!graceScheduled && goodEnoughForGrace) {
            graceScheduled = true
            true
          } else {
            false
          }
        }
        if (shouldScheduleGrace) {
          mainHandler.postDelayed(graceRunnable, graceWindowMs)
        }
      }

      nativeListener = object : LocationListener {
        override fun onLocationChanged(location: Location) {
          considerLocation(location)
        }

        override fun onProviderDisabled(p: String) {}
        override fun onProviderEnabled(p: String) {}
        @Deprecated("Deprecated in Java")
        override fun onStatusChanged(p: String?, status: Int, extras: Bundle?) {}
      }

      val timeoutRunnable = Runnable {
        if (hasResolved.compareAndSet(false, true)) {
          graceRunnableRef[0]?.let { mainHandler.removeCallbacks(it) }
          try {
            locationManager.removeUpdates(nativeListener)
          } catch (_: Throwable) {}
          try {
            cancellationSource.cancel()
          } catch (_: Throwable) {}

          val receivedBest = synchronized(stateLock) { bestFix }
          val fallback = when {
            receivedBest != null -> receivedBest
            bestLastKnown != null && (System.currentTimeMillis() - bestLastKnown.time) < 300_000L -> {
              if (priority != Priority.PRIORITY_HIGH_ACCURACY || !bestLastKnown.hasAccuracy() || bestLastKnown.accuracy <= 150f) {
                bestLastKnown
              } else {
                null
              }
            }
            else -> null
          }

          if (fallback != null) {
            promise.resolve(LocationResponse(fallback))
          } else if (!isLocEnabled) {
            promise.reject(LocationSettingsUnsatisfiedException())
          } else {
            promise.reject(CurrentLocationIsUnavailableException())
          }
        }
      }
      timeoutRunnableRef[0] = timeoutRunnable
      mainHandler.postDelayed(timeoutRunnable, totalTimeoutMs)

      var registered = false
      for (p in providersToTry) {
        try {
          if (locationManager.isProviderEnabled(p) || p == LocationManager.PASSIVE_PROVIDER) {
            locationManager.requestLocationUpdates(p, 0L, 0f, nativeListener, Looper.getMainLooper())
            registered = true
          }
        } catch (_: Throwable) {}
      }

      var gmsDispatched = false
      if (locationProvider != null && locationRequest != null && isGooglePlayServicesAvailable(context)) {
        try {
          gmsDispatched = true
          locationProvider.getCurrentLocation(locationRequest, cancellationSource.token)
            .addOnSuccessListener { location: Location? ->
              if (location != null) {
                considerLocation(location)
              }
            }
            .addOnFailureListener { err ->
              maybeMarkGmsUnavailable(context, err)
            }
        } catch (err: Throwable) {
          gmsDispatched = false
          maybeMarkGmsUnavailable(context, err)
        }
      }

      if (!registered && !gmsDispatched) {
        graceRunnableRef[0]?.let { mainHandler.removeCallbacks(it) }
        timeoutRunnableRef[0]?.let { mainHandler.removeCallbacks(it) }
        if (bestLastKnown != null && (System.currentTimeMillis() - bestLastKnown.time) < 300_000L) {
          promise.resolve(LocationResponse(bestLastKnown))
        } else if (!isLocEnabled) {
          promise.reject(LocationSettingsUnsatisfiedException())
        } else {
          promise.reject(CurrentLocationIsUnavailableException())
        }
      }
    }

    /**
     * Obtains a single location fix using Android's native LocationManager.
     * Works on all devices without Google Play Services (Huawei, Honor, etc.).
     */
    fun requestSingleLocationFromLocationManager(context: Context?, promise: Promise) {
      acquireSingleLocation(context, null, null, promise)
    }

    /**
     * Checks whether given location didn't exceed given `maxAge` and fits in the required accuracy.
     */
    internal fun isLocationValid(location: Location?, options: LocationLastKnownOptions): Boolean {
      if (location == null) {
        return false
      }
      val maxAge = options.maxAge ?: Double.MAX_VALUE
      val requiredAccuracy = options.requiredAccuracy ?: Double.MAX_VALUE
      val timeDiff = (System.currentTimeMillis() - location.time).toDouble()
      return timeDiff <= maxAge && location.accuracy <= requiredAccuracy
    }

    fun hasNetworkProviderEnabled(context: Context?): Boolean {
      if (context == null) {
        return false
      }
      val locationManager = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager
      return try {
        locationManager != null && locationManager.isProviderEnabled(LocationManager.NETWORK_PROVIDER)
      } catch (_: Throwable) {
        false
      }
    }

    internal fun prepareLocationRequest(options: LocationOptions): LocationRequest {
      val locationParams = mapOptionsToLocationParams(options)

      return LocationRequest.Builder(locationParams.interval)
        .setMinUpdateIntervalMillis(locationParams.interval)
        .setMaxUpdateDelayMillis(locationParams.interval)
        .setMinUpdateDistanceMeters(locationParams.distance)
        .setPriority(mapAccuracyToPriority(options.accuracy))
        .build()
    }

    internal fun prepareCurrentLocationRequest(options: LocationOptions): CurrentLocationRequest {
      val locationParams = mapOptionsToLocationParams(options)
      val maxAge = if (options.accuracy == LocationModule.ACCURACY_BEST_FOR_NAVIGATION) {
        locationParams.interval
      } else {
        maxOf(locationParams.interval, 10_000L)
      }

      return CurrentLocationRequest.Builder().apply {
        setGranularity(Granularity.GRANULARITY_PERMISSION_LEVEL)
        setPriority(mapAccuracyToPriority(options.accuracy))
        setMaxUpdateAgeMillis(maxAge)
      }.build()
    }

    /**
     * Races Google Play Services FusedLocationProviderClient AND Android's native LocationManager
     * simultaneously with accuracy-aware selection so coarse cell fixes do not cancel fine GPS.
     */
    fun requestSingleLocation(context: Context?, locationProvider: FusedLocationProviderClient, locationRequest: CurrentLocationRequest, promise: Promise) {
      if (context == null || !isGooglePlayServicesAvailable(context)) {
        acquireSingleLocation(context, null, locationRequest, promise)
        return
      }
      acquireSingleLocation(context, locationProvider, locationRequest, promise)
    }

    fun requestSingleLocation(locationProvider: FusedLocationProviderClient, locationRequest: CurrentLocationRequest, promise: Promise) {
      try {
        locationProvider.getCurrentLocation(locationRequest, null)
          .addOnSuccessListener { location: Location? ->
            if (location == null) {
              promise.reject(CurrentLocationIsUnavailableException())
              return@addOnSuccessListener
            }

            promise.resolve(LocationResponse(location))
          }
          .addOnFailureListener {
            promise.reject(LocationRequestRejectedException(it))
          }
          .addOnCanceledListener {
            promise.reject(LocationRequestCancelledException())
          }
      } catch (e: SecurityException) {
        promise.reject(LocationRequestRejectedException(e))
      }
    }

    fun requestContinuousUpdates(locationModule: LocationModule, locationRequest: LocationRequest, watchId: Int, promise: Promise) {
      val settled = AtomicBoolean(false)
      locationModule.requestLocationUpdates(
        locationRequest,
        watchId,
        object : LocationRequestCallbacks {
          override fun onLocationChanged(location: Location) {
            locationModule.sendLocationResponse(watchId, LocationResponse(location))
          }

          override fun onRequestSuccess() {
            if (settled.compareAndSet(false, true)) {
              promise.resolve(null)
            }
          }

          override fun onRequestFailed(cause: CodedException) {
            if (settled.compareAndSet(false, true)) {
              promise.reject(cause)
            }
          }
        }
      )
    }

    private fun mapOptionsToLocationParams(options: LocationOptions): LocationParams {
      val accuracy = options.accuracy
      val locationParams = buildLocationParamsForAccuracy(accuracy)

      options.timeInterval?.let {
        locationParams.interval = it
      }
      options.distanceInterval?.let {
        locationParams.distance = it.toFloat()
      }

      return locationParams
    }

    private fun mapAccuracyToPriority(accuracy: Int): Int {
      return when (accuracy) {
        LocationModule.ACCURACY_BEST_FOR_NAVIGATION, LocationModule.ACCURACY_HIGHEST, LocationModule.ACCURACY_HIGH -> Priority.PRIORITY_HIGH_ACCURACY
        LocationModule.ACCURACY_BALANCED, LocationModule.ACCURACY_LOW -> Priority.PRIORITY_BALANCED_POWER_ACCURACY
        LocationModule.ACCURACY_LOWEST -> Priority.PRIORITY_LOW_POWER
        else -> Priority.PRIORITY_BALANCED_POWER_ACCURACY
      }
    }

    private fun buildLocationParamsForAccuracy(accuracy: Int): LocationParams {
      return when (accuracy) {
        LocationModule.ACCURACY_LOWEST -> LocationParams(accuracy = LocationAccuracy.LOWEST, distance = 3000f, interval = 10000)
        LocationModule.ACCURACY_LOW -> LocationParams(accuracy = LocationAccuracy.LOW, distance = 1000f, interval = 5000)
        LocationModule.ACCURACY_BALANCED -> LocationParams(accuracy = LocationAccuracy.MEDIUM, distance = 100f, interval = 3000)
        LocationModule.ACCURACY_HIGH -> LocationParams(accuracy = LocationAccuracy.HIGH, distance = 50f, interval = 2000)
        LocationModule.ACCURACY_HIGHEST -> LocationParams(accuracy = LocationAccuracy.HIGH, distance = 25f, interval = 1000)
        LocationModule.ACCURACY_BEST_FOR_NAVIGATION -> LocationParams(accuracy = LocationAccuracy.HIGH, distance = 0f, interval = 500)
        else -> LocationParams(accuracy = LocationAccuracy.MEDIUM, distance = 100f, interval = 3000)
      }
    }

    fun isAnyProviderAvailable(context: Context?): Boolean {
      if (context == null) return false
      val locationManager = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager
        ?: return false

      // 1. Android official master location switch (API 28+ and compat)
      try {
        if (LocationManagerCompat.isLocationEnabled(locationManager)) {
          return true
        }
      } catch (_: Throwable) {}

      // 2. Settings.Secure.LOCATION_MODE check for all Android versions and OEM skins (MIUI, EMUI, ColorOS, HiOS)
      try {
        val mode = Settings.Secure.getInt(
          context.contentResolver,
          Settings.Secure.LOCATION_MODE,
          Settings.Secure.LOCATION_MODE_OFF
        )
        if (mode != Settings.Secure.LOCATION_MODE_OFF) {
          return true
        }
      } catch (_: Throwable) {}

      // 3. Check individual providers (GPS, Network, Passive, Fused, etc.)
      try {
        if (locationManager.isProviderEnabled(LocationManager.GPS_PROVIDER) ||
            locationManager.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) {
          return true
        }
      } catch (_: Throwable) {}

      try {
        for (provider in locationManager.allProviders) {
          if (locationManager.isProviderEnabled(provider)) {
            return true
          }
        }
      } catch (_: Throwable) {}

      return false
    }

    // Decorator for Permissions.getPermissionsWithPermissionsManager, for use in Kotlin coroutines
    internal suspend fun getPermissionsWithPermissionsManager(contextPermissions: Permissions, vararg permissionStrings: String): PermissionRequestResponse {
      return suspendCoroutine { continuation ->
        Permissions.getPermissionsWithPermissionsManager(
          contextPermissions,
          object : Promise {
            override fun resolve(value: Any?) {
              val result = value as? Bundle
                ?: throw ConversionException(Any::class.java, Bundle::class.java, "value returned by the permission promise is not a Bundle")
              continuation.resume(PermissionRequestResponse(result))
            }

            override fun reject(code: String?, message: String?, cause: Throwable?) {
              continuation.resumeWithException(CodedException(code, message, cause))
            }
          },
          *permissionStrings
        )
      }
    }

    // Decorator for Permissions.getPermissionsWithPermissionsManager, for use in Kotlin coroutines
    internal suspend fun askForPermissionsWithPermissionsManager(contextPermissions: Permissions, vararg permissionStrings: String): Bundle {
      return suspendCoroutine {
        Permissions.askForPermissionsWithPermissionsManager(
          contextPermissions,
          object : Promise {
            override fun resolve(value: Any?) {
              it.resume(
                value as? Bundle
                  ?: throw ConversionException(Any::class.java, Bundle::class.java, "value returned by the permission promise is not a Bundle")
              )
            }

            override fun reject(code: String?, message: String?, cause: Throwable?) {
              it.resumeWithException(CodedException(code, message, cause))
            }
          },
          *permissionStrings
        )
      }
    }
  }
}

/**
 * A singleton that keeps information about whether the app is in the foreground or not.
 * Defaults to true because apps start in the foreground before OnActivityEntersForeground fires.
 */
object AppForegroundedSingleton {
  @Volatile
  var isForegrounded = true
}
