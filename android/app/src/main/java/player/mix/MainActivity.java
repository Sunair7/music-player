package player.mix;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.MutableContextWrapper;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Bundle;
import android.provider.Settings;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.webkit.WebView;
import android.widget.FrameLayout;
import android.window.OnBackInvokedDispatcher;

/** The screen: shows the web page and asks for access to the music. */
public final class MainActivity extends Activity {
    private FrameLayout frame;
    private ValueCallback<Uri[]> chosen; // waits for the backup file the user picks

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        Web.screen = this;
        frame = new FrameLayout(this);
        frame.setBackgroundColor(Web.BACKGROUND);
        // The page draws behind the system bars, so its colours fill the whole screen.
        getWindow().setDecorFitsSystemWindows(false);
        getWindow().setNavigationBarContrastEnforced(false);
        frame.setOnApplyWindowInsetsListener((v, insets) -> {
            Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
            int keyboard = insets.getInsets(WindowInsets.Type.ime()).bottom;
            v.setPadding(bars.left, 0, bars.right, keyboard);
            float dp = getResources().getDisplayMetrics().density;
            Web.space(Math.round(bars.top / dp), keyboard > 0 ? 0 : Math.round(bars.bottom / dp));
            return WindowInsets.CONSUMED;
        });
        WebView web = Web.get(getApplicationContext());
        ((MutableContextWrapper) web.getContext()).setBaseContext(this);
        if (web.getParent() != null) ((ViewGroup) web.getParent()).removeView(web);
        frame.addView(web);
        setContentView(frame);
        // Back goes back in the page first. After that it leaves the app but keeps the music.
        getOnBackInvokedDispatcher().registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT,
                () -> Web.back(() -> moveTaskToBack(true)));
    }

    /** Lets the user pick a backup file. */
    boolean choose(ValueCallback<Uri[]> answer) {
        if (chosen != null) chosen.onReceiveValue(null);
        chosen = answer;
        // Any type: phones disagree about what a .json file is.
        startActivityForResult(new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*"), 2);
        return true;
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request != 2 || chosen == null) return;
        chosen.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result, data));
        chosen = null;
    }

    void ask() {
        requestPermissions(new String[]{Manifest.permission.READ_MEDIA_AUDIO}, 1);
    }

    @Override
    public void onRequestPermissionsResult(int request, String[] names, int[] results) {
        // After two refusals Android stops asking; then only the settings page helps.
        if (results.length > 0 && results[0] != 0 && !shouldShowRequestPermissionRationale(names[0])) {
            startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", getPackageName(), null)));
        }
        Web.send("access", 0);
    }

    @Override
    protected void onResume() {
        super.onResume();
        Web.send("access", 0);
    }

    @Override
    protected void onDestroy() {
        if (Web.screen == this) {
            Web.screen = null;
            frame.removeAllViews();
            if (isFinishing() && !PlayerService.running()) Web.close();
            else Web.leaveScreen(getApplicationContext());
        }
        super.onDestroy();
    }
}
