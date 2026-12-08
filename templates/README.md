# Templates

Starting points for a voice agent. Each one is a working agent: an assistant, three tools on sample data and test
conversations. Pick one, run it, then replace the sample data with your own systems.

| Template                          | What the agent does                                                                       | Tools                                                         |
| --------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| [`receptionist`](receptionist/)   | Answers questions about a clinic, finds free appointment times and books them.            | `business_info`, `find_appointment_slots`, `book_appointment` |
| [`store-support`](store-support/) | Tells shoppers where an order is, what is in stock and at what price, and starts returns. | `get_order_status`, `check_stock`, `start_return`             |
| [`smart-home`](smart-home/)       | Switches lights by room, sets the heating and says what is on.                            | `set_light`, `set_heating`, `home_status`                     |

## Use one

In a new folder:

```bash
npm create max-agent@latest my-agent
```

Or in a checkout of this repository, after `npm install`:

```bash
npm run template -- --template store-support   # add --backend openai to choose a backend
npm run try                                     # the relay and a page to talk to it: http://localhost:3000
```

Either way, the template's files are copied to the root, where you change them:

| File                    | What it is                                                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `assistant.config.json` | Name, greeting, instructions. Every field: [configuration](../docs/configuration.md).                                    |
| `agent-tools.ts`        | The tools. They run inside the relay; replace the sample data with calls to your own API. See [tools](../docs/tools.md). |
| `agent-tests/demo.json` | Conversations for the demo backend: each line names a tool to run, since the demo has no model.                          |
| `agent-tests/live.json` | Conversations for a real backend: the model must pick the right tool by itself.                                          |
| `.env`                  | The voice backend, its key, and two secrets made for you (`RELAY_AUTH_TOKEN`, `TOOL_WEBHOOK_SECRET`).                    |

Check a change with `npm run agent:test -- --relay ws://localhost:8787 agent-tests/live.json` while `npm run try` runs
on a real backend ([testing your agent](../docs/testing-agents.md)).

## The demo backend

With `VOICE_PROVIDER=mock` nothing leaves your machine and no key is needed, but there is no speech recognition and no
model: the agent answers with a fixed sentence. Typing a tool's name and its arguments as JSON, such as
`check_stock {"product": "Canvas Tote"}`, runs that tool, so the tools can be tried before any key. The page lists those
lines for the template you chose.

## Put it online

The **Deploy to Render** button in the [README](../README.md#quick-start) runs a template on Render in a few minutes;
choose it with `MAX_TEMPLATE`. Railway and your own server are covered in [deployment](../docs/deployment.md). Do not
deploy `npm run try`'s page: it gives a voice session to anyone who opens it.

## Where each one goes next

- **Receptionist:** the same assistant answers the phone. Connect a Twilio or Telnyx number as in
  [phone calls](../docs/telephony.md); the instructions already keep answers short for a call.
- **Store support:** put the widget on your store's pages with one script tag ([add the agent to your app](../README.md#add-the-agent-to-your-app)),
  and mint session tokens for your signed-in shoppers, as [`examples/web-embed/server.mjs`](../examples/web-embed/server.mjs) does.
- **Smart home:** replace the simulated home with calls to your hub, and run it on a board with a microphone and a
  speaker: the [device client](../examples/device-client/README.md) for a Raspberry Pi, or the
  [ESP32 client](../examples/esp32-client/README.md) for a microcontroller.

The page `npm run try` opens ([`try-page.mjs`](try-page.mjs)) gives a voice session to anyone who can reach it. It
listens on localhost only; do not put it online as it is.
