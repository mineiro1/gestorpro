package br.com.gestorpro.app;

import android.Manifest;
import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.location.Location;
import android.location.LocationManager;
import android.os.Build;
import android.os.SystemClock;
import android.util.Log;

import org.json.JSONObject;

/**
 * Mantém e reinicia automaticamente o PersistentLocationService após reinicialização do aparelho,
 * atualização do aplicativo, encerramento nos apps recentes ou despertar do Watchdog (Doze Mode).
 * Caso o Android 12+ bloqueie startForegroundService em segundo plano sem permissão completa,
 * executa um envio direto em fallback via goAsync() para não perder a posição.
 */
public class TrackingBootReceiver extends BroadcastReceiver {
    private static final String TAG = "RSPiscinasBootReceiver";
    public static final String ACTION_RESTART_SERVICE = "br.com.gestorpro.app.ACTION_RESTART_TRACKING";
    public static final String ACTION_WATCHDOG_PING = "br.com.gestorpro.app.ACTION_WATCHDOG_PING";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) return;
        String action = intent.getAction();
        if (action == null) return;

        boolean isWatchdog = ACTION_WATCHDOG_PING.equals(action)
                || action.endsWith(".ACTION_WATCHDOG_PING");

        boolean shouldHandle =
                isWatchdog
                        || Intent.ACTION_BOOT_COMPLETED.equals(action)
                        || Intent.ACTION_LOCKED_BOOT_COMPLETED.equals(action)
                        || Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)
                        || "android.intent.action.QUICKBOOT_POWERON".equals(action)
                        || ACTION_RESTART_SERVICE.equals(action)
                        || action.endsWith(".ACTION_RESTART_TRACKING");

        if (!shouldHandle) return;

        SharedPreferences prefs = context.getSharedPreferences(
                PersistentLocationService.PREFS_NAME,
                Context.MODE_PRIVATE
        );
        boolean isActive = prefs.getBoolean(PersistentLocationService.KEY_ACTIVE, false);
        String userId = prefs.getString(PersistentLocationService.KEY_USER_ID, "");

        if (!isActive || userId == null || userId.trim().isEmpty()) {
            return;
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            boolean hasFine = context.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION)
                    == PackageManager.PERMISSION_GRANTED;
            boolean hasCoarse = context.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION)
                    == PackageManager.PERMISSION_GRANTED;
            if (!hasFine && !hasCoarse) {
                return;
            }
        }

        try {
            Intent serviceIntent = new Intent(context, PersistentLocationService.class);
            serviceIntent.setAction(
                    isWatchdog
                            ? PersistentLocationService.ACTION_WATCHDOG_PING
                            : PersistentLocationService.ACTION_START
            );
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(serviceIntent);
            } else {
                context.startService(serviceIntent);
            }
        } catch (Exception e) {
            Log.w(TAG, "ForegroundService bloqueado pelo SO em 2º plano; executando envio direto de fallback: " + e.getMessage());
            // Re-agenda próximo watchdog mesmo se o ForegroundService tiver sido bloqueado
            rescheduleWatchdogFallback(context);
            dispatchOneShotLocationFallback(context, prefs);
        }
    }

    private void rescheduleWatchdogFallback(Context context) {
        try {
            AlarmManager alarmManager = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
            if (alarmManager == null) return;
            Intent watchdogIntent = new Intent(context.getApplicationContext(), TrackingBootReceiver.class);
            watchdogIntent.setAction(context.getPackageName() + ".ACTION_WATCHDOG_PING");
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                flags |= PendingIntent.FLAG_IMMUTABLE;
            }
            PendingIntent pi = PendingIntent.getBroadcast(context.getApplicationContext(), 7403, watchdogIntent, flags);
            long triggerAt = SystemClock.elapsedRealtime() + 60_000L;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                alarmManager.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi);
            } else {
                alarmManager.set(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi);
            }
        } catch (Exception ignored) {
        }
    }

    private void dispatchOneShotLocationFallback(Context context, SharedPreferences prefs) {
        final PendingResult pendingResult = goAsync();
        new Thread(() -> {
            try {
                LocationManager lm = (LocationManager) context.getSystemService(Context.LOCATION_SERVICE);
                if (lm == null) return;
                Location best = null;
                String[] providers = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                        ? new String[]{LocationManager.FUSED_PROVIDER, LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER}
                        : new String[]{LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER};
                for (String p : providers) {
                    try {
                        Location cand = lm.getLastKnownLocation(p);
                        if (cand != null && (best == null || cand.getTime() > best.getTime())) {
                            best = cand;
                        }
                    } catch (Exception ignored) {
                    }
                }
                if (best == null) return;

                String endpoint = prefs.getString(PersistentLocationService.KEY_ENDPOINT, "https://rspiscinas.app.br/api/fleet/telemetry");
                String userId = prefs.getString(PersistentLocationService.KEY_USER_ID, "");
                String adminId = prefs.getString(PersistentLocationService.KEY_ADMIN_ID, "");
                String name = prefs.getString(PersistentLocationService.KEY_NAME, "Colaborador");
                String email = prefs.getString(PersistentLocationService.KEY_EMAIL, "");
                String role = prefs.getString(PersistentLocationService.KEY_ROLE, "employee");
                String activeClientName = prefs.getString(PersistentLocationService.KEY_CLIENT_NAME, "");

                JSONObject payload = new JSONObject();
                payload.put("userId", userId);
                payload.put("adminId", (adminId != null && !adminId.isEmpty()) ? adminId : userId);
                payload.put("name", name != null ? name : "Colaborador");
                payload.put("email", email != null ? email : "");
                payload.put("role", role != null ? role : "employee");
                payload.put("lat", best.getLatitude());
                payload.put("lng", best.getLongitude());
                payload.put("speedKmH", best.hasSpeed() && best.getSpeed() > 0f ? Math.round(best.getSpeed() * 3.6f) : 0);
                payload.put("accuracy", best.hasAccuracy() ? Math.round(best.getAccuracy()) : 0);
                payload.put("status", (activeClientName != null && !activeClientName.trim().isEmpty()) ? "em_atendimento" : "estacionado");
                payload.put("currentClientName", (activeClientName != null && !activeClientName.trim().isEmpty()) ? activeClientName.trim() : JSONObject.NULL);
                payload.put("trackingMode", "native_android_headless");
                payload.put("motionState", "stationary");
                payload.put("simulated", false);

                if (PersistentLocationService.postJson(endpoint, payload.toString())) {
                    prefs.edit()
                            .putString(PersistentLocationService.KEY_LAST_SUCCESS_AT, PersistentLocationService.formatIsoNow())
                            .remove(PersistentLocationService.KEY_LAST_ERROR)
                            .apply();
                }
            } catch (Exception ignored) {
            } finally {
                try {
                    pendingResult.finish();
                } catch (Exception ignored) {
                }
            }
        }).start();
    }
}
