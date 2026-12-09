package bg.magazin.ekrani;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.app.admin.DevicePolicyManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.PowerManager;

/** Нощно приспиване и сутрешно събуждане на телевизора. */
final class Power {
    private Power() { }

    static boolean canSleep(Context c) {
        try {
            DevicePolicyManager dpm = (DevicePolicyManager) c.getSystemService(Context.DEVICE_POLICY_SERVICE);
            return dpm.isAdminActive(new ComponentName(c, Admin.class));
        } catch (Exception e) { return false; }
    }

    /** Приспива телевизора (като бутона за изключване). */
    static boolean sleepNow(Context c) {
        if (!canSleep(c)) return false;
        try { ((DevicePolicyManager) c.getSystemService(Context.DEVICE_POLICY_SERVICE)).lockNow(); return true; }
        catch (Exception e) { return false; }
    }

    private static PendingIntent wakePi(Context c) {
        Intent i = new Intent(c, WakeReceiver.class);
        return PendingIntent.getBroadcast(c, 7, i, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    /** Нагласява будилник — в този момент телевизорът се включва сам. */
    static void scheduleWake(Context c, long at) {
        c.getSharedPreferences(MainActivity.PREFS, Context.MODE_PRIVATE).edit().putLong("wakeAt", at).apply();
        AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
        PendingIntent pi = wakePi(c);
        try {
            if (Build.VERSION.SDK_INT >= 31 && !am.canScheduleExactAlarms()) am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
            else {
                PendingIntent show = PendingIntent.getActivity(c, 8, new Intent(c, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
                am.setAlarmClock(new AlarmManager.AlarmClockInfo(at, show), pi);
            }
        } catch (Exception e) {
            try { am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi); } catch (Exception ignored) { }
        }
    }

    /** След рестарт будилниците се губят — нагласяме го пак, ако е в бъдещето. */
    static void restoreWake(Context c) {
        long at = c.getSharedPreferences(MainActivity.PREFS, Context.MODE_PRIVATE).getLong("wakeAt", 0);
        if (at > System.currentTimeMillis()) scheduleWake(c, at);
    }

    @SuppressWarnings("deprecation")
    static void wake(Context c) {
        try {
            PowerManager pm = (PowerManager) c.getSystemService(Context.POWER_SERVICE);
            PowerManager.WakeLock wl = pm.newWakeLock(PowerManager.SCREEN_BRIGHT_WAKE_LOCK
                    | PowerManager.ACQUIRE_CAUSES_WAKEUP | PowerManager.ON_AFTER_RELEASE, "ekrani:wake");
            wl.acquire(15000);
        } catch (Exception ignored) { }
        if (MainActivity.screen(c) == 0) return;
        KeepService.start(c);
        KeepService.launch(c);
        KeepService.wakeUp(c);
    }
}
