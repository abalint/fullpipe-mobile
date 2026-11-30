package app.fullpipe.mobile;

import android.content.Intent;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * JS bridge for the home-screen widget (FullpipeWidget). update() takes the
 * page's snapshot of what the widget shows; a widget tap that opens the app
 * arrives here as a route ("#/clips", "#/player/<id>" …) — captured in load()
 * on a cold start (JS pulls it with getPendingRoute), fired as a "route"
 * event when the app is already running. Same shape as ShareTargetPlugin.
 */
@CapacitorPlugin(name = "Widget")
public class WidgetPlugin extends Plugin {

    static final String EXTRA_ROUTE = "fp_route";

    private String pending;

    @Override
    public void load() {
        capture(getActivity().getIntent());
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        capture(intent);
        if (pending != null) {
            JSObject data = new JSObject();
            data.put("route", pending);
            pending = null;
            // retained: on a cold start this can fire before the page listens
            notifyListeners("route", data, true);
        }
    }

    private void capture(Intent intent) {
        if (intent == null) return;
        String route = intent.getStringExtra(EXTRA_ROUTE);
        if (route != null) {
            pending = route;
            intent.removeExtra(EXTRA_ROUTE); // an activity re-create must not replay it
        }
    }

    @PluginMethod
    public void getPendingRoute(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("route", pending);
        pending = null;
        call.resolve(ret);
    }

    @PluginMethod
    public void update(PluginCall call) {
        String snapshot = call.getString("snapshot");
        if (snapshot == null) {
            call.reject("snapshot required");
            return;
        }
        WidgetStore.saveSnapshot(getContext(), snapshot);
        FullpipeWidget.refreshAll(getContext(), true);
        FullpipeWidget.syncImages(getContext(), 90_000);
        call.resolve();
    }
}
