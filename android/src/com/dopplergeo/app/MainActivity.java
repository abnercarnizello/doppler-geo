package com.dopplergeo.app;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.provider.DocumentsContract;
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
import java.io.OutputStream;
import java.net.URLEncoder;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.Locale;

/**
 * Doppler Geo: recebe um audio (escolhido ou compartilhado de outro app) ou grava na hora, e entrega
 * a pagina em assets/ o audio, o trafego ADS-B guardado ao redor (api.adsb.lol v2, ultimos 60 min) e,
 * se houver conta, o historico da ultima hora do OpenSky, para localizar a gravacao pelo Doppler.
 */
public class MainActivity extends Activity {
    private static final int RATE = 16000;
    private static final long KEEP_MS = 60 * 60 * 1000L;
    private static final int RADIUS_NM = 25;

    private WebView web;
    private LocationManager lm;
    private volatile Location loc;

    private final ArrayList<String> snaps = new ArrayList<>();
    private final ArrayList<Long> snapTimes = new ArrayList<>();
    private volatile boolean polling = false;
    private volatile int pollMs = 10000;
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
        prefs = getSharedPreferences("dg", MODE_PRIVATE);
        handleIntent(getIntent());
        askPerms();
        if (granted(Manifest.permission.ACCESS_FINE_LOCATION) || granted(Manifest.permission.ACCESS_COARSE_LOCATION)) startServices();
    }

    @Override
    protected void onNewIntent(Intent i) {
        super.onNewIntent(i);
        setIntent(i);
        handleIntent(i);
    }

    private void handleIntent(Intent i) {
        if (i == null) return;
        Uri u = null;
        if (Intent.ACTION_SEND.equals(i.getAction())) u = i.getParcelableExtra(Intent.EXTRA_STREAM);
        else if (Intent.ACTION_VIEW.equals(i.getAction())) u = i.getData();
        if (u != null) loadFile(u, "audio", "compartilhado");
    }

    // ---------- arquivos (escolhidos ou compartilhados) ----------
    private static final int PICK_AUDIO = 11, PICK_TRACKS = 12;
    private static final long MAX_FILE = 120L * 1024 * 1024;
    private SharedPreferences prefs;
    private final Object fileLock = new Object();
    private volatile int fileSeq = 0;
    private volatile String fileState = "none", fileKind = "", fileName = "", fileErr = "", fileVia = "";
    private volatile long fileSize = 0, fileModMs = 0;
    private byte[] fileBytes = null;

    private void pick(String kind) {
        Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        i.addCategory(Intent.CATEGORY_OPENABLE);
        i.setType("*/*");
        if ("audio".equals(kind)) i.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{"audio/*", "video/*", "application/ogg"});
        try { startActivityForResult(i, "audio".equals(kind) ? PICK_AUDIO : PICK_TRACKS); }
        catch (Exception e) { fileErr = "o celular não abriu o seletor de arquivos"; fileState = "error"; fileSeq++; }
    }

    @Override
    protected void onActivityResult(int code, int res, Intent data) {
        super.onActivityResult(code, res, data);
        if (res != RESULT_OK || data == null || data.getData() == null) return;
        loadFile(data.getData(), code == PICK_AUDIO ? "audio" : "tracks", "escolhido");
    }

    private void loadFile(final Uri u, final String kind, final String via) {
        synchronized (fileLock) {
            fileSeq++; fileState = "loading"; fileKind = kind; fileVia = via; fileErr = ""; fileBytes = null;
            fileName = ""; fileSize = 0; fileModMs = 0;
        }
        final int seq = fileSeq;
        new Thread(new Runnable() { public void run() {
            String name = u.getLastPathSegment(); long size = -1, mod = 0;
            try (Cursor c = getContentResolver().query(u, null, null, null, null)) {
                if (c != null && c.moveToFirst()) {
                    int i = c.getColumnIndex(OpenableColumns.DISPLAY_NAME); if (i >= 0 && !c.isNull(i)) name = c.getString(i);
                    i = c.getColumnIndex(OpenableColumns.SIZE); if (i >= 0 && !c.isNull(i)) size = c.getLong(i);
                    i = c.getColumnIndex(DocumentsContract.Document.COLUMN_LAST_MODIFIED); if (i >= 0 && !c.isNull(i)) mod = c.getLong(i);
                    if (mod == 0) { i = c.getColumnIndex("date_modified"); if (i >= 0 && !c.isNull(i)) { mod = c.getLong(i); if (mod < 100000000000L) mod *= 1000; } }
                }
            } catch (Exception ignored) {}
            String err = "";
            byte[] bytes = null;
            try (InputStream in = getContentResolver().openInputStream(u)) {
                if (in == null) throw new Exception("sem acesso");
                ByteArrayOutputStream b = new ByteArrayOutputStream(size > 0 ? (int) Math.min(size, MAX_FILE) : 1 << 20);
                byte[] buf = new byte[65536]; int n;
                while ((n = in.read(buf)) > 0) { b.write(buf, 0, n); if (b.size() > MAX_FILE) throw new Exception("arquivo maior que 120 MB"); }
                bytes = b.toByteArray();
            } catch (Exception e) { err = "não consegui ler o arquivo (" + e.getMessage() + ")"; }
            synchronized (fileLock) {
                if (seq != fileSeq) return;
                fileName = name == null ? "arquivo" : name; fileSize = bytes == null ? size : bytes.length; fileModMs = mod;
                fileBytes = bytes; fileErr = err; fileState = err.isEmpty() ? "ready" : "error";
            }
        } }, "file").start();
    }

    // ---------- OpenSky (ultima hora, conta gratuita com client id/secret) ----------
    private volatile String osState = "idle", osErr = "";
    private volatile int osDone = 0, osTotal = 0;
    private volatile String osData = "[]";
    private String osToken = null;
    private long osTokenExp = 0;

    private String http(String method, String url, String form, String bearer, int[] codeOut) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        try {
            c.setConnectTimeout(10000); c.setReadTimeout(20000);
            c.setRequestMethod(method);
            c.setRequestProperty("User-Agent", "DopplerGeo/0.2 (Android)");
            if (bearer != null) c.setRequestProperty("Authorization", "Bearer " + bearer);
            if (form != null) {
                c.setDoOutput(true);
                c.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
                try (OutputStream o = c.getOutputStream()) { o.write(form.getBytes("UTF-8")); }
            }
            int code = c.getResponseCode(); codeOut[0] = code;
            InputStream in = code >= 400 ? c.getErrorStream() : c.getInputStream();
            if (in == null) return "";
            ByteArrayOutputStream b = new ByteArrayOutputStream(); byte[] buf = new byte[16384]; int n;
            while ((n = in.read(buf)) > 0) { b.write(buf, 0, n); if (b.size() > 20_000_000) throw new Exception("resposta grande demais"); }
            return b.toString("UTF-8");
        } finally { c.disconnect(); }
    }

    private String osAuth() throws Exception {
        if (osToken != null && System.currentTimeMillis() < osTokenExp) return osToken;
        String id = prefs.getString("osId", ""), sec = prefs.getString("osSecret", "");
        if (id.isEmpty() || sec.isEmpty()) throw new Exception("sem conta OpenSky configurada");
        int[] code = {0};
        String body = http("POST", "https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token",
                "grant_type=client_credentials&client_id=" + URLEncoder.encode(id, "UTF-8") + "&client_secret=" + URLEncoder.encode(sec, "UTF-8"), null, code);
        if (code[0] == 400 || code[0] == 401) throw new Exception("OpenSky recusou o client id/secret");
        if (code[0] != 200) throw new Exception("login OpenSky falhou (HTTP " + code[0] + ")");
        JSONObject o = new JSONObject(body);
        osToken = o.getString("access_token");
        osTokenExp = System.currentTimeMillis() + Math.max(60, o.optLong("expires_in", 1800) - 60) * 1000L;
        return osToken;
    }

    private void osRun(long t0, long t1, double lamin, double lomin, double lamax, double lomax) {
        StringBuilder out = new StringBuilder("[");
        int got = 0;
        try {
            String tok = osAuth();
            long a = (t0 / 5) * 5, b = t1;
            osTotal = (int) ((b - a) / 5 + 1);
            for (long t = a; t <= b; t += 5) {
                if (!"running".equals(osState)) return;
                String u = String.format(Locale.US, "https://opensky-network.org/api/states/all?time=%d&lamin=%.4f&lomin=%.4f&lamax=%.4f&lomax=%.4f&extended=1",
                        t, lamin, lomin, lamax, lomax);
                int[] code = {0};
                String body = http("GET", u, null, tok, code);
                if (code[0] == 401) { osToken = null; tok = osAuth(); body = http("GET", u, null, tok, code); }
                if (code[0] == 429) throw new Exception("a cota diária do OpenSky acabou; tente amanhã");
                if (code[0] == 400) throw new Exception("o OpenSky só guarda a última hora e este áudio é mais antigo");
                if (code[0] != 200) throw new Exception("OpenSky respondeu HTTP " + code[0]);
                if (body.length() > 2) { if (got++ > 0) out.append(','); out.append(body); }
                osDone++;
            }
            osData = out.append(']').toString();
            osState = "done";
        } catch (Exception e) {
            osErr = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
            if (e instanceof java.io.IOException && !(e.getMessage() != null && e.getMessage().contains("grande"))) osErr = "sem conexão com o OpenSky";
            osState = "error";
        }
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
                pollMs = Math.min(30000, pollMs + 5000);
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
            synchronized (snaps) { snaps.add(snap.toString()); snapTimes.add(System.currentTimeMillis()); }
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
                o.put("now", System.currentTimeMillis());
                o.put("pollS", pollMs / 1000);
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
                    o.put("bufFrom", snapTimes.isEmpty() ? 0 : snapTimes.get(0));
                    o.put("bufTo", snapTimes.isEmpty() ? 0 : snapTimes.get(snapTimes.size() - 1));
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
        public void pickAudio() { runOnUiThread(new Runnable() { public void run() { pick("audio"); } }); }

        @JavascriptInterface
        public void pickTracks() { runOnUiThread(new Runnable() { public void run() { pick("tracks"); } }); }

        @JavascriptInterface
        public String file() {
            try {
                JSONObject o = new JSONObject();
                synchronized (fileLock) {
                    o.put("seq", fileSeq); o.put("state", fileState); o.put("kind", fileKind); o.put("via", fileVia);
                    o.put("name", fileName); o.put("size", fileSize); o.put("modMs", fileModMs); o.put("err", fileErr);
                }
                return o.toString();
            } catch (Exception e) { return "{}"; }
        }

        @JavascriptInterface
        public String fileData() {
            synchronized (fileLock) { return fileBytes == null ? "" : Base64.encodeToString(fileBytes, Base64.NO_WRAP); }
        }

        @JavascriptInterface
        public void fileDone() { synchronized (fileLock) { fileBytes = null; } }

        @JavascriptInterface
        public String openSky() {
            try {
                JSONObject o = new JSONObject();
                o.put("configured", !prefs.getString("osId", "").isEmpty() && !prefs.getString("osSecret", "").isEmpty());
                o.put("id", prefs.getString("osId", ""));
                o.put("state", osState); o.put("done", osDone); o.put("total", osTotal); o.put("err", osErr);
                return o.toString();
            } catch (Exception e) { return "{}"; }
        }

        @JavascriptInterface
        public void setOpenSky(String id, String secret) {
            prefs.edit().putString("osId", id == null ? "" : id.trim()).putString("osSecret", secret == null ? "" : secret.trim()).apply();
            osToken = null;
        }

        @JavascriptInterface
        public void openSkyFetch(final double t0, final double t1, final double lamin, final double lomin, final double lamax, final double lomax) {
            osState = "running"; osErr = ""; osDone = 0; osTotal = 0; osData = "[]";
            new Thread(new Runnable() { public void run() { osRun((long) t0, (long) Math.ceil(t1), lamin, lomin, lamax, lomax); } }, "opensky").start();
        }

        @JavascriptInterface
        public void openSkyCancel() { osState = "idle"; }

        @JavascriptInterface
        public String openSkyData() { String d = osData; osData = "[]"; return d; }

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
