package com.nexternconsultancy.nextspace;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

public class CallActionReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent.getStringExtra("nextspace_call_action");
        String callId = intent.getStringExtra("nextspace_call_id");
        if (action == null || callId == null) return;
        CallNotifications.cancel(context, callId);
        CallRinger.stop(callId);
        if (!"decline".equals(action)) {
            NativeCallsPlugin.deliver(context, action, callId);
            return;
        }
        // Decline from the notification while Nextspace is closed: tell the server now, so the
        // caller stops ringing straight away instead of when this phone next opens the app.
        // If the server can't be reached, the app sends it when it next opens.
        NativeCallsPlugin.deliver(context, action, callId);
        PendingResult pending = goAsync();
        new Thread(() -> {
            try {
                if (NativeCallsPlugin.respond(context, callId, "decline")) NativeCallsPlugin.forget(context, callId);
            } finally {
                pending.finish();
            }
        }, "Nextspace-decline").start();
    }
}
