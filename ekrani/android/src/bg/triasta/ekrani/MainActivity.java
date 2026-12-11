package bg.triasta.ekrani;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.WindowManager;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.GridLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

/** Цял екран с клиповете на ekrani.up.railway.app/tv/N. */
public class MainActivity extends Activity {
  static final String BASE = "https://ekrani.up.railway.app/tv/";
  static volatile boolean visible = false;
  static volatile long awaySince = 0;

  private final Handler h = new Handler(Looper.getMainLooper());
  private FrameLayout root;
  private WebView web;
  private SharedPreferences prefs;
  private int backPresses = 0;
  private long backFirst = 0;
  private volatile String pageUrl = "";
  static final int VERSION = 4;

  /** Команди от страницата (тоест от админа) — само за нашия адрес. */
  public class Bridge {
    private boolean ours() { return pageUrl.startsWith("https://ekrani.up.railway.app/"); }
    @JavascriptInterface public String info() {
      boolean ov = Build.VERSION.SDK_INT < 23 || Settings.canDrawOverlays(MainActivity.this);
      boolean inst = Build.VERSION.SDK_INT < 26 || getPackageManager().canRequestPackageInstalls();
      return "{\"v\":" + VERSION + ",\"overlay\":" + ov + ",\"install\":" + inst + ",\"android\":" + Build.VERSION.SDK_INT + "}";
    }
    @JavascriptInterface public void restart() { if (ours()) h.post(() -> { if (web != null) web.clearCache(true); showPlayer(); }); }
    @JavascriptInterface public void setScreen(String n) {
      if (!ours() || n == null || !n.matches("[0-9A-Za-z_-]{1,20}")) return;
      prefs.edit().putString("screen", n).apply(); h.post(MainActivity.this::load);
    }
    @JavascriptInterface public void update(String url) {
      if (!ours() || url == null || !url.startsWith("https://ekrani.up.railway.app/")) return;
      if (Build.VERSION.SDK_INT >= 26 && !getPackageManager().canRequestPackageInstalls()) {
        // първия път Android пита дали „Екрани 300“ може да инсталира — отваряме това меню
        h.post(() -> { try { startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getPackageName()))); } catch (Exception e) {} });
        return;
      }
      Updater.run(MainActivity.this, url);
    }
  }

  static void launch(Context c) {
    Intent i = new Intent(c, MainActivity.class);
    i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT);
    try { c.startActivity(i); } catch (Exception e) { /* без разрешение „над другите“ Android може да откаже */ }
  }

  @Override protected void onCreate(Bundle b) {
    super.onCreate(b);
    getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
        | WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON);
    prefs = getSharedPreferences("ekrani", MODE_PRIVATE);
    root = new FrameLayout(this);
    root.setBackgroundColor(Color.BLACK);
    setContentView(root);
    KeepService.start(this);
    if (prefs.getString("screen", "").isEmpty()) showSetup(); else showPlayer();
  }

  @Override protected void onResume() { super.onResume(); visible = true; awaySince = 0; immersive(); if (web != null) web.onResume(); }
  @Override protected void onPause() { super.onPause(); visible = false; awaySince = SystemClock.elapsedRealtime(); }
  @Override public void onWindowFocusChanged(boolean f) { super.onWindowFocusChanged(f); if (f) immersive(); }

  private void immersive() {
    root.setSystemUiVisibility(View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
        | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
        | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN);
  }

  /* ---------- избор на номер на екрана ---------- */
  private void showSetup() {
    if (web != null) { root.removeView(web); web.destroy(); web = null; }
    root.removeAllViews();
    LinearLayout box = new LinearLayout(this);
    box.setOrientation(LinearLayout.VERTICAL);
    box.setGravity(Gravity.CENTER);
    box.setBackgroundColor(Color.rgb(43, 33, 26));
    TextView t = new TextView(this);
    t.setText("Кой екран е този телевизор?");
    t.setTextColor(Color.WHITE); t.setTextSize(34); t.setGravity(Gravity.CENTER);
    box.addView(t);
    TextView s = new TextView(this);
    s.setText("Избери номера със стрелките и натисни OK. Номерът се вижда в админа.");
    s.setTextColor(Color.rgb(220, 200, 180)); s.setTextSize(18); s.setGravity(Gravity.CENTER); s.setPadding(0, 10, 0, 30);
    box.addView(s);
    GridLayout g = new GridLayout(this);
    g.setColumnCount(6);
    String cur = prefs.getString("screen", "");
    Button first = null;
    for (int n = 1; n <= 12; n++) {
      final String num = String.valueOf(n);
      Button btn = new Button(this);
      btn.setText(num); btn.setTextSize(30); btn.setMinWidth(150); btn.setMinHeight(120);
      btn.setOnClickListener(v -> { prefs.edit().putString("screen", num).apply(); askOverlay(); showPlayer(); });
      g.addView(btn);
      if (first == null || num.equals(cur)) first = btn;
    }
    box.addView(g);
    root.addView(box, new FrameLayout.LayoutParams(-1, -1));
    if (first != null) first.requestFocus();
  }

  /** Без това Android не дава на приложението само да излезе отпред след включване. */
  private void askOverlay() {
    if (Build.VERSION.SDK_INT < 23 || Settings.canDrawOverlays(this)) return;
    try {
      startActivity(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:" + getPackageName())));
    } catch (Exception e) {
      try { startActivity(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION)); } catch (Exception e2) { /* менюто го няма */ }
    }
  }

  /* ---------- клиповете ---------- */
  private void showPlayer() {
    root.removeAllViews();
    web = new WebView(this);
    web.setBackgroundColor(Color.BLACK);
    WebSettings ws = web.getSettings();
    ws.setJavaScriptEnabled(true);
    ws.setDomStorageEnabled(true);
    ws.setMediaPlaybackRequiresUserGesture(false);
    ws.setLoadWithOverviewMode(true);
    ws.setUseWideViewPort(true);
    ws.setCacheMode(WebSettings.LOAD_DEFAULT);
    ws.setUserAgentString(ws.getUserAgentString() + " Ekrani300App/" + VERSION);
    web.setLayerType(View.LAYER_TYPE_HARDWARE, null);
    web.setFocusable(false);
    web.setWebChromeClient(new WebChromeClient());
    web.addJavascriptInterface(new Bridge(), "EkraniApp");
    web.setWebViewClient(new WebViewClient() {
      @Override public void onPageStarted(WebView v, String url, android.graphics.Bitmap f) { pageUrl = url == null ? "" : url; }
      @Override public void onReceivedError(WebView v, WebResourceRequest r, WebResourceError e) {
        if (r.isForMainFrame()) retry();
      }
      @Override public boolean onRenderProcessGone(WebView v, RenderProcessGoneDetail d) {
        // страницата се срина — правим нова
        root.removeView(v); v.destroy(); web = null; h.postDelayed(MainActivity.this::showPlayer, 1000); return true;
      }
    });
    root.addView(web, new FrameLayout.LayoutParams(-1, -1));
    load();
  }

  private void load() { if (web != null) web.loadUrl(BASE + prefs.getString("screen", "1") + "?app=1"); }

  private void retry() {
    // няма интернет (напр. рутерът още тръгва след тока) — опитваме пак след 10 сек
    h.removeCallbacksAndMessages(null);
    if (web != null) web.loadData("<html><body style='background:#000;color:#777;font:24px sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0'>Няма връзка — опитвам пак…</body></html>", "text/html; charset=utf-8", "UTF-8");
    h.postDelayed(this::load, 10000);
  }

  /* ---------- дистанционно ---------- */
  @Override public boolean dispatchKeyEvent(KeyEvent e) {
    int k = e.getKeyCode();
    if (web == null) return super.dispatchKeyEvent(e); // в менюто за номер — всичко работи нормално
    if (e.getAction() != KeyEvent.ACTION_DOWN) return k == KeyEvent.KEYCODE_BACK || k == KeyEvent.KEYCODE_MENU || super.dispatchKeyEvent(e);
    if (k == KeyEvent.KEYCODE_MENU) { showSetup(); return true; }
    if (k == KeyEvent.KEYCODE_BACK) {
      // 5 пъти „Назад“ бързо — смяна на номера; иначе не излизаме
      long now = SystemClock.elapsedRealtime();
      if (now - backFirst > 4000) { backFirst = now; backPresses = 0; }
      if (++backPresses >= 5) { backPresses = 0; showSetup(); }
      return true;
    }
    if (k == KeyEvent.KEYCODE_DPAD_CENTER || k == KeyEvent.KEYCODE_ENTER) { load(); return true; } // OK — презареждане
    return super.dispatchKeyEvent(e);
  }

  @Override protected void onDestroy() { h.removeCallbacksAndMessages(null); if (web != null) web.destroy(); super.onDestroy(); }
}
