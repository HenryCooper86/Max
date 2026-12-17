package io.github.henrycooper86.max.updates

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

private const val PINNED = "a2ff2f7723d79d54ad7566f65cc6f9026201f49427d42e4f1e8d78d7e6114508"
private val OTHER = "ff".repeat(32)

class UpdateEligibilityTest {
    @Test fun `a debug build never updates itself`() {
        assertEquals(UpdateEligibility.DEBUG_BUILD, installEligibility(debugBuild = true, installerPackage = null))
        assertEquals(UpdateEligibility.DEBUG_BUILD, installEligibility(debugBuild = true, installerPackage = "com.android.vending"))
    }

    @Test fun `a Google Play install leaves updating to Play`() {
        assertEquals(UpdateEligibility.PLAY_INSTALL, installEligibility(false, "com.android.vending"))
    }

    @Test fun `sideloaded or self-installed releases may update`() {
        assertEquals(UpdateEligibility.ELIGIBLE, installEligibility(false, null))
        assertEquals(UpdateEligibility.ELIGIBLE, installEligibility(false, "io.github.henrycooper86.max"))
        assertEquals(UpdateEligibility.ELIGIBLE, installEligibility(false, "com.google.android.packageinstaller"))
    }

    @Test fun `the installed signer must be exactly the one the manifest names`() {
        val m = testManifest(signer = PINNED)
        assertEquals(UpdateEligibility.ELIGIBLE, manifestEligibility(setOf(PINNED), m))
        assertEquals(UpdateEligibility.SIGNER_MISMATCH, manifestEligibility(setOf(OTHER), m))
        assertEquals(UpdateEligibility.SIGNER_MISMATCH, manifestEligibility(setOf(PINNED, OTHER), m))
        assertEquals(UpdateEligibility.SIGNER_MISMATCH, manifestEligibility(emptySet(), m))
    }

    @Test fun `only a higher build is offered`() {
        val m = testManifest(versionCode = 1507)
        assertTrue(isNewer(m, 1506))
        assertFalse(isNewer(m, 1507))
        assertFalse(isNewer(m, 1600))
    }

    @Test fun `checks run at start and then every six hours`() {
        val hour = 60L * 60 * 1000
        assertTrue(checkIsDue(null, 1_000))
        assertFalse(checkIsDue(1_000, 1_000 + 5 * hour))
        assertTrue(checkIsDue(1_000, 1_000 + 6 * hour))
        assertTrue("a clock set back counts as due", checkIsDue(10 * hour, 1 * hour))
    }

    @Test fun `install is blocked while a conversation is running`() {
        assertTrue(installBlockedBy(true))
        assertFalse(installBlockedBy(false))
    }

    @Test fun `installer statuses map to what the rider sees`() {
        assertEquals(InstallOutcome.SUCCESS, installOutcome(android.content.pm.PackageInstaller.STATUS_SUCCESS))
        assertEquals(InstallOutcome.NEEDS_USER, installOutcome(android.content.pm.PackageInstaller.STATUS_PENDING_USER_ACTION))
        assertEquals(InstallOutcome.CANCELLED, installOutcome(android.content.pm.PackageInstaller.STATUS_FAILURE_ABORTED))
        assertEquals(InstallOutcome.FAILED, installOutcome(android.content.pm.PackageInstaller.STATUS_FAILURE_CONFLICT))
    }
}

class UpdateFlowTest {
    private val m = testManifest()

    @Test fun `a conversation that started during the download defers the commit`() {
        assertTrue(commitOrDefer(conversationActive = false))
        assertFalse(commitOrDefer(conversationActive = true))
    }

    @Test fun `a pending confirmation is kept, not launched, and waits for a quiet moment`() {
        val pending = reduceInstallEvent(UpdateState.Installing(m), InstallOutcome.NEEDS_USER, hasConfirmation = true)
        assertEquals(UpdateState.ConfirmPending(m), pending)
        assertFalse(mayShowConfirmation(pending, conversationActive = true))
        assertTrue(mayShowConfirmation(pending, conversationActive = false))
        assertFalse(mayShowConfirmation(UpdateState.Installing(m), conversationActive = false))
    }

    @Test fun `a pending status with no confirmation to show fails with a retry`() {
        assertEquals(
            UpdateState.Failed(m, UpdateFailure.INSTALL),
            reduceInstallEvent(UpdateState.Installing(m), InstallOutcome.NEEDS_USER, hasConfirmation = false)
        )
    }

    @Test fun `final statuses end the flow`() {
        val installing = UpdateState.Installing(m)
        assertEquals(UpdateState.UpToDate, reduceInstallEvent(installing, InstallOutcome.SUCCESS, false))
        assertEquals(UpdateState.Failed(m, UpdateFailure.CANCELLED), reduceInstallEvent(installing, InstallOutcome.CANCELLED, false))
        assertEquals(UpdateState.Failed(m, UpdateFailure.INSTALL), reduceInstallEvent(installing, InstallOutcome.FAILED, false))
    }

    @Test fun `a status in a state that is not waiting for one changes nothing`() {
        val ready = UpdateState.Ready(m)
        assertEquals(ready, reduceInstallEvent(ready, InstallOutcome.SUCCESS, false))
        assertEquals(UpdateState.Idle, reduceInstallEvent(UpdateState.Idle, InstallOutcome.FAILED, false))
    }

    @Test fun `no final status in time turns Installing into a retryable failure`() {
        assertEquals(UpdateState.Failed(m, UpdateFailure.TIMEOUT), reduceTimeout(UpdateState.Installing(m)))
        assertEquals(UpdateState.UpToDate, reduceTimeout(UpdateState.UpToDate))
        assertEquals(UpdateState.ConfirmPending(m), reduceTimeout(UpdateState.ConfirmPending(m)))
    }
}

class UpdateSessionAndCheckTest {
    private val m = testManifest()

    @Test fun `only the current session's statuses count`() {
        assertTrue(acceptsSession(7, 7))
        assertFalse("an abandoned session's abort", acceptsSession(8, 7))
        assertFalse("before this attempt has a session", acceptsSession(null, 7))
    }

    @Test fun `a check never replaces an install in progress, a waiting confirmation or a kept update`() {
        assertFalse(checkMayReplace(UpdateState.ConfirmPending(m)))
        assertFalse(checkMayReplace(UpdateState.Installing(m)))
        assertFalse(checkMayReplace(UpdateState.Downloading(m, 5)))
        assertFalse(checkMayReplace(UpdateState.Ready(m, deferred = true)))
        assertFalse(checkMayReplace(UpdateState.Off(UpdateEligibility.PLAY_INSTALL)))
    }

    @Test fun `a check may refresh the idle states`() {
        assertTrue(checkMayReplace(UpdateState.Idle))
        assertTrue(checkMayReplace(UpdateState.UpToDate))
        assertTrue(checkMayReplace(UpdateState.Checking))
        assertTrue(checkMayReplace(UpdateState.Ready(m)))
        assertTrue(checkMayReplace(UpdateState.NeedsPermission(m)))
        assertTrue(checkMayReplace(UpdateState.Failed(m, UpdateFailure.OFFLINE)))
    }
}
