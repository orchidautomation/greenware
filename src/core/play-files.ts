/**
 * Which files of a play's folder gw may put in git by itself (ORCHID-753): exactly the ones Greenware and its stages
 * write. Whatever else lies there (a salary note, a database dump) is the person's, stays where it is, and is named to
 * them once. A new file that gw or a stage writes needs a line here; a test runs plays and fails when one has none.
 */

/** Saved, by exact name. */
export const SAVED_PLAY_FILES: readonly string[] = [
  "idea.md", "state.json", "events.jsonl",
  "breakdown.md", "breakdown.json", "questions.md", "questions.json",
  "research.md", "requirements.json", "requirements.mmd", "audiences.json", "audience-counts.json",
  "spec.md", "contract.json", "segment.json", "segment-count.json", "segment-saved.json", "search.json", "search-size.json", "routine.json",
  "plan.md", "prereqs.json", "workflow.mmd", "needs-ruling.md", "planner-questions.md", "golive.md", "setup.json", "settings.py", "unchanged.md",
  "build.md", "build.json", "blocked.json", "build/graph.json", "made-events.json", "workflow.built.mmd", "snapshot.json",
  "verification.md", "verification.json", "audit.md", "audit.json", "live-workflows.json", "audience-live.json",
  "approvals/A.json", "approvals/B.json", "next-time.json", "published.json", "function-contracts.json", "ops.md",
  "deliverables/README.md", "deliverables/workflow.mmd", "deliverables/briefs/decision-maker.md", "deliverables/briefs/crm-admin.md", "deliverables/briefs/reps.md",
];

const FEEDBACK = ["gate-A", "gate-B", "gate-A-reopened", "gate-B-reopened", "gate-A-rulings", "gate-reading", "verify", "audit", "accepted-verify", "accepted-audit", "golive-restore", "stop"];

/** Saved, by an exact pattern: files gw numbers or dates (milliseconds since 1970). */
export const SAVED_PLAY_PATTERNS: readonly RegExp[] = [/^questions-round-\d{1,3}\.json$/, new RegExp(`^feedback/(?:${FEEDBACK.join("|")})-\\d{13}\\.md$`)];

/** A name of each of those, for what is asked about files that may not be there yet. */
export const SAVED_PLAY_SAMPLES: readonly string[] = ["questions-round-1.json", "questions-round-2.json", ...FEEDBACK.map((x) => `feedback/${x}-1700000000000.md`)];

/** Greenware's own files that always stay on this computer: client data, scratch and payloads. A factory's .gitignore says the same. */
export const KEPT_HERE_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)\./, // .greenware/, .clay-recheck.json, a table export half done
  /^(?:build|test-rows|evidence)\//,
  /^(?:deliverables\/)?results\.json$/,
  /^deliverables\/[^/]+\.csv$/,
];

const SAVED = new Set(SAVED_PLAY_FILES);

/** What gw does with a file of a play's folder, `path` from that folder. `loose`: not one of Greenware's, so the person hears that it stays. */
export function playFileKind(path: string): "saved" | "kept here" | "loose" {
  if (SAVED.has(path) || SAVED_PLAY_PATTERNS.some((x) => x.test(path))) return "saved";
  return KEPT_HERE_PATTERNS.some((x) => x.test(path)) ? "kept here" : "loose";
}
