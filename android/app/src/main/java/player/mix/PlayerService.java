package player.mix;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.IBinder;
import android.os.PowerManager;

/** Keeps the app alive with the screen off, and shows the lock screen controls. */
public final class PlayerService extends Service {
    private static PlayerService now;
    private static String title = "", artist = "";
    private static long duration, position;
    private static boolean playing;
    private static float speed = 1;
    private static Bitmap cover;

    private MediaSession session;
    private PowerManager.WakeLock awake;
    private AudioManager audio;
    private AudioFocusRequest focus;
    private boolean interrupted; // paused by a call or another app, not by the user

    private final BroadcastReceiver unplugged = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) { Web.send("pause", 0); }
    };

    /** Called by the page whenever the song, position or play state changes. */
    static void show(Context app, String title, String artist, Bitmap cover, long duration, long position, boolean playing, float speed) {
        PlayerService.title = title;
        PlayerService.artist = artist;
        PlayerService.duration = duration;
        PlayerService.position = position;
        PlayerService.playing = playing;
        PlayerService.cover = cover;
        PlayerService.speed = speed;
        if (now != null) now.update();
        else if (playing) app.startForegroundService(new Intent(app, PlayerService.class));
    }

    static boolean running() { return now != null; }

    static void stop() { if (now != null) now.stopSelf(); }

    @Override
    public void onCreate() {
        now = this;
        audio = getSystemService(AudioManager.class);
        focus = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                .setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build())
                .setOnAudioFocusChangeListener(this::focusChanged).build();
        awake = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "mix:playing");
        getSystemService(NotificationManager.class).createNotificationChannel(
                new NotificationChannel("playing", "Playing", NotificationManager.IMPORTANCE_LOW));
        session = new MediaSession(this, "mix");
        session.setCallback(new MediaSession.Callback() {
            @Override public void onPlay() { Web.send("play", 0); }
            @Override public void onPause() { Web.send("pause", 0); }
            @Override public void onStop() { Web.send("pause", 0); }
            @Override public void onSkipToNext() { Web.send("next", 0); }
            @Override public void onSkipToPrevious() { Web.send("prev", 0); }
            @Override public void onSeekTo(long to) { Web.send("seek", to); }
        });
        session.setActive(true);
        registerReceiver(unplugged, new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY));
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int id) {
        update();
        return START_NOT_STICKY;
    }

    private void focusChanged(int change) {
        if (change == AudioManager.AUDIOFOCUS_GAIN) {
            if (interrupted) Web.send("play", 0);
        } else if (change != AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK) { // Android lowers the volume itself
            interrupted = playing && change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT;
            Web.send("pause", 0);
        }
    }

    private void update() {
        if (playing) {
            interrupted = false;
            if (!awake.isHeld()) {
                awake.acquire();
                if (audio.requestAudioFocus(focus) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) Web.send("pause", 0); // during a call
            }
        } else if (awake.isHeld()) {
            awake.release();
            if (!interrupted) audio.abandonAudioFocusRequest(focus);
        }
        session.setMetadata(new MediaMetadata.Builder()
                .putString(MediaMetadata.METADATA_KEY_TITLE, title)
                .putString(MediaMetadata.METADATA_KEY_ARTIST, artist)
                .putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, cover)
                .putLong(MediaMetadata.METADATA_KEY_DURATION, duration).build());
        session.setPlaybackState(new PlaybackState.Builder()
                .setActions(PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE | PlaybackState.ACTION_PLAY_PAUSE
                        | PlaybackState.ACTION_SKIP_TO_NEXT | PlaybackState.ACTION_SKIP_TO_PREVIOUS | PlaybackState.ACTION_SEEK_TO)
                .setState(playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED, position, speed).build());
        foreground(); // also refreshes the notification
    }

    private void foreground() {
        startForeground(1, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
    }

    private Notification notification() {
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
        // The buttons come from the playback state on Android 13 and newer.
        return new Notification.Builder(this, "playing")
                .setSmallIcon(R.drawable.note).setContentTitle(title).setContentText(artist).setContentIntent(open)
                .setOngoing(playing)
                .setStyle(new Notification.MediaStyle().setMediaSession(session.getSessionToken())).build();
    }

    /** The user swiped the app away. */
    @Override
    public void onTaskRemoved(Intent intent) {
        stopSelf();
    }

    @Override
    public void onDestroy() {
        now = null;
        unregisterReceiver(unplugged);
        audio.abandonAudioFocusRequest(focus);
        if (awake.isHeld()) awake.release();
        session.release();
        if (Web.screen == null) Web.close();
        else Web.send("pause", 0);
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }
}
