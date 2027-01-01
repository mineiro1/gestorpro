package br.com.gestorpro.app;

import android.Manifest;
import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.os.BatteryManager;
import android.os.Build;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Serviço nativo Android (Foreground Service + START_STICKY + stopWithTask="false" +
 * Watchdog resistente ao Doze Mode via AlarmManager.setAndAllowWhileIdle)
 * que mantém a captura de GPS e o envio HTTP contínuos 24/7 mesmo quando o aplicativo
 * está fechado, removido dos apps recentes, com a tela desligada ou após reiniciar o aparelho.
 */
public class PersistentLocationService extends Service {
    private static final String TAG = "RSPiscinasGeoService";

    public static final String PREFS_NAME = "rs_piscinas_persistent_location_v1";
    public static final String KEY_ACTIVE = "is_active";
    public static final String KEY_ENDPOINT = "endpoint_url";
    public static final String KEY_USER_ID = "user_id";
    public static final String KEY_ADMIN_ID = "admin_id";
    public static final String KEY_NAME = "user_name";
    public static final String KEY_EMAIL = "user_email";
    public static final String KEY_ROLE = "user_role";
    public static final String KEY_CLIENT_NAME = "current_client_name";
    public static final String KEY_NOTIF_TITLE = "notification_title";
    public static final String KEY_NOTIF_TEXT = "notification_text";
    public static final String KEY_PENDING_QUEUE = "pending_trail_json";
    public static final String KEY_LAST_SUCCESS_AT = "last_success_at";
    public static final String KEY_LAST_ERROR = "last_error";

    public static final String ACTION_START = "br.com.gestorpro.app.ACTION_START_TRACKING";
    public static final String ACTION_UPDATE_CONTEXT = "br.com.gestorpro.app.ACTION_UPDATE_CONTEXT";
    public static final String ACTION_WATCHDOG_PING = "br.com.gestorpro.app.ACTION_WATCHDOG_PING";
    public static final String ACTION_SYNC_NOW = "br.com.gestorpro.app.ACTION_SYNC_NOW";
    public static final String ACTION_STOP = "br.com.gestorpro.app.ACTION_STOP_TRACKING";

    private static final String CHANNEL_ID = "rs_piscinas_active_channel";
    private static final int NOTIFICATION_ID = 7401;
    private static final int RESTART_ALARM_REQUEST_CODE = 7402;
    private static final int WATCHDOG_ALARM_REQUEST_CODE = 7403;

    // Intervalos otimizados para rastreamento contínuo com app fechado:
    // - Em deslocamento: envia a cada >= 8s
    // - Parado / tela apagada: watchdog Doze-proof acorda a cada 60s e coleta fix novo
    private static final long MOVING_MIN_INTERVAL_MS = 8_000L;
    private static final long STATIONARY_HEARTBEAT_MS = 45_000L;
    private static final long WATCHDOG_INTERVAL_MS = 60_000L;
    private static final long FRESH_FIX_MAX_AGE_MS = 35_000L;
    private static final float SIGNIFICANT_DISPLACEMENT_METERS = 12.0f;
    private static final float MAX_ACCEPTABLE_ACCURACY_METERS = 100.0f;
    private static final int MAX_PENDING_POINTS = 120;

    private static volatile boolean sIsRunning = false;

    private LocationManager locationManager;
    private LocationListener locationListener;
    private ConnectivityManager connectivityManager;
    private ConnectivityManager.NetworkCallback networkCallback;
    private ExecutorService httpExecutor;
    private Handler mainHandler;

    private volatile Location lastAcceptedLocation = null;
    private volatile Location lastTransmittedLocation = null;
    private volatile long lastAcceptedElapsedMs = 0L;
    private volatile long lastTransmitElapsedMs = 0L;
    private volatile String lastSentStatus = null;

    public static boolean isServiceRunning() {
        return sIsRunning;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        locationManager = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
        connectivityManager = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
        httpExecutor = Executors.newSingleThreadExecutor();
        mainHandler = new Handler(Looper.getMainLooper());
        createNotificationChannel();
        registerNetworkCallback();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;

        if (ACTION_STOP.equals(action)) {
            cancelAlarms();
            stopTrackingAndSelf();
            return START_NOT_STICKY;
        }

        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        boolean isActive = prefs.getBoolean(KEY_ACTIVE, false);
        String userId = prefs.getString(KEY_USER_ID, "");

        if (!isActive || userId == null || userId.trim().isEmpty()) {
            cancelAlarms();
            stopTrackingAndSelf();
            return START_NOT_STICKY;
        }

        startForegroundCompat(buildNotification(prefs));
        sIsRunning = true;

        // Sempre re-agenda o watchdog resistente ao Doze Mode
        scheduleNextWatchdogAlarm();

        if (ACTION_UPDATE_CONTEXT.equals(action)) {
            if (lastAcceptedLocation != null) {
                scheduleTransmission(lastAcceptedLocation, true);
            } else {
                requestFreshSingleFixAndTransmit(true);
            }
            return START_STICKY;
        }

        if (ACTION_WATCHDOG_PING.equals(action) || ACTION_SYNC_NOW.equals(action)) {
            if (locationListener == null) {
                startLocationUpdates();
            }
            boolean forceSend = ACTION_SYNC_NOW.equals(action)
                    || (SystemClock.elapsedRealtime() - lastTransmitElapsedMs >= STATIONARY_HEARTBEAT_MS - 3_000L);
            long fixAgeMs = SystemClock.elapsedRealtime() - lastAcceptedElapsedMs;
            if (lastAcceptedLocation == null || fixAgeMs > FRESH_FIX_MAX_AGE_MS || ACTION_SYNC_NOW.equals(action)) {
                requestFreshSingleFixAndTransmit(forceSend);
            } else if (forceSend) {
                scheduleTransmission(lastAcceptedLocation, true);
            }
            return START_STICKY;
        }

        startLocationUpdates();
        seedLastKnownLocation();
        requestFreshSingleFixAndTransmit(true);

        return START_STICKY;
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        super.onTaskRemoved(rootIntent);
        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        if (prefs.getBoolean(KEY_ACTIVE, false)) {
            scheduleRestartAlarm();
            scheduleNextWatchdogAlarm();
        }
    }

    @Override
    public void onDestroy() {
        sIsRunning = false;
        stopLocationUpdates();
        unregisterNetworkCallback();
        if (httpExecutor != null) {
            httpExecutor.shutdownNow();
            httpExecutor = null;
        }

        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        if (prefs.getBoolean(KEY_ACTIVE, false)) {
            scheduleRestartAlarm();
            scheduleNextWatchdogAlarm();
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void stopTrackingAndSelf() {
        sIsRunning = false;
        stopLocationUpdates();
        unregisterNetworkCallback();
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE);
            } else {
                stopForeground(true);
            }
        } catch (Exception ignored) {
        }
        stopSelf();
    }

    private PendingIntent buildWatchdogPendingIntent() {
        Intent watchdogIntent = new Intent(getApplicationContext(), TrackingBootReceiver.class);
        watchdogIntent.setAction(getPackageName() + ".ACTION_WATCHDOG_PING");
        int pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            pendingFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        return PendingIntent.getBroadcast(
                getApplicationContext(),
                WATCHDOG_ALARM_REQUEST_CODE,
                watchdogIntent,
                pendingFlags
        );
    }

    private PendingIntent buildRestartPendingIntent() {
        Intent restartIntent = new Intent(getApplicationContext(), TrackingBootReceiver.class);
        restartIntent.setAction(getPackageName() + ".ACTION_RESTART_TRACKING");
        int pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            pendingFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        return PendingIntent.getBroadcast(
                getApplicationContext(),
                RESTART_ALARM_REQUEST_CODE,
                restartIntent,
                pendingFlags
        );
    }

    private void scheduleAllowWhileIdle(AlarmManager alarmManager, long triggerAtMs, PendingIntent pendingIntent) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            if (alarmManager.canScheduleExactAlarms()) {
                alarmManager.setExactAndAllowWhileIdle(
                        AlarmManager.ELAPSED_REALTIME_WAKEUP,
                        triggerAtMs,
                        pendingIntent
                );
            } else {
                alarmManager.setAndAllowWhileIdle(
                        AlarmManager.ELAPSED_REALTIME_WAKEUP,
                        triggerAtMs,
                        pendingIntent
                );
            }
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            alarmManager.setExactAndAllowWhileIdle(
                    AlarmManager.ELAPSED_REALTIME_WAKEUP,
                    triggerAtMs,
                    pendingIntent
            );
        } else {
            alarmManager.set(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAtMs, pendingIntent);
        }
    }

    private void scheduleNextWatchdogAlarm() {
        try {
            AlarmManager alarmManager = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
            if (alarmManager != null) {
                long triggerAt = SystemClock.elapsedRealtime() + WATCHDOG_INTERVAL_MS;
                scheduleAllowWhileIdle(alarmManager, triggerAt, buildWatchdogPendingIntent());
            }
        } catch (Exception e) {
            Log.w(TAG, "Falha ao agendar watchdog Doze-proof: " + e.getMessage());
        }
    }

    private void scheduleRestartAlarm() {
        try {
            AlarmManager alarmManager = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
            if (alarmManager != null) {
                long triggerAt = SystemClock.elapsedRealtime() + 2_500L;
                scheduleAllowWhileIdle(alarmManager, triggerAt, buildRestartPendingIntent());
            }
        } catch (Exception e) {
            Log.w(TAG, "Falha ao agendar reinício do serviço: " + e.getMessage());
        }
    }

    private void cancelAlarms() {
        try {
            AlarmManager alarmManager = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
            if (alarmManager != null) {
                alarmManager.cancel(buildWatchdogPendingIntent());
                alarmManager.cancel(buildRestartPendingIntent());
            }
        } catch (Exception ignored) {
        }
    }

    private void registerNetworkCallback() {
        if (connectivityManager == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return;
        try {
            networkCallback = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(Network network) {
                    SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
                    if (!prefs.getBoolean(KEY_ACTIVE, false)) return;
                    JSONArray pending = readPendingQueue(prefs);
                    if (pending.length() > 0 && lastAcceptedLocation != null) {
                        scheduleTransmission(lastAcceptedLocation, true);
                    }
                }
            };
            NetworkRequest req = new NetworkRequest.Builder()
                    .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                    .build();
            connectivityManager.registerNetworkCallback(req, networkCallback);
        } catch (Exception e) {
            Log.w(TAG, "Aviso ao registrar NetworkCallback: " + e.getMessage());
        }
    }

    private void unregisterNetworkCallback() {
        if (connectivityManager != null && networkCallback != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            try {
                connectivityManager.unregisterNetworkCallback(networkCallback);
            } catch (Exception ignored) {
            }
        }
        networkCallback = null;
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID,
                    "RS Piscinas",
                    NotificationManager.IMPORTANCE_LOW
            );
            channel.setDescription("Status ativo do aplicativo RS Piscinas");
            channel.setSound(null, null);
            channel.enableVibration(false);
            channel.setShowBadge(false);
            channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                nm.createNotificationChannel(channel);
            }
        }
    }

    private Notification buildNotification(SharedPreferences prefs) {
        String title = prefs.getString(KEY_NOTIF_TITLE, "RS Piscinas");
        String text = prefs.getString(KEY_NOTIF_TEXT, "Ativo em segundo plano");
        if (title == null || title.trim().isEmpty()) title = "RS Piscinas";
        if (text == null || text.trim().isEmpty()) text = "Ativo em segundo plano";

        Intent launchIntent = getPackageManager().getLaunchIntentForPackage(getPackageName());
        if (launchIntent != null) {
            launchIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        }
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            piFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent contentIntent = launchIntent != null
                ? PendingIntent.getActivity(this, 0, launchIntent, piFlags)
                : null;

        int smallIcon = getApplicationInfo().icon;
        if (smallIcon == 0) {
            smallIcon = android.R.drawable.ic_menu_mylocation;
        }

        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);

        builder.setContentTitle(title)
                .setContentText(text)
                .setSmallIcon(smallIcon)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setCategory(Notification.CATEGORY_SERVICE);

        if (contentIntent != null) {
            builder.setContentIntent(contentIntent);
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        }

        return builder.build();
    }

    private void startForegroundCompat(Notification notification) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                        NOTIFICATION_ID,
                        notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION
                );
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
        } catch (Exception e) {
            Log.w(TAG, "Fallback startForeground sem tipo explícito: " + e.getMessage());
            startForeground(NOTIFICATION_ID, notification);
        }
    }

    private boolean hasLocationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true;
        return checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
                || checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    private void startLocationUpdates() {
        if (locationManager == null || !hasLocationPermission()) {
            Log.w(TAG, "Permissão de localização ausente; aguardando autorização.");
            return;
        }

        stopLocationUpdates();

        locationListener = new LocationListener() {
            @Override
            public void onLocationChanged(Location location) {
                if (location == null) return;
                handleIncomingLocation(location);
            }

            @Override
            public void onStatusChanged(String provider, int status, Bundle extras) {
            }

            @Override
            public void onProviderEnabled(String provider) {
                // Se o colaborador religar o GPS, reconecta os listeners automaticamente
                if (mainHandler != null) {
                    mainHandler.post(() -> {
                        startLocationUpdates();
                        requestFreshSingleFixAndTransmit(true);
                    });
                }
            }

            @Override
            public void onProviderDisabled(String provider) {
            }
        };

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                    && locationManager.isProviderEnabled(LocationManager.FUSED_PROVIDER)) {
                locationManager.requestLocationUpdates(
                        LocationManager.FUSED_PROVIDER,
                        8_000L,
                        5.0f,
                        locationListener,
                        Looper.getMainLooper()
                );
            }
        } catch (Exception e) {
            Log.w(TAG, "FUSED_PROVIDER indisponível: " + e.getMessage());
        }

        try {
            if (locationManager.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
                locationManager.requestLocationUpdates(
                        LocationManager.GPS_PROVIDER,
                        8_000L,
                        5.0f,
                        locationListener,
                        Looper.getMainLooper()
                );
            }
        } catch (Exception e) {
            Log.w(TAG, "GPS_PROVIDER indisponível: " + e.getMessage());
        }

        try {
            if (locationManager.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) {
                locationManager.requestLocationUpdates(
                        LocationManager.NETWORK_PROVIDER,
                        15_000L,
                        15.0f,
                        locationListener,
                        Looper.getMainLooper()
                );
            }
        } catch (Exception e) {
            Log.w(TAG, "NETWORK_PROVIDER indisponível: " + e.getMessage());
        }

        // Listener passivo: aproveita fixes de outros apps (Waze/Maps) sem gasto extra de bateria
        try {
            if (locationManager.isProviderEnabled(LocationManager.PASSIVE_PROVIDER)) {
                locationManager.requestLocationUpdates(
                        LocationManager.PASSIVE_PROVIDER,
                        15_000L,
                        15.0f,
                        locationListener,
                        Looper.getMainLooper()
                );
            }
        } catch (Exception ignored) {
        }
    }

    private void stopLocationUpdates() {
        if (locationManager != null && locationListener != null) {
            try {
                locationManager.removeUpdates(locationListener);
            } catch (Exception ignored) {
            }
        }
        locationListener = null;
    }

    private Location getBestLastKnownLocation() {
        if (locationManager == null || !hasLocationPermission()) return null;
        Location best = null;
        String[] providers = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                ? new String[]{LocationManager.FUSED_PROVIDER, LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER}
                : new String[]{LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER};

        for (String p : providers) {
            try {
                Location candidate = locationManager.getLastKnownLocation(p);
                if (candidate != null) {
                    if (best == null || candidate.getTime() > best.getTime()) {
                        best = candidate;
                    }
                }
            } catch (Exception ignored) {
            }
        }
        return best;
    }

    private void seedLastKnownLocation() {
        Location best = getBestLastKnownLocation();
        if (best != null) {
            lastAcceptedLocation = best;
            lastAcceptedElapsedMs = SystemClock.elapsedRealtime();
            scheduleTransmission(best, true);
        }
    }

    /**
     * Solicita um fix ativo do GPS/Fused/Network durante o despertar do Watchdog (Doze-proof).
     * Se não obtiver resposta em 12s, envia o melhor último ponto conhecido para garantir continuidade.
     */
    @SuppressWarnings("deprecation")
    private void requestFreshSingleFixAndTransmit(final boolean forceSend) {
        if (locationManager == null || !hasLocationPermission()) return;

        final PowerManager.WakeLock fixLock;
        PowerManager.WakeLock tempLock = null;
        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                tempLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "RSPiscinas::WatchdogFix");
                tempLock.acquire(18_000L);
            }
        } catch (Exception ignored) {
        }
        fixLock = tempLock;

        String chosenProvider = null;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                    && locationManager.isProviderEnabled(LocationManager.FUSED_PROVIDER)) {
                chosenProvider = LocationManager.FUSED_PROVIDER;
            } else if (locationManager.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
                chosenProvider = LocationManager.GPS_PROVIDER;
            } else if (locationManager.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) {
                chosenProvider = LocationManager.NETWORK_PROVIDER;
            }
        } catch (Exception ignored) {
        }

        if (chosenProvider == null) {
            Location fallback = lastAcceptedLocation != null ? lastAcceptedLocation : getBestLastKnownLocation();
            if (fallback != null && forceSend) {
                scheduleTransmission(fallback, true);
            }
            releaseWakeLockQuietly(fixLock);
            return;
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            final CancellationSignal cancelSignal = new CancellationSignal();
            final Runnable timeoutFallback = () -> {
                try {
                    cancelSignal.cancel();
                } catch (Exception ignored) {
                }
                Location fallback = lastAcceptedLocation != null ? lastAcceptedLocation : getBestLastKnownLocation();
                if (fallback != null && forceSend) {
                    scheduleTransmission(fallback, true);
                }
                releaseWakeLockQuietly(fixLock);
            };
            if (mainHandler != null) {
                mainHandler.postDelayed(timeoutFallback, 12_000L);
            }
            try {
                locationManager.getCurrentLocation(
                        chosenProvider,
                        cancelSignal,
                        getMainExecutor(),
                        (Location fresh) -> {
                            if (mainHandler != null) {
                                mainHandler.removeCallbacks(timeoutFallback);
                            }
                            if (fresh != null) {
                                lastAcceptedLocation = fresh;
                                lastAcceptedElapsedMs = SystemClock.elapsedRealtime();
                                scheduleTransmission(fresh, forceSend);
                            } else {
                                Location fallback = lastAcceptedLocation != null
                                        ? lastAcceptedLocation
                                        : getBestLastKnownLocation();
                                if (fallback != null && forceSend) {
                                    scheduleTransmission(fallback, true);
                                }
                            }
                            releaseWakeLockQuietly(fixLock);
                        }
                );
            } catch (Exception e) {
                if (mainHandler != null) {
                    mainHandler.removeCallbacks(timeoutFallback);
                }
                Location fallback = lastAcceptedLocation != null ? lastAcceptedLocation : getBestLastKnownLocation();
                if (fallback != null && forceSend) {
                    scheduleTransmission(fallback, true);
                }
                releaseWakeLockQuietly(fixLock);
            }
        } else {
            try {
                locationManager.requestSingleUpdate(
                        chosenProvider,
                        new LocationListener() {
                            @Override
                            public void onLocationChanged(Location fresh) {
                                if (fresh != null) {
                                    lastAcceptedLocation = fresh;
                                    lastAcceptedElapsedMs = SystemClock.elapsedRealtime();
                                    scheduleTransmission(fresh, forceSend);
                                }
                                releaseWakeLockQuietly(fixLock);
                            }

                            @Override
                            public void onStatusChanged(String provider, int status, Bundle extras) {
                            }

                            @Override
                            public void onProviderEnabled(String provider) {
                            }

                            @Override
                            public void onProviderDisabled(String provider) {
                            }
                        },
                        Looper.getMainLooper()
                );
                if (mainHandler != null) {
                    mainHandler.postDelayed(() -> releaseWakeLockQuietly(fixLock), 12_000L);
                }
            } catch (Exception e) {
                Location fallback = lastAcceptedLocation != null ? lastAcceptedLocation : getBestLastKnownLocation();
                if (fallback != null && forceSend) {
                    scheduleTransmission(fallback, true);
                }
                releaseWakeLockQuietly(fixLock);
            }
        }
    }

    private void releaseWakeLockQuietly(PowerManager.WakeLock lock) {
        if (lock != null && lock.isHeld()) {
            try {
                lock.release();
            } catch (Exception ignored) {
            }
        }
    }

    private void handleIncomingLocation(Location location) {
        if (location.hasAccuracy() && location.getAccuracy() > MAX_ACCEPTABLE_ACCURACY_METERS && lastAcceptedLocation != null) {
            return;
        }
        lastAcceptedLocation = location;
        lastAcceptedElapsedMs = SystemClock.elapsedRealtime();
        scheduleTransmission(location, false);
    }

    private void scheduleTransmission(Location location, boolean force) {
        if (httpExecutor == null || httpExecutor.isShutdown()) {
            httpExecutor = Executors.newSingleThreadExecutor();
        }
        final Location snapshot = new Location(location);
        httpExecutor.execute(() -> transmitLocationSync(snapshot, force));
    }

    private void transmitLocationSync(Location location, boolean force) {
        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        if (!prefs.getBoolean(KEY_ACTIVE, false)) return;

        String endpoint = prefs.getString(KEY_ENDPOINT, "https://rspiscinas.app.br/api/fleet/telemetry");
        String userId = prefs.getString(KEY_USER_ID, "");
        String adminId = prefs.getString(KEY_ADMIN_ID, "");
        String name = prefs.getString(KEY_NAME, "Colaborador");
        String email = prefs.getString(KEY_EMAIL, "");
        String role = prefs.getString(KEY_ROLE, "employee");
        String activeClientName = prefs.getString(KEY_CLIENT_NAME, "");

        if (userId == null || userId.trim().isEmpty() || endpoint == null || endpoint.trim().isEmpty()) {
            return;
        }

        int speedKmH = location.hasSpeed() && location.getSpeed() > 0f
                ? Math.round(location.getSpeed() * 3.6f)
                : 0;
        float distanceMoved = lastTransmittedLocation != null
                ? lastTransmittedLocation.distanceTo(location)
                : 999f;
        boolean isMoving = distanceMoved >= SIGNIFICANT_DISPLACEMENT_METERS || speedKmH >= 4;

        String derivedStatus;
        if (activeClientName != null && !activeClientName.trim().isEmpty()) {
            derivedStatus = "em_atendimento";
        } else if (!isMoving && speedKmH < 4) {
            derivedStatus = "estacionado";
        } else {
            derivedStatus = "deslocamento";
        }

        long nowElapsed = SystemClock.elapsedRealtime();
        long elapsedSinceLast = nowElapsed - lastTransmitElapsedMs;
        boolean statusChanged = lastSentStatus == null || !lastSentStatus.equals(derivedStatus);

        if (!force && !statusChanged) {
            if (isMoving && elapsedSinceLast < MOVING_MIN_INTERVAL_MS) return;
            if (!isMoving && elapsedSinceLast < STATIONARY_HEARTBEAT_MS) return;
        }

        PowerManager.WakeLock wakeLock = null;
        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "RSPiscinas::TelemetrySend");
                wakeLock.acquire(25_000L);
            }

            String nowIso = formatIsoNow();
            int[] battery = readBatteryState();
            boolean simulated = isMockLocation(location);

            JSONArray pendingQueue = readPendingQueue(prefs);

            JSONObject payload = new JSONObject();
            payload.put("userId", userId);
            payload.put("adminId", (adminId != null && !adminId.isEmpty()) ? adminId : userId);
            payload.put("name", name != null ? name : "Colaborador");
            payload.put("email", email != null ? email : "");
            payload.put("role", role != null ? role : "employee");
            payload.put("lat", location.getLatitude());
            payload.put("lng", location.getLongitude());
            payload.put("speedKmH", speedKmH);
            if (location.hasBearing()) {
                payload.put("heading", Math.round(location.getBearing()));
            } else {
                payload.put("heading", JSONObject.NULL);
            }
            payload.put("accuracy", location.hasAccuracy() ? Math.round(location.getAccuracy()) : 0);
            payload.put("status", derivedStatus);
            if (activeClientName != null && !activeClientName.trim().isEmpty()) {
                payload.put("currentClientName", activeClientName.trim());
            } else {
                payload.put("currentClientName", JSONObject.NULL);
            }
            payload.put("trackingMode", "native_android_headless");
            payload.put("motionState", isMoving ? "moving" : "stationary");
            payload.put("simulated", simulated);
            if (battery[0] >= 0) {
                payload.put("batteryLevel", battery[0]);
            }
            if (battery[1] >= 0) {
                payload.put("isCharging", battery[1] == 1);
            }
            if (pendingQueue.length() > 0) {
                payload.put("trailBatch", pendingQueue);
            }

            boolean sentOk = postJsonWithRetry(endpoint, payload.toString());
            if (sentOk) {
                lastTransmitElapsedMs = nowElapsed;
                lastTransmittedLocation = location;
                lastSentStatus = derivedStatus;
                SharedPreferences.Editor ed = prefs.edit()
                        .putString(KEY_LAST_SUCCESS_AT, nowIso)
                        .remove(KEY_LAST_ERROR);
                if (pendingQueue.length() > 0) {
                    ed.remove(KEY_PENDING_QUEUE);
                }
                ed.apply();
            } else {
                prefs.edit().putString(KEY_LAST_ERROR, "Falha HTTP ao enviar posição").apply();
                enqueueOfflinePoint(prefs, pendingQueue, location, speedKmH, nowIso);
            }
        } catch (Exception e) {
            Log.w(TAG, "Erro ao transmitir telemetria nativa: " + e.getMessage());
            prefs.edit().putString(KEY_LAST_ERROR, String.valueOf(e.getMessage())).apply();
        } finally {
            releaseWakeLockQuietly(wakeLock);
        }
    }

    private boolean postJsonWithRetry(String endpointUrl, String jsonBody) {
        if (postJson(endpointUrl, jsonBody)) {
            return true;
        }
        // Uma retentativa rápida após 2s (cobre cold-start do servidor ou troca de torre 4G)
        try {
            Thread.sleep(2_000L);
        } catch (InterruptedException ignored) {
            return false;
        }
        return postJson(endpointUrl, jsonBody);
    }

    public static boolean postJson(String endpointUrl, String jsonBody) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(endpointUrl);
            conn = (HttpURLConnection) url.openConnection();
            conn.setInstanceFollowRedirects(true);
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(20_000);
            conn.setReadTimeout(20_000);
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json; charset=UTF-8");
            conn.setRequestProperty("Accept", "application/json");

            byte[] bytes = jsonBody.getBytes(StandardCharsets.UTF_8);
            conn.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(bytes);
                os.flush();
            }

            int code = conn.getResponseCode();
            return code >= 200 && code < 300;
        } catch (Exception e) {
            Log.w(TAG, "HTTP POST falhou: " + e.getMessage());
            return false;
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
        }
    }

    private JSONArray readPendingQueue(SharedPreferences prefs) {
        try {
            String raw = prefs.getString(KEY_PENDING_QUEUE, null);
            if (raw != null && !raw.isEmpty()) {
                return new JSONArray(raw);
            }
        } catch (Exception ignored) {
        }
        return new JSONArray();
    }

    private void enqueueOfflinePoint(
            SharedPreferences prefs,
            JSONArray existing,
            Location location,
            int speedKmH,
            String nowIso
    ) {
        try {
            JSONObject point = new JSONObject();
            point.put("lat", location.getLatitude());
            point.put("lng", location.getLongitude());
            point.put("speedKmH", speedKmH);
            point.put("accuracy", location.hasAccuracy() ? Math.round(location.getAccuracy()) : 0);
            point.put("at", nowIso);
            existing.put(point);

            JSONArray trimmed = new JSONArray();
            int start = Math.max(0, existing.length() - MAX_PENDING_POINTS);
            for (int i = start; i < existing.length(); i++) {
                trimmed.put(existing.get(i));
            }
            prefs.edit().putString(KEY_PENDING_QUEUE, trimmed.toString()).apply();
        } catch (Exception ignored) {
        }
    }

    private int[] readBatteryState() {
        try {
            IntentFilter filter = new IntentFilter(Intent.ACTION_BATTERY_CHANGED);
            Intent status = registerReceiver(null, filter);
            if (status != null) {
                int level = status.getIntExtra(BatteryManager.EXTRA_LEVEL, -1);
                int scale = status.getIntExtra(BatteryManager.EXTRA_SCALE, -1);
                int pct = (level >= 0 && scale > 0) ? Math.round((level * 100f) / scale) : -1;
                int plugged = status.getIntExtra(BatteryManager.EXTRA_PLUGGED, -1);
                int charging = plugged > 0 ? 1 : 0;
                return new int[]{pct, charging};
            }
        } catch (Exception ignored) {
        }
        return new int[]{-1, -1};
    }

    @SuppressWarnings("deprecation")
    private boolean isMockLocation(Location location) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            return location.isMock();
        }
        return location.isFromMockProvider();
    }

    public static String formatIsoNow() {
        SimpleDateFormat sdf = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
        sdf.setTimeZone(TimeZone.getTimeZone("UTC"));
        return sdf.format(new Date());
    }
}
