package com.dopplergeo.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context c, Intent i) {
        if (c.getSharedPreferences("dg", Context.MODE_PRIVATE).getBoolean("watch", true)) CaptureService.start(c);
    }
}
