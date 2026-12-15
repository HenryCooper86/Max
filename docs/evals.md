# Test sets (evals)

`evals/` holds small files of real phrasings with the answer each one must get. They measure the parts of the relay
that decide things from words, with no model and no network, so a result is the same every time.

```bash
npm run eval          # accuracy per family and per action, then every failing case; exit code 1 on any failure
npx vitest run tests/evals.test.ts   # the same scoring as a test: CI fails when any case fails
```

## What is measured

| File                         | Asks                                                                                   |
| ---------------------------- | -------------------------------------------------------------------------------------- |
| `evals/device-actions.jsonl` | Which device command (torch, recording, music, navigation...) the words become, if any |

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

## Adding a case from a real conversation

1. Copy only the words the user said that were misread, or read right for a reason worth keeping.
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
