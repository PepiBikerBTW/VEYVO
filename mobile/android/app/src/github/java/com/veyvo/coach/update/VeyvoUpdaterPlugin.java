package com.veyvo.coach.update;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import org.json.JSONObject;

/**
 * Capacitor.Plugins.VeyvoUpdater (github flavor only; registered by ChannelPlugins). The JS side is the
 * #if-channel github block of src/platform.js. Events go out as `status` without retention: a page that
 * attaches a listener calls getState() afterwards.
 */
@CapacitorPlugin(name = "VeyvoUpdater")
public class VeyvoUpdaterPlugin extends Plugin {

    private Updater updater;
    // kept so handleOnDestroy clears exactly this plugin's listener: the process-wide Updater would otherwise
    // hold this plugin, its bridge, the destroyed activity and its WebView until the process dies
    private final Updater.Listener listener = event -> notifyListeners("status", event);

    @Override
    public void load() {
        updater = Updater.get(getContext());
        updater.setListener(listener);
        updater.start();
    }

    @Override
    protected void handleOnDestroy() {
        if (updater != null) updater.clearListener(listener);
    }

    @PluginMethod
    public void getState(PluginCall call) {
        updater.getState(answer(call));
    }

    @PluginMethod
    public void setAuto(PluginCall call) {
        Boolean enabled = call.getBoolean("enabled");
        if (enabled == null) {
            call.reject("enabled must be a boolean", "invalid_request");
            return;
        }
        updater.setAuto(enabled, answer(call));
    }

    @PluginMethod
    public void setBusy(PluginCall call) {
        updater.setBusy(Boolean.TRUE.equals(call.getBoolean("busy")));
        call.resolve();
    }

    @PluginMethod
    public void download(PluginCall call) {
        JSObject data = call.getData();
        Object rawSize = data.opt("size");
        Long size = null;
        if (rawSize instanceof Number) {
            double value = ((Number) rawSize).doubleValue();
            if (Double.isInfinite(value) || Double.isNaN(value) || value != Math.rint(value)) {
                call.reject("size must be a whole number", "update_invalid");
                return;
            }
            size = (long) value;
        } else if (rawSize != null && rawSize != JSONObject.NULL) {
            call.reject("size must be a number or null", "update_invalid");
            return;
        }
        Object rawDigest = data.opt("digest");
        String digest = null;
        if (rawDigest instanceof String) {
            digest = (String) rawDigest;
        } else if (rawDigest != null && rawDigest != JSONObject.NULL) {
            call.reject("digest must be a string or null", "update_invalid");
            return;
        }
        updater.download(call.getString("version"), call.getString("url"), size, digest, answer(call));
    }

    @PluginMethod
    public void install(PluginCall call) {
        updater.install(call.getString("version"), answer(call));
    }

    @PluginMethod
    public void allowInstalls(PluginCall call) {
        if (Build.VERSION.SDK_INT < 26 || getContext().getPackageManager().canRequestPackageInstalls()) {
            updater.grantResult(answer(call));
            return;
        }
        Intent intent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getContext().getPackageName()));
        try {
            startActivityForResult(call, intent, "allowInstallsResult");
        } catch (ActivityNotFoundException e) {
            call.reject("The Android settings for installing apps cannot be opened", "update_permission");
        }
    }

    @ActivityCallback
    private void allowInstallsResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        updater.grantResult(answer(call));
    }

    @Override
    protected void handleOnStart() {
        updater.onActivityStart(getActivity());
    }

    @Override
    protected void handleOnResume() {
        updater.onActivityResume();
    }

    @Override
    protected void handleOnStop() {
        updater.onActivityStop();
    }

    private static Updater.Callback answer(PluginCall call) {
        return new Updater.Callback() {
            @Override
            public void resolve(JSObject result) {
                call.resolve(result);
            }

            @Override
            public void reject(String code, String message) {
                call.reject(message, code);
            }
        };
    }
}
