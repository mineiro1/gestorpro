package br.com.gestorpro.app;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * Ponte Capacitor nativa para controlar o PersistentLocationService no Android,
 * gerenciar permissão "Permitir o tempo todo" e isenção de otimização de bateria.
 */
@CapacitorPlugin(
        name = "PersistentLocation",
        permissions = {
                @Permission(
                        alias = "location",
                        strings = {
                                Manifest.permission.ACCESS_FINE_LOCATION,
                                Manifest.permission.ACCESS_COARSE_LOCATION
                        }
                ),
                @Permission(
                        alias = "backgroundLocation",
                        strings = {
                                Manifest.permission.ACCESS_BACKGROUND_LOCATION
                        }
                ),
                @Permission(
                        alias = "notifications",
                        strings = {
                                Manifest.permission.POST_NOTIFICATIONS
                        }
                )
        }
)
public class PersistentLocationPlugin extends Plugin {

    @PluginMethod
    public void startTracking(PluginCall call) {
        Context ctx = getContext();
        SharedPreferences prefs = ctx.getSharedPreferences(
                PersistentLocationService.PREFS_NAME,
                Context.MODE_PRIVATE
        );

        String endpointUrl = call.getString("endpointUrl", "https://rspiscinas.app.br/api/fleet/telemetry");
        String userId = call.getString("userId", "");
        String adminId = call.getString("adminId", "");
        String name = call.getString("name", "Colaborador");
        String email = call.getString("email", "");
        String role = call.getString("role", "employee");
        String currentClientName = call.getString("currentClientName", "");
        String notificationTitle = call.getString("notificationTitle", "RS Piscinas");
        String notificationText = call.getString("notificationText", "Ativo em segundo plano");

        if (userId == null || userId.trim().isEmpty()) {
            call.reject("userId é obrigatório para iniciar o rastreamento nativo.");
            return;
        }

        prefs.edit()
                .putBoolean(PersistentLocationService.KEY_ACTIVE, true)
                .putString(PersistentLocationService.KEY_ENDPOINT, endpointUrl)
                .putString(PersistentLocationService.KEY_USER_ID, userId)
                .putString(PersistentLocationService.KEY_ADMIN_ID, adminId)
                .putString(PersistentLocationService.KEY_NAME, name)
                .putString(PersistentLocationService.KEY_EMAIL, email)
                .putString(PersistentLocationService.KEY_ROLE, role)
                .putString(PersistentLocationService.KEY_CLIENT_NAME, currentClientName != null ? currentClientName : "")
                .putString(PersistentLocationService.KEY_NOTIF_TITLE, notificationTitle != null ? notificationTitle : "RS Piscinas")
                .putString(PersistentLocationService.KEY_NOTIF_TEXT, notificationText != null ? notificationText : "Ativo em segundo plano")
                .apply();

        if (!hasLocationPermission(ctx)) {
            requestPermissionForAlias("location", call, "onLocationPermissionResult");
            return;
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                && getPermissionState("notifications") != PermissionState.GRANTED) {
            requestPermissionForAlias("notifications", call, "onNotificationPermissionResult");
            return;
        }

        launchForegroundService(ctx, PersistentLocationService.ACTION_START);
        call.resolve(buildStatusObject(ctx, true));
    }

    @PermissionCallback
    private void onLocationPermissionResult(PluginCall call) {
        Context ctx = getContext();
        if (!hasLocationPermission(ctx)) {
            call.resolve(buildStatusObject(ctx, false));
            return;
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                && getPermissionState("notifications") != PermissionState.GRANTED) {
            requestPermissionForAlias("notifications", call, "onNotificationPermissionResult");
            return;
        }

        launchForegroundService(ctx, PersistentLocationService.ACTION_START);
        call.resolve(buildStatusObject(ctx, true));
    }

    @PermissionCallback
    private void onNotificationPermissionResult(PluginCall call) {
        Context ctx = getContext();
        if (hasLocationPermission(ctx)) {
            launchForegroundService(ctx, PersistentLocationService.ACTION_START);
            call.resolve(buildStatusObject(ctx, true));
        } else {
            call.resolve(buildStatusObject(ctx, false));
        }
    }

    @PluginMethod
    public void updateContext(PluginCall call) {
        Context ctx = getContext();
        String currentClientName = call.getString("currentClientName", "");
        SharedPreferences prefs = ctx.getSharedPreferences(
                PersistentLocationService.PREFS_NAME,
                Context.MODE_PRIVATE
        );
        prefs.edit()
                .putString(PersistentLocationService.KEY_CLIENT_NAME, currentClientName != null ? currentClientName : "")
                .apply();

        if (prefs.getBoolean(PersistentLocationService.KEY_ACTIVE, false) && hasLocationPermission(ctx)) {
            launchForegroundService(ctx, PersistentLocationService.ACTION_UPDATE_CONTEXT);
        }

        JSObject ret = new JSObject();
        ret.put("updated", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void syncNow(PluginCall call) {
        Context ctx = getContext();
        SharedPreferences prefs = ctx.getSharedPreferences(
                PersistentLocationService.PREFS_NAME,
                Context.MODE_PRIVATE
        );
        if (prefs.getBoolean(PersistentLocationService.KEY_ACTIVE, false) && hasLocationPermission(ctx)) {
            launchForegroundService(ctx, PersistentLocationService.ACTION_SYNC_NOW);
        }
        call.resolve(buildStatusObject(ctx, PersistentLocationService.isServiceRunning()));
    }

    @PluginMethod
    public void stopTracking(PluginCall call) {
        Context ctx = getContext();
        SharedPreferences prefs = ctx.getSharedPreferences(
                PersistentLocationService.PREFS_NAME,
                Context.MODE_PRIVATE
        );
        prefs.edit()
                .putBoolean(PersistentLocationService.KEY_ACTIVE, false)
                .remove(PersistentLocationService.KEY_USER_ID)
                .remove(PersistentLocationService.KEY_CLIENT_NAME)
                .apply();

        try {
            Intent intent = new Intent(ctx, PersistentLocationService.class);
            intent.setAction(PersistentLocationService.ACTION_STOP);
            ctx.startService(intent);
        } catch (Exception ignored) {
            try {
                ctx.stopService(new Intent(ctx, PersistentLocationService.class));
            } catch (Exception ignored2) {
            }
        }

        JSObject ret = new JSObject();
        ret.put("stopped", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        call.resolve(buildStatusObject(getContext(), PersistentLocationService.isServiceRunning()));
    }

    @PluginMethod
    public void requestBackgroundPermission(PluginCall call) {
        Context ctx = getContext();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            if (!hasBackgroundLocationPermission(ctx)) {
                requestPermissionForAlias("backgroundLocation", call, "onBackgroundPermissionResult");
                return;
            }
        }
        call.resolve(buildStatusObject(ctx, PersistentLocationService.isServiceRunning()));
    }

    @PermissionCallback
    private void onBackgroundPermissionResult(PluginCall call) {
        Context ctx = getContext();
        if (hasLocationPermission(ctx)) {
            SharedPreferences prefs = ctx.getSharedPreferences(
                    PersistentLocationService.PREFS_NAME,
                    Context.MODE_PRIVATE
            );
            if (prefs.getBoolean(PersistentLocationService.KEY_ACTIVE, false)) {
                launchForegroundService(ctx, PersistentLocationService.ACTION_START);
            }
        }
        call.resolve(buildStatusObject(ctx, PersistentLocationService.isServiceRunning()));
    }

    @PluginMethod
    public void requestIgnoreBatteryOptimizations(PluginCall call) {
        Context ctx = getContext();
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !isIgnoringBatteryOptimizations(ctx)) {
                Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
                intent.setData(Uri.parse("package:" + ctx.getPackageName()));
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(intent);
            }
        } catch (Exception e) {
            // Fallback para tela de detalhes do app caso o fabricante bloqueie o intent direto
            openAppSettingsInternal(ctx);
        }
        call.resolve(buildStatusObject(ctx, PersistentLocationService.isServiceRunning()));
    }

    @PluginMethod
    public void openAppSettings(PluginCall call) {
        openAppSettingsInternal(getContext());
        call.resolve(buildStatusObject(getContext(), PersistentLocationService.isServiceRunning()));
    }

    private void openAppSettingsInternal(Context ctx) {
        try {
            Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
            intent.setData(Uri.parse("package:" + ctx.getPackageName()));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(intent);
        } catch (Exception ignored) {
        }
    }

    private void launchForegroundService(Context ctx, String action) {
        try {
            Intent intent = new Intent(ctx, PersistentLocationService.class);
            intent.setAction(action);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ctx.startForegroundService(intent);
            } else {
                ctx.startService(intent);
            }
        } catch (Exception ignored) {
        }
    }

    private boolean hasLocationPermission(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true;
        return ctx.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
                || ctx.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    private boolean hasBackgroundLocationPermission(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return true;
        return ctx.checkSelfPermission(Manifest.permission.ACCESS_BACKGROUND_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    private boolean isIgnoringBatteryOptimizations(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true;
        PowerManager pm = (PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
        return pm != null && pm.isIgnoringBatteryOptimizations(ctx.getPackageName());
    }

    private JSObject buildStatusObject(Context ctx, boolean started) {
        SharedPreferences prefs = ctx.getSharedPreferences(
                PersistentLocationService.PREFS_NAME,
                Context.MODE_PRIVATE
        );
        JSObject obj = new JSObject();
        obj.put("started", started);
        obj.put("mode", "native_android_headless");
        obj.put("isActive", prefs.getBoolean(PersistentLocationService.KEY_ACTIVE, false));
        obj.put("isRunning", PersistentLocationService.isServiceRunning());
        obj.put("hasLocationPermission", hasLocationPermission(ctx));
        obj.put("hasBackgroundLocation", hasBackgroundLocationPermission(ctx));
        obj.put("ignoringBatteryOptimizations", isIgnoringBatteryOptimizations(ctx));
        obj.put("lastSuccessAt", prefs.getString(PersistentLocationService.KEY_LAST_SUCCESS_AT, ""));
        obj.put("lastError", prefs.getString(PersistentLocationService.KEY_LAST_ERROR, ""));
        return obj;
    }
}
