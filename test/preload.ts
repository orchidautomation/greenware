import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Tests never read or write the user's real ~/.greenware (the remembered factory, the Clay CLI install).
process.env.GREENWARE_STATE_DIR = mkdtempSync(join(tmpdir(), "gw-state-"));
// …nor Claude Code's global config (~/.claude.json, where folder trust lives).
process.env.CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "gw-claude-"));
// The twin's workspace starts empty, like a fresh live one. The scenarios in this suite play a workspace with a
// saved audience and ledger fields, so they opt in; tests of the empty default clear this.
process.env.GW_TWIN_WORKSPACE = "seeded";
