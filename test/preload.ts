import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Tests never read or write the user's real ~/.greenware (the remembered factory, the Clay CLI install).
process.env.GREENWARE_STATE_DIR = mkdtempSync(join(tmpdir(), "gw-state-"));
// …nor Claude Code's global config (~/.claude.json, where folder trust lives).
process.env.CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "gw-claude-"));
