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
import android.os.BatteryManager;
import android.os.Build;
import android.os.Bundle;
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
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;

/**
 * Serviço nativo Android (Foreground Service + START_STICKY + stopWithTask="false")
 * que mantém a captura de GPS e o envio HTTP contínuos mesmo quando o aplicativo
 * está em segundo plano, com a tela desligada ou removido da lista de apps recentes.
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

    public static final String ACTION_START = "br.com.gestorpro.app.ACTION_START_TRACKING";
    public static final String ACTION_UPDATE_CONTEXT = "br.com.gestorpro.app.ACTION_UPDATE_CONTEXT";
    public static final String ACTION_STOP = "br.com.gestorpro.app.ACTION_STOP_TRACKING";

    private static final String CHANNEL_ID = "rs_piscinas_active_channel";
    private static final int NOTIFICATION_ID = 7401;

    private static final long MOVING_MIN_INTERVAL_MS = 8_000L;
    private static final long STATIONARY_HEARTBEAT_MS = 45_000L;
    private static final float SIGNIFICANT_DISPLACEMENT_METERS = 15.0f;
    private static final float MAX_ACCEPTABLE_ACCURACY_METERS = 85.0f;
    private static final int MAX_PENDING_POINTS = 60;

    private static volatile boolean sIsRunning = false;

    private LocationManager locationManager;
    private LocationListener locationListener;
    private ExecutorService httpExecutor;
    private ScheduledExecutorService heartbeatScheduler;
    private ScheduledFuture<?> heartbeatFuture;

    private volatile Location lastAcceptedLocation = null;
    private volatile Location lastTransmittedLocation = null;
    private volatile long lastTransmitElapsedMs = 0L;
    private volatile String lastSentStatus = null;

    public static boolean isServiceRunning() {
        return sIsRunning;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        locationManager = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
        httpExecutor = Executors.newSingleThreadExecutor();
        heartbeatScheduler = Executors.newSingleThreadScheduledExecutor();
        createNotificationChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;

        if (ACTION_STOP.equals(action)) {
            stopTrackingAndSelf();
            return START_NOT_STICKY;
        }

        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        boolean isActive = prefs.getBoolean(KEY_ACTIVE, false);
        String userId = prefs.getString(KEY_USER_ID, "");

        if (!isActive || userId == null || userId.trim().isEmpty()) {
            stopTrackingAndSelf();
            return START_NOT_STICKY;
        }

        startForegroundCompat(buildNotification(prefs));
        sIsRunning = true;

        if (ACTION_UPDATE_CONTEXT.equals(action)) {
            if (lastAcceptedLocation != null) {
                scheduleTransmission(lastAcceptedLocation, true);
            }
            return START_STICKY;
        }

        startLocationUpdates();
        startHeartbeatLoop();
        seedLastKnownLocation();

        return START_STICKY;
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        super.onTaskRemoved(rootIntent);
        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        if (prefs.getBoolean(KEY_ACTIVE, false)) {
            scheduleRestartAlarm();
        }
    }

    @Override
    public void onDestroy() {
        sIsRunning = false;
        stopLocationUpdates();
        if (heartbeatScheduler != null) {
            heartbeatScheduler.shutdownNow();
            heartbeatScheduler = null;
        }
        if (httpExecutor != null) {
            httpExecutor.shutdownNow();
            httpExecutor = null;
        }

        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        if (prefs.getBoolean(KEY_ACTIVE, false)) {
            scheduleRestartAlarm();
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

    private void scheduleRestartAlarm() {
        try {
            Intent restartIntent = new Intent(getApplicationContext(), TrackingBootReceiver.class);
            restartIntent.setAction(getPackageName() + ".ACTION_RESTART_TRACKING");
            int pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                pendingFlags |= PendingIntent.FLAG_IMMUTABLE;
            }
            PendingIntent pendingIntent = PendingIntent.getBroadcast(
                    getApplicationContext(),
                    7402,
                    restartIntent,
                    pendingFlags
            );
            AlarmManager alarmManager = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
            if (alarmManager != null) {
                long triggerAt = SystemClock.elapsedRealtime() + 2_000L;
                alarmManager.set(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pendingIntent);
            }
        } catch (Exception e) {
            Log.w(TAG, "Falha ao agendar reinício do serviço: " + e.getMessage());
        }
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
        String text = prefs.getString(KEY_NOTIF_TEXT, "Ativo");
        if (title == null || title.trim().isEmpty()) title = "RS Piscinas";
        if (text == null || text.trim().isEmpty()) text = "Ativo";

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
                        10.0f,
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
                        10.0f,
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
                        20_000L,
                        25.0f,
                        locationListener,
                        Looper.getMainLooper()
                );
            }
        } catch (Exception e) {
            Log.w(TAG, "NETWORK_PROVIDER indisponível: " + e.getMessage());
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

    private void seedLastKnownLocation() {
        if (locationManager == null || !hasLocationPermission()) return;
        try {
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
            if (best != null) {
                lastAcceptedLocation = best;
                scheduleTransmission(best, true);
            }
        } catch (Exception ignored) {
        }
    }

    private void startHeartbeatLoop() {
        if (heartbeatFuture != null && !heartbeatFuture.isCancelled()) {
            heartbeatFuture.cancel(false);
        }
        if (heartbeatScheduler == null || heartbeatScheduler.isShutdown()) {
            heartbeatScheduler = Executors.newSingleThreadScheduledExecutor();
        }
        heartbeatFuture = heartbeatScheduler.scheduleWithFixedDelay(() -> {
            try {
                SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
                if (!prefs.getBoolean(KEY_ACTIVE, false)) return;

                Location loc = lastAcceptedLocation;
                if (loc == null && locationManager != null && hasLocationPermission()) {
                    try {
                        loc = locationManager.getLastKnownLocation(LocationManager.GPS_PROVIDER);
                        if (loc == null) {
                            loc = locationManager.getLastKnownLocation(LocationManager.NETWORK_PROVIDER);
                        }
                    } catch (Exception ignored) {
                    }
                }
                if (loc != null) {
                    long elapsedSinceSend = SystemClock.elapsedRealtime() - lastTransmitElapsedMs;
                    if (elapsedSinceSend >= STATIONARY_HEARTBEAT_MS - 2_000L) {
                        scheduleTransmission(loc, true);
                    }
                }
            } catch (Exception e) {
                Log.w(TAG, "Erro no heartbeat nativo: " + e.getMessage());
            }
        }, 45, 45, TimeUnit.SECONDS);
    }

    private void handleIncomingLocation(Location location) {
        if (location.hasAccuracy() && location.getAccuracy() > MAX_ACCEPTABLE_ACCURACY_METERS && lastAcceptedLocation != null) {
            return;
        }
        lastAcceptedLocation = location;
        scheduleTransmission(location, false);
    }

    private void scheduleTransmission(Location location, boolean force) {
        if (httpExecutor == null || httpExecutor.isShutdown()) return;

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
                wakeLock.acquire(15_000L);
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

            boolean sentOk = postJson(endpoint, payload.toString());
            if (sentOk) {
                lastTransmitElapsedMs = nowElapsed;
                lastTransmittedLocation = location;
                lastSentStatus = derivedStatus;
                if (pendingQueue.length() > 0) {
                    prefs.edit().remove(KEY_PENDING_QUEUE).apply();
                }
            } else {
                enqueueOfflinePoint(prefs, pendingQueue, location, speedKmH, nowIso);
            }
        } catch (Exception e) {
            Log.w(TAG, "Erro ao transmitir telemetria nativa: " + e.getMessage());
        } finally {
            if (wakeLock != null && wakeLock.isHeld()) {
                try {
                    wakeLock.release();
                } catch (Exception ignored) {
                }
            }
        }
    }

    private boolean postJson(String endpointUrl, String jsonBody) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(endpointUrl);
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(10_000);
            conn.setReadTimeout(10_000);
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

    private String formatIsoNow() {
        SimpleDateFormat sdf = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
        sdf.setTimeZone(TimeZone.getTimeZone("UTC"));
        return sdf.format(new Date());
    }
}
