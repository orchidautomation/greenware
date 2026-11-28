import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Tests never read or write the user's real ~/.greenware (the remembered factory, the Clay CLI install).
process.env.GREENWARE_STATE_DIR = mkdtempSync(join(tmpdir(), "gw-state-"));
