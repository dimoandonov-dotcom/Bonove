package bg.magazin.ekrani;

import android.app.Activity;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInstaller;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/** Самообновяване: проверява сървъра за нова версия, сваля я и показва прозореца
 *  „Инсталиране“ — персоналът само натиска OK. Без Downloader и без писане. */
class Updater {
    private static volatile boolean busy = false;

    static void check(Activity a) {
        if (busy) return;
        busy = true;
        final Context c = a.getApplicationContext();
        new Thread(() -> {
            try {
                String json = read(BuildConfig.BASE_URL + "/api/app");
                int ver = Integer.parseInt(json.replaceAll("(?s).*\"version\"\\s*:\\s*(\\d+).*", "$1"));
                String url = json.replaceAll("(?s).*\"url\"\\s*:\\s*\"([^\"]+)\".*", "$1");
                if (ver <= BuildConfig.VERSION_CODE) return;
                if (Build.VERSION.SDK_INT >= 26 && !c.getPackageManager().canRequestPackageInstalls()) {
                    // еднократно разрешение „Инсталиране на неизвестни приложения“ за Екрани
                    SharedPreferences p = c.getSharedPreferences(MainActivity.PREFS, Context.MODE_PRIVATE);
                    if (p.getInt("askedInstall", 0) == ver) return;
                    p.edit().putInt("askedInstall", ver).apply();
                    a.runOnUiThread(() -> {
                        try {
                            a.startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + c.getPackageName())));
                        } catch (Exception ignored) { }
                    });
                    return;
                }
                install(c, url.startsWith("http") ? url : BuildConfig.BASE_URL + url);
            } catch (Exception ignored) {
            } finally { busy = false; }
        }).start();
    }

    private static String read(String u) throws Exception {
        HttpURLConnection h = (HttpURLConnection) new URL(u).openConnection();
        h.setConnectTimeout(15000); h.setReadTimeout(15000);
        try (InputStream in = h.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] b = new byte[8192]; int n;
            while ((n = in.read(b)) > 0) out.write(b, 0, n);
            return out.toString("UTF-8");
        } finally { h.disconnect(); }
    }

    private static HttpURLConnection open(String u) throws Exception {
        // следваме пренасочванията ръчно (GitHub → хранилището на файловете)
        for (int i = 0; i < 6; i++) {
            HttpURLConnection h = (HttpURLConnection) new URL(u).openConnection();
            h.setInstanceFollowRedirects(false);
            h.setConnectTimeout(20000); h.setReadTimeout(60000);
            int code = h.getResponseCode();
            if (code >= 300 && code < 400) { String loc = h.getHeaderField("Location"); h.disconnect(); u = new URL(new URL(u), loc).toString(); continue; }
            if (code != 200) throw new Exception("HTTP " + code);
            return h;
        }
        throw new Exception("твърде много пренасочвания");
    }

    private static void install(Context c, String url) throws Exception {
        PackageInstaller pi = c.getPackageManager().getPackageInstaller();
        PackageInstaller.SessionParams sp = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        sp.setAppPackageName(c.getPackageName());
        int id = pi.createSession(sp);
        try (PackageInstaller.Session s = pi.openSession(id)) {
            HttpURLConnection h = open(url);
            try (InputStream in = h.getInputStream(); OutputStream out = s.openWrite("ekrani", 0, -1)) {
                byte[] b = new byte[65536]; int n;
                while ((n = in.read(b)) > 0) out.write(b, 0, n);
                s.fsync(out);
            } finally { h.disconnect(); }
            int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);
            PendingIntent done = PendingIntent.getBroadcast(c, id, new Intent(c, InstallReceiver.class), flags);
            s.commit(done.getIntentSender());
        }
    }
}
