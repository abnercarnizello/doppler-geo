package com.dopplergeo.app;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.media.MediaMetadataRetriever;
import android.media.MediaRecorder;
import android.net.Uri;
import android.os.Bundle;
import android.os.Looper;
import android.util.Base64;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedOutputStream;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.ShortBuffer;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Locale;

/**
 * Doppler Geo: grava audio cru do microfone e, ao mesmo tempo, guarda posicoes ADS-B ao redor
 * (api.adsb.lol v2) para que a pagina em assets/ localize a gravacao pelas curvas de Doppler.
 * Tambem recebe um audio ja gravado (seletor de arquivos ou "compartilhar com"), decodifica-o e
 * baixa o historico ADS-B da hora da gravacao (fatias de meia hora do globe.adsb.fi).
 *
 * A pagina e servida de https://dopplergeo.local/ por shouldInterceptRequest, que tambem entrega
 * o audio decodificado (/audio.pcm) e as fatias do historico (/heat/...), tudo na mesma origem.
 */
public class MainActivity extends Activity {
    private static final int RATE = 16000;
    private static final long KEEP_MS = 15 * 60 * 1000L;
    private static final int RADIUS_NM = 25;
    private static final String HOST = "dopplergeo.local";
    private static final String HEAT = "https://globe.adsb.fi/globe_history/";
    private static final String UA = "DopplerGeo/0.2 (Android)";
    private static final int PCM_RATE = 16000;
    private static final int MAX_FILE_S = 20 * 60;
    private static final int PICK = 7;

    private volatile Uri picked;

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
        web.setWebViewClient(new WebViewClient() {
            @Override public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest r) {
                return HOST.equals(r.getUrl().getHost()) ? serve(r.getUrl().getPath()) : null;
            }
        });
        setContentView(web);
        take(getIntent());
        web.loadUrl("https://" + HOST + "/index.html");
        askPerms();
        if (granted(Manifest.permission.ACCESS_FINE_LOCATION) || granted(Manifest.permission.ACCESS_COARSE_LOCATION)) startServices();
    }

    @Override
    protected void onNewIntent(Intent i) {
        super.onNewIntent(i);
        if (take(i)) announce();
    }

    /** Audio recebido por "compartilhar com" ou "abrir com". */
    private boolean take(Intent i) {
        if (i == null) return false;
        Uri u = null;
        if (Intent.ACTION_SEND.equals(i.getAction())) u = i.getParcelableExtra(Intent.EXTRA_STREAM);
        else if (Intent.ACTION_VIEW.equals(i.getAction())) u = i.getData();
        if (u == null) return false;
        picked = u;
        return true;
    }

    @Override
    protected void onActivityResult(int req, int res, Intent data) {
        if (req == PICK && res == RESULT_OK && data != null && data.getData() != null) {
            picked = data.getData();
            announce();
        }
    }

    private void announce() {
        runOnUiThread(new Runnable() { public void run() { web.evaluateJavascript("window.onPicked&&window.onPicked()", null); } });
    }

    /** Nome, data de modificacao e data/duracao dos metadados do arquivo escolhido. */
    private String fileMeta() {
        Uri u = picked;
        if (u == null) return "";
        JSONObject o = new JSONObject();
        try {
            String name = u.getLastPathSegment();
            long mod = 0;
            try (Cursor c = getContentResolver().query(u, null, null, null, null)) {
                if (c != null && c.moveToFirst()) {
                    int i = c.getColumnIndex("_display_name");
                    if (i >= 0 && c.getString(i) != null) name = c.getString(i);
                    i = c.getColumnIndex("last_modified");
                    if (i >= 0) mod = c.getLong(i);
                    if (mod == 0) { i = c.getColumnIndex("date_modified"); if (i >= 0) mod = c.getLong(i) * 1000L; }
                }
            } catch (Exception ignored) {}
            if (mod == 0 && "file".equals(u.getScheme())) mod = new File(u.getPath()).lastModified();
            o.put("name", name == null ? "" : name);
            o.put("modifiedMs", mod);
            MediaMetadataRetriever r = new MediaMetadataRetriever();
            try {
                r.setDataSource(this, u);
                String d = r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DATE);
                String ms = r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION);
                if (d != null) o.put("date", d);
                if (ms != null) o.put("durationMs", Long.parseLong(ms));
            } catch (Exception e) {
                o.put("metaErr", String.valueOf(e.getMessage()));
            } finally {
                try { r.release(); } catch (Exception ignored) {}
            }
        } catch (Exception ignored) {}
        return o.toString();
    }

    private WebResourceResponse respond(int code, String reason, String mime, InputStream body, HashMap<String, String> extra) {
        HashMap<String, String> h = new HashMap<>();
        h.put("Access-Control-Allow-Origin", "*");
        h.put("Cache-Control", "no-store");
        if (extra != null) { h.putAll(extra); h.put("Access-Control-Expose-Headers", "X-Rate"); }
        return new WebResourceResponse(mime, null, code, reason, h, body == null ? new ByteArrayInputStream(new byte[0]) : body);
    }

    private WebResourceResponse fail(int code, String msg) {
        return respond(code, "Error", "text/plain", new ByteArrayInputStream(msg.getBytes()), null);
    }

    /** Roda fora da thread de interface (thread de rede do WebView); pode bloquear. */
    private WebResourceResponse serve(String path) {
        try {
            if (path == null || path.equals("/")) path = "/index.html";
            if (path.equals("/audio.pcm")) {
                File f = new File(getCacheDir(), "audio.pcm");
                int rate = decode(picked, f);
                HashMap<String, String> h = new HashMap<>();
                h.put("X-Rate", String.valueOf(rate));
                return respond(200, "OK", "application/octet-stream", new FileInputStream(f), h);
            }
            if (path.startsWith("/heat/")) {
                String rel = path.substring(6);
                if (!rel.matches("\\d{4}/\\d{2}/\\d{2}/heatmap/\\d{2}\\.bin\\.ttf")) return fail(400, "caminho inválido");
                File f = new File(getCacheDir(), "heat_" + rel.replace('/', '_'));
                if (!f.exists() || f.length() == 0) {
                    int code = download(HEAT + rel, f);
                    if (code != 200) return fail(code == 404 ? 404 : 502, "globe.adsb.fi respondeu HTTP " + code);
                }
                return respond(200, "OK", "application/octet-stream", new FileInputStream(f), null);
            }
            String name = path.substring(1);
            if (name.contains("..") || name.contains("/")) return fail(404, "não encontrado");
            String mime = name.endsWith(".html") ? "text/html" : name.endsWith(".js") ? "application/javascript" : name.endsWith(".css") ? "text/css" : "application/octet-stream";
            return respond(200, "OK", mime, getAssets().open(name), null);
        } catch (java.io.FileNotFoundException e) {
            return fail(404, "não encontrado");
        } catch (Exception e) {
            return fail(500, e.getClass().getSimpleName() + ": " + e.getMessage());
        }
    }

    private int download(String url, File out) throws Exception {
        File[] old = getCacheDir().listFiles();
        if (old != null) for (File f : old)
            if (f.getName().startsWith("heat_") && System.currentTimeMillis() - f.lastModified() > 3 * 86400000L) f.delete();
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        File tmp = new File(out.getPath() + ".part");
        try {
            c.setConnectTimeout(10000);
            c.setReadTimeout(30000);
            c.setRequestProperty("User-Agent", UA);
            int code = c.getResponseCode();
            if (code != 200) return code;
            try (InputStream in = c.getInputStream(); OutputStream o = new BufferedOutputStream(new FileOutputStream(tmp))) {
                byte[] buf = new byte[65536];
                int n;
                long total = 0;
                while ((n = in.read(buf)) > 0) {
                    o.write(buf, 0, n);
                    total += n;
                    if (total > 80_000_000L) throw new Exception("fatia grande demais");
                }
            }
            if (!tmp.renameTo(out)) throw new Exception("não foi possível gravar o cache");
            return 200;
        } finally {
            c.disconnect();
            tmp.delete();
        }
    }

    /** Decodifica o audio para PCM 16 bits mono em ~16 kHz (media de blocos inteiros) e devolve a taxa. */
    private int decode(Uri u, File out) throws Exception {
        if (u == null) throw new Exception("nenhum arquivo escolhido");
        MediaExtractor ex = new MediaExtractor();
        MediaCodec codec = null;
        try (OutputStream o = new BufferedOutputStream(new FileOutputStream(out), 1 << 16)) {
            ex.setDataSource(this, u, null);
            MediaFormat fmt = null;
            for (int i = 0; i < ex.getTrackCount(); i++) {
                MediaFormat f = ex.getTrackFormat(i);
                String m = f.getString(MediaFormat.KEY_MIME);
                if (m != null && m.startsWith("audio/")) { ex.selectTrack(i); fmt = f; break; }
            }
            if (fmt == null) throw new Exception("o arquivo não tem faixa de áudio");
            codec = MediaCodec.createDecoderByType(fmt.getString(MediaFormat.KEY_MIME));
            codec.configure(fmt, null, null, 0);
            codec.start();
            int rate = fmt.getInteger(MediaFormat.KEY_SAMPLE_RATE), ch = fmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
            int dec = Math.max(1, rate / PCM_RATE);
            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            boolean inEnd = false, outEnd = false;
            long acc = 0, written = 0;
            int cnt = 0;
            byte[] two = new byte[2];
            while (!outEnd) {
                if (!inEnd) {
                    int ii = codec.dequeueInputBuffer(10000);
                    if (ii >= 0) {
                        int n = ex.readSampleData(codec.getInputBuffer(ii), 0);
                        if (n < 0) { codec.queueInputBuffer(ii, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM); inEnd = true; }
                        else { codec.queueInputBuffer(ii, 0, n, ex.getSampleTime(), 0); ex.advance(); }
                    }
                }
                int oi = codec.dequeueOutputBuffer(info, 10000);
                if (oi == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    MediaFormat of = codec.getOutputFormat();
                    rate = of.getInteger(MediaFormat.KEY_SAMPLE_RATE);
                    ch = of.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
                    dec = Math.max(1, rate / PCM_RATE);
                } else if (oi >= 0) {
                    ByteBuffer b = codec.getOutputBuffer(oi);
                    b.position(info.offset);
                    b.limit(info.offset + info.size);
                    ShortBuffer sb = b.order(ByteOrder.LITTLE_ENDIAN).asShortBuffer();
                    int frames = sb.remaining() / ch;
                    for (int i = 0; i < frames; i++) {
                        int v = 0;
                        for (int k = 0; k < ch; k++) v += sb.get();
                        acc += v / ch;
                        if (++cnt == dec) {
                            int m = (int) (acc / dec);
                            two[0] = (byte) m; two[1] = (byte) (m >> 8);
                            o.write(two);
                            acc = 0; cnt = 0; written++;
                        }
                    }
                    codec.releaseOutputBuffer(oi, false);
                    if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) outEnd = true;
                    if (written > (long) MAX_FILE_S * rate / dec) outEnd = true;
                }
            }
            return rate / dec;
        } finally {
            if (codec != null) { try { codec.stop(); } catch (Exception ignored) {} codec.release(); }
            ex.release();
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
            c.setRequestProperty("User-Agent", UA);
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
        public void pick() {
            Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            i.addCategory(Intent.CATEGORY_OPENABLE);
            i.setType("*/*");
            i.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{"audio/*", "video/*", "application/ogg"});
            try { startActivityForResult(i, PICK); } catch (Exception e) { lastErr = "sem seletor de arquivos neste aparelho"; }
        }

        @JavascriptInterface
        public String fileMeta() { return MainActivity.this.fileMeta(); }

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
