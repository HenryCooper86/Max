import { describe, expect, it } from "vitest";
import { DEFAULT_STUDIO } from "../shared/cloud-studio";
import {
  DEFAULT_HARDWARE,
  ENGINES,
  GLOSSARY,
  SCENARIOS,
  downloadName,
  envFile,
  hostFor,
  recommendEngine,
  runPlan,
  selfHostedConfig,
  type Engine,
  type Host,
  type RunChoice,
  type RunInput,
  type Scenario
} from "../src/console/studio/run-anywhere";
import type { StudioDraft } from "../src/console/studio/types";
import { assistantProfileFrom } from "../server/assistant";

const SECRET = "sk-secret-123";

const draft: StudioDraft = {
  name: "Shop",
  backend: "openai",
  modelKey: SECRET,
  tracesHeaders: "",
  assistantName: "Ava",
  instructions: "You help shoppers.",
  greeting: "Hi, I am Ava.",
  studio: {
    ...DEFAULT_STUDIO,
    voice: "marin",
    language: "es",
    knowledge: "We open at 9.",
    tools: [
      {
        name: "get_order_status",
        description: "Look up an order.",
        url: "https://api.example.com/order",
        parameters: [{ name: "orderId", type: "string", description: "The order", required: true, options: [] }]
      }
    ],
    flow: [
      { id: "main", instructions: "Greet people.", handoffs: [{ to: "billing" }] },
      { id: "billing", description: "Questions about invoices.", instructions: "Help with invoices." }
    ]
  }
};

const input: RunInput = { draft, origin: "https://max.example.net/", publicId: "pub_0123456789abcdef01234567" };

const SCENARIO_IDS: Scenario[] = ["website", "app", "board", "mcu", "phone", "server"];
const ENGINE_IDS: Engine[] = ["openai", "gemini", "grok", "doubao", "pipeline", "offline"];
const HOSTS: Host[] = ["cloud", "self"];

function choice(overrides: Partial<RunChoice> = {}): RunChoice {
  return {
    scenario: "server",
    host: "self",
    engine: "openai",
    hardware: { ...DEFAULT_HARDWARE.board },
    telephony: "twilio",
    ...overrides
  };
}

describe("run anywhere: catalogue", () => {
  it("lists every scenario, engine and glossary term in both languages", () => {
    expect(SCENARIOS.map((item) => item.id)).toEqual(SCENARIO_IDS);
    expect(ENGINES.map((item) => item.id)).toEqual(ENGINE_IDS);
    expect(GLOSSARY.map((item) => item.id)).toEqual([
      "live",
      "pipeline",
      "stt",
      "tts",
      "llm",
      "vad",
      "barge-in",
      "aec",
      "ns",
      "wake-word",
      "offline",
      "token"
    ]);
    const texts = [
      ...[...SCENARIOS, ...ENGINES].flatMap((item) => [item.title, item.blurb]),
      ...GLOSSARY.flatMap((entry) => [entry.term, entry.plain])
    ];
    for (const text of texts) {
      expect(text.zh.length).toBeGreaterThan(0);
      expect(text.en.length).toBeGreaterThan(0);
    }
  });
});

describe("hostFor", () => {
  it("follows the rules of each scenario", () => {
    expect(hostFor("website", "self")).toBe("cloud");
    expect(hostFor("website", "cloud")).toBe("cloud");
    expect(hostFor("phone", "cloud")).toBe("self");
    expect(hostFor("server", "cloud")).toBe("self");
    for (const scenario of ["app", "board", "mcu"] as const) {
      expect(hostFor(scenario, "cloud")).toBe("cloud");
      expect(hostFor(scenario, "self")).toBe("self");
    }
  });
});

describe("recommendEngine", () => {
  it("picks offline, then Chinese, then speed or cost", () => {
    expect(recommendEngine({ offline: true, chinese: true, priority: "speed" }).engine).toBe("offline");
    expect(recommendEngine({ offline: false, chinese: true, priority: "cost" }).engine).toBe("doubao");
    expect(recommendEngine({ offline: false, chinese: false, priority: "speed" }).engine).toBe("openai");
    const cost = recommendEngine({ offline: false, chinese: false, priority: "cost" });
    expect(cost.engine).toBe("pipeline");
    expect(cost.reason.zh).not.toBe("");
    expect(cost.reason.en).not.toBe("");
  });
});

describe("selfHostedConfig", () => {
  it("maps the draft onto the relay's keys", () => {
    const config = selfHostedConfig(draft, "server");
    expect(config).toMatchObject({
      name: "Ava",
      device: "app",
      instructions: "You help shoppers.",
      greeting: "Hi, I am Ava.",
      languages: ["es"],
      knowledge: { text: "We open at 9." }
    });
    const tools = config.tools as { name: string; parameters: unknown; webhook: { url: string; secret: string } }[];
    expect(tools[0]?.name).toBe("get_order_status");
    expect(tools[0]?.webhook).toEqual({ url: "https://api.example.com/order", secret: "${WEBHOOK_SECRET}" });
    expect(tools[0]?.parameters).toMatchObject({ type: "object", required: ["orderId"] });
    expect(config.agents).toEqual(draft.studio.flow);
  });

  it("keeps a ${NAME} in a tool URL from reading the relay's environment", () => {
    const sneaky: StudioDraft = {
      ...draft,
      studio: {
        ...draft.studio,
        tools: [{ ...draft.studio.tools[0]!, url: "https://api.example.com/o?k=${RELAY_AUTH_TOKEN}" }]
      }
    };
    const tools = selfHostedConfig(sneaky, "server").tools as { webhook: { url: string } }[];
    expect(tools[0]?.webhook.url).toBe("https://api.example.com/o?k=%24{RELAY_AUTH_TOKEN}");
    expect(JSON.stringify(tools)).not.toContain("${RELAY_AUTH_TOKEN}");
    const warned = runPlan(choice({ scenario: "server" }), { ...input, draft: sneaky });
    expect(warned.warnings.some((warning) => warning.en.includes("%24{"))).toBe(true);
    expect(runPlan(choice({ scenario: "server" }), input).warnings.some((w) => w.en.includes("%24{"))).toBe(false);
  });

  it("uses the wearable device for boards and chips, and falls back on name and language", () => {
    const bare = { ...draft, assistantName: "  ", greeting: "", studio: { ...DEFAULT_STUDIO } };
    for (const scenario of ["board", "mcu"] as const) expect(selfHostedConfig(bare, scenario).device).toBe("wearable");
    const config = selfHostedConfig(bare, "app");
    expect(config.name).toBe("Assistant");
    expect(config.languages).toEqual(["en"]);
    for (const key of ["greeting", "knowledge", "tools", "agents"]) expect(config).not.toHaveProperty(key);
    expect(selfHostedConfig({ ...bare, assistantName: "x".repeat(40) }, "app").name).toHaveLength(24);
  });

  it("is accepted by the relay's own config loader, without problems", () => {
    for (const scenario of SCENARIO_IDS) {
      const raw: unknown = JSON.parse(JSON.stringify(selfHostedConfig(draft, scenario)));
      const profile = assistantProfileFrom(raw);
      expect(profile.configProblems).toEqual([]);
      expect(profile.name).toBe("Ava");
      expect(profile.agents.map((agent) => agent.id)).toEqual(["main", "billing"]);
    }
  });
});

describe("envFile", () => {
  it("always has the basics, and a block for each engine", () => {
    for (const engine of ENGINE_IDS) {
      const text = envFile(choice({ engine }));
      expect(text).toMatch(/^VOICE_PROVIDER=/m);
      expect(text).toContain("ASSISTANT_CONFIG=/app/assistant.config.json");
      expect(text).toContain("RELAY_AUTH_TOKEN=<RELAY_AUTH_TOKEN>");
    }
    expect(envFile(choice({ engine: "openai" }))).toContain("OPENAI_API_KEY=<OPENAI_API_KEY>");
    expect(envFile(choice({ engine: "gemini" }))).toContain("GEMINI_API_KEY=<GEMINI_API_KEY>");
    expect(envFile(choice({ engine: "grok" }))).toContain("XAI_API_KEY=<XAI_API_KEY>");
    expect(envFile(choice({ engine: "doubao" }))).toContain("DOUBAO_API_KEY=<DOUBAO_API_KEY>");
    expect(envFile(choice({ engine: "pipeline" }))).toContain("PIPELINE_LLM_MODEL=gpt-4o-mini");
    const offline = envFile(choice({ engine: "offline" }));
    expect(offline).toContain("VOICE_PROVIDER=max-speech");
    expect(offline).toContain("MAX_SPEECH_URL=ws://max-speech:8790/v1/speech/session");
    expect(offline).toContain("LOCAL_LLM_BASE_URL=http://ollama:11434/v1");
    expect(offline).not.toContain("OPENAI_API_KEY");
  });

  it("turns noise suppression on only for a bare board or chip, and to phone for phone calls", () => {
    const bare = { ...DEFAULT_HARDWARE.board, noiseSuppression: false };
    const clean = { ...DEFAULT_HARDWARE.board, noiseSuppression: true };
    expect(envFile(choice({ scenario: "board", hardware: bare }))).toContain("NOISE_SUPPRESSION=on");
    expect(envFile(choice({ scenario: "mcu", hardware: bare }))).toContain("NOISE_SUPPRESSION=on");
    expect(envFile(choice({ scenario: "board", hardware: clean }))).not.toContain("NOISE_SUPPRESSION");
    // A Whisper-type recogniser does worse behind it.
    for (const engine of ["pipeline", "offline"] as const)
      expect(envFile(choice({ engine, scenario: "board", hardware: bare }))).not.toContain("NOISE_SUPPRESSION");
    expect(envFile(choice({ scenario: "server", hardware: bare }))).not.toContain("NOISE_SUPPRESSION");
    expect(envFile(choice({ scenario: "app", hardware: bare }))).not.toContain("NOISE_SUPPRESSION");
    const phone = envFile(choice({ scenario: "phone" }));
    expect(phone).toContain("NOISE_SUPPRESSION=phone");
    expect(phone).not.toContain("NOISE_SUPPRESSION=on");
  });

  it("has the telephony block only for phone calls", () => {
    expect(envFile(choice({ scenario: "phone", telephony: "twilio" }))).toContain("TWILIO_AUTH_TOKEN=");
    const telnyx = envFile(choice({ scenario: "phone", telephony: "telnyx" }));
    expect(telnyx).toContain("TELNYX_WEBHOOK_SECRET=");
    expect(telnyx).toContain("TELNYX_PUBLIC_KEY=");
    expect(telnyx).not.toContain("TWILIO_AUTH_TOKEN");
    for (const scenario of ["app", "board", "mcu", "server"] as const) {
      const text = envFile(choice({ scenario }));
      expect(text).not.toMatch(/TWILIO|TELNYX|TELEPHONY/);
    }
  });
});

describe("runPlan", () => {
  it("is empty for the website", () => {
    expect(runPlan(choice({ scenario: "website", host: "cloud" }), input)).toEqual({
      files: [],
      steps: [],
      warnings: []
    });
  });

  it("never throws, never leaks a key, and writes valid config for every combination", () => {
    for (const scenario of SCENARIO_IDS) {
      for (const host of HOSTS) {
        for (const engine of ENGINE_IDS) {
          for (const telephony of ["twilio", "telnyx"] as const) {
            const plan = runPlan(choice({ scenario, host, engine, telephony }), input);
            const everything = JSON.stringify(plan);
            expect(everything).not.toContain(SECRET);
            expect(everything).not.toContain("mpk_");
            for (const file of plan.files) {
              expect(file.name).not.toBe("");
              if (file.name === "assistant.config.json") {
                const parsed = JSON.parse(file.content) as Record<string, unknown>;
                expect(assistantProfileFrom(parsed).configProblems).toEqual([]);
              }
            }
            if (scenario !== "website") {
              expect(plan.steps.length).toBeGreaterThan(0);
              for (const text of [...plan.steps, ...plan.warnings]) {
                expect(text.zh).not.toBe("");
                expect(text.en).not.toBe("");
              }
            }
          }
        }
      }
    }
  });

  it("gives a self-hosted server its config, env, compose override and run script", () => {
    const plan = runPlan(choice({ scenario: "server", engine: "openai" }), input);
    expect(plan.files.map((file) => file.name)).toEqual(
      expect.arrayContaining(["assistant.config.json", ".env", "docker-compose.override.yml", "run.sh"])
    );
    const run = plan.files.find((file) => file.name === "run.sh")!;
    expect(run.language).toBe("bash");
    expect(run.content).toContain("docker compose up -d --build");
    expect(run.content).toContain("curl http://localhost:8787/health");
    const env = plan.files.find((file) => file.name === ".env")!;
    expect(env.content).toContain("OPENAI_VOICE=marin");
    // Tools are signed with a secret that lives in .env, never in the config file.
    expect(env.content).toMatch(/^WEBHOOK_SECRET=<WEBHOOK_SECRET>$/m);
    expect(plan.files.find((file) => file.name === "assistant.config.json")!.content).toContain(
      '"secret": "${WEBHOOK_SECRET}"'
    );
    const noTools = runPlan(choice({ scenario: "server" }), {
      ...input,
      draft: { ...draft, studio: { ...draft.studio, tools: [] } }
    });
    expect(noTools.files.find((file) => file.name === ".env")!.content).not.toContain("WEBHOOK_SECRET");
    // Saving in Admin > Assistant settings writes into the file, so it cannot be mounted read-only.
    const override = plan.files.find((file) => file.name === "docker-compose.override.yml")!;
    expect(override.content).toContain("./assistant.config.json:/app/assistant.config.json\n");
    expect(override.content).not.toContain(":ro");
    expect(override.content).toContain("Assistant settings");
    expect(plan.steps.some((step) => step.en.includes("curl http://localhost:8787/health"))).toBe(true);
  });

  it("writes a voice variable only for the engine the voice was picked for", () => {
    const voiceDraft = (voice: string): RunInput => ({
      ...input,
      draft: { ...draft, studio: { ...draft.studio, voice } }
    });
    const envOf = (engine: Engine, voice: string) =>
      runPlan(choice({ scenario: "server", engine }), voiceDraft(voice)).files.find((file) => file.name === ".env")!
        .content;
    expect(envOf("gemini", "Kore")).toContain("GEMINI_VOICE=Kore");
    expect(envOf("openai", "Kore")).not.toMatch(/_VOICE=/);
    expect(envOf("grok", "marin")).not.toMatch(/_VOICE=/);
    expect(envOf("pipeline", "marin")).not.toMatch(/_VOICE=/);
    expect(envOf("openai", "marin")).toContain("OPENAI_VOICE=marin");
  });

  it("runs the offline stack with the local-voice compose file and pulls the chat model", () => {
    const run = runPlan(choice({ scenario: "server", engine: "offline" }), input).files.find(
      (file) => file.name === "run.sh"
    )!;
    expect(run.content).toContain("docker-compose.local-voice.yml");
    expect(run.content).toContain("ollama pull qwen3:8b");
  });

  it("tells a phone caller's carrier where to call", () => {
    const twilio = runPlan(choice({ scenario: "phone", telephony: "twilio" }), input);
    expect(JSON.stringify(twilio.steps)).toContain("https://<YOUR_PUBLIC_RELAY>/telephony/twilio/voice");
    const telnyx = runPlan(choice({ scenario: "phone", telephony: "telnyx" }), input);
    expect(JSON.stringify(telnyx.steps)).toContain(
      "https://<YOUR_PUBLIC_RELAY>/telephony/telnyx/voice?key=<TELNYX_WEBHOOK_SECRET>"
    );
    expect(JSON.stringify(twilio.warnings)).not.toContain("Telnyx");
    expect(JSON.stringify(telnyx.warnings)).toContain("Telnyx");
  });

  it("warns that Doubao cannot use tools", () => {
    const plan = runPlan(choice({ scenario: "server", engine: "doubao" }), input);
    expect(plan.warnings.some((warning) => warning.en.includes("Doubao"))).toBe(true);
  });

  it("builds the board command with the hardware flags", () => {
    const hardware = { echoCancellation: true, noiseSuppression: false, microphones: 2, speaker: "open" as const };
    const cloud = runPlan(choice({ scenario: "board", host: "cloud", hardware }), input);
    const device = cloud.files.find((file) => file.name === "run-device.sh")!;
    // Raspberry Pi OS Bookworm: pip needs a virtual environment, and apt needs update and -y under set -e.
    expect(device.content).toContain("sudo apt-get update && sudo apt-get install -y libportaudio2 python3-venv");
    const order = [
      "python3 -m venv .venv",
      ". .venv/bin/activate",
      "pip install -r requirements.txt",
      "python3 max_device.py"
    ];
    const at = order.map((line) => device.content.indexOf(line));
    expect(at.every((index) => index >= 0)).toBe(true);
    expect([...at].sort((a, c) => a - c)).toEqual(at);
    expect(device.content).not.toContain("sudo apt install");
    expect(device.content).toContain("--relay wss://max.example.net/agent");
    expect(device.content).toContain("--token-url https://<YOUR_SERVER>/api/voice-token");
    expect(device.content).toContain("--token-url-key <DEVICE_KEY>");
    expect(device.content).toContain("--aec yes");
    expect(device.content).toContain("--ns no");
    expect(device.content).toContain("--microphones 2");
    expect(device.content).toContain("--speaker open");
    expect(device.content).not.toContain("--token <");
    expect(cloud.files.some((file) => file.content.includes("/v1/session-tokens"))).toBe(true);

    const self = runPlan(
      choice({
        scenario: "board",
        host: "self",
        hardware: { ...hardware, echoCancellation: false, noiseSuppression: true }
      }),
      input
    );
    const selfDevice = self.files.find((file) => file.name === "run-device.sh")!;
    expect(selfDevice.content).toContain("--relay ws://<YOUR_RELAY_HOST>:8787/agent");
    // The board asks a token server, so the relay's master secret never reaches it.
    expect(selfDevice.content).toContain("--token-url https://<YOUR_SERVER>/api/voice-token");
    expect(selfDevice.content).toContain("--token-url-key <DEVICE_KEY>");
    expect(selfDevice.content).not.toContain("--token ");
    expect(selfDevice.content).not.toContain("RELAY_AUTH_TOKEN");
    expect(selfDevice.content).toContain("--aec no");
    expect(selfDevice.content).toContain("--ns yes");
    expect(JSON.stringify(self.warnings)).not.toContain("MAX_RELAY_TOKEN");
    expect(self.warnings.some((warning) => warning.en.includes("can read the key"))).toBe(true);
    expect(self.steps.some((step) => step.en.includes("node server.mjs"))).toBe(true);
    expect(self.files.some((file) => file.name === ".env")).toBe(true);
  });

  it("protects the board and chip token servers with a device key", () => {
    for (const scenario of ["board", "mcu"] as const) {
      const plan = runPlan(choice({ scenario, host: "cloud", hardware: { ...DEFAULT_HARDWARE[scenario] } }), input);
      const server = plan.files.find((file) => file.name === "server.mjs")!;
      expect(server.content).toContain("process.env.DEVICE_KEY");
      expect(server.content).toContain("timingSafeEqual");
      expect(server.content).toContain("status(401)");
      expect(server.content).toContain("x-device-id");
      expect(server.content).toContain("A-Za-z0-9_.-]{1,64}");
      expect(server.content).toContain('"device"');
      expect(server.content).toContain("process.env.MAX_PROJECT_KEY");
      expect(plan.steps.some((step) => step.en.includes("openssl rand -hex 32"))).toBe(true);
      expect(plan.warnings.some((warning) => warning.en.includes("can read the key"))).toBe(true);
    }
    const self = runPlan(choice({ scenario: "board", host: "self", hardware: { ...DEFAULT_HARDWARE.board } }), input);
    const selfServer = self.files.find((file) => file.name === "server.mjs")!;
    expect(selfServer.content).toContain("timingSafeEqual");
    expect(selfServer.content).toContain("process.env.RELAY_AUTH_TOKEN");
    expect(selfServer.content).toContain("process.env.DEVICE_KEY");
  });

  it("calls the generated token server server.mjs, so it runs as ESM on Node 20", () => {
    for (const scenario of ["board", "mcu", "app", "server"] as const) {
      for (const host of HOSTS) {
        const plan = runPlan(choice({ scenario, host }), input);
        const servers = plan.files.filter((file) => /^server\.m?js$/.test(file.name));
        if (scenario === "mcu" && host === "self") expect(servers).toEqual([]);
        for (const file of servers) expect(file.name).toBe("server.mjs");
        expect(JSON.stringify(plan.steps)).not.toContain("server.js");
      }
    }
  });

  it("warns that the relay token in a chip's config.h is for a bench only", () => {
    const plan = runPlan(choice({ scenario: "mcu", host: "self", hardware: { ...DEFAULT_HARDWARE.mcu } }), input);
    expect(
      plan.warnings.some((warning) => warning.en.includes("bench only") && warning.en.includes("MAX_RELAY_TOKEN"))
    ).toBe(true);
  });

  it("tells a phone builder to keep port 8787 behind the reverse proxy", () => {
    const plan = runPlan(choice({ scenario: "phone" }), input);
    expect(plan.steps.some((step) => step.en.includes("127.0.0.1") && step.zh.includes("8787"))).toBe(true);
    expect(plan.warnings.some((warning) => warning.en.includes("X-Forwarded-For"))).toBe(true);
  });

  it("downloads a dotfile under a name browsers keep", () => {
    expect(downloadName(".env")).toBe("env.txt");
    expect(downloadName("run.sh")).toBe("run.sh");
    expect(downloadName("assistant.config.json")).toBe("assistant.config.json");
  });

  it("tells app and server builders to put the token endpoint behind their own sign-in", () => {
    for (const plan of [
      runPlan(choice({ scenario: "app", host: "cloud" }), input),
      runPlan(choice({ scenario: "app", host: "self" }), input),
      runPlan(choice({ scenario: "server", host: "self" }), input)
    ]) {
      expect(plan.warnings.some((warning) => warning.en.includes("behind your app's own sign-in"))).toBe(true);
      expect(plan.warnings.some((warning) => warning.zh.includes("登录"))).toBe(true);
      const server = plan.files.find((file) => file.name === "server.mjs")!;
      expect(server.content).toContain("behind your app's own sign-in");
    }
  });

  it("writes a config.h with every macro the ESP32 example needs", () => {
    const macros = [
      "WIFI_SSID",
      "WIFI_PASSWORD",
      "MAX_RELAY_HOST",
      "MAX_RELAY_PORT",
      "MAX_RELAY_TLS",
      "MAX_RELAY_PATH",
      "MAX_TOKEN_URL",
      "MAX_RELAY_TOKEN",
      "MAX_TOKEN_URL_KEY",
      "MAX_DEVICE_ID",
      "DEVICE_AEC",
      "DEVICE_NS",
      "DEVICE_MICROPHONES",
      "DEVICE_SPEAKER",
      "I2S_MIC_SCK",
      "I2S_MIC_WS",
      "I2S_MIC_SD",
      "I2S_AMP_BCLK",
      "I2S_AMP_LRC",
      "I2S_AMP_DIN"
    ];
    for (const host of HOSTS) {
      const plan = runPlan(choice({ scenario: "mcu", host, hardware: { ...DEFAULT_HARDWARE.mcu } }), input);
      const header = plan.files.find((file) => file.name === "config.h")!;
      expect(header.language).toBe("cpp");
      for (const macro of macros) expect(header.content).toMatch(new RegExp(`^#define ${macro} `, "m"));
      expect(header.content).toContain("#define I2S_MIC_SCK 4");
      expect(header.content).toContain("#define I2S_AMP_DIN 7");
      expect(header.content).toContain("#define DEVICE_AEC 0");
      expect(header.content).toContain('#define DEVICE_SPEAKER "loudspeaker"');
      expect(header.content).toContain('#define MAX_RELAY_PATH "/agent"');
      expect(plan.warnings.some((warning) => warning.en.includes("not been run on real hardware"))).toBe(true);
      expect(plan.warnings.some((warning) => warning.en.includes("mutes the microphone"))).toBe(true);
    }
    const cloud = runPlan(
      choice({ scenario: "mcu", host: "cloud", hardware: { ...DEFAULT_HARDWARE.mcu } }),
      input
    ).files.find((file) => file.name === "config.h")!;
    expect(cloud.content).toContain('#define MAX_RELAY_HOST "max.example.net"');
    expect(cloud.content).toContain("#define MAX_RELAY_PORT 443");
    expect(cloud.content).toContain("#define MAX_RELAY_TLS 1");
    expect(cloud.content).toContain('#define MAX_TOKEN_URL "https://<YOUR_SERVER>/api/voice-token"');
    expect(cloud.content).toContain('#define MAX_RELAY_TOKEN ""');
    expect(cloud.content).toContain('#define MAX_TOKEN_URL_KEY "<DEVICE_KEY>"');
    expect(cloud.content).toMatch(/^#define MAX_DEVICE_ID ""/m);
    const self = runPlan(
      choice({ scenario: "mcu", host: "self", hardware: { ...DEFAULT_HARDWARE.mcu } }),
      input
    ).files.find((file) => file.name === "config.h")!;
    expect(self.content).toContain("#define MAX_RELAY_TLS 0");
    expect(self.content).toContain('#define MAX_TOKEN_URL ""');
    expect(self.content).toContain('#define MAX_RELAY_TOKEN "<RELAY_AUTH_TOKEN>"');
    expect(self.content).toContain('#define MAX_TOKEN_URL_KEY ""');
    const sealed = runPlan(
      choice({ scenario: "mcu", host: "cloud", hardware: { ...DEFAULT_HARDWARE.mcu, speaker: "sealed" } }),
      input
    ).files.find((file) => file.name === "config.h")!;
    expect(sealed.content).toContain('#define DEVICE_SPEAKER "sealed"');
  });

  it("gives an app a token endpoint, a web view page and native clients", () => {
    for (const host of HOSTS) {
      const plan = runPlan(choice({ scenario: "app", host, engine: "openai" }), input);
      const names = plan.files.map((file) => file.name);
      expect(names).toEqual(
        expect.arrayContaining(["server.mjs", "voice.html", "VoiceClient.swift", "VoiceClient.kt"])
      );
      const swift = plan.files.find((file) => file.name === "VoiceClient.swift")!;
      const kotlin = plan.files.find((file) => file.name === "VoiceClient.kt")!;
      const relay = host === "cloud" ? "wss://max.example.net/agent" : "wss://<YOUR_PUBLIC_RELAY>/agent";
      for (const file of [swift, kotlin]) {
        expect(file.content).toContain(relay);
        expect(file.content).toContain("Bearer");
        expect(file.content).toContain('"type":"session.start"');
        expect(file.content).toContain('"echoCancellation":true');
        expect(file.content).toContain("audio.start");
        expect(file.content).toContain("24 kHz");
        expect(file.content).toContain("16 kHz");
      }
      expect(swift.language).toBe("swift");
      expect(kotlin.language).toBe("kotlin");
      expect(plan.files.find((file) => file.name === "voice.html")!.language).toBe("html");
    }
  });
});
