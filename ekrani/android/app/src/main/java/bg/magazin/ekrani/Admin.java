package bg.magazin.ekrani;

import android.app.admin.DeviceAdminReceiver;

/** Право „заключи екрана“ — с него приложението приспива телевизора вечер.
 *  Включва се веднъж през adb: dpm set-active-admin bg.magazin.ekrani/.Admin */
public class Admin extends DeviceAdminReceiver { }
