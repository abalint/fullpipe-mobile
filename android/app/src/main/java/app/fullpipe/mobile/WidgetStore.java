package app.fullpipe.mobile;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * What the home-screen widget knows. The webview hands over a snapshot
 * (widget.ts → WidgetPlugin.update) because everything it shows lives in the
 * page's localStorage; the widget also re-reads the day's edition from the
 * server by itself, so the headlines are today's even when the app has not
 * been opened since the night run.
 */
final class WidgetStore {
    private static final String PREFS = "fp_widget";
    private static final String SNAPSHOT = "snapshot";
    private static final String NEWS_LIVE = "news_live";
    private static final String NEWS_TRIED_AT = "news_tried_at";
    private static final String TICK = "tick";
    private static final long NEWS_EVERY_MS = 20 * 60_000L;

    static final class Headline {
        String id, text, desk;
        boolean urgent;
        int image = -1; // the server has a picture: 1 yes · 0 no · -1 not known
    }

    static final class Show {
        String id, title, sub;
        String path = "", thumb = "";
        long pos; // resume point, seconds
        boolean audio;
    }

    static final class State {
        boolean synced; // the app has handed over a snapshot at least once
        final List<Headline> news = new ArrayList<>();
        final List<Show> shows = new ArrayList<>();
        final List<PassiveAudioService.Track> tracks = new ArrayList<>();
        float speed = 1f;
        int clips;
        String clipPath = "";
        String serverUrl = "", token = "";
        int todayMin = -1; // -1: nothing known for today
        int tick;
    }

    private WidgetStore() {
    }

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static void saveSnapshot(Context ctx, String json) {
        prefs(ctx).edit().putString(SNAPSHOT, json).apply();
    }

    /** A new starting headline for the rotation. */
    static void bumpTick(Context ctx) {
        SharedPreferences p = prefs(ctx);
        p.edit().putInt(TICK, (p.getInt(TICK, 0) + 1) % 100_000).apply();
    }

    private static JSONObject json(String s) {
        if (s == null) return null;
        try {
            return new JSONObject(s);
        } catch (Exception e) {
            return null;
        }
    }

    static State load(Context ctx) {
        SharedPreferences p = prefs(ctx);
        State st = new State();
        st.tick = p.getInt(TICK, 0);
        JSONObject snap = json(p.getString(SNAPSHOT, null));
        if (snap == null) return st;
        st.synced = true;
        st.clips = snap.optInt("clips", 0);
        st.clipPath = snap.optString("clipPath", "");
        JSONObject server = snap.optJSONObject("server");
        if (server != null) {
            st.serverUrl = server.optString("url", "");
            st.token = server.optString("token", "");
        }
        String today = new SimpleDateFormat("yyyy-MM-dd", Locale.US).format(new Date());
        if (today.equals(snap.optString("day"))) st.todayMin = snap.optInt("todaySecs", 0) / 60;

        JSONObject listen = snap.optJSONObject("audio");
        if (listen != null) {
            st.speed = (float) listen.optDouble("speed", 1.0);
            JSONArray ts = listen.optJSONArray("tracks");
            for (int i = 0; ts != null && i < ts.length(); i++) {
                JSONObject t = ts.optJSONObject(i);
                if (t == null || t.optString("path").isEmpty()) continue;
                st.tracks.add(new PassiveAudioService.Track(t.optString("path"),
                        t.optString("title"), t.optString("episodeId"), t.optLong("startMs", 0)));
            }
        }
        JSONArray shows = snap.optJSONArray("shows");
        for (int i = 0; shows != null && i < shows.length(); i++) {
            JSONObject s = shows.optJSONObject(i);
            if (s == null) continue;
            Show show = new Show();
            show.id = s.optString("id");
            show.title = s.optString("title");
            show.sub = s.optString("sub");
            show.path = s.optString("path", "");
            show.thumb = s.optString("thumb", "");
            show.pos = s.optLong("pos", 0);
            show.audio = s.optBoolean("audio");
            st.shows.add(show);
        }

        // headlines: the widget's own pull when it is of a newer (or the same)
        // edition, else what the app last had; minus everything opened/swiped
        Set<String> seen = new HashSet<>();
        JSONArray seenArr = snap.optJSONArray("seen");
        for (int i = 0; seenArr != null && i < seenArr.length(); i++) seen.add(seenArr.optString(i));
        JSONObject appNews = snap.optJSONObject("news");
        JSONObject live = json(p.getString(NEWS_LIVE, null));
        String appDate = appNews != null ? appNews.optString("date", "") : "";
        boolean useLive = live != null && live.optString("date", "").compareTo(appDate) >= 0
                && live.optString("at", "").compareTo(snap.optString("at", "")) > 0;
        JSONArray items = useLive ? live.optJSONArray("items")
                : appNews != null ? appNews.optJSONArray("items") : null;
        // which stories have a picture: whichever side has heard so
        Set<String> pictured = new HashSet<>();
        for (JSONObject side : new JSONObject[]{live, appNews}) {
            JSONArray arr = side != null ? side.optJSONArray("items") : null;
            for (int i = 0; arr != null && i < arr.length(); i++) {
                JSONObject it = arr.optJSONObject(i);
                if (it != null && it.optBoolean("image")) pictured.add(it.optString("id"));
            }
        }
        for (int i = 0; items != null && i < items.length(); i++) {
            JSONObject it = items.optJSONObject(i);
            if (it == null || seen.contains(it.optString("id"))) continue;
            Headline h = new Headline();
            h.id = it.optString("id");
            h.text = it.optString("headline");
            h.desk = it.optString("desk");
            h.urgent = it.optBoolean("urgent");
            h.image = pictured.contains(h.id) ? 1 : it.isNull("image") ? -1 : 0;
            if (!h.text.isEmpty()) st.news.add(h);
        }
        return st;
    }

    /** What the widget's play button starts: the watch queue's audio
        content (the snapshot's playlist), picked up at the episode last
        loaded. Active listening — logged as watching, like the player's 🎧. */
    static PassiveAudioService.Load audioLoad(Context ctx) {
        State st = load(ctx);
        List<PassiveAudioService.Track> tracks = new ArrayList<>();
        for (PassiveAudioService.Track t : st.tracks) {
            if (new java.io.File(t.path).canRead()) tracks.add(t);
        }
        if (tracks.isEmpty()) return null;
        return new PassiveAudioService.Load(tracks, resumeIndex(ctx, tracks), st.speed, 0, "watch");
    }

    static int resumeIndex(Context ctx, List<PassiveAudioService.Track> tracks) {
        String last = ctx.getSharedPreferences(PassiveAudioService.POSITIONS_PREFS, Context.MODE_PRIVATE)
                .getString(PassiveAudioService.LAST_EPISODE_KEY, null);
        for (int i = 0; last != null && i < tracks.size(); i++) {
            if (last.equals(tracks.get(i).episodeId)) return i;
        }
        return 0;
    }

    /** Pull the latest edition straight from the server (blocking — call off
        the main thread). True when the stored headlines changed. Quiet on
        every failure: the tailnet may simply be down. */
    static boolean fetchNews(Context ctx) {
        SharedPreferences p = prefs(ctx);
        long now = System.currentTimeMillis();
        if (now - p.getLong(NEWS_TRIED_AT, 0) < NEWS_EVERY_MS) return false;
        JSONObject snap = json(p.getString(SNAPSHOT, null));
        JSONObject server = snap != null ? snap.optJSONObject("server") : null;
        String base = server != null ? server.optString("url", "") : "";
        if (base.isEmpty()) return false;
        p.edit().putLong(NEWS_TRIED_AT, now).apply();
        HttpURLConnection c = null;
        try {
            String token = server.optString("token", "");
            String url = base + "/frontpage"
                    + (token.isEmpty() ? "" : "?t=" + URLEncoder.encode(token, "UTF-8"));
            c = (HttpURLConnection) new URL(url).openConnection();
            c.setConnectTimeout(3000);
            c.setReadTimeout(4000);
            if (c.getResponseCode() != 200) return false;
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            try (InputStream in = c.getInputStream()) {
                byte[] chunk = new byte[8192];
                for (int n; (n = in.read(chunk)) > 0; ) buf.write(chunk, 0, n);
            }
            JSONObject edition = new JSONObject(buf.toString("UTF-8"));
            JSONArray in = edition.optJSONArray("items");
            JSONArray urgent = new JSONArray();
            JSONArray rest = new JSONArray();
            for (int i = 0; in != null && i < in.length(); i++) {
                JSONObject it = in.optJSONObject(i);
                if (it == null || it.optBoolean("read") || it.optBoolean("dismissed")) continue;
                JSONObject h = new JSONObject();
                h.put("id", it.optString("id"));
                h.put("headline", it.optString("headline"));
                String label = it.isNull("desk_label") ? "" : it.optString("desk_label");
                h.put("desk", label.isEmpty() ? it.optString("desk") : label);
                h.put("urgent", it.optBoolean("urgent"));
                h.put("image", it.isNull("image") ? JSONObject.NULL : it.optBoolean("image"));
                (it.optBoolean("urgent") ? urgent : rest).put(h);
            }
            JSONArray out = new JSONArray();
            for (int i = 0; i < urgent.length() && out.length() < 40; i++) out.put(urgent.get(i));
            for (int i = 0; i < rest.length() && out.length() < 40; i++) out.put(rest.get(i));
            JSONObject live = new JSONObject();
            live.put("date", edition.optString("date", ""));
            live.put("at", new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US) {
                {
                    setTimeZone(java.util.TimeZone.getTimeZone("UTC"));
                }
            }.format(new Date()));
            live.put("items", out);
            String next = live.toString();
            JSONObject prev = json(p.getString(NEWS_LIVE, null));
            boolean changed = prev == null
                    || !String.valueOf(prev.optJSONArray("items")).equals(out.toString());
            p.edit().putString(NEWS_LIVE, next).apply();
            return changed;
        } catch (Exception e) {
            return false;
        } finally {
            if (c != null) c.disconnect();
        }
    }
}
