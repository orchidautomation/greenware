# gw output style

How `gw` talks to people in a terminal. `--json` output is a contract for scripts and is never restyled. Change it only by adding fields.

Helpers live in `src/cli/format.ts`: `table`, `truncate`, `headline`, `nextLine`, `fields`, `dim`/`bold`/colors, `termWidth`. Use them instead of hand-padding or raw `\x1b[` codes.

## Rules

1. **Lead with the answer.** The first line says what happened or what state things are in, in plain words. It isn't an internal identifier or a validator message.
2. **End with the next step.** If anything is left to do, the output ends with the `next:` block: `next: <reason> → <exact command>`, and any alternatives on `or <command>` lines under it. Commands are copy-pasteable with real ids filled in, not `<placeholders>` when the value is known. If several things are possible, give the one most people want and list the alternatives the engine computed; `gw show <ref>` has the full picture.
3. **Fit the terminal.** Tables use `table()`, which fits `termWidth()`: the long column (usually a status or title) is the flex column and gets truncated with `…`. Never print a paragraph inside a table row.
4. **Summary on the row, detail in `show`.** Boards and lists show a short status (`headline()`, about 60 characters at most). The full reason, validator errors and history belong in `gw show <ref>` or `gw logs <ref>`.
5. **Speak to the person, not the agent.** Validator and engine messages are written for agents. When a person sees one, translate it: what's wrong, in their terms, and what to do. Keep the raw text available (`gw show`, `--json`), not in the headline.
6. **Dim what's secondary.** Headers, labels, ids, timestamps and hints are `dim`. Problems are `red` and only problems; something done is `green` (✓); something waiting on the person is `yellow`. Color is optional meaning: the words must stand alone (`NO_COLOR`, pipes).
7. **Consistent vocabulary.** A play is `client/play`. Status words match the board: running, waiting on you, at Gate A/B, done, manual (needs you), blocked. Commands are always shown in full (`gw retry acme/la-01`), never abbreviated.
8. **Empty states help.** No clients, no plays, nothing waiting: say so in one line, then `next:` with how to get started.
9. **Errors:** one line saying what failed, one line saying why if it's known, then `next:`. Stack traces and raw subprocess output only with `--verbose` or in `gw logs`.
10. **Quiet success.** A command that did its job says what it did in one line (`✓ Answered Q1 and Q2 for acme/la-01`), then what happens next.

## Tests

Each restyled command gets a test that runs it on the twin with a fixed width (`COLUMNS=80`, no TTY, so no color) and checks:
- the first line
- that no line is longer than 80 characters
- the `next:` line

The `--json` tests must keep passing unchanged.
