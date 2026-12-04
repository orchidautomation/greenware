# Feature map

What to drive for a change, from the twin factory the skill's Launch makes. Each feature file has the commands, what they print and a failure control a blanket refusal could not pass.

| Feature | Source | Feature file | Boundary |
| --- | --- | --- | --- |
| A play from idea to done, through both gates | `src/core/engine.ts`, `src/core/pipeline.ts`, `src/core/gates.ts`, `src/cli/main.ts` | [sample-play.md](sample-play.md) | Twin Clay, recorded agents; proves stage transitions, artifacts and gate rules, not model output |
| Gate A's holdout (gold data) rule | `src/core/gates.ts`, `src/core/readiness.ts` | [gate-a-gold.md](gate-a-gold.md) | Engine rule only |
| Signed play records refuse hand edits | `src/core/integrity.ts`, `src/core/play.ts` | [signed-state.md](signed-state.md) | Engine rule only; the plugin hook that blocks the edit first is tested in `test/signed-files-hook.test.ts` |
| CLI help and its reference | `src/cli/main.ts`, `docs/reference/cli.mdx` | (no live drive) | `test/cli-docs.test.ts` already compares them; run `bun test ./test/cli-docs.test.ts` |
