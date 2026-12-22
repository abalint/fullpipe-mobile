package app.fullpipe.mobile;

import android.os.Bundle;
import android.webkit.WebView;

import androidx.activity.OnBackPressedCallback;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(ShareTargetPlugin.class);
        registerPlugin(PassiveAudioPlugin.class);
        registerPlugin(VideoDownloadPlugin.class);
        registerPlugin(AmbiencePlugin.class);
        registerPlugin(VideoSessionPlugin.class);
        registerPlugin(WidgetPlugin.class);
        registerPlugin(GamePlugin.class);
        super.onCreate(savedInstanceState);
        // >2 GiB local videos: Capacitor's range handler is 32-bit
        bridge.setWebViewClient(new LocalFileRangeClient(bridge));

        // Back button / gesture. Capacitor leaves it to the (absent) App
        // plugin, so by default the activity just finished: back closed the
        // app from any view. Instead: the page gets first refusal
        // (window.fpBack in main.ts — an open menu, fullscreen), then the
        // webview's history steps back to the last view, and only from the
        // first view does the app go to the background (kept alive, so
        // playback and downloads carry on).
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                final WebView wv = bridge.getWebView();
                wv.evaluateJavascript(
                    "(typeof window.fpBack === 'function' && window.fpBack() === true)",
                    handled -> {
                        if ("true".equals(handled)) return;
                        if (wv.canGoBack()) wv.goBack();
                        else moveTaskToBack(true);
                    });
            }
        });
    }
}
