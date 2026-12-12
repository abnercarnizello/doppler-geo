package com.dopplergeo.app;

import android.content.Context;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.FileReader;
import java.util.ArrayList;

/** Trafego ADS-B guardado em disco (um arquivo por hora, 48 h), partilhado entre o servico e a tela. */
final class Store {
    static final long KEEP_MS = 48L * 3600 * 1000;
    static volatile int lastCount = -1;
    static volatile String lastErr = "";
    private static File dir;
    private static final ArrayList<Long> times = new ArrayList<>();

    private Store() {}

    static synchronized void init(Context c) {
        if (dir != null) return;
        dir = new File(c.getFilesDir(), "adsb");
        dir.mkdirs();
        prune();
        File[] fs = dir.listFiles();
        if (fs == null) return;
        java.util.Arrays.sort(fs);
        for (File f : fs) {
            try (BufferedReader r = new BufferedReader(new FileReader(f))) {
                String l;
                while ((l = r.readLine()) != null) {
                    int i = l.indexOf('\t');
                    if (i > 0) try { times.add(Long.parseLong(l.substring(0, i))); } catch (NumberFormatException ignored) {}
                }
            } catch (Exception ignored) {}
        }
        java.util.Collections.sort(times);
    }

    private static File file(long ms) { return new File(dir, String.format(java.util.Locale.US, "%08d.jl", ms / 3600000L)); }

    static synchronized void add(long ms, String json) {
        if (dir == null) return;
        try (FileOutputStream o = new FileOutputStream(file(ms), true)) {
            o.write((ms + "\t" + json + "\n").getBytes("UTF-8"));
            times.add(ms);
        } catch (Exception e) { lastErr = "sem espaço para guardar o tráfego"; }
    }

    static synchronized void prune() {
        if (dir == null) return;
        long min = (System.currentTimeMillis() - KEEP_MS) / 3600000L;
        File[] fs = dir.listFiles();
        if (fs != null) for (File f : fs) {
            try { if (Long.parseLong(f.getName().replace(".jl", "")) < min) f.delete(); } catch (NumberFormatException e) { f.delete(); }
        }
        while (!times.isEmpty() && times.get(0) < min * 3600000L) times.remove(0);
    }

    /** {n, maior buraco em ms (contando as bordas), primeiro, ultimo} dentro de [a,b]. */
    static synchronized long[] cover(long a, long b) {
        long n = 0, gap = 0, prev = a, first = 0, last = 0;
        for (long t : times) {
            if (t < a) continue;
            if (t > b) break;
            if (n == 0) first = t;
            gap = Math.max(gap, t - prev); prev = t; last = t; n++;
        }
        gap = Math.max(gap, b - prev);
        return new long[]{n, gap, first, last};
    }

    static synchronized long oldest() { return times.isEmpty() ? 0 : times.get(0); }
    static synchronized long newest() { return times.isEmpty() ? 0 : times.get(times.size() - 1); }
    static synchronized int size() { return times.size(); }

    static synchronized String range(long a, long b) {
        StringBuilder sb = new StringBuilder("[");
        if (dir != null) for (long h = a / 3600000L; h <= b / 3600000L; h++) {
            File f = file(h * 3600000L);
            if (!f.exists()) continue;
            try (BufferedReader r = new BufferedReader(new FileReader(f))) {
                String l;
                while ((l = r.readLine()) != null) {
                    int i = l.indexOf('\t');
                    if (i <= 0) continue;
                    long t;
                    try { t = Long.parseLong(l.substring(0, i)); } catch (NumberFormatException e) { continue; }
                    if (t < a || t > b) continue;
                    if (sb.length() > 1) sb.append(',');
                    sb.append(l, i + 1, l.length());
                    if (sb.length() > 40_000_000) return sb.append(']').toString();
                }
            } catch (Exception ignored) {}
        }
        return sb.append(']').toString();
    }
}
