package bg.magazin.ekrani;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Сутрешна аларма — събужда телевизора и пуска рекламите. */
public class WakeReceiver extends BroadcastReceiver {
    @Override public void onReceive(Context c, Intent i) { Power.wake(c); }
}
