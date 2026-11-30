package app.fullpipe.mobile;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.util.ArrayMap;
import android.util.Log;
import android.util.SizeF;
import android.view.View;
import android.widget.RemoteViews;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * The home-screen widget: a listen button that works with the app closed,
 * the day's unread headlines turning over, and one-tap ways into the clips
 * feed and the videos that are on the phone.
 *
 * One widget has to read on both of the Fold's screens — the launcher mirrors
 * the home layout, so the same instance is about twice as wide inside as on
 * the cover. It is therefore not one layout but a set, keyed by size
 * (RemoteViews(Map<SizeF, RemoteViews>), Android 12+): the launcher picks the
 * largest that fits, itself, when the phone unfolds — no round trip here.
 *   bar   (one cell high)  the buttons only
 *   cover (narrow)         buttons · headlines · ready videos, stacked
 *   wide  (inner screen)   buttons + videos on the left, headlines on the right
 * with fewer buttons and no title as it narrows.
 *
 * The headlines turn over inside the launcher (a ViewFlipper — no wake-ups);
 * every refresh starts the rotation one headline further on, so a glance
 * after unlocking rarely shows the same thing twice.
 */
public class FullpipeWidget extends AppWidgetProvider {

    private static final String TAG = "FullpipeWidget";

    /** {min width dp, min height dp} of each layout handed to the launcher. */
    private static final float[][] SIZES = {
            {140, 40}, {140, 100}, {140, 200},
            {220, 40}, {220, 100}, {220, 170}, {220, 240},
            {300, 40}, {300, 100}, {300, 170}, {300, 240}, {300, 320},
            {520, 100}, {520, 170}, {520, 240}, {520, 320},
    }; // 16 is the most a sized RemoteViews takes
    private static final int WIDE_DP = 520; // side by side from here
    private static final int TITLED_DP = 300; // room for the title beside the buttons
    private static final int BUTTONS_DP = 220; // room for all four buttons
    private static final int BAR_DP = 100;

    /** Last playback state drawn — the service publishes far more often
        (seeks, speed) than the widget has anything new to show. */
    private static volatile String drawnPlayback = "";

    @Override
    public void onUpdate(Context ctx, AppWidgetManager mgr, int[] ids) {
        WidgetStore.bumpTick(ctx);
        for (int id : ids) render(ctx, mgr, id);
        // today's edition, straight from the server (throttled, quiet offline)
        final Context app = ctx.getApplicationContext();
        final PendingResult pending = goAsync();
        new Thread(() -> {
            try {
                if (WidgetStore.fetchNews(app)) refreshAll(app, false);
            } finally {
                pending.finish();
            }
        }).start();
    }

    @Override
    public void onAppWidgetOptionsChanged(Context ctx, AppWidgetManager mgr, int id, Bundle opts) {
        // the sizes this launcher gives the widget (fold / unfold / resize) —
        // logged so the breakpoints above can be checked against the device
        if (Build.VERSION.SDK_INT >= 31) {
            ArrayList<SizeF> sizes = opts.getParcelableArrayList(AppWidgetManager.OPTION_APPWIDGET_SIZES);
            Log.i(TAG, "widget " + id + " sizes " + sizes
                    + " min " + opts.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH)
                    + "x" + opts.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT)
                    + " max " + opts.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH)
                    + "x" + opts.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT));
        }
        render(ctx, mgr, id);
    }

    /** Redraw every placed widget. `advance` moves the headline rotation on. */
    static void refreshAll(Context ctx, boolean advance) {
        AppWidgetManager mgr = AppWidgetManager.getInstance(ctx);
        int[] ids = mgr.getAppWidgetIds(new ComponentName(ctx, FullpipeWidget.class));
        if (ids.length == 0) return;
        if (advance) WidgetStore.bumpTick(ctx);
        for (int id : ids) render(ctx, mgr, id);
    }

    /** From the audio service: redraw when play/pause or the track changed. */
    static void onPlayback(Context ctx) {
        String now = playbackKey();
        if (now.equals(drawnPlayback)) return;
        refreshAll(ctx, false);
    }

    private static String playbackKey() {
        PassiveAudioService s = PassiveAudioService.get();
        if (s == null || !s.isRunning()) return "";
        return (s.isPlaying() ? "1" : "0") + s.currentEpisodeId();
    }

    private static void render(Context ctx, AppWidgetManager mgr, int id) {
        WidgetStore.State st = WidgetStore.load(ctx);
        drawnPlayback = playbackKey();
        RemoteViews views;
        if (Build.VERSION.SDK_INT >= 31) {
            Map<SizeF, RemoteViews> bySize = new ArrayMap<>();
            for (float[] s : SIZES) bySize.put(new SizeF(s[0], s[1]), build(ctx, st, (int) s[0], (int) s[1]));
            views = new RemoteViews(bySize);
        } else {
            Bundle o = mgr.getAppWidgetOptions(id);
            views = build(ctx, st,
                    o.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 250),
                    o.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, 110));
        }
        mgr.updateAppWidget(id, views);
    }

    // --- one layout for one size ----------------------------------------------

    private static RemoteViews build(Context ctx, WidgetStore.State st, int w, int h) {
        boolean bar = h < BAR_DP;
        boolean wide = !bar && w >= WIDE_DP;
        String pkg = ctx.getPackageName();
        RemoteViews rv = new RemoteViews(pkg,
                bar ? R.layout.widget_bar : wide ? R.layout.widget_wide : R.layout.widget_cover);
        header(ctx, rv, st, w >= TITLED_DP, w >= BUTTONS_DP, !wide);
        if (bar) return rv;

        // how much fits: headlines per page, rows of ready videos
        int perPage, shows;
        boolean oneLine = false;
        if (wide) {
            perPage = h >= 320 ? 5 : h >= 240 ? 3 : h >= 170 ? 2 : 1;
            shows = h >= 320 ? 4 : h >= 240 ? 3 : h >= 170 ? 2 : 0;
        } else {
            perPage = h >= 320 ? 3 : h >= 170 ? 2 : 1;
            shows = h >= 320 ? 2 : h >= 240 ? 1 : 0;
            oneLine = h < 170;
        }
        shows = Math.min(shows, st.shows.size());
        // rows the videos do not need go to the headlines
        if (!wide && h >= 240 && shows == 0) perPage++;

        rv.removeAllViews(R.id.w_shows);
        for (int i = 0; i < shows; i++) {
            WidgetStore.Show s = st.shows.get(i);
            RemoteViews row = new RemoteViews(pkg, R.layout.widget_show);
            row.setTextViewText(R.id.w_s_title, s.title);
            row.setTextViewText(R.id.w_s_sub, s.sub);
            row.setViewVisibility(R.id.w_s_sub, s.sub.isEmpty() ? View.GONE : View.VISIBLE);
            row.setOnClickPendingIntent(R.id.w_s, route(ctx, "#/player/" + Uri.encode(s.id)));
            rv.addView(R.id.w_shows, row);
        }

        headlines(ctx, rv, st, perPage, oneLine);
        return rv;
    }

    /** The button row. `all`: room for every button (else ▶ and clips only);
        `news`: the news button (the wide layout has the headlines beside it). */
    private static void header(Context ctx, RemoteViews rv, WidgetStore.State st,
                               boolean titled, boolean all, boolean news) {
        PassiveAudioService svc = PassiveAudioService.get();
        boolean running = svc != null && svc.isRunning();
        boolean playing = running && svc.isPlaying();
        rv.setImageViewResource(R.id.w_play, playing ? R.drawable.ic_w_pause : R.drawable.ic_w_play);

        String title, sub;
        if (running) {
            title = svc.currentTitle();
            sub = playing ? "再生中" : "一時停止";
        } else if (!st.tracks.isEmpty()) {
            title = st.tracks.get(WidgetStore.resumeIndex(ctx, st.tracks)).title;
            sub = "聴く · " + st.tracks.size() + "本";
        } else {
            title = st.synced ? "聴くものがありません" : "fullPipe";
            sub = st.synced ? "Listen に追加" : "アプリを開いて同期";
        }
        if (st.todayMin >= 0) sub += " · 今日 " + st.todayMin + "分";
        rv.setTextViewText(R.id.w_title, title);
        rv.setTextViewText(R.id.w_sub, sub);
        rv.setViewVisibility(R.id.w_titles, titled ? View.VISIBLE : View.GONE);
        rv.setViewVisibility(R.id.w_gap, titled ? View.GONE : View.VISIBLE);
        rv.setViewVisibility(R.id.w_watch, all ? View.VISIBLE : View.GONE);
        rv.setViewVisibility(R.id.w_news, all && news ? View.VISIBLE : View.GONE);

        // ▶: straight into playback when there is something to play — the
        // service starts from the snapshot's playlist with the app closed
        boolean playable = running || !st.tracks.isEmpty();
        rv.setOnClickPendingIntent(R.id.w_play, playable ? playIntent(ctx) : route(ctx, "#/listen"));
        rv.setOnClickPendingIntent(R.id.w_titles, route(ctx, "#/listen"));
        rv.setOnClickPendingIntent(R.id.w_clips, route(ctx, "#/clips"));
        rv.setOnClickPendingIntent(R.id.w_news, route(ctx, "#/front"));
        // 📺: the first ready video itself, not a list to choose from
        rv.setOnClickPendingIntent(R.id.w_watch, route(ctx,
                st.shows.isEmpty() ? "#/queue" : "#/player/" + Uri.encode(st.shows.get(0).id)));
    }

    private static void headlines(Context ctx, RemoteViews rv, WidgetStore.State st,
                                  int perPage, boolean oneLine) {
        String pkg = ctx.getPackageName();
        rv.removeAllViews(R.id.w_flip);
        rv.removeAllViews(R.id.w_static);
        int n = st.news.size();
        if (n == 0) {
            RemoteViews page = new RemoteViews(pkg, R.layout.widget_page);
            RemoteViews row = new RemoteViews(pkg, R.layout.widget_headline);
            row.setViewVisibility(R.id.w_h_desk, View.GONE);
            row.setTextViewText(R.id.w_h_text,
                    st.synced ? "今日の記事は全部読みました" : "アプリを開くと見出しが出ます");
            if (Build.VERSION.SDK_INT >= 31)
                row.setColor(R.id.w_h_text, "setTextColor", R.color.widget_muted);
            row.setOnClickPendingIntent(R.id.w_h, route(ctx, "#/front"));
            page.addView(R.id.w_page, row);
            rv.addView(R.id.w_static, page);
            rv.setViewVisibility(R.id.w_static, View.VISIBLE);
            rv.setViewVisibility(R.id.w_flip, View.GONE);
            return;
        }
        // each refresh starts one headline further on
        int start = st.tick % n;
        List<WidgetStore.Headline> order = new ArrayList<>(n);
        for (int i = 0; i < n; i++) order.add(st.news.get((start + i) % n));

        boolean flips = n > perPage;
        int target = flips ? R.id.w_flip : R.id.w_static;
        rv.setViewVisibility(R.id.w_flip, flips ? View.VISIBLE : View.GONE);
        rv.setViewVisibility(R.id.w_static, flips ? View.GONE : View.VISIBLE);
        for (int at = 0; at < n; at += perPage) {
            RemoteViews page = new RemoteViews(pkg, R.layout.widget_page);
            for (int i = at; i < Math.min(n, at + perPage); i++) {
                WidgetStore.Headline hl = order.get(i);
                RemoteViews row = new RemoteViews(pkg, R.layout.widget_headline);
                String desk = (hl.urgent ? "重要 · " : "") + hl.desk;
                row.setTextViewText(R.id.w_h_desk, desk);
                row.setViewVisibility(R.id.w_h_desk, oneLine || desk.isEmpty() ? View.GONE : View.VISIBLE);
                row.setTextViewText(R.id.w_h_text, hl.text);
                if (oneLine) row.setInt(R.id.w_h_text, "setMaxLines", 1);
                row.setOnClickPendingIntent(R.id.w_h, route(ctx, "#/front/~/" + Uri.encode(hl.id)));
                page.addView(R.id.w_page, row);
            }
            rv.addView(target, page);
        }
    }

    // --- taps -----------------------------------------------------------------

    /** Open the app at `route` (WidgetPlugin hands it to the page's router). */
    private static PendingIntent route(Context ctx, String route) {
        Intent i = new Intent(ctx, MainActivity.class)
                .setAction("app.fullpipe.mobile.WIDGET_ROUTE")
                // the data makes each route its own PendingIntent
                .setData(Uri.parse("fullpipe://widget/" + Uri.encode(route)))
                .putExtra(WidgetPlugin.EXTRA_ROUTE, route)
                .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        return PendingIntent.getActivity(ctx, 0, i,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    /** Play / pause without opening anything. A widget tap is one of the
        cases Android lets start a foreground service from the background. */
    private static PendingIntent playIntent(Context ctx) {
        Intent i = new Intent(ctx, PassiveAudioService.class)
                .setAction(PassiveAudioService.ACTION_WIDGET_PLAY);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        return Build.VERSION.SDK_INT >= 26
                ? PendingIntent.getForegroundService(ctx, 7, i, flags)
                : PendingIntent.getService(ctx, 7, i, flags);
    }
}
