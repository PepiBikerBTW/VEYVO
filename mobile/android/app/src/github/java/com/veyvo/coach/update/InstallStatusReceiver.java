package com.veyvo.coach.update;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * The PackageInstaller status of a session VEYVO committed (an explicit, mutable PendingIntent; not
 * exported). The work runs on the updater's executor; goAsync keeps the broadcast alive until it is done.
 */
public class InstallStatusReceiver extends BroadcastReceiver {

    @Override
    public void onReceive(Context context, Intent intent) {
        PendingResult pending = goAsync();
        Updater.get(context).onInstallStatus(intent, pending::finish);
    }
}
