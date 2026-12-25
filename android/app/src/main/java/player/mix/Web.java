package player.mix;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.ContentUris;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.MutableContextWrapper;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.net.Uri;
import android.provider.MediaStore;
import android.provider.MediaStore.Audio.Media;
import android.util.Size;
import android.webkit.JavascriptInterface;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** The web page that plays the music. It lives apart from the screen, so Android may drop the screen while music plays. */
@SuppressLint("StaticFieldLeak") // it only holds a screen while that screen is open
final class Web {
    private static final String HOST = "appassets.androidplatform.net"; // reserved by Google for files inside apps
    static final int BACKGROUND = 0xFF15161B;
    private static final int OPENING = 1_200_000; // bytes; half a minute of music or more
    private static WebView view;
    private static volatile int top, bottom; // space the system bars take, for the page
    static MainActivity screen;

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"}) // only this app's own pages are loaded
    static WebView get(Context app) {
        if (view != null) return view;
        view = new WebView(new MutableContextWrapper(app));
        view.getSettings().setJavaScriptEnabled(true);
        view.getSettings().setDomStorageEnabled(true);
        view.getSettings().setMediaPlaybackRequiresUserGesture(false);
        // Keep the page as important as the app itself while the screen is off.
        view.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        view.setBackgroundColor(BACKGROUND);
        view.setOverScrollMode(WebView.OVER_SCROLL_NEVER);
        view.setWebViewClient(new Files(app));
        view.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView web, ValueCallback<Uri[]> answer, FileChooserParams wanted) {
                return screen != null && screen.choose(answer);
            }
        });
        view.addJavascriptInterface(new Bridge(app), "Phone");
        view.loadUrl("https://" + HOST + "/index.html");
        return view;
    }

    /** Sends a command to the page. Call it on the main thread. */
    static void send(String command, long value) {
        if (view != null) view.evaluateJavascript("fromPhone('" + command + "'," + value + ")", null);
    }

    static void space(int above, int below) {
        top = above;
        bottom = below;
        send("top", above);
        send("bottom", below);
    }

    /** Goes one step back in the page, or runs `leave` if there is none. */
    static void back(Runnable leave) {
        if (view == null) leave.run();
        else view.evaluateJavascript("phoneBack()", done -> { if (!"true".equals(done)) leave.run(); });
    }

    private static Bitmap picture(Context app, long id) throws IOException {
        return app.getContentResolver().loadThumbnail(ContentUris.withAppendedId(Media.EXTERNAL_CONTENT_URI, id), new Size(512, 512), null);
    }

    /** The screen is going away; the page goes on without it. */
    static void leaveScreen(Context app) {
        if (view != null) ((MutableContextWrapper) view.getContext()).setBaseContext(app);
    }

    static void close() {
        if (view == null) return;
        view.destroy();
        view = null;
    }

    /** Serves the packed pages, the songs and their covers. From the internet, only the lyrics service is allowed. */
    private static final class Files extends WebViewClient {
        private final Context app;

        Files(Context app) { this.app = app; }

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView web, WebResourceRequest request) {
            Uri url = request.getUrl();
            String path = url.getPath() == null ? "" : url.getPath().substring(1);
            try {
                if ("https".equals(url.getScheme()) && "lrclib.net".equals(url.getHost())) return null;
                if ("blob".equals(url.getScheme())) return null;
                if (!HOST.equals(url.getHost())) return problem(403, "Forbidden");
                if (path.startsWith("song/")) {
                    Uri song = ContentUris.withAppendedId(Media.EXTERNAL_CONTENT_URI, Long.parseLong(path.substring(5)));
                    InputStream file = app.getContentResolver().openInputStream(song);
                    if (url.getQuery() != null) file = opening(file);
                    return new WebResourceResponse("audio/mpeg", null, file);
                }
                if (path.startsWith("cover/")) {
                    ByteArrayOutputStream picture = new ByteArrayOutputStream();
                    picture(app, Long.parseLong(path.substring(6))).compress(Bitmap.CompressFormat.JPEG, 85, picture);
                    return new WebResourceResponse("image/jpeg", null, new ByteArrayInputStream(picture.toByteArray()));
                }
                return new WebResourceResponse(type(path), "utf-8", app.getAssets().open(path));
            } catch (SecurityException e) {
                return problem(403, "Forbidden");
            } catch (IOException | NumberFormatException e) {
                return problem(404, "Not Found");
            }
        }

        /** The first part of the music, without the tags before it: they may hold a large picture. */
        private static InputStream opening(InputStream file) throws IOException {
            try (file) {
                byte[] head = file.readNBytes(10);
                if (head.length == 10 && head[0] == 'I' && head[1] == 'D' && head[2] == '3') {
                    file.skip((head[6] & 127) << 21 | (head[7] & 127) << 14 | (head[8] & 127) << 7 | head[9] & 127);
                    head = new byte[0];
                }
                ByteArrayOutputStream start = new ByteArrayOutputStream();
                start.write(head);
                start.write(file.readNBytes(OPENING));
                return new ByteArrayInputStream(start.toByteArray());
            }
        }

        private static WebResourceResponse problem(int code, String reason) {
            return new WebResourceResponse("text/plain", "utf-8", code, reason, Map.of(), new ByteArrayInputStream(new byte[0]));
        }

        private static String type(String path) {
            if (path.endsWith(".html")) return "text/html";
            if (path.endsWith(".js")) return "text/javascript";
            if (path.endsWith(".css")) return "text/css";
            return "application/octet-stream";
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView web, WebResourceRequest request) {
            Uri url = request.getUrl();
            if (HOST.equals(url.getHost())) return false;
            if ("https".equals(url.getScheme()) && "genius.com".equals(url.getHost()) && screen != null) {
                try {
                    screen.startActivity(new Intent(Intent.ACTION_VIEW, url));
                } catch (android.content.ActivityNotFoundException e) { /* no browser on this phone */ }
            }
            return true;
        }

        // Without this, Android would close the whole app when the page runs out of memory.
        @Override
        public boolean onRenderProcessGone(WebView web, RenderProcessGoneDetail detail) {
            PlayerService.stop();
            if (screen != null) screen.finishAndRemoveTask();
            close();
            return true;
        }
    }

    /** What the page may ask of the phone. These methods run on a thread of the web view. */
    private static final class Bridge {
        private final Context app;
        private final ExecutorService line = Executors.newSingleThreadExecutor(); // keeps the updates in order
        private long shown = -1;
        private Bitmap cover;

        Bridge(Context app) { this.app = app; }

        @JavascriptInterface
        public boolean allowed() {
            return app.checkSelfPermission(Manifest.permission.READ_MEDIA_AUDIO) == PackageManager.PERMISSION_GRANTED;
        }

        @JavascriptInterface
        public void ask() {
            app.getMainExecutor().execute(() -> { if (screen != null) screen.ask(); });
        }

        @JavascriptInterface
        public int top() { return top; }

        @JavascriptInterface
        public int bottom() { return bottom; }

        /** Writes the backup to Downloads. No permission is needed for the app's own files there. */
        @JavascriptInterface
        public boolean saveBackup(String name, String text) {
            ContentValues file = new ContentValues();
            file.put(MediaStore.Downloads.DISPLAY_NAME, name);
            file.put(MediaStore.Downloads.MIME_TYPE, "application/json");
            try {
                Uri place = app.getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, file);
                if (place == null) return false;
                try (OutputStream out = app.getContentResolver().openOutputStream(place)) {
                    out.write(text.getBytes(StandardCharsets.UTF_8));
                }
                return true;
            } catch (Exception e) {
                return false;
            }
        }

        @JavascriptInterface
        public String songs() throws Exception {
            JSONArray list = new JSONArray();
            String[] columns = {Media._ID, Media.DISPLAY_NAME, Media.TITLE, Media.ARTIST, Media.ALBUM, Media.SIZE, Media.RELATIVE_PATH,
                    Media.TRACK, Media.DURATION};
            // Sound effects are smaller than 1 MB; ringtones and recordings are not music.
            try (Cursor row = app.getContentResolver().query(Media.EXTERNAL_CONTENT_URI, columns, Media.SIZE + " >= 1000000 AND " + Media.IS_MUSIC + " != 0", null, null)) {
                while (row != null && row.moveToNext()) {
                    list.put(new JSONObject()
                            .put("id", row.getLong(0)).put("name", row.getString(1)).put("title", row.getString(2))
                            .put("artist", row.getString(3)).put("album", row.getString(4)).put("size", row.getLong(5))
                            .put("folder", row.isNull(6) ? "" : row.getString(6)).put("track", row.getInt(7))
                            .put("length", row.getLong(8) / 1000.0));
                }
            }
            return list.toString();
        }

        @JavascriptInterface
        public void show(double song, String title, String artist, double duration, double position, boolean playing, double speed) {
            line.execute(() -> {
                if (shown != (long) song) {
                    shown = (long) song;
                    try { cover = picture(app, shown); } catch (IOException | RuntimeException e) { cover = null; }
                }
                Bitmap picture = cover;
                app.getMainExecutor().execute(() -> PlayerService.show(app, title, artist, picture, (long) duration, (long) position, playing, (float) speed));
            });
        }
    }
}
