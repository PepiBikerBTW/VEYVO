package com.veyvo.coach;

import com.getcapacitor.BridgeActivity;

/** The play flavor has no plugins of its own: Google Play updates the app, so there is no updater. */
final class ChannelPlugins {

    private ChannelPlugins() {}

    static void register(BridgeActivity activity) {}
}
