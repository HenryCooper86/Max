import { DEFAULT_VOICE_STYLE, VOICE_STYLES } from "../../shared/voice-styles";
import { useMemo } from "react";
import type { VoiceProviderSummary } from "../../shared/agent";
import { combineHazardLevels } from "../../shared/ride";
import { useAssistant } from "./AssistantContext";
import { LanguageToggle, useLanguage } from "./LanguageToggle";
import { Row, Section, SettingsSheetFrame } from "./SettingsSheetFrame";
import { TemplatePicker, TemplateSwatch, type AppearanceControls } from "./TemplatePicker";
import { BrandMark } from "./VisorVisual";
import { VisualizerBadge, VisualizerPicker } from "./VisualizerPicker";
import { VoiceEqualizerPanel } from "./VoiceEqualizerPanel";
import { backendMissingKey, deviceAssistantCopy, deviceCopyKey, localized, relayLine } from "../lib/i18n";
import type { AmapConsentControls } from "../hooks/useAmapConsent";
import type { HelmetAgent } from "../hooks/useHelmetAgent";
import {
  CONNECTION_LABELS,
  CONNECTION_LABELS_EN,
  CREDENTIAL_LABELS,
  HAZARD_ACTIONS,
  HAZARD_ACTIONS_EN,
  HAZARD_LABELS,
  HAZARD_LABELS_EN,
  NETWORK_LABELS,
  NETWORK_LABELS_EN,
  PERMISSION_LABELS,
  PERMISSION_LABELS_EN,
  RIDE_MODES,
  RIDE_MODE_LABELS,
  RIDE_MODE_LABELS_EN
} from "../lib/constants";
import { usableEqualizerOptions } from "../lib/equalizer";
import { findTemplate } from "../lib/templates";

type Props = {
  agent: HelmetAgent;
  amapConsent: AmapConsentControls;
  appearance: AppearanceControls;
  onClose: () => void;
};

function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
  wrap = false
}: {
  label: string;
  options: ReadonlyArray<{ value: T; label: string }>;
  value: T;
  onChange: (value: T) => void;
  wrap?: boolean;
}) {
  return (
    <div className={`settingsSegment${wrap ? " wrap" : ""}`} role="group" aria-label={label}>
      {options.map((option) => (
        <button
          type="button"
          key={option.value}
          className={value === option.value ? "active" : ""}
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function WebSettingsSheet({ agent, amapConsent, appearance, onClose }: Props) {
  const { language, t } = useLanguage();
  const assistant = useAssistant();
  const en = language === "en-US";
  const fusedHazard = combineHazardLevels(agent.rideContext.hazardLevel, agent.weather?.riskLevel ?? "normal");
  const voice = agent.health?.voice;
  const providers = voice?.providers ?? [];
  const providerLabel = (id: string) => providers.find((provider) => provider.id === id)?.label ?? id;
  const canPickBackend = Boolean(voice?.switching && providers.length);
  const selectedBackend =
    agent.voiceProvider && providers.some((provider) => provider.id === agent.voiceProvider)
      ? agent.voiceProvider
      : (voice?.active ?? "");
  // Only the ten-band offer is usable; an older relay's is ignored (no panel).
  const equalizerOptions = useMemo(() => usableEqualizerOptions(voice?.equalizer), [voice?.equalizer]);
  const activeTemplate = findTemplate(appearance.templateId);
  const connectionLabels = en ? CONNECTION_LABELS_EN : CONNECTION_LABELS;
  const permissionLabels = en ? PERMISSION_LABELS_EN : PERMISSION_LABELS;

  const transportDetail = t(
    agent.transport !== "webrtc"
      ? "settings.transportHelp"
      : agent.health?.webrtc === false
        ? "settings.transportOff"
        : agent.sessionTransport === "websocket"
          ? "settings.transportFellBack"
          : "settings.transportHelp"
  );

  const backendOption = (provider: VoiceProviderSummary) => {
    const selected = provider.id === selectedBackend;
    const description = relayLine(language, provider.description, provider.descriptionZh);
    return (
      <button
        type="button"
        key={provider.id}
        className={`backendOption${selected ? " active" : ""}`}
        aria-pressed={selected}
        disabled={!provider.configured}
        onClick={() => agent.setVoiceProvider(provider.id)}
      >
        <span className="backendRadio" aria-hidden="true" />
        <span className="backendText">
          <span className="backendTitle">
            <strong>{provider.label}</strong>
            <span className={`backendKind ${provider.kind}`}>{t(`settings.backendKind.${provider.kind}`)}</span>
            {provider.local ? (
              <span className="backendKind local" title={t("settings.backendLocalHelp")}>
                {t("settings.backendLocal")}
              </span>
            ) : null}
          </span>
          {description ? <span className="backendDescription">{description}</span> : null}
          {!provider.configured ? <span className="backendMissing">{t(backendMissingKey(provider))}</span> : null}
        </span>
      </button>
    );
  };

  return (
    <SettingsSheetFrame titleId="settings-title" title={t("settings.title")} onClose={onClose}>
      <div className="settingsContent">
        <Section title={t("settings.assistant")} help={canPickBackend ? t("settings.voiceBackendHelp") : undefined}>
          <div className="settingsIdentity">
            <BrandMark />
            <div>
              <strong>{assistant.name}</strong>
              <span>{assistant.tagline || deviceAssistantCopy(t, language, "voice.assistantKind", assistant)}</span>
            </div>
          </div>
          <Row label={t("settings.wakePhrase")}>
            <span className="settingsValue">
              {assistant.wakeWordEnabled ? `“${assistant.wakePhrase}”` : t("settings.wakeOff")}
            </span>
          </Row>
          {canPickBackend ? (
            <Row label={t("settings.voiceBackend")} stack>
              <div className="backendList" role="group" aria-label={t("settings.voiceBackend")}>
                {providers.map(backendOption)}
              </div>
            </Row>
          ) : (
            <Row label={t("settings.voiceBackend")} detail={voice ? t("settings.voiceBackendFixed") : undefined}>
              <span className="settingsValue">{voice ? providerLabel(voice.active) : agent.provider}</span>
            </Row>
          )}
          <Row label={t("settings.liveBackend")}>
            <span className={`settingsValue${agent.sessionProvider ? " live" : " muted"}`}>
              {agent.sessionProvider ? providerLabel(agent.sessionProvider) : t("settings.liveBackendNone")}
            </span>
          </Row>
        </Section>

        <Section title={t("settings.voice")}>
          <Row label={t("language.label")} detail={t("settings.languageHelp", { name: assistant.name })}>
            <LanguageToggle />
          </Row>
          <Row label={localized(language, "声音", "Voice")}>
            <Segmented
              label={localized(language, "语音性别", "Voice gender")}
              value={agent.voiceGender}
              onChange={agent.setVoiceGender}
              options={[
                { value: "female", label: localized(language, "女声", "Female") },
                { value: "male", label: localized(language, "男声", "Male") }
              ]}
            />
          </Row>
          <Row
            label={localized(language, "语气", "Tone")}
            detail={t("settings.voiceHelp", { name: assistant.name })}
            stack
          >
            <Segmented
              label={localized(language, "语气风格", "Voice style")}
              value={agent.voicePersonality ?? assistant.voiceStyle ?? DEFAULT_VOICE_STYLE}
              onChange={agent.setVoicePersonality}
              wrap
              options={VOICE_STYLES.map((style) => ({
                value: style.id,
                label: en ? style.label.en : style.label.zh
              }))}
            />
          </Row>
          {equalizerOptions ? (
            <Row
              label={t("settings.equalizer")}
              detail={
                equalizerOptions.adjustable
                  ? t("settings.equalizerHelp", { name: assistant.name })
                  : t("settings.equalizerFixed")
              }
              stack
            >
              <VoiceEqualizerPanel
                options={equalizerOptions}
                value={agent.equalizer}
                onChange={agent.setEqualizer}
                enabled={agent.equalizerEnabled}
                onEnabledChange={agent.setEqualizerEnabled}
              />
            </Row>
          ) : null}
        </Section>

        <Section title={t("settings.appearance")} help={appearance.pinned ? undefined : t("settings.appearanceHelp")}>
          {appearance.pinned && activeTemplate ? (
            <Row label={t("settings.template")} detail={t("settings.templatePinned")}>
              <span className="templatePinned">
                <TemplateSwatch template={activeTemplate} />
                <span className="settingsValue">{en ? activeTemplate.label.en : activeTemplate.label.zh}</span>
              </span>
            </Row>
          ) : (
            <Row label={t("settings.template")} stack>
              <TemplatePicker value={appearance.templateId} onSelect={appearance.onSelect} />
            </Row>
          )}
          {appearance.pinned ? (
            <Row label={t("settings.visualizer")} detail={t("settings.templatePinned")}>
              <VisualizerBadge value={appearance.visualizer} />
            </Row>
          ) : (
            <Row label={t("settings.visualizer")} detail={t("settings.visualizerHelp")} stack>
              <VisualizerPicker value={appearance.visualizer} onSelect={appearance.onSelectVisualizer} />
            </Row>
          )}
        </Section>

        <Section title={t(deviceCopyKey("settings.ride", assistant.device))}>
          <Row label={localized(language, "模式", "Mode")} stack>
            <Segmented
              label={localized(language, "骑行模式", "Ride mode")}
              value={agent.rideContext.mode}
              onChange={agent.setRideMode}
              wrap
              options={RIDE_MODES.map((mode) => ({
                value: mode,
                label: (en ? RIDE_MODE_LABELS_EN : RIDE_MODE_LABELS)[mode]
              }))}
            />
          </Row>
          <Row
            className={`settingsCondition ${fusedHazard}`}
            label={(en ? HAZARD_LABELS_EN : HAZARD_LABELS)[fusedHazard]}
            detail={(en ? HAZARD_ACTIONS_EN : HAZARD_ACTIONS)[fusedHazard]}
          >
            <span className="settingsValue mono">
              {agent.rideContext.speedKmh}
              <small> km/h</small>
            </span>
          </Row>
          <Row label={localized(language, "网络", "Network")}>
            <span className="settingsValue">
              {(en ? NETWORK_LABELS_EN : NETWORK_LABELS)[agent.rideContext.network]}
            </span>
          </Row>
          <Row label={localized(language, "电量", "Battery")}>
            <span className="settingsValue mono">{agent.rideContext.batteryPct}%</span>
          </Row>
          {agent.weather ? (
            <Row
              className={`settingsWeather ${agent.weather.riskLevel}`}
              label={`${t("settings.weather")} · ${agent.weather.description}`}
              detail={agent.weather.riderAdvice}
            >
              <span className="settingsValue mono">
                {agent.weather.temperatureC}°
                <small>
                  {" "}
                  {localized(language, "风", "wind")} {agent.weather.windSpeedKmh} km/h
                </small>
              </span>
            </Row>
          ) : (
            <Row
              label={t("settings.weather")}
              detail={localized(
                language,
                "开启免提并允许定位后显示当地天气。",
                "Turn on hands-free and allow location to see local weather."
              )}
            />
          )}
        </Section>

        <Section title={localized(language, "地图与隐私", "Map and privacy")}>
          <Row
            label={localized(language, "高德地图底图", "Amap base map")}
            detail={localized(
              language,
              "启用后，路线和当前位置会提供给高德地图用于地图显示，高德还会接收加载地图所需的网络请求。未启用时只显示本地路线示意图，不会向高德发出任何请求。",
              "Once enabled, your route and current position are shared with Amap to draw the map, and Amap receives the network requests needed to load it. While it is off, only the local route schematic is drawn and no request reaches Amap."
            )}
            stack
          >
            <div className="settingsInlineActions">
              {amapConsent.decision === "accepted" ? (
                <button type="button" className="settingsButton" onClick={amapConsent.decline}>
                  {localized(language, "停用地图", "Turn the map off")}
                </button>
              ) : (
                <button type="button" className="settingsButton primary" onClick={amapConsent.accept}>
                  {localized(language, "同意并启用", "Agree and enable")}
                </button>
              )}
              <span className={`settingsPill${amapConsent.decision === "accepted" ? " on" : ""}`}>
                {amapConsent.decision === "accepted"
                  ? localized(language, "已启用", "On")
                  : localized(language, "未启用", "Off")}
              </span>
              <a href="https://lbs.amap.com/pages/privacy/" target="_blank" rel="noreferrer noopener">
                {localized(language, "高德地图隐私政策", "Amap privacy policy")}
              </a>
            </div>
          </Row>
        </Section>

        <Section title={t("settings.connection")}>
          <Row label={t("settings.transport")} detail={transportDetail} stack>
            <Segmented
              label={t("settings.transport")}
              value={agent.transport}
              onChange={agent.setTransport}
              options={[
                { value: "websocket", label: "WebSocket" },
                { value: "webrtc", label: "WebRTC" }
              ]}
            />
          </Row>
          {agent.sessionTransport ? (
            <Row label={t("settings.transportLive")}>
              <span className="settingsValue">{agent.sessionTransport === "webrtc" ? "WebRTC" : "WebSocket"}</span>
            </Row>
          ) : null}
          <Row label={localized(language, "状态", "Status")}>
            <span className={`settingsPill${agent.connected ? " on" : ""}`}>
              {connectionLabels[agent.connectionState]}
            </span>
          </Row>
          <Row label={localized(language, "服务", "Service")}>
            <span className="settingsValue mono">{agent.provider}</span>
          </Row>
          <Row label={localized(language, "凭证", "Credentials")}>
            <span className="settingsValue mono">
              {agent.health ? CREDENTIAL_LABELS[agent.health.credentials] : "unknown"}
            </span>
          </Row>
          <Row label={localized(language, "麦克风", "Microphone")}>
            <span className="settingsValue">{permissionLabels[agent.micPermission]}</span>
          </Row>
          <Row label={localized(language, "定位", "Location")}>
            <span className="settingsValue">{permissionLabels[agent.locationPermission]}</span>
          </Row>
        </Section>
      </div>
    </SettingsSheetFrame>
  );
}
