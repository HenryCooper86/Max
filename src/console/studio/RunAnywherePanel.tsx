import { useEffect, useId, useMemo, useState } from "react";
import { CopyButton } from "../CopyButton";
import { useSay } from "../hooks";
import {
  DEFAULT_HARDWARE,
  ENGINES,
  GLOSSARY,
  SCENARIOS,
  downloadName,
  hostFor,
  recommendEngine,
  runPlan,
  type Engine,
  type GeneratedFile,
  type Hardware,
  type Host,
  type Scenario,
  type Speaker,
  type Telephony
} from "./run-anywhere";
import type { StudioTabProps } from "./types";

const SPEAKERS: { id: Speaker; zh: string; en: string }[] = [
  { id: "sealed", zh: "耳机或入耳式耳塞", en: "Headphones or earbuds that seal the ear" },
  { id: "open", zh: "开放式耳机或贴耳小喇叭", en: "Open headphones or a small speaker next to the ear" },
  { id: "bone", zh: "骨传导耳机", en: "Bone-conduction headset" },
  { id: "loudspeaker", zh: "放在房间里的扬声器", en: "A speaker out in the room" }
];

const ENGINE_KINDS: { kind: "live" | "pipeline" | "offline"; zh: string; en: string }[] = [
  { kind: "live", zh: "实时语音", en: "Live voice" },
  { kind: "pipeline", zh: "分步进行", en: "Step by step" },
  { kind: "offline", zh: "在我自己的硬件上", en: "On my own hardware" }
];

const MIME: Record<GeneratedFile["language"], string> = {
  json: "application/json",
  dotenv: "text/plain",
  bash: "text/x-shellscript",
  cpp: "text/plain",
  swift: "text/plain",
  kotlin: "text/plain",
  html: "text/html",
  text: "text/plain"
};

function downloadFile(file: GeneratedFile) {
  const url = URL.createObjectURL(new Blob([file.content], { type: MIME[file.language] }));
  const link = document.createElement("a");
  link.href = url;
  link.download = downloadName(file.name);
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Some browsers start the download after click() returns, so the URL has to outlive it.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

type YesNo = "yes" | "no";

export function RunAnywherePanel(props: StudioTabProps & { scenario: Exclude<Scenario, "website"> }) {
  const { draft, origin, project, goTo, scenario } = props;
  const say = useSay();
  const ids = useId();
  const info = SCENARIOS.find((entry) => entry.id === scenario)!;
  const [wantedHost, setWantedHost] = useState<Host>("cloud");
  const [engine, setEngine] = useState<Engine>(draft.backend);
  const [hardware, setHardware] = useState<Record<"board" | "mcu", Hardware>>({
    board: { ...DEFAULT_HARDWARE.board },
    mcu: { ...DEFAULT_HARDWARE.mcu }
  });
  const [telephony, setTelephony] = useState<Telephony>("twilio");
  const [offline, setOffline] = useState<YesNo>("no");
  const [chinese, setChinese] = useState<YesNo>("no");
  const [priority, setPriority] = useState<"speed" | "cost">("speed");
  const [reason, setReason] = useState<{ zh: string; en: string } | null>(null);
  const [glossOpen, setGlossOpen] = useState(false);
  const [glossTarget, setGlossTarget] = useState<string | null>(null);
  // What is typed in the microphones box, kept as text until the field is left, so clearing it and typing 4 gives 4.
  const [micText, setMicText] = useState<{ scenario: Scenario; text: string } | null>(null);

  const host = hostFor(scenario, wantedHost);
  const twoHosts = info.hosts.length > 1;
  const hasHardware = scenario === "board" || scenario === "mcu";
  const hw = hasHardware ? hardware[scenario] : DEFAULT_HARDWARE.board;
  const setHw = (patch: Partial<Hardware>) => {
    if (scenario === "board" || scenario === "mcu") {
      setHardware((old) => ({ ...old, [scenario]: { ...old[scenario], ...patch } }));
    }
  };
  const effectiveEngine: Engine = host === "cloud" ? draft.backend : engine;

  const plan = useMemo(
    () =>
      runPlan(
        { scenario, host, engine: effectiveEngine, hardware: hw, telephony },
        { draft, origin, publicId: project.publicId }
      ),
    [scenario, host, effectiveEngine, hw, telephony, draft, origin, project.publicId]
  );

  useEffect(() => {
    if (!glossOpen || !glossTarget) return;
    const entry = document.getElementById(`${ids}-gloss-${glossTarget}`);
    entry?.scrollIntoView?.({ block: "nearest" });
    entry?.focus();
  }, [glossOpen, glossTarget, ids]);

  /** A link into the glossary. `named` shows the term itself ("What is live voice?"), for a row of several. */
  const whatsThis = (term: string, named = false) => {
    const entry = GLOSSARY.find((item) => item.id === term);
    const english = entry ? entry.term.en.replace(/^[A-Z](?=[a-z])/, (letter) => letter.toLowerCase()) : term;
    const name = entry ? say(entry.term.zh, english) : term;
    const full = say(`什么是${name}？`, `What is ${name}?`);
    return (
      <button
        type="button"
        className="cxsRunLink"
        aria-label={full}
        aria-expanded={glossOpen}
        aria-controls={`${ids}-glossary`}
        onClick={() => {
          setGlossOpen(true);
          setGlossTarget(term);
        }}
      >
        {named ? full : say("这是什么？", "What's this?")}
      </button>
    );
  };

  const why =
    scenario === "phone"
      ? say("打电话目前需要你自己的中继服务器。", "Phone calls need your own relay today.")
      : say("这个场景目前需要你自己的服务器来运行语音。", "This setup needs your own server to run the voice today.");

  const yesNo = (name: string, value: boolean, onChange: (next: boolean) => void) => (
    <div className="cxsChoices" role="radiogroup" aria-labelledby={`${ids}-${name}`}>
      {[true, false].map((answer) => (
        <label key={String(answer)} className={value === answer ? "active" : undefined}>
          <input type="radio" name={`${ids}-${name}`} checked={value === answer} onChange={() => onChange(answer)} />
          {answer ? say("是", "Yes") : say("否", "No")}
        </label>
      ))}
    </div>
  );

  const radios = <T extends string>(
    name: string,
    legend: string,
    options: { id: T; label: string }[],
    value: T,
    onChange: (next: T) => void
  ) => (
    <fieldset className="cxsChoices">
      <legend>{legend}</legend>
      {options.map((option) => (
        <label key={option.id} className={value === option.id ? "active" : undefined}>
          <input
            type="radio"
            name={`${ids}-${name}`}
            value={option.id}
            checked={value === option.id}
            onChange={() => onChange(option.id)}
          />
          {option.label}
        </label>
      ))}
    </fieldset>
  );

  const backendTitle = ENGINES.find((entry) => entry.id === draft.backend);

  return (
    <div className="cxsRun">
      {twoHosts ? (
        <section aria-label={say("谁来运行语音", "Who runs the voice?")}>
          <fieldset className="cxsVoices cxsRunCards">
            <legend>{say("谁来运行语音？", "Who runs the voice?")}</legend>
            <label className={host === "cloud" ? "active" : undefined}>
              <input
                type="radio"
                name={`${ids}-host`}
                value="cloud"
                checked={host === "cloud"}
                onChange={() => setWantedHost("cloud")}
              />
              <strong>{say("Max Cloud", "Max Cloud")}</strong>
              <span>{say("就是这个项目，不用运行任何东西。", "This project. Nothing to run.")}</span>
            </label>
            <label className={host === "self" ? "active" : undefined}>
              <input
                type="radio"
                name={`${ids}-host`}
                value="self"
                checked={host === "self"}
                onChange={() => setWantedHost("self")}
              />
              <strong>{say("我自己的服务器", "My own server")}</strong>
              <span>{say("你自己运行语音中继。", "You run the voice relay yourself.")}</span>
            </label>
          </fieldset>
        </section>
      ) : (
        <p className="cxMuted">{why}</p>
      )}

      <section aria-labelledby={`${ids}-engine`}>
        <h3 id={`${ids}-engine`}>{say("它怎么听和说？", "How should it listen and speak?")}</h3>
        {host === "cloud" ? (
          <p className="cxMuted">
            {say("这个项目现在使用：", "This project uses: ")}
            <strong>{backendTitle ? say(backendTitle.title.zh, backendTitle.title.en) : draft.backend}</strong>{" "}
            {whatsThis("live")}{" "}
            <button type="button" className="cxsRunLink" onClick={() => goTo("agent")}>
              {say("到“助手”页修改", "Change it on the Agent tab")}
            </button>
          </p>
        ) : (
          <>
            {ENGINE_KINDS.map((group) => (
              <fieldset key={group.kind} className="cxsVoices cxsRunCards">
                <legend>{say(group.zh, group.en)}</legend>
                {ENGINES.filter((entry) => entry.kind === group.kind).map((entry) => (
                  <label key={entry.id} className={engine === entry.id ? "active" : undefined}>
                    <input
                      type="radio"
                      name={`${ids}-engine`}
                      value={entry.id}
                      checked={engine === entry.id}
                      onChange={() => setEngine(entry.id)}
                    />
                    <strong>{say(entry.title.zh, entry.title.en)}</strong>
                    <span>{say(entry.blurb.zh, entry.blurb.en)}</span>
                  </label>
                ))}
              </fieldset>
            ))}
            <p className="cxMuted">
              {whatsThis("live", true)} {whatsThis("pipeline", true)} {whatsThis("offline", true)}
            </p>
            <details className="cxsRunHelp">
              <summary>{say("帮我选", "Help me choose")}</summary>
              <div className="cxsRunQuestion">
                <strong id={`${ids}-q-offline`}>
                  {say("必须离线工作，或者声音不能离开你的网络吗？", "Must it work offline, or keep audio private?")}
                </strong>
                <div className="cxsChoices" role="radiogroup" aria-labelledby={`${ids}-q-offline`}>
                  {(["yes", "no"] as const).map((answer) => (
                    <label key={answer} className={offline === answer ? "active" : undefined}>
                      <input
                        type="radio"
                        name={`${ids}-q-offline`}
                        checked={offline === answer}
                        onChange={() => setOffline(answer)}
                      />
                      {answer === "yes" ? say("是", "Yes") : say("否", "No")}
                    </label>
                  ))}
                </div>
              </div>
              <div className="cxsRunQuestion">
                <strong id={`${ids}-q-zh`}>{say("主要说中文吗？", "Mainly Chinese?")}</strong>
                <div className="cxsChoices" role="radiogroup" aria-labelledby={`${ids}-q-zh`}>
                  {(["yes", "no"] as const).map((answer) => (
                    <label key={answer} className={chinese === answer ? "active" : undefined}>
                      <input
                        type="radio"
                        name={`${ids}-q-zh`}
                        checked={chinese === answer}
                        onChange={() => setChinese(answer)}
                      />
                      {answer === "yes" ? say("是", "Yes") : say("否", "No")}
                    </label>
                  ))}
                </div>
              </div>
              {radios(
                "q-priority",
                say("更看重什么？", "What matters more?"),
                [
                  { id: "speed", label: say("回复最快", "Fastest replies") },
                  { id: "cost", label: say("费用最低", "Lowest cost") }
                ],
                priority,
                setPriority
              )}
              <button
                type="button"
                className="siteButton secondary small"
                onClick={() => {
                  const result = recommendEngine({
                    offline: offline === "yes",
                    chinese: chinese === "yes",
                    priority
                  });
                  setEngine(result.engine);
                  setReason(result.reason);
                }}
              >
                {say("采用推荐", "Use this")}
              </button>
              {reason ? (
                <p role="status" className="cxMuted">
                  {say(reason.zh, reason.en)}
                </p>
              ) : null}
            </details>
          </>
        )}
      </section>

      {hasHardware ? (
        <section aria-labelledby={`${ids}-hw`}>
          <h3 id={`${ids}-hw`}>{say("你的硬件", "Your hardware")}</h3>
          <p className="cxMuted">
            {say(
              "只回答你确定的事。说“是”但实际没有，会让它听到自己的声音。",
              "Only say yes if you are sure. Saying yes when it is not true makes it hear itself."
            )}
          </p>
          <div className="cxsRunQuestion">
            <strong id={`${ids}-aec`}>
              {say("你的麦克风或喇叭自带回声消除吗？", "Does your mic or speaker already cancel echo?")}
            </strong>{" "}
            {whatsThis("aec")}
            <p className="cxMuted">
              {say(
                "USB 免提会议喇叭和会议麦克风通常有；单独的麦克风模块没有。",
                "USB speakerphones and conference mics usually do; a bare mic module does not."
              )}
            </p>
            {yesNo("aec", hw.echoCancellation, (next) => setHw({ echoCancellation: next }))}
          </div>
          <div className="cxsRunQuestion">
            <strong id={`${ids}-ns`}>{say("你的麦克风自带降噪吗？", "Does your mic already suppress noise?")}</strong>{" "}
            {whatsThis("ns")}
            <p className="cxMuted">
              {say(
                "带“降噪”标注的会议麦克风和麦克风阵列通常有；普通麦克风没有。",
                "Conference mics and mic arrays marked as noise-reducing usually do; a plain mic does not."
              )}
            </p>
            {yesNo("ns", hw.noiseSuppression, (next) => setHw({ noiseSuppression: next }))}
          </div>
          <label className="cxField">
            <span>{say("麦克风数量（1 到 8）", "Number of microphones (1 to 8)")}</span>
            <input
              type="number"
              min={1}
              max={8}
              value={micText?.scenario === scenario ? micText.text : String(hw.microphones)}
              onChange={(event) => {
                const text = event.target.value;
                setMicText({ scenario, text });
                const count = Math.round(Number(text));
                if (text.trim() !== "" && Number.isFinite(count) && count >= 1 && count <= 8)
                  setHw({ microphones: count });
              }}
              onBlur={(event) => {
                const count = Math.round(Number(event.target.value));
                if (event.target.value.trim() !== "" && Number.isFinite(count)) {
                  setHw({ microphones: Math.min(8, Math.max(1, count)) });
                }
                setMicText(null);
              }}
            />
          </label>
          {radios(
            "speaker",
            say("它用什么发声？", "What does it speak through?"),
            SPEAKERS.map((entry) => ({ id: entry.id, label: say(entry.zh, entry.en) })),
            hw.speaker,
            (speaker) => setHw({ speaker })
          )}
        </section>
      ) : null}

      {scenario === "phone" ? (
        <section>
          {radios(
            "telephony",
            say("电话服务商", "Phone provider"),
            [
              { id: "twilio", label: "Twilio" },
              { id: "telnyx", label: "Telnyx" }
            ],
            telephony,
            setTelephony
          )}
        </section>
      ) : null}

      {plan.warnings.length ? (
        <section aria-labelledby={`${ids}-warn`}>
          <h3 id={`${ids}-warn`}>{say("请留意", "Please note")}</h3>
          <ul className="cxsRunWarnings">
            {plan.warnings.map((warning) => (
              <li key={warning.en} className="cxWarn">
                {say(warning.zh, warning.en)}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section aria-labelledby={`${ids}-files`}>
        <h3 id={`${ids}-files`}>{say("你的文件", "Your files")}</h3>
        {plan.files.map((file) => (
          <div key={file.name} className="cxsRunFile">
            <div className="cxsInstallCodeHead">
              <h4>{file.name}</h4>
              <span className="cxsRunActions">
                <CopyButton text={file.content} />
                <button type="button" className="siteButton secondary small" onClick={() => downloadFile(file)}>
                  {say("下载", "Download")}
                </button>
              </span>
            </div>
            {file.note ? <p className="cxMuted">{say(file.note.zh, file.note.en)}</p> : null}
            {downloadName(file.name) !== file.name ? (
              <p className="cxMuted">
                {say(
                  `下载后会叫 ${downloadName(file.name)}，请把它改名为 ${file.name}。`,
                  `It downloads as ${downloadName(file.name)}. Rename it to ${file.name}.`
                )}
              </p>
            ) : null}
            <pre className="cxCode" tabIndex={0}>
              <code>{file.content}</code>
            </pre>
          </div>
        ))}
      </section>

      <section aria-labelledby={`${ids}-steps`}>
        <h3 id={`${ids}-steps`}>{say("步骤", "Steps")}</h3>
        <ol>
          {plan.steps.map((step) => (
            <li key={step.en}>{say(step.zh, step.en)}</li>
          ))}
        </ol>
      </section>

      <details
        id={`${ids}-glossary`}
        className="cxsRunHelp"
        open={glossOpen}
        onToggle={(event) => setGlossOpen((event.currentTarget as HTMLDetailsElement).open)}
      >
        <summary>{say("语音术语，用大白话说", "Voice words, in plain language")}</summary>
        <dl>
          {GLOSSARY.map((entry) => (
            <div key={entry.id}>
              <dt id={`${ids}-gloss-${entry.id}`} tabIndex={-1}>
                {say(entry.term.zh, entry.term.en)}
              </dt>
              <dd>{say(entry.plain.zh, entry.plain.en)}</dd>
            </div>
          ))}
        </dl>
      </details>
    </div>
  );
}
