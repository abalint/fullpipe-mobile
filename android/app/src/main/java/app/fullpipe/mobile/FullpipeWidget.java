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
 * The home-screen widget: the day's dashboard, the first thing on the phone.
 * A strip on top — ▶ (the watch queue's audio content, playing with the app
 * closed), today's minutes, labelled ways into the clips feed, the video
 * list and the front page — and under it a scrolling feed of picture cards:
 * what was left part-way, the videos on the phone, the day's unread
 * headlines, the clips. Every card opens the thing itself.
 *
 * One widget has to read on both of the Fold's screens — the launcher mirrors
 * the home layout, so the same instance is about twice as wide inside as on
 * the cover. It is therefore not one layout but a set, keyed by size
 * (RemoteViews(Map<SizeF, RemoteViews>), Android 12+): the launcher picks the
 * largest that fits, itself, when the phone unfolds — no round trip here.
 *   bar    (one cell high)   the strip only
 *   small  (under 200 dp)    the strip and the headlines turning over
 *   list   (narrow, tall)    the feed as compact rows, picture on the left
 *   grid   (inner screen)    the feed as two columns of big cards
 *
 * The feed is a collection (RemoteCollectionItems): the cards travel inside
 * the RemoteViews, their pictures as content:// addresses (WidgetImages).
 */
public class FullpipeWidget extends AppWidgetProvider {

    private static final String TAG = "FullpipeWidget";

    /** {min width dp, min height dp} of each layout handed to the launcher. */
    private static final float[][] SIZES = {
            {140, 40}, {140, 100},
            {220, 40}, {220, 100}, {220, 170}, {220, 200},
            {300, 40}, {300, 100}, {300, 170}, {300, 200},
            {520, 100}, {520, 200},
    }; // 16 is the most a sized RemoteViews takes
    private static final int WIDE_DP = 520; // two columns of cards from here
    private static final int FEED_DP = 200; // tall enough for the card feed
    private static final int FEED_W_DP = 220;
    private static final int MAX_NEWS_CARDS = 30;
    private static final int MAX_SHOW_CARDS = 12;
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
                boolean changed = WidgetStore.fetchNews(app);
                // a broadcast may not run long: the rest waits for the next one
                changed |= WidgetImages.sync(app, WidgetStore.load(app), 7_000);
                if (changed) refreshAll(app, false);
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

    /** Fetch the cards' missing pictures in the background, then redraw. */
    static void syncImages(Context ctx, long budgetMs) {
        final Context app = ctx.getApplicationContext();
        new Thread(() -> {
            WidgetStore.fetchNews(app);
            if (WidgetImages.sync(app, WidgetStore.load(app), budgetMs)) refreshAll(app, false);
        }, "widget-images").start();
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
        boolean feed = h >= FEED_DP && w >= FEED_W_DP;
        boolean grid = feed && w >= WIDE_DP;
        String pkg = ctx.getPackageName();
        RemoteViews rv = new RemoteViews(pkg, bar ? R.layout.widget_bar
                : grid ? R.layout.widget_grid : feed ? R.layout.widget_list : R.layout.widget_cover);
        header(ctx, rv, st, w >= TITLED_DP, w >= BUTTONS_DP);
        if (bar) return rv;
        if (feed) feed(ctx, rv, st, grid);
        else headlines(ctx, rv, st, h >= 170 ? 2 : 1, h < 170);
        return rv;
    }

    // --- the feed -------------------------------------------------------------

    private static final class Card {
        String route, kind, title, badge = "";
        Uri image;
        boolean video;
    }

    /** What the feed shows, in order: what was left part-way, then a video
        for every two headlines, the clips after the first few cards. */
    private static List<Card> cards(Context ctx, WidgetStore.State st) {
        List<Card> partway = new ArrayList<>(), videos = new ArrayList<>(), news = new ArrayList<>();
        for (int i = 0; i < Math.min(st.shows.size(), MAX_SHOW_CARDS); i++) {
            WidgetStore.Show s = st.shows.get(i);
            Card c = new Card();
            c.route = "#/player/" + Uri.encode(s.id);
            c.kind = s.sub;
            c.title = s.title;
            c.badge = (s.audio ? "🎧 " : "▶ ") + (s.pos > 0 ? "続きから" : "見る");
            c.image = WidgetImages.uri(ctx, WidgetImages.showKey(s));
            c.video = true;
            (s.pos > 0 ? partway : videos).add(c);
        }
        for (int i = 0; i < Math.min(st.news.size(), MAX_NEWS_CARDS); i++) {
            WidgetStore.Headline hl = st.news.get(i);
            Card c = new Card();
            c.route = "#/front/~/" + Uri.encode(hl.id);
            c.kind = (hl.urgent ? "重要 · " : "") + hl.desk;
            c.title = hl.text;
            c.image = WidgetImages.uri(ctx, WidgetImages.newsKey(hl.id));
            news.add(c);
        }
        Card clips = null;
        if (st.clips > 0) {
            clips = new Card();
            clips.route = "#/clips";
            clips.kind = "クリップ";
            clips.title = "聞いたセリフをもう一度 · " + st.clips + "本";
            clips.badge = "▶ クリップ";
            clips.image = st.clipPath.isEmpty() ? null
                    : WidgetImages.uri(ctx, WidgetImages.clipKey(st.clipPath));
            clips.video = true;
        }
        List<Card> out = new ArrayList<>(partway);
        int v = 0, n = 0;
        while (v < videos.size() || n < news.size()) {
            if (v < videos.size()) out.add(videos.get(v++));
            for (int k = 0; k < 2 && n < news.size(); k++) out.add(news.get(n++));
            if (clips != null && out.size() >= 3) {
                out.add(clips);
                clips = null;
            }
        }
        if (clips != null) out.add(clips);
        return out;
    }

    private static void feed(Context ctx, RemoteViews rv, WidgetStore.State st, boolean grid) {
        String pkg = ctx.getPackageName();
        List<Card> cards = cards(ctx, st);
        rv.setViewVisibility(R.id.w_feed, cards.isEmpty() ? View.GONE : View.VISIBLE);
        rv.setViewVisibility(R.id.w_empty, cards.isEmpty() ? View.VISIBLE : View.GONE);
        if (Build.VERSION.SDK_INT < 31) return; // collections in RemoteViews: Android 12+
        RemoteViews.RemoteCollectionItems.Builder items = new RemoteViews.RemoteCollectionItems.Builder()
                .setHasStableIds(true).setViewTypeCount(3);
        for (Card c : cards) {
            // no picture: a video keeps its (empty) frame, a story becomes its headline
            boolean pictured = c.image != null || c.video;
            RemoteViews item = new RemoteViews(pkg, !grid ? R.layout.widget_row
                    : pictured ? R.layout.widget_card : R.layout.widget_card_text);
            item.setTextViewText(R.id.w_c_kind, c.kind);
            item.setViewVisibility(R.id.w_c_kind, c.kind.isEmpty() ? View.GONE : View.VISIBLE);
            item.setTextViewText(R.id.w_c_title, c.title);
            if (!grid) item.setViewVisibility(R.id.w_c_pic, pictured ? View.VISIBLE : View.GONE);
            if (pictured) {
                // always set: the launcher recycles card views, and a card with
                // no picture yet would keep the last one's
                if (c.image != null) item.setImageViewUri(R.id.w_c_img, c.image);
                else item.setImageViewResource(R.id.w_c_img, android.R.color.transparent);
                item.setTextViewText(R.id.w_c_badge, c.badge);
                item.setViewVisibility(R.id.w_c_badge, c.badge.isEmpty() ? View.GONE : View.VISIBLE);
            }
            item.setOnClickFillInIntent(R.id.w_c, new Intent().putExtra(WidgetPlugin.EXTRA_ROUTE, c.route));
            items.addItem(c.route.hashCode(), item);
        }
        rv.setRemoteAdapter(R.id.w_feed, items.build());
        // one template for every card; the card fills in its route
        Intent open = new Intent(ctx, MainActivity.class)
                .setAction("app.fullpipe.mobile.WIDGET_ROUTE")
                .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        rv.setPendingIntentTemplate(R.id.w_feed, PendingIntent.getActivity(ctx, 1, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_MUTABLE));
    }

    /** The strip. `all`: room for every button (else ▶ and clips only). */
    private static void header(Context ctx, RemoteViews rv, WidgetStore.State st,
                               boolean titled, boolean all) {
        PassiveAudioService svc = PassiveAudioService.get();
        boolean running = svc != null && svc.isRunning();
        boolean playing = running && svc.isPlaying();
        rv.setImageViewResource(R.id.w_play, playing ? R.drawable.ic_w_pause : R.drawable.ic_w_play);

        String title, sub, open;
        if (running) {
            title = svc.currentTitle();
            sub = playing ? "再生中" : "一時停止";
            // the player picks the audio session up; a passive queue has its own tab
            open = "watch".equals(svc.getKind()) && svc.currentEpisodeId() != null
                    ? "#/player/" + Uri.encode(svc.currentEpisodeId()) : "#/listen";
        } else if (!st.tracks.isEmpty()) {
            title = st.tracks.get(WidgetStore.resumeIndex(ctx, st.tracks)).title;
            sub = "耳で聴く · " + st.tracks.size() + "本";
            open = "#/queue";
        } else {
            title = "fullPipe";
            sub = st.synced ? "聴く動画はありません" : "アプリを開いて同期";
            open = "#/queue";
        }
        if (st.todayMin >= 0) sub += " · 今日 " + st.todayMin + "分";
        rv.setTextViewText(R.id.w_title, title);
        rv.setTextViewText(R.id.w_sub, sub);
        rv.setViewVisibility(R.id.w_titles, titled ? View.VISIBLE : View.GONE);
        rv.setViewVisibility(R.id.w_gap, titled ? View.GONE : View.VISIBLE);
        rv.setViewVisibility(R.id.w_watch, all ? View.VISIBLE : View.GONE);
        rv.setViewVisibility(R.id.w_news, all ? View.VISIBLE : View.GONE);

        // ▶: straight into playback when there is something to play — the
        // service starts from the snapshot's playlist with the app closed
        boolean playable = running || !st.tracks.isEmpty();
        rv.setOnClickPendingIntent(R.id.w_play, playable ? playIntent(ctx) : route(ctx, "#/queue"));
        rv.setOnClickPendingIntent(R.id.w_titles, route(ctx, open));
        rv.setOnClickPendingIntent(R.id.w_clips, route(ctx, "#/clips"));
        rv.setOnClickPendingIntent(R.id.w_news, route(ctx, "#/front"));
        rv.setOnClickPendingIntent(R.id.w_watch, route(ctx, "#/queue"));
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
