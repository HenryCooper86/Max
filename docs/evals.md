# Test sets (evals)

`evals/` holds small files of real phrasings with the answer each one must get. They measure the parts of the relay
that decide things from words, with no model and no network, so a result is the same every time.

```bash
npm run eval          # accuracy per family and per action, then every failing case; exit code 1 on any failure
npx vitest run tests/evals.test.ts   # the same scoring as a test: CI fails when any case fails
```

## What is measured

| File                         | Asks                                                                                                         |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `evals/device-actions.jsonl` | Which device command (torch, recording, music, navigation...) the words become, if any                       |
| `evals/user-memory.jsonl`    | What Max knows about the user after a conversation, what forgetting removes, and where "home" or "work" lead |

## Device actions

One case is one line of JSON:

```json
{
  "words": "灯关了，帮我开",
  "expect": { "action": "torch.set", "args": { "on": true } },
  "note": "complaint, then the request"
}
```

- `words`: what the user said, as the transcript has it.
- `expect`: the command, or `null` when the words must not do anything. Only the fields written are compared, so
  `{"action": "camera.photo"}` does not care about `args`.
- `before` (optional): what was already going on, for follow-ups like "turn it off". An object with `torch`,
  `recording`, `navigation` or `music` set to `true` or `false`, or a list of such objects when the order matters
  (`[{"torch": true}, {"torch": false}]` is "on, then off"). It is applied the way the relay does it, so "it" refers
  to the latest thing switched on.
- `note` (optional): why the case is there.

A wrong action is a failure, and so is doing something when `expect` is `null`: a command that should not have
happened is worse than one that was missed.

The `null` cases are the guard against acting on words that are not a request: a refusal ("别开灯", "don't turn on the
flashlight"), something said not to have happened ("没有关手电筒", "I didn't turn on the flashlight"), a question or a
report ("is the flashlight on?", "我把灯关了"), a request to someone else ("text mom turn off the lights"), and a
reason said after a refusal ("不要拍照，拍照会分心"). A request that follows a complaint ("灯关了，帮我开",
"手电筒没有关，帮我关一下") is a request, and is expected to act. The set scores what the user's own words become
(`DeviceActivityContext.commandFor` in `server/device-actions.ts`). It does not cover the guard on a reply that says an
action was done: that one is tested in `tests/device-claims.test.ts`.

## What Max remembers

One case is one short conversation, run through the same memory store the relay uses, kept in memory only: no file is
read or written, whatever `USER_MEMORY_FILE` says.

```json
{
  "turns": ["我叫小王", { "agent": "好的小王" }, "今天天气不错", "忘掉我的名字"],
  "expect": { "profile": [], "gone": ["小王"], "kept": ["今天天气不错"] },
  "note": "forgets the name and the words that said it"
}
```

- `turns`: the conversation in order. A string is what the user said; `{"agent": "..."}` is Max's reply, which never
  tells Max anything about the user.
- `expect.profile`: everything Max knows afterwards, in any order. `[]` when nothing may be kept. Only the fields
  written are compared, so `{"kind": "name"}` does not care what the name is, but an item Max knows and the case does
  not list is a failure.
  Most cases expect `[]`: a question ("我叫什么名字"), an order ("call me a taxi") or something said about somebody
  else must keep nothing.
- `expect.gone` (optional): words found nowhere afterwards: not in the profile, not in the stored turns, not in what
  the next conversation is told.
- `expect.kept` (optional): turns that must still be stored, so forgetting one thing does not take the rest.
- `then` and `expect.navigate` (optional): a request said after the conversation, and where it leads: `{"to":
"address"}`, `"ask"` when Max must ask for the address, or `null` when the words are no request to go anywhere.
  Navigating to the word 家, 公司, 单位, home, work or office is a failure whatever the case expects: a map would search for it.

The model that learns from a conversation once it ends (`conversation.learnAboutUsers`) is not in this set: its
answers change from run to run. This set measures what is decided without a model.

## Adding a case from a real conversation

1. Copy only the words the user said that were misread, or read right for a reason worth keeping. A memory case keeps
   only the turns it needs.
2. Take out anything personal: names, street names, phone numbers, workplaces. Use a stand-in (`妈妈`, `外滩`,
   `Alex`) that keeps the sentence shaped the same way. If a case only fails with the real name, it is about the
   grammar, so find the words around the name that matter.
3. Add the line, with `before` if the words only make sense after something was switched on, and a short note.
4. Run `npm run eval`. If it fails, either the grammar has a bug (fix it, the case stays) or the expectation was
   wrong (fix the line). Do not delete a case to make a run green.

## Adding a family

Drop `evals/<family>.jsonl` and add one scorer for `<family>` to `SCORERS` in `scripts/eval-core.ts`. A scorer takes
one parsed line and returns `{group, pass, expected, got}`; `group` is the row it counts under in the accuracy table.
The runner, the report and the test need no other change. A file with no scorer fails, so a family is never
silently skipped.
