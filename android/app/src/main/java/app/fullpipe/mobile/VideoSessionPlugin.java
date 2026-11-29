package app.fullpipe.mobile;

import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.support.v4.media.MediaMetadataCompat;
import android.support.v4.media.session.MediaSessionCompat;
import android.support.v4.media.session.PlaybackStateCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * A MediaSession for the in-app video player. The video is a webview
 * <video>, and Android WebView publishes no media session of its own, so
 * headphone / bluetooth play-pause buttons had nowhere to land (they went to
 * whichever app held a session last). The player mirrors its state in here
 * with update(); button presses come back to JS as "action" events and the
 * player does the actual play/pause.
 *
 * No service or notification: the session only matters while the player is
 * on screen. Audio mode has its own session (PassiveAudioService) — the
 * player releases this one for the duration.
 */
@CapacitorPlugin(name = "VideoSession")
public class VideoSessionPlugin extends Plugin {

    private final Handler main = new Handler(Looper.getMainLooper());
    private MediaSessionCompat session;
    private String title;
    private long durationMs = -1;
    private boolean playing = false; // the player's state as of the last update()

    private void emit(String action) {
        JSObject o = new JSObject();
        o.put("action", action);
        notifyListeners("action", o);
    }

    private void ensureSession() {
        if (session != null) return;
        session = new MediaSessionCompat(getContext(), "fullpipe-video");
        session.setCallback(new MediaSessionCompat.Callback() {
            @Override
            public void onPlay() {
                emit("play");
            }

            @Override
            public void onPause() {
                // Samsung's bluetooth stack keeps telling the headphones
                // "playing" while the webview's audio stream idles open after
                // a pause, so every later press arrives as PAUSE too — a
                // pause while already paused is the button asking for play
                emit(playing ? "pause" : "play");
            }

            @Override
            public void onStop() {
                emit("pause");
            }
        }, main);
    }

    /** update({playing, positionMs, durationMs?, speed?, title?}) */
    @PluginMethod
    public void update(PluginCall call) {
        boolean nowPlaying = Boolean.TRUE.equals(call.getBoolean("playing", false));
        long positionMs = call.getDouble("positionMs", 0.0).longValue();
        long dur = call.getDouble("durationMs", -1.0).longValue();
        float speed = call.getFloat("speed", 1f);
        String t = call.getString("title", "");
        main.post(() -> {
            ensureSession();
            playing = nowPlaying;
            if (!t.equals(title) || dur != durationMs) {
                title = t;
                durationMs = dur;
                MediaMetadataCompat.Builder md = new MediaMetadataCompat.Builder()
                        .putString(MediaMetadataCompat.METADATA_KEY_TITLE, t);
                if (dur > 0) md.putLong(MediaMetadataCompat.METADATA_KEY_DURATION, dur);
                session.setMetadata(md.build());
            }
            session.setPlaybackState(new PlaybackStateCompat.Builder()
                    .setActions(PlaybackStateCompat.ACTION_PLAY
                            | PlaybackStateCompat.ACTION_PAUSE
                            | PlaybackStateCompat.ACTION_PLAY_PAUSE)
                    .setState(playing ? PlaybackStateCompat.STATE_PLAYING
                                    : PlaybackStateCompat.STATE_PAUSED,
                            positionMs, playing ? speed : 0f, SystemClock.elapsedRealtime())
                    .build());
            if (!session.isActive()) session.setActive(true);
            call.resolve();
        });
    }

    @PluginMethod
    public void release(PluginCall call) {
        main.post(() -> {
            releaseSession();
            call.resolve();
        });
    }

    private void releaseSession() {
        if (session == null) return;
        session.setActive(false);
        session.release();
        session = null;
        title = null;
        durationMs = -1;
        playing = false;
    }

    @Override
    protected void handleOnDestroy() {
        main.post(this::releaseSession);
    }
}
