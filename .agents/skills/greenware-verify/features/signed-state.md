# Hand-edited play state is refused

The engine signs the records it owns (`state.json`, `approvals/*.json`, `snapshot.json`, `setup.json`) with a per-factory secret. After the sample play reaches Gate A ([sample-play.md](sample-play.md)):

```bash
cp plays/acme/lookalikes-01/state.json "$W/state.json.bak"
bun -e 'const f="plays/acme/lookalikes-01/state.json"; const s=JSON.parse(await Bun.file(f).text()); s.stage="done"; await Bun.write(f, JSON.stringify(s, null, 2))'
gw show acme/lookalikes-01; echo "exit $?"
cp "$W/state.json.bak" plays/acme/lookalikes-01/state.json
gw show acme/lookalikes-01
```

Expect the edited copy refused (exit non-zero): `gw: acme/lookalikes-01: state.json was modified outside the engine, or this factory's .greenware/secret isn't the one that signed it (signature mismatch); refusing to run it.` The restored copy reads normally (`acme/lookalikes-01 is at Gate A`). This edit is only ever made inside the skill's throwaway factory: never edit play state in a real factory.

**Failure control:** the restore step. If the restored, correctly signed file is also refused, the change broke signature checking for valid records, not just invalid ones.
