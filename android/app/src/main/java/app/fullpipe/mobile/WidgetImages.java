package app.fullpipe.mobile;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.MediaMetadataRetriever;
import android.net.Uri;
import android.os.Build;
import android.os.SystemClock;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.security.MessageDigest;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * The pictures on the widget's cards, kept as small 16:9 JPEGs in
 * files/widget_img and served to the launcher by WidgetImageProvider.
 *   video  YouTube's own thumbnail, else a frame of the file on the phone —
 *          at the resume point when it is part-way, so the card shows where
 *          you were
 *   news   the server's picture for the story (GET /thumb/<id>)
 *   clips  a frame of one offline clip
 * Everything is fetched once and then works offline; what could not be had
 * is asked again half an hour later at the earliest.
 */
final class WidgetImages {
    static final String AUTHORITY = "app.fullpipe.mobile.widgetimg";
    private static final int W = 640, H = 360;
    private static final long RETRY_MS = 30 * 60_000L;
    private static final long KEEP_MS = 3 * 24 * 3600_000L;

    private static final Map<String, Long> failed = new ConcurrentHashMap<>();
    private static final AtomicBoolean busy = new AtomicBoolean();

    private WidgetImages() {
    }

    static File dir(Context ctx) {
        return new File(ctx.getFilesDir(), "widget_img");
    }

    private static String hash(String s) {
        try {
            byte[] d = MessageDigest.getInstance("MD5").digest(s.getBytes("UTF-8"));
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < 8; i++) sb.append(String.format("%02x", d[i]));
            return sb.toString();
        } catch (Exception e) {
            return Integer.toHexString(s.hashCode());
        }
    }

    static String showKey(WidgetStore.Show s) {
        // a part-way file without a ready-made thumbnail: a new frame as it moves on
        return "v_" + hash(s.id + (s.thumb.isEmpty() && s.pos > 0 ? "@" + (s.pos / 120) : ""));
    }

    static String newsKey(String id) {
        return "n_" + hash(id);
    }

    static String clipKey(String path) {
        return "c_" + hash(path);
    }

    /** The picture's address for a card, or null while there is none. */
    static Uri uri(Context ctx, String key) {
        if (!new File(dir(ctx), key + ".jpg").isFile()) return null;
        return new Uri.Builder().scheme("content").authority(AUTHORITY).appendPath(key + ".jpg").build();
    }

    /**
     * Fetch what the feed's cards are missing (blocking — off the main
     * thread), for at most `budgetMs`. True when a picture was added.
     */
    static boolean sync(Context ctx, WidgetStore.State st, long budgetMs) {
        if (!busy.compareAndSet(false, true)) return false;
        try {
            long until = SystemClock.elapsedRealtime() + budgetMs;
            File dir = dir(ctx);
            dir.mkdirs();
            Set<String> wanted = new HashSet<>();
            boolean added = false;

            for (WidgetStore.Show s : st.shows) {
                String key = showKey(s);
                wanted.add(key);
                if (!due(dir, key) || SystemClock.elapsedRealtime() > until) continue;
                Bitmap b = null;
                if (!s.thumb.isEmpty()) {
                    b = download(s.thumb.replace("hqdefault", "maxresdefault"));
                    if (b == null) b = download(s.thumb);
                }
                if (b == null && !s.path.isEmpty()) b = frame(s.path, s.pos);
                added |= store(dir, key, b);
            }
            if (!st.clipPath.isEmpty()) {
                String key = clipKey(st.clipPath);
                wanted.add(key);
                if (due(dir, key)) added |= store(dir, key, frame(st.clipPath, 1));
            }
            for (WidgetStore.Headline h : st.news) {
                String key = newsKey(h.id);
                wanted.add(key);
                if (h.image == 0 || st.serverUrl.isEmpty()) continue;
                if (!due(dir, key) || SystemClock.elapsedRealtime() > until) continue;
                String url = st.serverUrl + "/thumb/" + URLEncoder.encode(h.id, "UTF-8")
                        + (st.token.isEmpty() ? "" : "?t=" + URLEncoder.encode(st.token, "UTF-8"));
                added |= store(dir, key, download(url));
            }
            prune(dir, wanted);
            return added;
        } catch (Exception e) {
            return false;
        } finally {
            busy.set(false);
        }
    }

    private static boolean due(File dir, String key) {
        if (new File(dir, key + ".jpg").isFile()) return false;
        Long at = failed.get(key);
        return at == null || System.currentTimeMillis() - at > RETRY_MS;
    }

    /** Only our own cache: pictures no card asks for any more, after a few days. */
    private static void prune(File dir, Set<String> wanted) {
        File[] files = dir.listFiles();
        if (files == null) return;
        long now = System.currentTimeMillis();
        for (File f : files) {
            String n = f.getName();
            String key = n.endsWith(".jpg") ? n.substring(0, n.length() - 4) : n;
            if (!wanted.contains(key) && now - f.lastModified() > KEEP_MS) f.delete();
        }
    }

    private static boolean store(File dir, String key, Bitmap src) {
        if (src == null) {
            android.util.Log.i("FullpipeWidget", "no picture for " + key);
            failed.put(key, System.currentTimeMillis());
            return false;
        }
        try {
            Bitmap b = crop(src);
            File tmp = new File(dir, key + ".tmp");
            try (FileOutputStream out = new FileOutputStream(tmp)) {
                b.compress(Bitmap.CompressFormat.JPEG, 82, out);
            }
            return tmp.renameTo(new File(dir, key + ".jpg"));
        } catch (Exception e) {
            failed.put(key, System.currentTimeMillis());
            return false;
        }
    }

    /** 16:9, at most W wide. A tall picture keeps its upper part (faces). */
    private static Bitmap crop(Bitmap b) {
        int w = b.getWidth(), h = b.getHeight();
        int cw = w, ch = Math.round(w * 9f / 16f);
        if (ch > h) {
            ch = h;
            cw = Math.round(h * 16f / 9f);
        }
        int x = (w - cw) / 2;
        int y = Math.round((h - ch) * (h > w ? 0.2f : 0.5f));
        Bitmap c = Bitmap.createBitmap(b, x, y, Math.max(1, cw), Math.max(1, ch));
        if (c.getWidth() <= W) return c;
        return Bitmap.createScaledBitmap(c, W, H, true);
    }

    private static Bitmap download(String url) {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(url).openConnection();
            c.setConnectTimeout(3000);
            c.setReadTimeout(6000);
            int code = c.getResponseCode();
            if (code != 200) {
                android.util.Log.i("FullpipeWidget", "picture fetch: HTTP " + code);
                return null;
            }
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            try (InputStream in = c.getInputStream()) {
                byte[] chunk = new byte[16384];
                for (int n; (n = in.read(chunk)) > 0; ) {
                    buf.write(chunk, 0, n);
                    if (buf.size() > 6_000_000) return null;
                }
            }
            byte[] data = buf.toByteArray();
            BitmapFactory.Options o = new BitmapFactory.Options();
            o.inJustDecodeBounds = true;
            BitmapFactory.decodeByteArray(data, 0, data.length, o);
            if (o.outWidth < 200) return null; // YouTube's "no such size" stub
            o.inJustDecodeBounds = false;
            o.inSampleSize = 1;
            while (o.outWidth / (o.inSampleSize * 2) >= W) o.inSampleSize *= 2;
            return BitmapFactory.decodeByteArray(data, 0, data.length, o);
        } catch (Exception e) {
            android.util.Log.w("FullpipeWidget", "picture fetch failed: " + e);
            return null;
        } finally {
            if (c != null) c.disconnect();
        }
    }

    /** A frame of a video on the phone: at `posSec`, or a fifth of the way
        in when it has not been started (past the titles, before spoilers). */
    private static Bitmap frame(String path, long posSec) {
        if (!new File(path).canRead()) return null;
        MediaMetadataRetriever r = new MediaMetadataRetriever();
        try {
            r.setDataSource(path);
            long us = posSec * 1_000_000L;
            if (posSec <= 0) {
                String d = r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION);
                us = d != null ? Long.parseLong(d) * 200L : 60_000_000L; // ms → 20 % in µs
            }
            if (Build.VERSION.SDK_INT >= 27)
                return r.getScaledFrameAtTime(us, MediaMetadataRetriever.OPTION_CLOSEST_SYNC, W, H);
            return r.getFrameAtTime(us, MediaMetadataRetriever.OPTION_CLOSEST_SYNC);
        } catch (Exception e) {
            android.util.Log.w("FullpipeWidget", "no frame from " + path + ": " + e);
            return null;
        } finally {
            try {
                r.release();
            } catch (Exception ignored) {
            }
        }
    }
}
