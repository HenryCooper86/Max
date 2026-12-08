package io.github.henrycooper86.max.ui

import org.junit.Assert.assertEquals
import org.junit.Test

class RelayDefaultsTest {
    @Test fun `a debug build starts on the emulator's host whatever relay is configured`() {
        assertEquals("ws://10.0.2.2:8787/agent", defaultRelayUrl(debugBuild = true, relayHost = ""))
        assertEquals("ws://10.0.2.2:8787/agent", defaultRelayUrl(debugBuild = true, relayHost = "relay.max.example"))
    }

    @Test fun `any other build starts on the configured relay over TLS`() {
        assertEquals("wss://relay.max.example/agent", defaultRelayUrl(debugBuild = false, relayHost = " relay.max.example "))
        assertEquals("wss://203.0.113.7:8443/agent", defaultRelayUrl(debugBuild = false, relayHost = "203.0.113.7:8443"))
    }

    @Test fun `with no relay configured it starts on the placeholder, never on cleartext`() {
        assertEquals("wss://relay.example.com/agent", defaultRelayUrl(debugBuild = false, relayHost = ""))
        assertEquals("wss://relay.example.com/agent", defaultRelayUrl(debugBuild = false, relayHost = "   "))
    }
}
