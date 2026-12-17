# create-max-agent

Make a realtime voice agent from a template and talk to it in a minute.

```bash
npm create max-agent@latest my-agent
```

It downloads the [Max](https://github.com/HenryCooper86/Max) kit into `my-agent`, asks what you are building
(receptionist, store support or smart home) and which voice backend to use (the keyless demo, OpenAI Realtime, Gemini
Live or Grok Voice), writes `.env` with fresh secrets, installs the dependencies and opens a page to talk to your agent.
You need Node.js 22.13 or newer, npm and `tar` (built into macOS, Linux and Windows 10 and later).

| Option            | What it does                                                      |
| ----------------- | ----------------------------------------------------------------- |
| `--template NAME` | `receptionist`, `store-support` or `smart-home`.                  |
| `--backend NAME`  | `demo` (default, no key), `openai`, `gemini` or `grok`.           |
| `--yes`           | Ask nothing: the options given, else `store-support` on `demo`.   |
| `--no-install`    | Only make the project.                                            |
| `--no-start`      | Install, but do not start the page.                               |
| `--ref REF`       | The kit's branch, tag or commit to download (default `main`).     |
| `--source PATH`   | A local checkout or `.tar.gz` of the kit instead of the download. |
| `--here`          | Apply the template to the kit checkout you are in.                |
| `--force`         | With `--here`, replace an existing config or tools file.          |

The key for a live backend is asked for and not echoed, or read from its variable (such as `OPENAI_API_KEY`) in your
environment. It is never an option, so it stays out of your shell history. It is written only to the project's `.env`,
readable by you alone.

What the project contains and how to change it: [templates](https://github.com/HenryCooper86/Max/blob/main/templates/README.md).
