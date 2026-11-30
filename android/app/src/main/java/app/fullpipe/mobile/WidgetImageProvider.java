package app.fullpipe.mobile;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;

import java.io.File;
import java.io.FileNotFoundException;

/**
 * Hands the home-screen widget's card pictures to the launcher. A widget is
 * drawn in the launcher's process, which cannot read this app's files — and
 * bitmaps inside the RemoteViews would blow the binder limit with a whole
 * feed of cards — so each picture is a small JPEG in files/widget_img
 * (WidgetImages) and the card carries its content:// address. Read-only,
 * that one directory, names of our own making only.
 */
public class WidgetImageProvider extends ContentProvider {

    @Override
    public boolean onCreate() {
        return true;
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        String name = uri.getLastPathSegment();
        if (name == null || !name.matches("[a-z0-9_]+\\.jpg") || getContext() == null)
            throw new FileNotFoundException(String.valueOf(uri));
        File f = new File(WidgetImages.dir(getContext()), name);
        if (!f.isFile()) throw new FileNotFoundException(String.valueOf(uri));
        return ParcelFileDescriptor.open(f, ParcelFileDescriptor.MODE_READ_ONLY);
    }

    @Override
    public String getType(Uri uri) {
        return "image/jpeg";
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] args, String sort) {
        return null;
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        return null;
    }

    @Override
    public int delete(Uri uri, String selection, String[] args) {
        return 0;
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] args) {
        return 0;
    }
}
