package app.fullpipe.mobile;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(ShareTargetPlugin.class);
        registerPlugin(PassiveAudioPlugin.class);
        registerPlugin(VideoDownloadPlugin.class);
        registerPlugin(AmbiencePlugin.class);
        registerPlugin(VideoSessionPlugin.class);
        super.onCreate(savedInstanceState);
        // >2 GiB local videos: Capacitor's range handler is 32-bit
        bridge.setWebViewClient(new LocalFileRangeClient(bridge));
    }
}
