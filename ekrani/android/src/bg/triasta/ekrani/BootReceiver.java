package bg.triasta.ekrani;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** След включване на телевизора: пуска пазача, а той — екрана с клиповете. */
public class BootReceiver extends BroadcastReceiver {
  @Override public void onReceive(Context c, Intent i) {
    KeepService.start(c);
    MainActivity.launch(c);
  }
}
