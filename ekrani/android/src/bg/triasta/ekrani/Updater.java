package bg.triasta.ekrani;

import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInstaller;
import android.os.Build;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/** Сваля новата версия от сървъра и отваря „Инсталиране“ на телевизора. */
public class Updater extends BroadcastReceiver {
  static void run(Context ctx, String url) {
    final Context c = ctx.getApplicationContext();
    new Thread(() -> {
      try {
        HttpURLConnection h = (HttpURLConnection) new URL(url).openConnection();
        h.setConnectTimeout(20000); h.setReadTimeout(60000);
        PackageInstaller pi = c.getPackageManager().getPackageInstaller();
        PackageInstaller.SessionParams p = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        p.setAppPackageName(c.getPackageName());
        int id = pi.createSession(p);
        PackageInstaller.Session s = pi.openSession(id);
        try (InputStream in = h.getInputStream(); OutputStream out = s.openWrite("ekrani.apk", 0, -1)) {
          byte[] buf = new byte[65536]; int n;
          while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
          s.fsync(out);
        }
        Intent i = new Intent(c, Updater.class);
        int fl = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);
        s.commit(PendingIntent.getBroadcast(c, id, i, fl).getIntentSender());
        s.close();
      } catch (Exception e) { /* опитваме пак при следващата команда */ }
    }).start();
  }

  @Override public void onReceive(Context c, Intent i) {
    int st = i.getIntExtra(PackageInstaller.EXTRA_STATUS, -999);
    if (st == PackageInstaller.STATUS_PENDING_USER_ACTION) {
      Intent confirm = i.getParcelableExtra(Intent.EXTRA_INTENT);
      if (confirm != null) { confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK); try { c.startActivity(confirm); } catch (Exception e) {} }
    }
  }
}
