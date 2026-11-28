package com.nexternconsultancy.nextspace;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.media.Ringtone;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;

/**
 * Rings like a phone call while Nextspace is open: the phone's own ringtone, looping, plus
 * vibration, following the ringer switch (silent: nothing, vibrate: vibration only). When the
 * app is closed the incoming-call notification rings instead (see CallNotifications).
 */
final class CallRinger {
    private static final long MAX_RING_MS = 90_000;
    private static final long[] PATTERN = { 0, 700, 250, 700, 350, 1100, 1200 };
    private static final Handler main = new Handler(Looper.getMainLooper());
    private static Ringtone ringtone;
    private static Vibrator vibrator;
    private static String ringingFor = "";

    private CallRinger() {}

    static synchronized void start(Context context, String callId) {
        if (callId == null || callId.isEmpty()) return;
        if (callId.equals(ringingFor)) return;
        stop();
        ringingFor = callId;
        Context app = context.getApplicationContext();
        AudioManager audio = (AudioManager) app.getSystemService(Context.AUDIO_SERVICE);
        int mode = audio == null ? AudioManager.RINGER_MODE_NORMAL : audio.getRingerMode();

        if (mode == AudioManager.RINGER_MODE_NORMAL) {
            try {
                Uri uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE);
                ringtone = RingtoneManager.getRingtone(app, uri);
                if (ringtone != null) {
                    ringtone.setAudioAttributes(new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build());
                    if (Build.VERSION.SDK_INT >= 28) ringtone.setLooping(true);
                    ringtone.play();
                }
            } catch (RuntimeException ignored) {
                ringtone = null;
            }
        }

        if (mode != AudioManager.RINGER_MODE_SILENT) {
            try {
                vibrator = Build.VERSION.SDK_INT >= 31
                    ? ((VibratorManager) app.getSystemService(Context.VIBRATOR_MANAGER_SERVICE)).getDefaultVibrator()
                    : (Vibrator) app.getSystemService(Context.VIBRATOR_SERVICE);
                if (vibrator != null && vibrator.hasVibrator()) {
                    if (Build.VERSION.SDK_INT >= 26) vibrator.vibrate(VibrationEffect.createWaveform(PATTERN, 0));
                    else vibrator.vibrate(PATTERN, 0);
                }
            } catch (RuntimeException ignored) {
                vibrator = null;
            }
        }

        // Older Android can't loop a Ringtone: start it again whenever it finishes.
        if (Build.VERSION.SDK_INT < 28) keepRinging(callId);
        main.postDelayed(() -> stop(callId), MAX_RING_MS);
    }

    private static void keepRinging(String callId) {
        main.postDelayed(() -> {
            synchronized (CallRinger.class) {
                if (!callId.equals(ringingFor) || ringtone == null) return;
                if (!ringtone.isPlaying()) ringtone.play();
            }
            keepRinging(callId);
        }, 1000);
    }

    /** Stop ringing for this call (no-op if another call is ringing). */
    static synchronized void stop(String callId) {
        if (callId == null || callId.equals(ringingFor)) stop();
    }

    static synchronized void stop() {
        ringingFor = "";
        if (ringtone != null) {
            try { ringtone.stop(); } catch (RuntimeException ignored) { }
            ringtone = null;
        }
        if (vibrator != null) {
            try { vibrator.cancel(); } catch (RuntimeException ignored) { }
            vibrator = null;
        }
    }
}
