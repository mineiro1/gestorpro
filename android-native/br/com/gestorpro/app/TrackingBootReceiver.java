package br.com.gestorpro.app;

import android.Manifest;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;
import android.util.Log;

/**
 * Reinicia automaticamente o PersistentLocationService após reinicialização do aparelho,
 * atualização do aplicativo ou encerramento da tarefa nos apps recentes.
 */
public class TrackingBootReceiver extends BroadcastReceiver {
    private static final String TAG = "RSPiscinasBootReceiver";
    public static final String ACTION_RESTART_SERVICE = "br.com.gestorpro.app.ACTION_RESTART_TRACKING";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) return;
        String action = intent.getAction();
        if (action == null) return;

        boolean shouldHandle =
                Intent.ACTION_BOOT_COMPLETED.equals(action)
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
            serviceIntent.setAction(PersistentLocationService.ACTION_START);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(serviceIntent);
            } else {
                context.startService(serviceIntent);
            }
        } catch (Exception e) {
            Log.w(TAG, "Não foi possível reiniciar serviço de localização em segundo plano: " + e.getMessage());
        }
    }
}
