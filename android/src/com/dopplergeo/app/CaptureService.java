package com.dopplergeo.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Locale;

/** Guarda o trafego aereo ao redor da ultima posicao conhecida, mesmo com o app fechado. */
public class CaptureService extends Service {
    private static final int RADIUS_NM = 25;
    static volatile boolean running = false;
    private volatile boolean alive = false;
    private volatile int pollMs = 12000;

    static void start(Context c) {
        Intent i = new Intent(c, CaptureService.class);
        try { if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i); else c.startService(i); } catch (Exception ignored) {}
    }

    @Override public IBinder onBind(Intent i) { return null; }

    @Override
    public int onStartCommand(Intent i, int flags, int id) {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        nm.createNotificationChannel(new NotificationChannel("vigia", "Vigia do tráfego aéreo", NotificationManager.IMPORTANCE_MIN));
        PendingIntent pi = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
        Notification n = new Notification.Builder(this, "vigia")
                .setSmallIcon(android.R.drawable.ic_menu_mylocation)
                .setContentTitle("Doppler Geo está guardando o tráfego aéreo")
                .setContentText("Assim qualquer áudio com avião pode ser localizado depois.")
                .setContentIntent(pi).setOngoing(true).build();
        try {
            if (Build.VERSION.SDK_INT >= 29) startForeground(7, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            else startForeground(7, n);
        } catch (Exception e) { stopSelf(); return START_NOT_STICKY; }
        if (!alive) {
            alive = true; running = true;
            Store.init(this);
            new Thread(new Runnable() { public void run() { loop(); } }, "adsb").start();
        }
        return START_STICKY;
    }

    @Override
    public void onDestroy() { alive = false; running = false; super.onDestroy(); }

    private void loop() {
        SharedPreferences prefs = getSharedPreferences("dg", MODE_PRIVATE);
        int k = 0;
        while (alive) {
            long t0 = System.currentTimeMillis();
            if (prefs.contains("lat")) fetch(prefs.getFloat("lat", 0), prefs.getFloat("lon", 0));
            if (k++ % 300 == 0) Store.prune();
            try { Thread.sleep(Math.max(1000, pollMs - (System.currentTimeMillis() - t0))); } catch (InterruptedException e) { return; }
        }
    }

    private void fetch(double lat, double lon) {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(String.format(Locale.US, "https://api.adsb.lol/v2/point/%.4f/%.4f/%d", lat, lon, RADIUS_NM)).openConnection();
            c.setConnectTimeout(8000);
            c.setReadTimeout(10000);
            c.setRequestProperty("User-Agent", "DopplerGeo/0.3 (Android)");
            c.setRequestProperty("Accept", "application/json");
            int code = c.getResponseCode();
            if (code == 429) { pollMs = Math.min(30000, pollMs + 4000); Store.lastErr = "o adsb.lol pediu para ir mais devagar"; return; }
            if (code != 200) { Store.lastErr = "o adsb.lol respondeu HTTP " + code; return; }
            InputStream in = c.getInputStream();
            ByteArrayOutputStream b = new ByteArrayOutputStream();
            byte[] buf = new byte[16384];
            int n;
            while ((n = in.read(buf)) > 0) { b.write(buf, 0, n); if (b.size() > 8_000_000) throw new Exception("grande"); }
            JSONObject o = new JSONObject(b.toString("UTF-8"));
            JSONArray ac = o.optJSONArray("ac");
            if (ac == null || !o.has("now")) { Store.lastErr = "resposta inesperada do adsb.lol"; return; }
            JSONArray keep = new JSONArray();
            for (int i = 0; i < ac.length(); i++) {
                JSONObject a = ac.optJSONObject(i);
                if (a == null || !a.has("lat") || !a.has("lon")) continue;
                JSONObject k = new JSONObject();
                for (String f : new String[]{"hex", "lat", "lon", "alt_geom", "alt_baro", "seen_pos"}) if (a.has(f)) k.put(f, a.get(f));
                keep.put(k);
            }
            JSONObject snap = new JSONObject();
            snap.put("now", o.get("now"));
            snap.put("ac", keep);
            Store.add(System.currentTimeMillis(), snap.toString());
            Store.lastCount = keep.length();
            Store.lastErr = "";
        } catch (Exception e) {
            Store.lastErr = "sem internet";
        } finally {
            if (c != null) c.disconnect();
        }
    }
}
