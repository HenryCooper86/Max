import { CaretRight, DownloadSimple, Flask, Trash } from "@phosphor-icons/react";
import { scenarioLabel } from "../../shared/ride";
import { useLanguage } from "./LanguageToggle";
import { Row, Section, SettingsSheetFrame } from "./SettingsSheetFrame";
import { localized } from "../lib/i18n";
import type { HelmetAgent } from "../hooks/useHelmetAgent";
import { RESPONSE_MODE_LABELS, RESPONSE_MODE_LABELS_EN, SAMPLE_RATE, SCENARIOS } from "../lib/constants";
import { audioProcessingLabel, exportTranscriptLog } from "../lib/utils";

/** Testing, a sheet of its own beside Settings: the way into the Testing workspace, the demo ride scenarios, and how
 *  this session's voice is performing, with its conversation log. Settings keeps only the rider's own settings. */
export function TestingSheet({
  agent,
  onOpenTesting,
  onClose
}: {
  agent: HelmetAgent;
  /** The Testing workspace: test plans, conversations and feedback. */
  onOpenTesting: () => void;
  onClose: () => void;
}) {
  const { language, t } = useLanguage();
  const en = language === "en-US";
  const latencyTone = agent.latencyMs < 140 ? "good" : agent.latencyMs < 280 ? "warn" : "alert";

  return (
    <SettingsSheetFrame titleId="testing-title" title={t("settings.testing")} onClose={onClose}>
      <div className="settingsContent">
        <Section title={localized(language, "测试工作区", "Testing workspace")}>
          <button type="button" className="settingsRow settingsLink" onClick={onOpenTesting}>
            <Flask size={20} aria-hidden="true" />
            <span className="settingsRowText">
              <span className="settingsRowLabel">
                {localized(language, "打开测试工作区", "Open the Testing workspace")}
              </span>
              <span className="settingsRowDetail">{t("settings.testingHelp")}</span>
            </span>
            <CaretRight className="settingsChevron" size={16} aria-hidden="true" />
          </button>
        </Section>
        <Section
          title={localized(language, "演示场景", "Demo scenarios")}
          help={localized(
            language,
            "用于测试模拟骑行状态。选择场景会改变当前骑行情境。",
            "Simulate ride conditions for testing. Selecting a scenario changes the current ride context."
          )}
        >
          <div className="settingsRow stack">
            <div
              className="settingsSegment wrap settingsScenarioGrid"
              role="group"
              aria-label={localized(language, "演示场景", "Demo scenario")}
            >
              {SCENARIOS.map((scenario) => (
                <button
                  type="button"
                  key={scenario}
                  className={agent.rideContext.scenario === scenario ? "active" : ""}
                  aria-pressed={agent.rideContext.scenario === scenario}
                  onClick={() => agent.setScenario(scenario)}
                >
                  {en
                    ? {
                        commute: "Commute",
                        wind: "Wind",
                        fuel: "Fuel",
                        group: "Group",
                        emergency: "Emergency",
                        adas: "ADAS",
                        crash: "Crash"
                      }[scenario]
                    : scenarioLabel(scenario)}
                </button>
              ))}
              {agent.provider === "mock" ? (
                <button
                  type="button"
                  className={agent.guidedDemo ? "active" : ""}
                  aria-pressed={agent.guidedDemo}
                  onClick={() => agent.setGuidedDemo(!agent.guidedDemo)}
                >
                  {agent.guidedDemo
                    ? localized(language, "停止巡游", "Stop patrol")
                    : localized(language, "自动巡游", "Auto patrol")}
                </button>
              ) : null}
            </div>
          </div>
        </Section>
        <Section title={localized(language, "诊断", "Diagnostics")}>
          <Row label={localized(language, "端到端延迟", "Round-trip latency")}>
            <span className={`settingsValue mono settingsLatency ${latencyTone}`}>{agent.latencyMs} ms</span>
          </Row>
          <dl className="settingsMetrics">
            <div>
              <dt>ASR</dt>
              <dd>{agent.telemetry.asrMs} ms</dd>
            </div>
            <div>
              <dt>{localized(language, "思考", "Thinking")}</dt>
              <dd>{agent.telemetry.thinkMs} ms</dd>
            </div>
            <div>
              <dt>{localized(language, "首音", "First audio")}</dt>
              <dd>{agent.telemetry.firstAudioMs} ms</dd>
            </div>
            <div>
              <dt>{localized(language, "总计", "Total")}</dt>
              <dd>{agent.telemetry.totalMs} ms</dd>
            </div>
            <div>
              <dt>{localized(language, "降噪", "Noise reduction")}</dt>
              <dd>{audioProcessingLabel(agent.audioProcessing.noiseSuppression, language)}</dd>
            </div>
            <div>
              <dt>{localized(language, "回声消除", "Echo cancellation")}</dt>
              <dd>{audioProcessingLabel(agent.audioProcessing.echoCancellation, language)}</dd>
            </div>
            <div>
              <dt>{localized(language, "采样", "Sample rate")}</dt>
              <dd>{agent.audioProcessing.sampleRate ?? SAMPLE_RATE} Hz</dd>
            </div>
            <div>
              <dt>{localized(language, "响应", "Response")}</dt>
              <dd>{(en ? RESPONSE_MODE_LABELS_EN : RESPONSE_MODE_LABELS)[agent.sessionMemory.responseMode]}</dd>
            </div>
          </dl>
          <div className="settingsRow settingsInlineActions">
            <button
              type="button"
              className="settingsButton"
              disabled={!agent.transcript.length}
              onClick={() => exportTranscriptLog(agent.transcript, agent.health, agent.testerId, agent.testerRegion)}
            >
              <DownloadSimple size={16} aria-hidden="true" />
              {t("settings.export")}
            </button>
            <button
              type="button"
              className="settingsButton danger"
              disabled={!agent.transcript.length}
              onClick={agent.clearTranscript}
            >
              <Trash size={16} aria-hidden="true" />
              {t("settings.clear")}
            </button>
          </div>
        </Section>
      </div>
    </SettingsSheetFrame>
  );
}
