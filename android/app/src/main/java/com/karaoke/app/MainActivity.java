package com.karaoke.app;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageInfo;
import android.content.res.AssetManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.KeyEvent;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.net.URL;
import java.util.Collections;

public class MainActivity extends Activity {
    private static final String TAG = "Karaoke";
    private static final int PORT = 8080;
    private static boolean nodeStarted = false;
    private WebView web;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private String lastIp = "";
    private long lastBack = 0;

    @SuppressLint("SetJavaScriptEnabled")
    private String openUrl = null; // controle (celular) de outro karaokê, aberto pelo QR Code
    private static String remoteFrom(Intent it) {
        Uri d = it == null ? null : it.getData();
        if (d == null || !"karaoke".equals(d.getScheme()) || d.getHost() == null) return null;
        String host = d.getHost(); if (!host.matches("^[\\w.-]+$")) return null;
        int port = d.getPort() > 0 ? d.getPort() : 8080; String path = d.getPath() == null || d.getPath().isEmpty() ? "/m" : d.getPath();
        if (!path.startsWith("/m")) path = "/m";
        return "http://" + host + ":" + port + path + (d.getQuery() != null ? "?" + d.getQuery() : "");
    }
    @Override protected void onNewIntent(Intent it) { super.onNewIntent(it); String u = remoteFrom(it); if (u != null && web != null) { setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED); web.loadUrl(u); } }
    @Override protected void onCreate(Bundle b) {
        super.onCreate(b);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        applyOrientation(getSharedPreferences("karaoke", Context.MODE_PRIVATE).getString("orient", "h"));
        web = new WebView(this);
        web.setBackgroundColor(0xFF000000);
        setContentView(web);
        hideBars();
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        web.addJavascriptInterface(new Bridge(), "KaraokeAndroid");
        web.setWebChromeClient(new WebChromeClient());
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                Uri u = r.getUrl();
                String h = u.getHost() == null ? "" : u.getHost();
                if ("127.0.0.1".equals(h) || "localhost".equals(h)) return false;
                // karaokê de outro aparelho da rede de casa: abre aqui dentro (este aparelho vira a tela dele)
                if (h.matches("^(10\\.|192\\.168\\.|172\\.(1[6-9]|2\\d|3[01])\\.).*")) return false;
                try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (Exception ignored) {}
                return true;
            }
            @Override public void onReceivedError(WebView v, WebResourceRequest r, WebResourceError e) {
                // o karaokê da casa não respondeu (computador desligado ou fora da rede): volta a usar este aparelho sozinho
                if (r.isForMainFrame() && r.getUrl().getHost() != null && !"127.0.0.1".equals(r.getUrl().getHost()))
                    ui.postDelayed(() -> web.loadUrl("http://127.0.0.1:" + PORT + "/?sozinho=1&perdeu=1"), 1500);
            }
        });
        web.loadData("<html><body style='background:#0b0820;color:#fff;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0'><div style='text-align:center'><div style='font-size:42px;font-weight:800'>🎤 Karaokê</div><div style='opacity:.7;margin-top:12px'>Iniciando…</div></div></body></html>", "text/html; charset=utf-8", "UTF-8");
        openUrl = remoteFrom(getIntent());
        if (openUrl != null) setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
        startNodeOnce();
        if (openUrl != null) web.loadUrl(openUrl); else waitServerThenLoad(0);
        ui.postDelayed(this::ipLoop, 5000);
        ui.postDelayed(() -> new Thread(() -> checkUpdate(false)).start(), 8000); // vê se tem versão nova no GitHub
    }

    private void hideBars() {
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController c = getWindow().getInsetsController();
            if (c != null) { c.hide(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars()); c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE); }
        } else {
            getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY | View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_LAYOUT_STABLE);
        }
    }
    @Override public void onWindowFocusChanged(boolean f) { super.onWindowFocusChanged(f); if (f) hideBars(); }

    /* ---------- Node embutido ---------- */
    private void startNodeOnce() {
        if (nodeStarted) return;
        nodeStarted = true;
        final File dir = new File(getFilesDir(), "nodejs-project");
        new Thread(() -> {
            try { copyProjectIfUpdated(dir); } catch (Exception e) { Log.e(TAG, "Falha ao copiar o servidor", e); }
            lastIp = localIp();
            String[] args = { "node", new File(dir, "boot.js").getAbsolutePath(), "--android", "--lan-ip=" + lastIp };
            NodeRunner.startNode(args, new File(dir, "node_modules").getAbsolutePath());
        }, "node").start();
    }

    /** Copia o servidor que vem no app para a pasta do app só quando o app foi atualizado (os dados do usuário ficam). */
    private void copyProjectIfUpdated(File dir) throws Exception {
        PackageInfo pi = getPackageManager().getPackageInfo(getPackageName(), 0);
        SharedPreferences p = getSharedPreferences("karaoke", Context.MODE_PRIVATE);
        long stamp = pi.lastUpdateTime;
        if (dir.exists() && p.getLong("copied", 0) == stamp) return;
        copyAssetDir(getAssets(), "nodejs-project", dir);
        p.edit().putLong("copied", stamp).apply();
    }
    private void copyAssetDir(AssetManager am, String from, File to) throws Exception {
        String[] list = am.list(from);
        if (list == null || list.length == 0) { // arquivo
            to.getParentFile().mkdirs();
            try (InputStream in = am.open(from); OutputStream out = new FileOutputStream(to)) { byte[] buf = new byte[65536]; int n; while ((n = in.read(buf)) > 0) out.write(buf, 0, n); }
            return;
        }
        to.mkdirs();
        for (String name : list) copyAssetDir(am, from + "/" + name, new File(to, name));
    }

    private void waitServerThenLoad(int tries) {
        new Thread(() -> {
            boolean up = false;
            try { HttpURLConnection c = (HttpURLConnection) new URL("http://127.0.0.1:" + PORT + "/api/files").openConnection(); c.setConnectTimeout(800); c.setReadTimeout(1500); up = c.getResponseCode() == 200; c.disconnect(); } catch (Exception ignored) {}
            final boolean ok = up;
            ui.post(() -> {
                if (ok) web.loadUrl("http://127.0.0.1:" + PORT + "/");
                else if (tries < 120) ui.postDelayed(() -> waitServerThenLoad(tries + 1), 500);
                else web.loadData("<html><body style='background:#000;color:#fff;font-family:sans-serif;padding:40px'>Não consegui iniciar o karaokê. Feche o app e abra de novo.</body></html>", "text/html; charset=utf-8", "UTF-8");
            });
        }).start();
    }

    /* ---------- IP na rede (Wi-Fi ou roteador do celular), usado no QR Code ---------- */
    private static String localIp() {
        String best = "", any = "";
        try {
            for (NetworkInterface ni : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!ni.isUp() || ni.isLoopback()) continue;
                String n = ni.getName().toLowerCase();
                for (InetAddress a : Collections.list(ni.getInetAddresses())) {
                    if (!(a instanceof Inet4Address) || a.isLoopbackAddress()) continue;
                    String ip = a.getHostAddress();
                    if (n.startsWith("wlan") || n.startsWith("swlan") || n.startsWith("ap") || n.startsWith("eth")) { if (best.isEmpty() || n.startsWith("swlan") || n.startsWith("ap")) best = ip; }
                    else if (any.isEmpty() && !n.startsWith("rmnet") && !n.startsWith("ccmni")) any = ip;
                }
            }
        } catch (Exception ignored) {}
        return !best.isEmpty() ? best : any;
    }
    private void ipLoop() {
        new Thread(() -> {
            String ip = localIp();
            if (!ip.isEmpty() && !ip.equals(lastIp)) {
                try {
                    HttpURLConnection c = (HttpURLConnection) new URL("http://127.0.0.1:" + PORT + "/api/config").openConnection();
                    c.setRequestMethod("POST"); c.setDoOutput(true); c.setRequestProperty("Content-Type", "application/json");
                    c.getOutputStream().write(("{\"lanIp\":\"" + ip + "\",\"onlyIp\":true}").getBytes("UTF-8"));
                    if (c.getResponseCode() == 200) lastIp = ip; c.disconnect();
                } catch (Exception ignored) {}
            }
        }).start();
        ui.postDelayed(this::ipLoop, 15000);
    }

    /* ---------- versão nova no GitHub ---------- */
    private void checkUpdate(boolean manual) {
        String latest = "", url = "https://github.com/desde1981/karaoke-app/releases/latest/download/Karaoke-Android.apk";
        try { // pelo endereço da última versão (sem o limite de consultas da API do GitHub)
            HttpURLConnection c = (HttpURLConnection) new URL("https://github.com/desde1981/karaoke-app/releases/latest").openConnection();
            c.setInstanceFollowRedirects(false); c.setConnectTimeout(8000); c.setReadTimeout(8000);
            String loc = c.getHeaderField("Location"); c.disconnect();
            if (loc != null && loc.contains("/tag/")) latest = loc.substring(loc.lastIndexOf("/tag/") + 5).replaceFirst("^v", "");
        } catch (Exception e) { Log.w(TAG, "Atualização: " + e); }
        if (latest.isEmpty()) try {
            HttpURLConnection c = (HttpURLConnection) new URL("https://api.github.com/repos/desde1981/karaoke-app/releases/latest").openConnection();
            c.setRequestProperty("Accept", "application/vnd.github+json"); c.setConnectTimeout(8000); c.setReadTimeout(8000);
            if (c.getResponseCode() == 200) { StringBuilder sb = new StringBuilder(); try (InputStream in = c.getInputStream()) { byte[] buf = new byte[8192]; int n; while ((n = in.read(buf)) > 0) sb.append(new String(buf, 0, n, "UTF-8")); }
                latest = new JSONObject(sb.toString()).optString("tag_name", "").replaceFirst("^v", ""); }
        } catch (Exception e) { Log.w(TAG, "Atualização: " + e); }
        String mine = "";
        try { mine = getPackageManager().getPackageInfo(getPackageName(), 0).versionName; } catch (Exception ignored) {}
        final String lat = latest, me = mine, dl = url;
        if (latest.isEmpty()) { if (manual) ui.post(() -> Toast.makeText(this, "Não consegui ver se tem versão nova (sem internet?)", Toast.LENGTH_LONG).show()); return; }
        if (cmp(latest, mine) <= 0) { if (manual) ui.post(() -> Toast.makeText(this, "Você já está na versão mais nova (" + me + ")", Toast.LENGTH_LONG).show()); return; }
        ui.post(() -> new AlertDialog.Builder(this).setTitle("Versão nova: " + lat)
            .setMessage("Você está na " + me + ". Quer baixar a " + lat + " agora? Depois é só abrir o arquivo baixado para instalar por cima (os favoritos e as configurações continuam).")
            .setPositiveButton("Baixar", (d, w) -> { try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(dl))); } catch (Exception ignored) {} })
            .setNegativeButton("Agora não", null).show());
    }
    private static int cmp(String a, String b) {
        String[] x = a.split("\\."), y = b.split("\\.");
        for (int i = 0; i < 3; i++) { int p = i < x.length ? num(x[i]) : 0, q = i < y.length ? num(y[i]) : 0; if (p != q) return p - q; }
        return 0;
    }
    private static int num(String s) { try { return Integer.parseInt(s.replaceAll("[^0-9]", "")); } catch (Exception e) { return 0; } }

    /* ---------- botão Voltar = Esc; duas vezes = sair ---------- */
    @Override public boolean onKeyDown(int code, KeyEvent e) {
        if (code == KeyEvent.KEYCODE_BACK) {
            // primeiro fecha o que estiver aberto na tela (busca, configurações…); só sem nada aberto é que conta para sair
            web.evaluateJavascript("(window.androidBack && window.androidBack()) ? 'fechou' : 'nada'", v -> {
                if (v != null && v.contains("fechou")) return;
                long now = System.currentTimeMillis();
                if (now - lastBack < 1500) { confirmExit(); return; }
                lastBack = now;
                Toast.makeText(this, "Aperte Voltar de novo para sair", Toast.LENGTH_SHORT).show();
            });
            return true;
        }
        return super.onKeyDown(code, e);
    }
    private void confirmExit() {
        new AlertDialog.Builder(this).setTitle("Fechar o karaokê?").setPositiveButton("Fechar", (d, w) -> exitApp()).setNegativeButton("Cancelar", null).show();
    }
    private void exitApp() { finishAndRemoveTask(); ui.postDelayed(() -> System.exit(0), 300); }

    /* posição da tela escolhida nas configurações: h = deitada, v = em pé, auto = segue o aparelho */
    private void applyOrientation(String m) {
        int o = "v".equals(m) ? ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT : "auto".equals(m) ? ActivityInfo.SCREEN_ORIENTATION_FULL_USER : ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE;
        if (getRequestedOrientation() != o) setRequestedOrientation(o);
    }

    public class Bridge {
        @JavascriptInterface public void setOrientation(String m) {
            final String v = "v".equals(m) || "auto".equals(m) ? m : "h";
            getSharedPreferences("karaoke", Context.MODE_PRIVATE).edit().putString("orient", v).apply();
            ui.post(() -> applyOrientation(v));
        }
        @JavascriptInterface public void exit() { ui.post(MainActivity.this::exitApp); }
        @JavascriptInterface public String platform() { return "android"; }
        @JavascriptInterface public void setFree() { ui.post(() -> setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED)); } // controle (celular): deixa girar à vontade
        @JavascriptInterface public void checkUpdate() { new Thread(() -> MainActivity.this.checkUpdate(true)).start(); } // botão "Procurar atualização"
        @JavascriptInterface public void goLocal() { ui.post(() -> web.loadUrl("http://127.0.0.1:" + PORT + "/?sozinho=1")); } // volta a usar o karaokê deste aparelho
    }
}
