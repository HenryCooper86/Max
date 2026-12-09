#!/usr/bin/env node
// npm create max-agent my-agent
//
// Makes a voice agent project from a template and starts it: downloads the Max kit, puts the template's assistant,
// tools and tests at its root, writes .env with the backend you chose and fresh secrets, installs, and opens a page
// to talk to it. With --here, applies a template to the kit checkout you are in instead (`npm run template`).
import path from "node:path";
import readline from "node:readline";
import { parseArgs } from "node:util";
import { BACKENDS, TEMPLATES, applyTemplate, fetchKit, install, startTry, targetProblem } from "./lib.mjs";

const USAGE = `Usage: npm create max-agent [folder] -- [options]

  --template NAME   ${TEMPLATES.join(", ")}
  --backend NAME    ${Object.keys(BACKENDS).join(", ")} (default demo: no key needed)
  --yes             Ask nothing: the store-support template on the demo backend unless given.
  --no-install      Do not install the dependencies or start the page.
  --no-start        Install, but do not start the page.
  --ref REF         The kit's branch, tag or commit to download (default main).
  --source PATH     Use a local checkout or .tar.gz of the kit instead of downloading it.
  --here            Apply the template to the kit checkout in this folder.
  --force           With --here, replace an assistant.config.json or agent-tools.ts already there.

The key for a live backend is asked for, not taken as an option, so it stays out of your shell history;
it can also come from the backend's variable (such as OPENAI_API_KEY) in your environment.`;

const DESCRIPTIONS = {
  receptionist: "Receptionist: answers questions about a clinic and books appointments (web or phone)",
  "store-support": "Store support: order status, stock and prices, returns",
  "smart-home": "Smart home: lights and heating by voice (web, or a board you build)"
};

function ask(question, { hidden = false } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      // Echo nothing while a key is typed.
      rl._writeToOutput = (text) => {
        if (text.includes(question)) process.stdout.write(text);
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write("\n");
      resolve(answer.trim());
    });
  });
}

async function choose(title, options) {
  console.log(`\n${title}`);
  options.forEach(([, label], index) => console.log(`  ${index + 1}. ${label}`));
  for (;;) {
    const answer = await ask(`Choose 1-${options.length} [1]: `);
    if (!answer) return options[0][0];
    const index = Number(answer) - 1;
    if (Number.isInteger(index) && options[index]) return options[index][0];
    const byName = options.find(([id]) => id === answer);
    if (byName) return byName[0];
  }
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        template: { type: "string" },
        backend: { type: "string" },
        yes: { type: "boolean", short: "y" },
        "no-install": { type: "boolean" },
        "no-start": { type: "boolean" },
        ref: { type: "string" },
        repo: { type: "string" },
        source: { type: "string" },
        here: { type: "boolean" },
        force: { type: "boolean" },
        help: { type: "boolean", short: "h" }
      }
    });
  } catch (error) {
    console.error(`${error.message}\n\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY) && !values.yes;

  let folder = values.here ? "." : positionals[0];
  if (!folder) folder = interactive ? (await ask("Project folder [my-agent]: ")) || "my-agent" : "my-agent";
  const dir = path.resolve(folder);
  if (!values.here) {
    const problem = targetProblem(dir);
    if (problem) {
      console.error(problem);
      return 1;
    }
  }

  const template =
    values.template ??
    (interactive
      ? await choose(
          "What are you building?",
          TEMPLATES.map((id) => [id, DESCRIPTIONS[id]])
        )
      : "store-support");
  const backend =
    values.backend ??
    (interactive
      ? await choose(
          "Which voice backend?",
          Object.entries(BACKENDS).map(([id, b]) => [id, b.label])
        )
      : "demo");
  if (!TEMPLATES.includes(template) || !BACKENDS[backend]) {
    console.error(
      `Unknown ${!TEMPLATES.includes(template) ? `template "${template}"` : `backend "${backend}"`}.\n\n${USAGE}`
    );
    return 2;
  }
  const keyName = BACKENDS[backend].key;
  let key = keyName ? process.env[keyName] : undefined;
  if (keyName && !key && interactive)
    key = (await ask(`${keyName} (Enter to add it to .env later): `, { hidden: true })) || undefined;

  try {
    if (!values.here) {
      await fetchKit(dir, {
        ...(values.source ? { source: path.resolve(values.source) } : {}),
        ...(values.ref ? { ref: values.ref } : {}),
        ...(values.repo ? { repo: values.repo } : {}),
        log: (line) => console.log(`\n${line}…`)
      });
    }
    const applied = applyTemplate(dir, {
      template,
      backend,
      key,
      ownProject: !values.here,
      force: Boolean(values.force)
    });
    console.log(`\nSet up the ${template} template: ${applied.written.join(", ")}`);
    if (applied.missingKey) console.log(`Add your key to .env as ${applied.keyName}=… before you start it.`);

    const relative = path.relative(process.cwd(), dir) || ".";
    const shown = relative.startsWith("..") ? dir : relative;
    const cd =
      shown === "." ? "" : `cd ${JSON.stringify(shown).slice(1, -1).includes(" ") ? JSON.stringify(shown) : shown} && `;
    if (values["no-install"]) {
      console.log(`\nNext: ${cd}npm ci && npm run try`);
      return 0;
    }
    console.log("\nInstalling (about a minute)…");
    await install(dir);
    if (values["no-start"] || !interactive || applied.missingKey) {
      console.log(`\nReady. Start it with: ${cd}npm run try`);
      return 0;
    }
    console.log("\nStarting the relay and the page. Stop with Ctrl+C; start again with: npm run try");
    await startTry(dir);
    return 0;
  } catch (error) {
    console.error(`\n${error instanceof Error ? error.message : error}`);
    return 1;
  }
}

main().then((code) => process.exit(code));
