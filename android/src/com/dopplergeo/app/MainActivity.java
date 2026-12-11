package com.dopplergeo.app;

import android.Manifest;
import android.app.Activity;
import android.content.pm.PackageManager;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.Bundle;
import android.os.Looper;
import android.util.Base64;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;
import android.webkit.WebView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.Locale;

/**
 * Doppler Geo: grava audio cru do microfone e, ao mesmo tempo, guarda posicoes ADS-B ao redor
 * (api.adsb.lol v2) para que a pagina em assets/ localize a gravacao pelas curvas de Doppler.
 */
public class MainActivity extends Activity {
    private static final int RATE = 16000;
    private static final long KEEP_MS = 15 * 60 * 1000L;
    private static final int RADIUS_NM = 25;

    private WebView web;
    private LocationManager lm;
    private volatile Location loc;

    private final ArrayList<String> snaps = new ArrayList<>();
    private final ArrayList<Long> snapTimes = new ArrayList<>();
    private volatile boolean polling = false;
    private volatile int pollMs = 6000;
    private volatile int lastCount = -1;
    private volatile String lastErr = "";

    private volatile boolean recording = false;
    private Thread recThread;
    private ByteArrayOutputStream pcm = new ByteArrayOutputStream();
    private volatile long recStartMs = 0;
    private volatile long recSamples = 0;
    private volatile int level = 0;
    private volatile String recSource = "";
    private volatile String recErr = "";

    private final LocationListener listener = new LocationListener() {
        @Override public void onLocationChanged(Location l) { offer(l); }
        @Override public void onStatusChanged(String p, int s, Bundle b) {}
        @Override public void onProviderEnabled(String p) {}
        @Override public void onProviderDisabled(String p) {}
    };

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        web = new WebView(this);
        WebSettings ws = web.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setAllowFileAccess(true);
        web.addJavascriptInterface(new Bridge(), "Native");
        setContentView(web);
        web.loadUrl("file:///android_asset/index.html");
        askPerms();
        if (granted(Manifest.permission.ACCESS_FINE_LOCATION) || granted(Manifest.permission.ACCESS_COARSE_LOCATION)) startServices();
    }

    private boolean granted(String p) {
        return checkSelfPermission(p) == PackageManager.PERMISSION_GRANTED;
    }

    private void askPerms() {
        ArrayList<String> need = new ArrayList<>();
        for (String p : new String[]{Manifest.permission.RECORD_AUDIO, Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION})
            if (!granted(p)) need.add(p);
        if (!need.isEmpty()) requestPermissions(need.toArray(new String[0]), 1);
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] perms, int[] res) {
        startServices();
    }

    private synchronized void startServices() {
        if (lm == null && (granted(Manifest.permission.ACCESS_FINE_LOCATION) || granted(Manifest.permission.ACCESS_COARSE_LOCATION))) {
            lm = (LocationManager) getSystemService(LOCATION_SERVICE);
            for (String p : new String[]{LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER}) {
                try {
                    if (!lm.isProviderEnabled(p)) continue;
                    Location last = lm.getLastKnownLocation(p);
                    if (last != null && System.currentTimeMillis() - last.getTime() < 10 * 60 * 1000L) offer(last);
                    lm.requestLocationUpdates(p, 2000, 0, listener, Looper.getMainLooper());
                } catch (SecurityException | IllegalArgumentException e) {
                    lastErr = "GPS: " + e.getMessage();
                }
            }
        }
        if (!polling) {
            polling = true;
            new Thread(new Runnable() { public void run() { pollLoop(); } }, "adsb").start();
        }
    }

    private void offer(Location l) {
        Location cur = loc;
        if (cur == null || LocationManager.GPS_PROVIDER.equals(l.getProvider())
                || l.getAccuracy() <= cur.getAccuracy() + 20 || l.getTime() - cur.getTime() > 30000) loc = l;
    }

    private void pollLoop() {
        while (polling) {
            long t0 = System.currentTimeMillis();
            Location l = loc;
            if (l != null) fetch(l);
            prune();
            long wait = pollMs - (System.currentTimeMillis() - t0);
            try { Thread.sleep(Math.max(500, wait)); } catch (InterruptedException e) { return; }
        }
    }

    private void fetch(Location l) {
        HttpURLConnection c = null;
        try {
            String u = String.format(Locale.US, "https://api.adsb.lol/v2/point/%.5f/%.5f/%d", l.getLatitude(), l.getLongitude(), RADIUS_NM);
            c = (HttpURLConnection) new URL(u).openConnection();
            c.setConnectTimeout(8000);
            c.setReadTimeout(10000);
            c.setRequestProperty("User-Agent", "DopplerGeo/0.1 (Android)");
            c.setRequestProperty("Accept", "application/json");
            int code = c.getResponseCode();
            if (code == 429) {
                pollMs = Math.min(20000, pollMs + 4000);
                lastErr = "adsb.lol limitou as consultas; intervalo agora " + pollMs / 1000 + " s";
                return;
            }
            if (code != 200) { lastErr = "adsb.lol respondeu HTTP " + code; return; }
            InputStream in = c.getInputStream();
            ByteArrayOutputStream b = new ByteArrayOutputStream();
            byte[] buf = new byte[16384];
            int n;
            while ((n = in.read(buf)) > 0) {
                b.write(buf, 0, n);
                if (b.size() > 8_000_000) throw new Exception("resposta grande demais");
            }
            String body = b.toString("UTF-8");
            JSONObject o = new JSONObject(body);
            JSONArray ac = o.optJSONArray("ac");
            if (ac == null || !o.has("now")) { lastErr = "resposta inesperada do adsb.lol"; return; }
            lastCount = ac.length();
            synchronized (snaps) { snaps.add(body); snapTimes.add(System.currentTimeMillis()); }
            lastErr = "";
        } catch (Exception e) {
            lastErr = "sem conexão com adsb.lol (" + e.getClass().getSimpleName() + ")";
        } finally {
            if (c != null) c.disconnect();
        }
    }

    private void prune() {
        long now = System.currentTimeMillis();
        long keepFrom = recording || recSamples > 0 ? Math.min(now - KEEP_MS, recStartMs - 5 * 60 * 1000L) : now - KEEP_MS;
        synchronized (snaps) {
            while (!snapTimes.isEmpty() && snapTimes.get(0) < keepFrom) { snapTimes.remove(0); snaps.remove(0); }
        }
    }

    private void recordLoop() {
        int src = MediaRecorder.AudioSource.VOICE_RECOGNITION;
        recSource = "VOICE_RECOGNITION";
        AudioManager am = (AudioManager) getSystemService(AUDIO_SERVICE);
        if ("true".equals(am.getProperty(AudioManager.PROPERTY_SUPPORT_AUDIO_SOURCE_UNPROCESSED))) {
            src = MediaRecorder.AudioSource.UNPROCESSED;
            recSource = "UNPROCESSED";
        }
        int min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
        AudioRecord ar;
        try {
            ar = new AudioRecord(src, RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, Math.max(min * 4, RATE * 2));
        } catch (SecurityException e) {
            recErr = "sem permissão de microfone"; recording = false; return;
        }
        if (ar.getState() != AudioRecord.STATE_INITIALIZED) { recErr = "microfone indisponível"; recording = false; ar.release(); return; }
        byte[] buf = new byte[3200];
        ar.startRecording();
        boolean first = true;
        while (recording) {
            int n = ar.read(buf, 0, buf.length);
            if (n <= 0) continue;
            if (first) { recStartMs = System.currentTimeMillis() - (n / 2) * 1000L / RATE; first = false; }
            synchronized (this) { pcm.write(buf, 0, n); }
            recSamples += n / 2;
            int peak = 0;
            for (int i = 0; i + 1 < n; i += 2) {
                int v = Math.abs((short) ((buf[i] & 0xff) | (buf[i + 1] << 8)));
                if (v > peak) peak = v;
            }
            level = peak;
            if (recSamples > (long) RATE * 30 * 60) recording = false;
        }
        ar.stop();
        ar.release();
    }

    @Override
    protected void onDestroy() {
        polling = false;
        recording = false;
        if (lm != null) lm.removeUpdates(listener);
        super.onDestroy();
    }

    private class Bridge {
        @JavascriptInterface
        public String status() {
            try {
                JSONObject o = new JSONObject();
                Location l = loc;
                o.put("micOk", granted(Manifest.permission.RECORD_AUDIO));
                o.put("gpsOk", granted(Manifest.permission.ACCESS_FINE_LOCATION) || granted(Manifest.permission.ACCESS_COARSE_LOCATION));
                o.put("fix", l != null);
                if (l != null) {
                    o.put("lat", l.getLatitude()); o.put("lon", l.getLongitude());
                    o.put("acc", l.getAccuracy()); o.put("hasAlt", l.hasAltitude());
                    if (l.hasAltitude()) o.put("alt", l.getAltitude());
                }
                long now = System.currentTimeMillis();
                synchronized (snaps) {
                    o.put("snaps", snaps.size());
                    o.put("historyS", snapTimes.isEmpty() ? 0 : (now - snapTimes.get(0)) / 1000);
                }
                o.put("aircraft", lastCount);
                o.put("recording", recording);
                o.put("elapsedS", recording ? (double) recSamples / RATE : 0);
                o.put("level", level);
                o.put("err", recErr.isEmpty() ? lastErr : recErr);
                return o.toString();
            } catch (Exception e) { return "{}"; }
        }

        @JavascriptInterface
        public void askPermissions() { runOnUiThread(new Runnable() { public void run() { askPerms(); } }); }

        @JavascriptInterface
        public String start() {
            if (!granted(Manifest.permission.RECORD_AUDIO)) return "no-mic";
            if (loc == null) return "no-gps";
            if (recording) return "ok";
            synchronized (MainActivity.this) { pcm = new ByteArrayOutputStream(); }
            recSamples = 0; recErr = ""; level = 0;
            recStartMs = System.currentTimeMillis();
            recording = true;
            recThread = new Thread(new Runnable() { public void run() { recordLoop(); } }, "mic");
            recThread.start();
            return "ok";
        }

        @JavascriptInterface
        public String stop() {
            recording = false;
            try { if (recThread != null) recThread.join(3000); } catch (InterruptedException ignored) {}
            try {
                JSONObject o = new JSONObject();
                Location l = loc;
                o.put("startMs", recStartMs); o.put("rate", RATE); o.put("samples", recSamples); o.put("source", recSource);
                o.put("err", recErr);
                if (l != null) {
                    o.put("lat", l.getLatitude()); o.put("lon", l.getLongitude()); o.put("acc", l.getAccuracy());
                    o.put("hasAlt", l.hasAltitude()); if (l.hasAltitude()) o.put("alt", l.getAltitude());
                }
                return o.toString();
            } catch (Exception e) { return "{}"; }
        }

        @JavascriptInterface
        public String audio() {
            synchronized (MainActivity.this) { return Base64.encodeToString(pcm.toByteArray(), Base64.NO_WRAP); }
        }

        @JavascriptInterface
        public String adsb() {
            StringBuilder b = new StringBuilder("[");
            synchronized (snaps) {
                for (int i = 0; i < snaps.size(); i++) { if (i > 0) b.append(','); b.append(snaps.get(i)); }
            }
            return b.append(']').toString();
        }
    }
}
