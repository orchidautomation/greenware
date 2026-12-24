import { defineMeta } from "blume";

// Sidebar group for docs/cookbook/. Slugs drop the numeric prefix (01-closed-won-lookalikes.md → "closed-won-lookalikes").
export default defineMeta({
  title: "Cookbook",
  icon: "chef-hat",
  pages: [
    "index",
    // Plays
    "closed-won-lookalikes",
    "champion-job-change",
    "stacked-signals",
    "inbound-demo-routing",
    "no-audiences",
    "route-to-reps",
    // Keeping plays honest
    "golden-records-and-holdouts",
    "reopen-gates-with-rulings",
    // Running the factory
    "agency-many-clients",
    "headless-cron-and-ci",
    "herdr-power-use",
    "claude-code-skills",
    "model-and-effort-tuning",
  ],
});
