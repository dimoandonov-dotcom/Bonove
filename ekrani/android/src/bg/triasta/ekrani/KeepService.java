package bg.triasta.ekrani;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;

/**
 * Пазач: когато телевизорът се събуди от сън, връща нашия екран;
 * ако някой е излязъл от приложението, след 10 минути го пуска пак.
 */
public class KeepService extends Service {
  static final long AWAY_MS = 10 * 60 * 1000;
  private final Handler h = new Handler(Looper.getMainLooper());
  private final BroadcastReceiver screenOn = new BroadcastReceiver() {
    @Override public void onReceive(Context c, Intent i) {
      h.postDelayed(() -> MainActivity.launch(KeepService.this), 4000);
    }
  };
  private final Runnable tick = new Runnable() {
    @Override public void run() {
      if (!MainActivity.visible && MainActivity.awaySince > 0
          && SystemClock.elapsedRealtime() - MainActivity.awaySince > AWAY_MS) {
        MainActivity.awaySince = SystemClock.elapsedRealtime();
        MainActivity.launch(KeepService.this);
      }
      h.postDelayed(this, 30000);
    }
  };

  static void start(Context c) {
    Intent i = new Intent(c, KeepService.class);
    try {
      if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i); else c.startService(i);
    } catch (Exception e) { /* няма как — приложението пак работи */ }
  }

  @Override public void onCreate() {
    super.onCreate();
    if (Build.VERSION.SDK_INT >= 26) {
      NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
      nm.createNotificationChannel(new NotificationChannel("keep", "Екрани 300", NotificationManager.IMPORTANCE_MIN));
      Notification n = new Notification.Builder(this, "keep").setContentTitle("Екрани 300")
          .setSmallIcon(android.R.drawable.ic_media_play).build();
      try {
        if (Build.VERSION.SDK_INT >= 34) startForeground(1, n, android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        else startForeground(1, n);
      } catch (Exception e) { /* без пазача приложението пак работи */ }
    }
    if (Build.VERSION.SDK_INT >= 33) registerReceiver(screenOn, new IntentFilter(Intent.ACTION_SCREEN_ON), Context.RECEIVER_EXPORTED);
    else registerReceiver(screenOn, new IntentFilter(Intent.ACTION_SCREEN_ON));
    h.postDelayed(tick, 30000);
  }

  @Override public int onStartCommand(Intent i, int f, int id) { return START_STICKY; }
  @Override public void onDestroy() { try { unregisterReceiver(screenOn); } catch (Exception e) {} h.removeCallbacksAndMessages(null); super.onDestroy(); }
  @Override public IBinder onBind(Intent i) { return null; }
}
