package com.veyvo.coach;

import com.getcapacitor.BridgeActivity;
import com.veyvo.coach.update.VeyvoUpdaterPlugin;

/** The github flavor's own plugins: the in-app updater. The play flavor has an empty copy (src/play). */
final class ChannelPlugins {

    private ChannelPlugins() {}

    static void register(BridgeActivity activity) {
        activity.registerPlugin(VeyvoUpdaterPlugin.class);
    }
}
