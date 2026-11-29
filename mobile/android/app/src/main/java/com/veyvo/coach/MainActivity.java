package com.veyvo.coach;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // The flavor's own plugins (github: the updater; play: none) must be registered before the bridge starts.
        ChannelPlugins.register(this);
        super.onCreate(savedInstanceState);
    }
}
