package app.fullpipe.mobile;

import android.content.Intent;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;

/**
 * Launches a game (games.ts). The engine is an optional local module
 * (../gameEngine): without it the app builds the same and available() is false.
 */
@CapacitorPlugin(name = "Game")
public class GamePlugin extends Plugin {
    private static final String ACTIVITY = "app.fullpipe.game.GameActivity";

    private File dir(String slug) {
        if (slug == null || !slug.matches("[a-z0-9][a-z0-9-]*")) return null;
        File ext = getContext().getExternalFilesDir(null);
        return ext == null ? null : new File(ext, "games/" + slug);
    }

    /** {engine, dir, files: [{name, size}]} — what is on the phone for this game. */
    @PluginMethod
    public void state(PluginCall call) {
        File d = dir(call.getString("slug"));
        if (d == null) { call.reject("bad game id"); return; }
        JSObject o = new JSObject();
        boolean engine;
        try { Class.forName(ACTIVITY); engine = true; } catch (ClassNotFoundException e) { engine = false; }
        o.put("engine", engine);
        o.put("dir", d.getAbsolutePath());
        JSArray files = new JSArray();
        d.mkdirs();   // the app must own the folder: the game keeps its saves in it
        File[] list = d.listFiles(File::isFile);
        if (list != null) for (File f : list) files.put(new JSObject().put("name", f.getName()).put("size", f.length()));
        o.put("files", files);
        call.resolve(o);
    }

    @PluginMethod
    public void launch(PluginCall call) {
        File d = dir(call.getString("slug"));
        if (d == null || !d.isDirectory()) { call.reject("the game's files are not on this phone"); return; }
        try {
            getActivity().startActivity(new Intent(getContext(), Class.forName(ACTIVITY))
                    .putExtra("data", d.getAbsolutePath()).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            call.resolve();
        } catch (ClassNotFoundException e) { call.reject("this build has no game engine"); }
    }
}
