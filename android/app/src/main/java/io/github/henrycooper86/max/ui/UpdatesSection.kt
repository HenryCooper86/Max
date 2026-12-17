package io.github.henrycooper86.max.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import io.github.henrycooper86.max.BuildConfig
import io.github.henrycooper86.max.ui.theme.Visor
import io.github.henrycooper86.max.ui.theme.VisorSpace
import io.github.henrycooper86.max.ui.theme.VisorType
import io.github.henrycooper86.max.updates.UpdateFailure
import io.github.henrycooper86.max.updates.UpdateState
import io.github.henrycooper86.max.updates.installBlockedBy

/**
 * Settings: this app's own over-the-air updates. Hidden entirely on debug builds, Play installs and builds the
 * relay's update is not signed for, since those never update themselves.
 */
@Composable
internal fun UpdatesSection(conversationActive: Boolean, viewModel: MainViewModel) {
    val updates = viewModel.updates
    val state = updates.state
    if (state is UpdateState.Off) return
    val c = Visor.colors
    val manifest = when (state) {
        is UpdateState.Ready -> state.manifest
        is UpdateState.NeedsPermission -> state.manifest
        is UpdateState.Downloading -> state.manifest
        is UpdateState.Installing -> state.manifest
        is UpdateState.ConfirmPending -> state.manifest
        is UpdateState.Failed -> state.manifest
        else -> null
    }
    val busy = state is UpdateState.Checking || state is UpdateState.Downloading || state is UpdateState.Installing
    val canInstall = manifest != null && !busy && state !is UpdateState.Idle
    SettingsGroup(tr(Str.UPDATE_GROUP)) {
        SettingsRow(
            title = tr(Str.UPDATE_VERSION),
            supporting = "${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})",
            supportingColor = c.textSecondary
        )
        SettingsBlock {
            Text(statusLine(state), color = if (state is UpdateState.Failed) c.danger else c.text, style = VisorType.body)
            if (state is UpdateState.NeedsPermission) {
                Text(tr(Str.UPDATE_PERMISSION), color = c.textSecondary, style = VisorType.caption)
            }
            val notes = manifest?.notes(zh = Localization.language == AppLanguage.ZH)
            if (notes != null && state !is UpdateState.Installing) {
                Text(notes, color = c.textSecondary, style = VisorType.caption)
            }
            if (canInstall && installBlockedBy(conversationActive)) {
                Text(tr(Str.UPDATE_BLOCKED_LIVE), color = c.warn, style = VisorType.caption)
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(VisorSpace.x2)) {
                VisorButton(tr(Str.UPDATE_CHECK), onClick = { updates.check(manual = true) }, enabled = !busy)
                if (canInstall) {
                    VisorButton(
                        text = when {
                            state is UpdateState.NeedsPermission -> tr(Str.UPDATE_OPEN_SETTINGS)
                            state is UpdateState.ConfirmPending -> tr(Str.UPDATE_SHOW_PROMPT)
                            state is UpdateState.Failed -> tr(Str.UPDATE_RETRY)
                            else -> tr(Str.UPDATE_INSTALL)
                        },
                        onClick = { updates.install(conversationActive) },
                        enabled = !installBlockedBy(conversationActive),
                        style = VisorButtonStyle.PRIMARY
                    )
                }
            }
        }
    }
}

private fun statusLine(state: UpdateState): String = when (state) {
    UpdateState.Idle, is UpdateState.Off -> ""
    UpdateState.Checking -> tr(Str.UPDATE_CHECKING)
    UpdateState.UpToDate -> tr(Str.UPDATE_UP_TO_DATE)
    is UpdateState.Ready -> readyLine(state.manifest.versionName, state.manifest.versionCode) +
        if (state.deferred) "\n" + tr(Str.UPDATE_DEFERRED) else ""
    is UpdateState.NeedsPermission -> readyLine(state.manifest.versionName, state.manifest.versionCode)
    is UpdateState.Downloading -> tr(Str.UPDATE_DOWNLOADING, "p" to (state.bytes * 100 / state.manifest.size.coerceAtLeast(1)))
    is UpdateState.Installing -> tr(Str.UPDATE_INSTALLING)
    is UpdateState.ConfirmPending -> tr(Str.UPDATE_CONFIRM_WAIT)
    is UpdateState.Failed -> tr(
        when (state.reason) {
            UpdateFailure.OFFLINE -> Str.UPDATE_ERR_OFFLINE
            UpdateFailure.TIMEOUT -> Str.UPDATE_ERR_TIMEOUT
            UpdateFailure.CANCELLED -> Str.UPDATE_ERR_CANCELLED
            UpdateFailure.INSTALL -> Str.UPDATE_ERR_INSTALL
            else -> Str.UPDATE_ERR_VERIFY
        }
    )
}

private fun readyLine(name: String, code: Long) = tr(Str.UPDATE_READY, "v" to name, "n" to code)
