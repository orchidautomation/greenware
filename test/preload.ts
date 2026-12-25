import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Tests never read or write the user's real ~/.greenware (the remembered factory, the Clay CLI install).
process.env.GREENWARE_STATE_DIR = mkdtempSync(join(tmpdir(), "gw-state-"));
// …nor Claude Code's global config (~/.claude.json, where folder trust lives).
process.env.CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "gw-claude-"));
// …nor the user's Herdr config folder (~/.config/herdr: the plugin's factory-root and factory-session, config.toml).
// Tests that need one set their own XDG_CONFIG_HOME or HOME.
process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "gw-xdg-"));
// …nor the user's live Herdr. Inside a Herdr pane HERDR_BIN_PATH names the running binary and HERDR_SOCKET_PATH its
// session, and outside one `herdr` on PATH reaches the default session: code that defaults to them (gw herdr setup
// links the plugin and records factory-root) would act on the live session. Tests see no Herdr at all, as in CI;
// a test that wants one passes the fake (test/fake-herdr.ts) explicitly.
for (const k of Object.keys(process.env)) if (k.startsWith("HERDR_")) delete process.env[k];
const noHerdr = join(mkdtempSync(join(tmpdir(), "gw-no-herdr-")), "herdr");
writeFileSync(noHerdr, "#!/bin/sh\necho 'herdr is not available in tests' >&2\nexit 1\n", { mode: 0o755 });
process.env.HERDR_BIN_PATH = noHerdr;
// …nor sends anyone a notice: a test that wants one passes its own machine, or unsets this and points Slack at itself.
process.env.GW_NO_NOTICES = "1";
delete process.env.GW_SLACK_WEBHOOK_URL;
// The twin's workspace starts empty, like a fresh live one. The scenarios in this suite play a workspace with a
// saved audience and ledger fields, so they opt in; tests of the empty default clear this.
process.env.GW_TWIN_WORKSPACE = "seeded";
