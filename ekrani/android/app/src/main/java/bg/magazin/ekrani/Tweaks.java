package bg.magazin.ekrani;

import android.content.ContentResolver;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;

/** Системни настройки, които телевизорът сам връща след рестарт:
 *  — „Wireless debugging“ да е включено (за поддръжка от лаптопа в магазина);
 *  — екранът да не угасва сам след няколко часа без дистанционно.
 *  Работи само ако правото WRITE_SECURE_SETTINGS е дадено веднъж през adb. */
final class Tweaks {
    private Tweaks() { }

    static void apply(Context c) {
        if (c.checkSelfPermission("android.permission.WRITE_SECURE_SETTINGS") != PackageManager.PERMISSION_GRANTED) return;
        ContentResolver cr = c.getContentResolver();
        try { if (Settings.Secure.getInt(cr, "attentive_timeout", 0) != -1) Settings.Secure.putInt(cr, "attentive_timeout", -1); } catch (Exception ignored) { }
        try { if (Settings.Global.getInt(cr, "adb_wifi_enabled", 0) != 1) Settings.Global.putInt(cr, "adb_wifi_enabled", 1); } catch (Exception ignored) { }
    }

    /** След включване Wi-Fi-то идва с малко закъснение — опитваме няколко пъти. */
    static void applySoon(Context c) {
        Context a = c.getApplicationContext();
        Handler h = new Handler(Looper.getMainLooper());
        for (long d : new long[] { 0, 20000, 60000, 180000 }) h.postDelayed(() -> apply(a), d);
    }
}
