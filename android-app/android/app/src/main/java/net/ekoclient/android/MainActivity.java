package net.ekoclient.android;

import android.Manifest;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;

import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(EkoNativePlugin.class);
        super.onCreate(savedInstanceState);
        enableImmersiveMode();
        requestNotificationPermission();
    }

    @Override
    public void onResume() {
        super.onResume();
        EkoNativePlugin.setAppForeground(getBridge() != null ? getBridge().getWebView() : null, true);
    }

    @Override
    public void onPause() {
        EkoNativePlugin.setAppForeground(getBridge() != null ? getBridge().getWebView() : null, false);
        super.onPause();
    }

    /** Desde Android 13 las notificaciones necesitan permiso explícito del usuario. */
    private void requestNotificationPermission() {
        if (Build.VERSION.SDK_INT < 33) return;
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return;
        requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, 9001);
    }

    /**
     * Modo juego: oculta la barra de estado y la de navegación.
     * Se pueden mostrar temporalmente deslizando desde el borde.
     */
    private void enableImmersiveMode() {
        try {
            WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
            WindowInsetsControllerCompat controller =
                WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
            if (controller != null) {
                controller.hide(WindowInsetsCompat.Type.systemBars());
                controller.setSystemBarsBehavior(
                    WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            }
        } catch (Exception ignored) {
            // Si el fabricante no soporta el modo inmersivo, la app sigue funcionando.
        }
    }
}
