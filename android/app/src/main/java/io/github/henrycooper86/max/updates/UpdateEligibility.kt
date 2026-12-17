package io.github.henrycooper86.max.updates

/** Why this install does not update itself, or [ELIGIBLE]. */
enum class UpdateEligibility { ELIGIBLE, DEBUG_BUILD, PLAY_INSTALL, SIGNER_MISMATCH }

const val PLAY_STORE_PACKAGE = "com.android.vending"

/** Whether the updater may run at all, before any manifest is known. */
fun installEligibility(debugBuild: Boolean, installerPackage: String?): UpdateEligibility = when {
    debugBuild -> UpdateEligibility.DEBUG_BUILD
    installerPackage == PLAY_STORE_PACKAGE -> UpdateEligibility.PLAY_INSTALL
    else -> UpdateEligibility.ELIGIBLE
}

/**
 * What a fetched manifest means for this install: [UpdateEligibility.SIGNER_MISMATCH] unless the app's own signing
 * certificates are exactly the one the manifest names (the update could never install over this app otherwise).
 */
fun manifestEligibility(installedSigners: Set<String>, manifest: UpdateManifest): UpdateEligibility =
    if (installedSigners.size == 1 && installedSigners.first() == manifest.signerSha256) UpdateEligibility.ELIGIBLE
    else UpdateEligibility.SIGNER_MISMATCH

/** An update is offered only for a strictly higher build; never a downgrade or a reinstall. */
fun isNewer(manifest: UpdateManifest, installedVersionCode: Long): Boolean = manifest.versionCode > installedVersionCode
