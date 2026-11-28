package com.nexternconsultancy.nextspace;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.os.Build;
import androidx.core.app.NotificationCompat;
import androidx.core.app.Person;
import androidx.core.graphics.drawable.IconCompat;

final class CallNotifications {
    private static final String CALLS = "nextspace_incoming_calls";
    private static final String ONGOING_CALLS = "nextspace_ongoing_calls";
    private static final String MESSAGES = "nextspace_notifications";
    private CallNotifications() {}

    static int id(String callId) { return 41000 + Math.abs(callId.hashCode() % 20000); }

    private static void channels(Context context) {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        NotificationChannel calls = new NotificationChannel(CALLS, "Incoming calls", NotificationManager.IMPORTANCE_HIGH);
        calls.setDescription("Incoming Nextspace voice and video calls");
        calls.setVibrationPattern(new long[] { 0, 700, 250, 700, 350, 1100 });
        calls.enableVibration(true);
        calls.setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE), new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE).build());
        manager.createNotificationChannel(calls);
        NotificationChannel ongoing = new NotificationChannel(ONGOING_CALLS, "Ongoing calls", NotificationManager.IMPORTANCE_LOW);
        ongoing.setDescription("Calls currently active in Nextspace");
        ongoing.setSound(null, null);
        ongoing.enableVibration(false);
        ongoing.setShowBadge(false);
        manager.createNotificationChannel(ongoing);
        manager.createNotificationChannel(new NotificationChannel(MESSAGES, "Nextspace notifications", NotificationManager.IMPORTANCE_DEFAULT));
    }

    private static PendingIntent backgroundAction(Context context, String callId, String action, int offset) {
        Intent intent = new Intent(context, CallActionReceiver.class)
            .setAction("com.nexternconsultancy.nextspace.CALL_" + action.toUpperCase())
            .putExtra("nextspace_call_action", action).putExtra("nextspace_call_id", callId);
        return PendingIntent.getBroadcast(context, id(callId) + offset, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private static PendingIntent open(Context context, String callId, String action, int offset) {
        Intent intent = new Intent(context, MainActivity.class)
            .setAction("com.nexternconsultancy.nextspace.CALL_" + action.toUpperCase())
            .putExtra("nextspace_call_action", action).putExtra("nextspace_call_id", callId)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return PendingIntent.getActivity(context, id(callId) + offset, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    static void incoming(Context context, String callId, String title, String body) {
        channels(context);
        // Android 12+ blocks notification trampolines (a BroadcastReceiver starting an
        // Activity). Accept must therefore target MainActivity directly so the WebView is
        // foreground before it requests microphone/camera access and joins the call.
        PendingIntent accept = open(context, callId, "accept", 1);
        PendingIntent decline = backgroundAction(context, callId, "decline", 2);
        PendingIntent open = open(context, callId, "open", 3);
        Person caller = new Person.Builder()
            .setName(title.replaceFirst("^Incoming (video|voice) call from ", ""))
            .setIcon(IconCompat.createWithResource(context, R.mipmap.ic_launcher))
            .setImportant(true)
            .build();
        NotificationCompat.Builder notification = new NotificationCompat.Builder(context, CALLS)
            .setSmallIcon(R.drawable.ic_notification_nextspace)
            .setContentTitle(title).setContentText(body)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setAutoCancel(false).setOngoing(true)
            .setTimeoutAfter(90_000)
            .setContentIntent(open).setFullScreenIntent(open, true)
            .setStyle(NotificationCompat.CallStyle.forIncomingCall(caller, decline, accept));
        Notification built = notification.build();
        // Ring like a phone call: the sound repeats until it's answered, declined or ended,
        // instead of playing once like a message.
        built.flags |= Notification.FLAG_INSISTENT;
        context.getSystemService(NotificationManager.class).notify(id(callId), built);
    }

    /** The call stopped ringing (answered elsewhere, declined, missed or cancelled). */
    static void cancel(Context context, String callId) {
        context.getSystemService(NotificationManager.class).cancel(id(callId));
    }

    /** Whether Android lets the call fill the screen over the lock screen (Android 14 asks the user). */
    static boolean canUseFullScreen(Context context) {
        if (Build.VERSION.SDK_INT < 34) return true;
        return context.getSystemService(NotificationManager.class).canUseFullScreenIntent();
    }

    static Notification ongoingNotification(Context context, String callId, String title, boolean video, long startedAt) {
        channels(context);
        PendingIntent resume = open(context, callId, "resume", 4);
        NotificationCompat.Builder notification = new NotificationCompat.Builder(context, ONGOING_CALLS)
            .setSmallIcon(R.drawable.ic_notification_nextspace)
            .setContentTitle(title == null || title.isEmpty() ? "Nextspace call" : title)
            .setContentText((video ? "Video" : "Voice") + " call in progress · Tap to return")
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOnlyAlertOnce(true).setSilent(true)
            .setAutoCancel(false).setOngoing(true)
            .setContentIntent(resume);
        if (startedAt > 0) notification.setWhen(startedAt).setUsesChronometer(true).setShowWhen(true);
        return notification.build();
    }

    static void ongoing(Context context, String callId, String title, boolean video, long startedAt) {
        context.getSystemService(NotificationManager.class).notify(id(callId), ongoingNotification(context, callId, title, video, startedAt));
    }

    /** Mail, notes and tasks. One notification per tag (a conversation, an email), so a new note
     *  doesn't wipe out the email notification before it. */
    static void message(Context context, String title, String body, String tag) {
        channels(context);
        int notificationId = 40001 + Math.abs((tag == null || tag.isEmpty() ? "nextspace" : tag).hashCode() % 900);
        Intent intent = new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent open = PendingIntent.getActivity(context, notificationId, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        NotificationCompat.Builder notification = new NotificationCompat.Builder(context, MESSAGES)
            .setSmallIcon(R.drawable.ic_notification_nextspace).setContentTitle(title).setContentText(body)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH).setAutoCancel(true).setContentIntent(open);
        context.getSystemService(NotificationManager.class).notify(notificationId, notification.build());
    }
}
