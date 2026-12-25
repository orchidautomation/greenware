# 02: Practitioner patterns for agent-built Clay Workflows

What people building Clay Workflows with the `clay` CLI, the Agent Plugin, Claude Code or Codex actually do, where it breaks, and what that means for the Clay Workflow Factory. Lessons are paraphrased; each carries a short credit so it can be traced.

**Corpus mined (2026-11-26; regenerate with `scripts/ingest/`, see `knowledge/README.md`):**
- `knowledge/linkedin/digest-agentic-clay.md`: 600 posts on agentic Clay.
- About 60 Clay, CLI and GTM transcripts in `knowledge/youtube/`.
- `knowledge/newsletters/`: newsletter.gtmengineering.ai (Alex Lindahl), thegtme.com (Clay), thesignal.club (Brendan Short), edge.blueprintgtm.com (Jordan Crawford), thegtmengineer.substack.com, gtmengineerschool.substack.com, knowledge.gtmstrategist.com (Maja Voje).
- `knowledge/web/factory/` (Lieben, Vacca, Cargo, runtm, Everett Berry, and the Clay CLI announcement).

**How to read this:**
- LinkedIn posts are practitioner claims, often written as lead magnets; numbers are the author's own and unverified. They are cited as `(Author, LinkedIn)`; the post URLs are in the LinkedIn digest.
- YouTube links are written as `yt:<id>`, meaning https://www.youtube.com/watch?v=<id>.
- Newsletter posts are cited as `nl:<key>/<slug>`. The file is `knowledge/newsletters/<dir>/<slug>.md` and the post URL is the host plus `/p/<slug>`:
  - `bp` = edge.blueprintgtm.com (Jordan Crawford)
  - `tge` = thegtmengineer.substack.com
  - `ges` = gtmengineerschool.substack.com. Its weekly Pulse digests paraphrase LinkedIn posts without links.
  - `gs` = knowledge.gtmstrategist.com (Maja Voje)
  - `sig` = www.thesignal.club (Brendan Short; dir `thesignalco.substack.com`)
  - `gtme` = newsletter.gtmengineering.ai (Alex Lindahl)
  - `clay` = thegtme.com (Clay's newsletter)
- Web pages are cited by path under `knowledge/web/factory/`.
- Posts tagged "(sponsored)" are vendor-sponsored. Keep the pattern and discount the vendor claim.

---

## 0. Product timeline, as practitioners describe it

The rest of this document assumes this sequence.

| When (2026) | What | Source |
|---|---|---|
| ~Jan 26 | Clay MCP. Easy to burn credits through; the Claude.ai widget is "more of a toy"; raw output is visible in Claude Code. | Jeremy Ross, LinkedIn |
| Mar–Apr | Pricing split into **Data Credits + Actions**; every Claygent enrichment costs 1 action. | Alex Vacca, Fivos Aresti, LinkedIn |
| Apr 15 | **Functions**: define logic once, edit centrally, auto-updates everywhere. | Varun Anand, LinkedIn |
| Apr 22 | Clay MCP in Claude/ChatGPT, with Functions, per-Function admin permissioning, and credit budgets per team or rep. | Clay, LinkedIn |
| Jun 2 | Clay in Codex: Codex waits for Clay enrichments to finish, then triggers a Clay Function. | Clay, LinkedIn |
| Jun 23 | **Audiences**: no 50k row limit; "the data foundation had to come first." | Kareem Amin, LinkedIn |
| Jul 8–9 | **API + CLI + Agent Plugin** (open beta, every plan including legacy), installed from github.com/clay-run/agent-plugins. Same credits as the UI, no API surcharge. | `knowledge/web/factory/` announcement; nl:sig/clay-just-drained-its-own-moat |
| ~Jul 28 | **Account Research Agents**: read calls, emails, signals and warehouse data, then write the CRM update (champion, stage, risk, loss reason). | nl:ges/pulse-36-everyone-is-buying-the-signal |
| Aug 11 | **Workflows** (open beta): node canvas with branch, loop, code and agent nodes, and run tracing down to the agent's reasoning. Built three ways: CLI via a coding agent, converting a table, or Sculptor. | Kareem Amin, LinkedIn |
| ~Aug 13 | **Clay Ads**: audience sync to LinkedIn, Meta and Google, with current customers and open opps auto-suppressed. | nl:ges/the-gtm-engineer-pulse-38 |
| Sep 1 | **Sequencer GA** (Launch, Growth and Enterprise): eligibility is rechecked at send time. Inboxes and alt domains are bought with Clay credits. | nl:ges/the-gtm-engineer-pulse-42 |
| Sep 15 | **CLI v1.0.0**: test runs against a Workflow's published version, searches that skip accounts already in your Audiences, 5× the Audiences read limit. | nl:ges/the-gtm-engineer-pulse-43 |
| Sep 15 | Plugin GA. Clay staff builds include a bug bot that applies changes through the CLI after human approval. | Clay, LinkedIn |
| Sep 30 | **Skill Marketplace** (marketplace.clay.com): operator skills tested by Clay, installed into Claude Code, Codex or Cursor. | Clay, LinkedIn |
| Oct 8 (Sculpt) | Workflows open beta broadly, global Clay agent, Knowledge Hub, Inbound SDR agent waitlist. The agent alpha takes a goal, plans, waits for approval, wakes every three days to check replies and meetings, and writes what it learns into the Knowledge Hub. | Clay, LinkedIn; nl:ges/the-gtm-engineer-pulse-45 |
| Nov 17–19 | ChatGPT MCP at "full parity" with the CLI. Global agent open beta from Nov 19 on paid plans: it plans across Search, Audiences, Workflows and Sequencer, reads the Knowledge Hub first and tests on real records before volume. | Clay, Varun Anand, LinkedIn; nl:ges/pulse-50-is-gtm-engineering-the-new |

The Clay Ads and Account Research Agents dates are digest dates, not launch dates.

**What the CLI reaches, per practitioners:**
- It builds, edits and triggers Workflows, runs Functions, works with Audiences, Signals and search, and reads Tables column by column. It cannot edit Tables (yt:FFOZAl7wihE). Table querying is enterprise-gated (Tim Scheuer, LinkedIn).
- Ad audiences still had to be built in tables, which were slated for deprecation (Alex Fine, LinkedIn).
- A Workflow and a Function are separate Clay objects. Claude chat consumes approved Functions through MCP (Rananjay Raj, LinkedIn).
- **Direct test runs are rate-limited.** In July Clay returned "You can only test-run Clay actions directly 25 times a day"; Crawford concluded batch scale means building inside Clay (nl:bp/introducing-crawford-a-claude-code). Run samples as Workflow runs, not repeated direct action tests, and re-check the limit against CLI v1.0's published-version test runs.

---

## 1. What practitioners are actually building

### 1a. Clay Workflows built by talking to a coding agent

**Kenny Damian (Frontal AI): post-engager router** replacing a 73-column table. He fed the table to Claude Code through the CLI and dictated the changes (blocklist, ICP rules, competitor flag); Claude built the workflow and wrote the competitor check (Kenny Damian, LinkedIn).
- Stage 1, exclusion gates (fail one and you're out): no company found or self-employed; headcount below 10 or above 1,000; competitors, AI SDRs and agencies (a Claygent reads their website and decides); HubSpot customers and open deals; blocklist; GTM partners.
- Stage 2: an agent reads the post, and a code step turns that into a score.
- Stage 3, routing: HOT gets a mobile number plus a Slack alert to a rep; WARM goes to a lemlist LinkedIn sequence; COLD goes to Instantly nurture; score 0 goes nowhere.
- QA: before any send goes live, test contacts run through the Runs tab and are followed check by check.
- Ownership: the rules (who is a competitor, who is excluded, who gets a rep) stay with the human.

**Nico Druelle (via Maja Voje): Lovable displacement campaign.** About 100 accounts scraped from Vercel, Replit and Squarespace without opening Clay. Codex built it in 15–20 minutes and added funding data as an intent signal unprompted; results landed in Audiences showing what was enriched and skipped. Method: give the objective and context, make it plan before building, push 3 accounts through with written success criteria, and let it check its own output (Maja Voje, LinkedIn).

**Lorcan O'Rourke (Clay): territory-planning skill** run from Claude Code through the CLI, installed from the Marketplace (yt:O1ygUByjr54). The closest public analogue to the Factory's whole loop.
- Reference folders: rubric starter, territory-rule starter, **interview guide**, sample accounts, worked example.
- `brief.md` holds factors with weights, grades, eligibility and exclusions: "the most important file in the entire build."
- The run:
  1. Step-zero preflight: Clay connection, credits, the Salesforce CLI, input files.
  2. Refuses the production Salesforce org.
  3. Approval gate: 5 test accounts with expected grades.
  4. Caught weights adding up to 102.
  5. Builds: domain resolution → enrichment + AI research node → **deterministic scoring node** → Audience + Salesforce write.
  6. Fixes bugs found on the sample (a short-link domain resolved to the wrong company).
  7. Cost estimate before the full run.
  8. Creates the eligible-pool segment in Audiences first, unpublished, and shows its count; then one test account, then all.
  9. Snapshots current owners before writing so they can be rolled back; nothing is written to Salesforce until approved.

**Atishay Jain: daily SDR-hiring signal Workflow**, built with Sculptor (yt:RQbJYQq_2xM).
- Daily trigger → Find companies (US/UK, 11–200 employees, SDR/BDR openings, excluding recruiting, staffing, agencies, IT services) → qualification step → Claygent "target customer" → Company Audience with custom field mapping → Find people (VP/Director/Head, Sales) → People Audience.
- Tested on the first 10 rows.
- Gotcha: the agent added a credit-consuming qualification step on its own.

**Ankit Singh: Salesforce backfill Workflow**, 60k companies (yt:_KtVnRf8XEI).
- Segment where industry is empty (41k companies), triggered each time a company enters it.
- The Workflow visits each website and returns an industry matching the Salesforce picklist; the agent looked up the 13 picklist values itself.
- The agent wired the segment straight to Salesforce; it had to be corrected to segment → Claygent → write to Audience, and a stray node deleted before publishing.

**Jesse Bak (TAM Builders):** a Stairoids engagement stage fires a webhook into a Workflow: gather signals → persona → waterfall → a long node instructing how the CRM note is written (all inputs optional) → Pipedrive. Rebuilt from Claude Code via the CLI (yt:lQi7vhy149o).

**Alex Fine (theclayguy):** 8 multichannel campaigns for **8 Clay credits total**, dictated into Claude Code without logging in to Clay. The CLI is extremely capable but not intuitive out of the box; the work is building skills that operate it efficiently. He also built a Workflows auto-reply system with strategy docs turned into skill files (Alex Fine, LinkedIn).

**Eric Nowoslawski: pre-CLI, Codex `/goal` plus Browser Use.** Upload a 500k-row CSV to Supabase, create a Clay table with a webhook input, map LinkedIn to personal-email enrichment, reorder the waterfall cheapest to most expensive, write back. It completed everything except Supabase, where it stalled on a missing API key (Eric Nowoslawski, LinkedIn).

**Clay's own staff on the CLI** (Clay, LinkedIn): an event lead scanner reusing Clay logic via the API (Spencer Chemtob); inbound enrichment rebuilt to handle personal emails, competitor and partner accounts; Rana Banankhah's **bug bot**, which investigates workflow issues, proposes fixes and applies them through the CLI after human approval. Beta enterprise customers built rep tools in 36 hours with alerting that triggers self-healing fixes (Varun Anand).

**Supriya Agrahari (RevenueHoop): CLI build with written guardrails**: a daily webhook cap, a credit gate before every paid step, a suppression check before any sequencer, and a 100-company test before a live list (nl:ges/the-gtm-engineer-pulse-48).

**Chris Viglietta (Clay): table-to-workflow conversion as documentation.** A 155-column table nobody remembered converted into a Workflow that ran the same job in 2.4 seconds with every step visible. Convert legacy tables before extending them (nl:ges/can-you-get-to-100m-with-five-people).

**Marios Charalampous (Workflows.io):** a hand-written gtm-engineer skill; he checks the proposed table architecture before letting it build, sometimes with 10–12 agents in parallel (nl:ges/the-gtm-engineer-pulse-49).

**Agent 7 (Blueprint): a five-agent Clay chain** Search → Ensure → Validate → Enrich → Narrative, each inheriting the previous one's output. Cheap models, each agent capped at three leads during testing; a phone-enrichment trick cuts best-quality numbers from ~25 credits to ~2 (nl:bp/what-you-get-at-each-tier-free-50).

### 1b. Clay as the data and orchestration layer under a coding agent

**ColdIQ / Frontal (Michel Lieben, Alex Vacca, Kenny Damian).** Campaign assembly in Claude Code with an MCP over 40+ providers: list → `lead-scoring` skill tiers → PredictLeads/Trigify signals → contact waterfall (Prospeo → CompanyEnrich → FullEnrich) → BounceBan → copy in batches of 100–200 leads → Instantly or lemlist.
- A full campaign in 5–6 prompts, ~12 minutes (Michel Lieben, LinkedIn).
- Inbound and engager flows still run in Clay (Claygent research, LLM tiering, Wiza/FullEnrich/LeadMagic/Prospeo inside Clay).
- Long form: one agent, eight departments, ~15 outbound skills, under 30 minutes per campaign (`knowledge/web/factory/x-com-MichLieben-article-2059990512103465438.md`).

**Maja Voje: "Signal to Pipeline."** Claude Code does the judgment (where the signal lives, how to score and tier); Clay does enrichment, lookups, scoring and merge fields. The output is a handoff spec from research (Claude Code) to execution (Clay) (Maja Voje, LinkedIn).

**Eric Nowoslawski (Growth Engine X).** 52 clients, 250 concurrent Clay tables, 2B OpenAI tokens a day. Claude Code handles TAM building and email finding, then Clay does "final mile delivery." Put variable data at the END of the prompt so static instructions cache (nl:sig/inside-eric-nowoslawskis-ai-powered-cold-outbound-machine). For autoresearch, enrich everything in Clay and store it in Supabase so the agent never makes enrichment decisions at run time (Eric Nowoslawski, LinkedIn).

**The Kiln (Patrick Spychalski), as mapped publicly by Maja Voje.** Claude Code as a team plugin plus Clay for orchestration and CRM pushes; Railway hosts what is built on Claude; n8n covers actions outside Clay's reach. Build one Claude plugin, not forty personal setups. CRM writes stay in Clay, because an agent should not yet run unsupervised in the CRM (Maja Voje, LinkedIn).

**Tim Geisenheimer (CRO, Hatch).** 20 skills, 18 context files, 43 memory files of gotchas and decisions; Clay sits underneath, landing enrichment as HubSpot properties Claude reads (nl:sig/how-a-cro-uses-claude-code-to-run-a-100-person-revenue-org).

**Clay's internal builds.**
- QBR generator: `/generate_qbr` triggers 4 modular workflows; 6 hours → 10 minutes (nl:clay/how-clay-automates-deck-creation).
- Territory scoring (fit ≥65; T1 = fit 65+ / engagement 75+ / ACV $50K+) (nl:clay/why-black-box-account-scoring-kills).
- Dinner briefs: AI gets 80–90% right, drafts go to Slack for account owners to confirm (Varun Anand, LinkedIn).

**Vanta's in-house AI SDR on Clay** (nl:sig/inside-vantas-ai-in-residence-program).
- TAM in a Clay table → site scrape to check the company is alive → enrichment, ICP score, AI research and a compliance-gap check → persona archetypes → sequence chosen by persona, posture and trigger signal.
- The agent works only accounts not in Salesforce, avoiding territory friction and giving a clean test bed.
- Clay Audiences watch events; Tier 1 routes to the AE, Tier 2 to an SDR; events are stored as Salesforce objects.

**Modal (Chris Prinz): enrich once, centrally** (nl:tge/a-unique-gtm-engineering-system-build). Every lead source lands in Snowflake; one daily job enriches each unique email and domain, giving one company-wide definition of enrichment. Skills are distributed through an internal MCP server, so a pushed skill reaches everyone at once.

**Revenue Architects (Nico Druelle): agent-written workflows on another GTM-as-code platform** (nl:tge/how-revenue-architects-scaled-the, sponsored by Cargo).
- They scope and design; an agent writes the workflow through Cargo's CLI. Builds went from a day or two to a few hours.
- Workflows split into plays (trigger-based) and tools (on demand or cron).
- A Slack bot reads rep feedback and opens a PR; a fix ships to every client workspace at once.
- Fixed foundation order: contact entity resolution, then the account layer, then signals.

### 1c. Agent harnesses around Clay

**Alex Lindahl's agent builds** (yt:FFOZAl7wihE): a speed-to-lead lead magnet (a Clay workflow finds the prospect's demo form, a browser agent submits it from an AgentMail inbox; the benchmark covered 6,346 forms, nl:clay/we-asked-6346-companies-for-a-demo) and a Substack → Clay → Audiences attribution system, both built in natural language, with observability still checked by hand.

**LangChain GTM agent** (yt:ID6SE3eY3PY). One agent with about 47 subgraphs; a dispatcher classifies the ask, user and role, then picks the tool subset. Webhook waterfall verification writes back to Salesforce. $120 per reply, $170 per meeting.

**Asteroid.** Headless ops: event→skill webhooks, crons, ICP cards as markdown in Git, Attio as write store, Slack for humans (yt:w-6C-Hilg4g).

**Crawford (Jordan Crawford): a cost-ladder research agent in Claude Code** (nl:bp/introducing-crawford-a-claude-code).
- Each question climbs floors, cheapest first: (1) free data (Common Crawl, places datasets, government registries, DNS/MX and parked-nameserver checks, certificate logs); (2) credits already owned (unused Clay plan credits); (3) a half-cent search; (4) a budgeted Claude agent with 3–15 tool calls and a hard stop when three sources agree.
- Evidence rules: silence is never evidence; only positive evidence settles a row; two independent sources make a truth (not "cousins" reselling the same record).
- Each row: commit, commit not-found, or hold. Held rows go to a review queue; one decision fixes a category, never one row.
- QA: a blind answer key of 100–200 rows per job (half random, a quarter suspicious, a quarter stratified). A run below 8.0 doesn't ship. Misses are fixed at the cause, never the row.
- Result: 34 of 39 hand-verified rows correct for $0.77 total.

**Blueprint Swarm: parallel extraction with an auditor gate** (nl:bp/i-built-a-swarm-to-read-every-call). Scan → Weigh → Audit → Run → Merge. Sonnet extracts in waves of 6–10 agents; an Opus auditor spot-checks 20 quotes against the source. A fabricated quote scores zero, and below 7/10 nothing proceeds to Merge. A finding is HIGH confidence only when 3+ independent batches confirm it. For overnight runs, a tmux watchdog resumes after usage caps reset; state saves after every wave.

**Dual Brain: Claude Code and Codex review each other** (nl:bp/how-i-got-claude-code-and-codex-to). Roles: blind review (the other agent checks files without seeing the reasoning), second opinion, delegate. A blind audit of a client direct-mail list found only 39 of 150 people safe to mail. When both share a directory, each file gets exactly one writer.

**Slack growth team: a paid-search operator from proposal-only agents** (nl:tge/how-the-growth-team-at-slack-is-automating). Single-job agents never touch the ad account; they only produce proposals, and a decision engine arbitrates ("the engine is what says no"). A simulation harness tests rule changes against 30, 60, 90 and 180 days of past performance. Every change is a PR. Job cadence should match how fast the underlying signal moves.

**Rippling's "Dex"** (nl:tge/the-experiment-pipeline-that-learns). Narrowly scoped Claude skills connected through shared records, not agent-to-agent conversation. Before ranking an idea, Dex checks whether it was already tested, is running, was rejected or conflicts with a past learning. Each result is shipped, killed or watched.

**Sumble account-scoring skill** (nl:sig/sumble, sponsored). It interviews you (ICP, email domain, read from Salesforce/HubSpot or pull from Sumble), then builds a local app with a slider per weight and a deep link from each score to its evidence. Nooks went from ICP to a calibrated, evaluated model written back into HubSpot in a few sessions.

**Small harnesses, built mostly from written decisions:**
- Christina Koch: `icp.md`, `scoring.md` with deterministic tiers, and `copy.md`. The automation took an afternoon; writing down how the business decides took 3 weeks (nl:ges/gtm-engineer-pulse-39).
- Volodymyr Kuiantsev: a read-only HubSpot gap agent where every alert quotes its evidence or says "unsure," and a database dedupes alerts. A weekend to build, a month to design (nl:ges/the-gtm-engineer-pulse-47).
- Uday Singh Kang: 28 skills plus a loop that opens PRs against his playbooks; read-only against the sequencer, and it needs 200 sends and 10 replies before ranking anything (nl:ges/the-gtm-engineer-pulse-48).
- LangChain diffs each rep's edits against the agent's draft and stores style notes per rep; a weekly cron compacts the memories (nl:sig/9-lessons-from-11-growth-stage-companies).

---

## 2. Recurring techniques and tips

### 2.1 Spec first, then plan, then sample, then scale

The most common sequence in the corpus is **brief → plan mode → small sample with expected answers → approval → full run**.

- **Plan mode as the default.** Start in plan mode almost always; without it one agent spun up 54 sub-agents and burned the context window (Josh Fryszer / Zachary King, yt:mVErJ6RAswk).
- **Interview before building.** Make the agent interview you in plan mode, not take a prompt, and answer at length (Kanchan Bhatta, LinkedIn). Tim Yakubson teaches getting Claude to ask clarifying questions first (LinkedIn); Lindahl opens with "interview me for any additional context" (nl:gtme/how-to-break-into-gtm-engineering).
- **Design like a PM.** Desired end state first, edge cases mapped, plan mode before spending tokens, and red-teaming so Claude isn't a yes-man (Maja Voje and Kyle Poyar, 200-operator survey, LinkedIn).
- **Write a PRD.** Spec before activity: the signal, the hypothesis, what success looks like (nl:gtme/what-i-told-16-cros-about-gtm-ai). Gabriella Lubliner opens with a BRD-style talk-through where nobody builds anything (yt:voXQWP2qxlY).
- **Confirm before spending money.** Have the agent confirm its logic, show examples and a small table, and give a plan before it spends (Dan Rosenthal, yt:Q9NIS30T1EM).
- **Sample sizes in use:**
  - 3 accounts with written success criteria (Druelle)
  - 5 accounts with expected grades (O'Rourke)
  - 10 rows (Jain; Yakubson)
  - 20 rows before the full run (Alex Vacca, LinkedIn)
  - 20 → 400 → full run with a hard dollar cap (Shabbir Noor, yt:0KvDqawwGcw)
  - 50 rows, label 20 yourself and compare; nine times out of ten the fix is in the criteria (nl:gtme/jev-engineering-for-gtm-and-why-it)
  - Clay itself: test and preview records in a table view before scaling (Clay, LinkedIn)
- **Count before pulling.** Ask for the count first, confirm, then pull (Revcode demo, yt:nFmwe9uGrfQ). An agent asked for "VP of Sales in New York" has no idea how many leads it will buy, and can pay for 50,000+ (Michel Lieben, LinkedIn).
- **Do it by hand first.** It has to work by hand for 25 people before 5,000 (Alex Vacca, LinkedIn). Once it works, save it as a skill with filters, exclusions, checks and caps (Lieben, LinkedIn). Fryszer builds skills only once a run is proven and will repeat (yt:mVErJ6RAswk).
- **Decompose the objective** (Nowoslawski's "marshmallow test"): the overall goal, the tiny steps, the API docs for each step, and what "done" looks like for each step, not just the end (nl:sig/inside-eric-nowoslawskis-ai-powered-cold-outbound-machine).
- **Choose the sample by difficulty, not just size.** Crawford tested one rich, one metadata-only and one thin account before fanning out to 800; confidence came back 0.92, 0.35 and 0.15, and the thin one returned "Unknown / Insufficient Data." A thin account deserves the best model on whatever scraps exist, not the cheapest (nl:bp/the-analysis-was-done-then-i-noticed).
- **Test on real records, not fixtures.** A fictional profile ran clean; a real one found five bugs, including a Unicode line separator that split records (nl:bp/i-built-a-job-search-agent-live-it).
- **Hold out part of the golden set.** Mintlify tuned on 20 companies and measured on 10 the workflow had never seen (nl:tge/how-to-find-6x-more-of-your-buyers). Crawford holds out 20% of ICP signals; anything that doesn't survive doesn't ship (nl:bp/if-your-icp-is-just-a-filter-you).
- **Work backwards from worked examples.** Claude reasons backwards from examples better than forwards from instructions; record a human doing the task on ~50 sites and narrating why (nl:bp/office-hours-august-21st-send-them).
- **Shadow before you spec.** Profound's Edgar shadowed CSMs for weeks to catch pain they weren't conscious of (nl:tge/how-edgar-from-profound-automated). LangChain clones a top rep's revealed-preference playbook; no winning playbook, no agent project (nl:sig/9-lessons-from-11-growth-stage-companies).
- **One campaign per named condition**, not an all-knowing "outbound brain": narrow campaigns force you to know what to say and when it lands. Let Claude propose conditions, then write ten by hand (nl:bp/work-backwards-from-the-message).
- **Skipping the plan is costly**: building without planning means going in circles, breaking things and backing up (Alex Fine, nl:tge/8-months-of-high-growth-gtm-agency).

### 2.2 Diagrams before the build

- Mapping flows before the final build and presenting them to align the GTM team is a core skill (Fivos Aresti, LinkedIn).
- Frontal uses Miro over MCP for workflow design and visualization (Alex Vacca, LinkedIn).
- Lirim Konushevci mapped all workflows into 6 diagrams showing when each tool runs and what each step costs (LinkedIn).
- Why Workflows exist: tables run in a straight line, GTM branches, and a canvas makes the logic legible to the team (Maja Voje).
- Cargo draws its resource graph as Mermaid (`cargo-ai project graph --plan`) so reviewers see what a deploy changes (`knowledge/web/factory/getcargo-ai-blog-gtm-as-code-complete-guide.md`).

### 2.3 Deterministic gates, agentic judgment

Practitioners strongly agree that fixed rules should route and agents should only judge:

- Fixed rules for routing, agents for judgment calls; decide the split before automating (Maja Voje, LinkedIn). Deterministic logic routes and gates; probabilistic logic enriches and personalizes (nl:gtme/31-insights-from-2-years-in-gtm-engineering-predictions-for-clay-gtm-and-ai).
- Lindahl's cost-ordered chain: a deterministic rule → formula or lookup (don't pay a model for arithmetic); judgment (label/score/yes-no) → Jev; writing → LLM column; web or multi-step research → Claygent. Confidence lanes: ≥0.90 auto, 0.70–0.90 rep review, <0.70 drop (nl:gtme/jev-engineering-for-gtm-and-why-it).
- Score in code, not by the model: Vacca's Python tiering on raw numbers (LinkedIn); O'Rourke's deterministic scoring node; Damian's code step.
- Stacking generative layers produces slop; deterministic layers give structure (Kyle Norton, nl:sig/learn-build-scale).
- **Joe Rhew's spectrum:** deterministic workflow → agentic workflow (an LLM step returning structured JSON) → agents (tools on loops with a goal). Test a function until reliable, then wrap it as a tool for agents (nl:sig/getting-agents-deployed).
- **Many workflows should stay deterministic**; adding an LLM makes them costlier and less accurate (Charlie, CS2, nl:sig/lessons-from-interviewing-20-gtm-operators-at-sculpt).
- **Validate what you can state as a rule; run evals on the rest.** Rules like banned words, starting with a verb, or a 50-character limit are validation; judgment outputs go to evals (Slack, nl:tge/how-the-growth-team-at-slack-is-automating).
- **Compile the finished workflow** into Python so it doesn't spend Claude tokens every run, and have the agent summarize it in markdown (Nick Lafferty, nl:tge/how-profounds-nick-lafferty-10xd).
- **Lint at the output boundary**: deterministic formatting lint on Claude output before it reaches Slack (nl:bp/the-8-ways-slack-eats-your-claude).

### 2.4 Suppression, dedupe and exclusion before credits

- **Suppress before enriching** (Maja Voje's self-updating engine, LinkedIn): check CRM and campaign history before spending any credit; customers, open deals, opt-outs and recent contacts are suppressed with the reason saved; enrich only when the work email is missing or its verification is old; with no clear reason, the lead waits for review; recheck eligibility right before sending. The suppression phase deserves most of the design time.
- **Benjamin Reed's four pre-enrichment checks** (LinkedIn): do we have the data; is it on the Do Not Contact list; did we message them recently; did we enrich recently.
- **Cheapest filter first**: firmographics before any credit, and remove contacts already in another sequence (Alex Vacca, LinkedIn).
- **Hooks as guardrails**: one caps enrichment spend; one refuses a send to a domain already in an open sequence (same post).
- **Cross-channel suppression is an architecture concern**: when a call books a meeting, stop the email sequence, or the booked prospect keeps getting booking requests (Everett Berry, `knowledge/web/factory/ai-engineer-talks-UhCY231d0FQ-*everett-berry-clay.md`).
- **HubSpot write order** (Fivos Aresti, LinkedIn): look up contact by email and company by domain in parallel; update the contact if found, else create it; associate contact and company; only then create the lead.
- **CRM sync gate** (ZoomInfo-replacement playbook, nl:gtme/playbook-how-to-replace-zoominfo): match the account; check for an existing lead or contact; create/update/block; respect DNC; protect fields from overwrite; stamp source, owner and timestamp; write to the CRM first, then the sequencer.
- **Pick the primary keys first**: LinkedIn URL for contacts; company domain plus LinkedIn company page for accounts. Without them, 5–10% duplication is common (Keerthivasan Chaitanya Kumar, Omni, nl:tge/building-gtm-infrastructure-that).
- **Rules first, an agent for the tail**: domain and LinkedIn rules catch ~90% of matches; an agent researches edge cases such as subsidiaries and returns a confidence level and reasoning for quick human verification (Jai Toor, Deepline, nl:tge/putting-agents-to-work-on-your-go).
- **Scope the cleanup**: start with the broken company records, not all 35,000; re-run contact discovery monthly to add new contacts and purge leavers (nl:tge/how-to-rebuild-your-gtm-data-quality, sponsored by Tapistro).
- **A full write-approval gate** has seven parts: identity, before and after state, evidence, approval, a concurrency check right before the write, idempotency, and post-write verification (DailyRevOps, nl:ges/the-gtm-engineer-pulse-44).
- **Decide which system owns each field.** A HubSpot workflow stamped an owner at creation, so Salesforce assignment rules never fired: a race between two systems that looked like automation (Mark Fisher, nl:ges/the-gtm-engineer-pulse-47).
- **List the hidden rules before replacing a system.** Sequencers accumulate back-end rules (block existing customers, remove people who replied) nobody thinks about (Arctic Wolf, nl:tge/how-50-bdrs-at-arctic-wolf-run-all).
- **Audit the CRM before an agent writes to it.** A $4M pipeline was 73% dead. Five checks: last buyer activity, close dates moved more than twice, days in stage, stages with no exit criteria, the agent's write permissions (Feyisayo Daisi, nl:ges/the-gtm-engineer-pulse-47).
- **Keep records the automation must not touch.** Vanta's agent works only accounts not in Salesforce (§1b). On shared audiences, ops approves lists because a missed suppression can reach customers (nl:sig/where-should-agents-work-in-your-gtm-org).

### 2.5 Waterfalls and credit control

- **Order by cost, not by vendor list.** Cheapest source to most expensive (Nowoslawski); cheapest provider first, waterfall only for what it misses (Vacca). The provider set changes with ICP type, not budget: LinkedIn-native, local business and ecom each get a different waterfall (The Kiln, via Maja Voje). Cut the last ~5 diminishing-returns providers and drop guesswork providers (AJ Cassata, yt:12s-u4y1VF0). Provider order is a decision rule set by coverage and accuracy evals (Berry).
- **Run conditions on every expensive column.** Pull mobiles only for ICP rows; gate the tech-stack step (Hamza Saqib, yt:7ccAtqN0L7A). Five credit savers: conditional runs, Jev, per-user budgets, having Codex or Claude analyze a workflow for savings, Claygent auto-mode (nl:gtme/10-metrics-and-grok-bot-content-system).
- **Bring your own keys**, so Clay stops charging for enrichments paid for elsewhere (Yakubson). An enrichment returning no result costs neither credits nor actions (Crustdata, yt:QXZvda0Htd8).
- **Enrich once, reuse forever** through Audience custom fields (yt:RQbJYQq_2xM). Turn on "reuse saved data from audiences" in waterfalls (yt:nRh4F859Xjo).
- **Practitioners estimate credits before building** (Greenware measures them in Verify instead), workflow by workflow, working back from inbound volume and the enrichments wanted (Alex, Clay, yt:FFOZAl7wihE). The AIMS deck build totals 16 credits per account before asking whether it is worth it (yt:KB9o58xbcsg).
- **Fix with a script, not a re-run.** Claude Code found the root cause in Claygent outputs and corrected the data with a script instead of re-running the agent and burning credits (Taimoor Tariq, LinkedIn).
- **Model routing.** Frontier models matter at the orchestration level (10–100× gap between best and average); for qualification steps evals saturated, and a simple lookup works on any model (Jeff Barg, yt:qjPcaZf_plo).
  - LeadHaste tested 9 models on 500 labeled rows: Sonnet cost more than 100× for 11 more correct answers; Llama 3.1 8B via OpenRouter was second on accuracy and cheapest (yt:bQhHWyNJclo).
  - Will Breton's protocol: same prompt, same inputs, a clear accuracy benchmark, a real cost comparison (LinkedIn).
- **Benchmark providers independently before setting waterfall order** (nl:bp/use-clay-to-find-the-best-phone-number). A waterfall stops at the first hit, so later providers only see leftovers. Run each provider on the same buyer list and keep every response, including "no number." A second provider earns its place only by adding useful numbers the first missed at a justifiable cost. Choose the buyers before looking at provider success, to avoid sample bias.
- **Coverage figures.** One provider covers ~42%, four in cascade ~93% (Jan Rasmussen); knowing which provider supplied each field is worth more than 93% coverage (Fenil Parekh, nl:ges/the-gtm-engineer-pulse-44). A generalist provider returns roughly a 30% enrichment rate (Ben Douablin, nl:ges/s2e6-your-list-is-the-strategy-benjamin).
- **Verify independently.** 646 leads through 8 providers: Apollo returned more "valid" emails, but 28 failed independent verification, against 1 from Prospeo (Marina Ghilchik, nl:ges/the-gtm-engineer-pulse-44).
- **Companies before people, and the narrowest list first**, so you pay once (Yash Tekriwal, nl:ges/the-gtm-engineer-pulse-45); keep the account list as short as possible, then check signals against it (Jorge Macías, nl:ges/the-gtm-engineer-pulse-48).
- **Split the work into tranches of difficulty**: free tools take most rows, expensive intelligence only where it earns its place (nl:bp/wave-the-magic-wand-first). Crawford's floor ladder (§1c) is the worked example.
- **Tools that price before spending.** Cognism's MCP has free count and filter-lookup tools so an agent can size an audience first; filters need "United Kingdom," not "UK" (nl:ges/the-gtm-engineer-pulse-48). Snitcher's server quotes the price before spending a credit (nl:ges/the-gtm-engineer-pulse-42).

### 2.6 Functions as DRY units

- **Before and after.** Email → LinkedIn → person enrichment took 3+ templates and 26+ columns; now it is one 2-input Function (select the columns → Save as Function → confirm inputs → reuse) (Tim Yakubson, LinkedIn).
- **Small, single-purpose Functions**, such as a qualification Function and a buying-committee Function, instead of one workflow doing many things (Everett Berry, LinkedIn).
- **Functions as guardrails for reps**: the same Ops-built logic every run, with per-Function admin permissioning (Clay MCP launch, §0).
- **Reuse across clients.** Externalize workflow logic so the same workflows are called back rather than re-prompted (Dan Rosenthal, yt:Q9NIS30T1EM). Keep the logic and move every client value into config (Alex Vacca, `knowledge/web/factory/x-com-itsalexvacca-article-2105304149877563584.md`).

### 2.7 Claygent prompt craft

- **Prabesh Khanal's 10 mistakes** (500+ prompts, LinkedIn): vague ChatGPT-style prompts; trusting the metaprompter to one-shot; never telling Claygent where to look; one model for every task; no output formatting; testing on the full list; no fallback, so Claygent fabricates instead of returning "Not found"; no multi-step validation; never iterating; ignoring cost math.
- **A not-found sentinel.** End every prompt with an instruction to output exactly "not possible" when it cannot answer with confidence (LeadHaste, yt:bQhHWyNJclo). Always include an "unclear" option (Lindahl).
- **Specify source and format.** Say exactly where to find the data and how to format it; output that looks good on samples can still hallucinate heavily at scale without that specification (Patrick Spychalski, LinkedIn).
- **Prompt structure** (Chris Balestras): `#CONTEXT# #OBJECTIVE# #INSTRUCTIONS# #OUTPUT# #EXAMPLES#`, allowlisted titles, strict disqualifying factors, and a ✓-or-blank output that feeds a filter (nl:sig/website-to-outreach-play).
- **Fields output over JSON schema** for editability (Hamza Saqib, yt:nRh4F859Xjo).
- **Write to the CRM picklist** (Ankit Singh, §1a).
- **Structured extraction** (Clay's conversational-data guide, nl:clay/the-clay-guide-to-conversational): enumerated values, edge-case rules (e.g. a missing budget is null, never estimated), 2–3 example outputs. The same failure 5+ times is a prompt problem, not a data problem.
- **Templates over free writing.** Given open latitude the agent does its own thing; a fill-in-the-blanks template is both steadier and easier to check (Fryszer, yt:mVErJ6RAswk).
- **Iterating Claygents: AutoClaygent** (Jordan Crawford; via Josh Fryszer, LinkedIn; nl:bp/what-you-get-at-each-tier-free-50). Go native first and check Clay's 150+ integrations before writing a prompt. Watch for strict non-standard Clay JSON rules that quietly break schemas. Write the prompt once with Opus, run it in Clay on a model ~30× cheaper, and loop rewrites until it scores 8.0+ on a 7-criterion rubric.
- **Give endpoint context, and say what not to do**: example payloads that will come back, plus explicit should and should-not lists (Edgar, nl:tge/how-edgar-from-profound-automated).
- **Score copy in pieces**: each sentence, paragraph, section and the full draft go to Jev separately, looping until all score well. Value test: remove every sentence about the sender; if nothing useful is left, don't send (nl:gs/cold-email-people-want-ai-agents).
- **Generate snippets, not whole emails**: a signal-based hook, persona pain, segment social proof, and a CTA that offers value rather than asking for time (nl:sig/6-ways-to-modernize-your-gtm-motion).
- **What moving off Clay loses**: in Clay you can see the prompt next to every row and fix it (nl:bp/office-hours-august-21st-send-them).

### 2.8 Routing and tiering

- **Tier by fit plus signal, and set effort by tier.** T1 manual or multichannel, T2 semi-automated, T3 email-only (Lieben, yt:_19zKXrqS0Y); T1 gets phone, LinkedIn and email, T3 email only (Lindahl via Voje, LinkedIn). A signal alone only indicates timing; it is Tier 1 when company, user and buyer also match (Lieben).
- **Route on data availability.** LinkedIn URL found → Lemlist; email only → Instantly (Vacca). Fallbacks: no fit, hold the account; wrong persona, try the next role; no email, LinkedIn steps only (Tim Scheuer, LinkedIn).
- **Stack signals.** 3+ stacked signals ≈ 35–40% reply rate; a single signal ≈ 6–8% (Brigitta Ruha). One signal is table stakes (Kareem Amin).
- **Lindahl's first three builds for a new GTME:** speed-to-lead router, signal-based outbound, CRM enrichment (via Voje, LinkedIn).
- **Sumble's account-scoring rules** (40+ companies, nl:sig/sumble, sponsored): show rank, not score; one model, segments applied after; score size by role, not headcount; use concentration, not just absolute counts; keep funding out of the model; calibrate against golden accounts, then trust the eye test; a score carries its own story. Get the scoring layer wrong and everything downstream inherits the error.
- **Add negative factors**: people forget the factors that should lower a score (Sabrina Carver, nl:ges/the-gtm-engineer-pulse-46).
- **Define buyers by job function, not title.** Title search found only 10% of Mintlify's closed-won buying committees; function search found 60%, each person with a reason for inclusion and a confidence score (nl:tge/how-to-find-6x-more-of-your-buyers, sponsored by Sumble).
- **The ICP discriminator is an event, not a firmographic.** Look for the operational event 6–18 months before the win, and reject headcount, industry or revenue as the discriminator. Phase 0 is distrusting your own data: check won and lost labels against reality first (nl:bp/if-your-icp-is-just-a-filter-you).
- **Qualification bar versus quantification axis**: separate the yes/no bar from the "more is better" ranking axis (nl:bp/get-started-here-how-i-run-go-to).
- **Signals that fire on a conjunction**: raised in the last 6 months AND more than 8 employees AND no revenue or growth hire. A signal is valuable for what it predicts, not because it exists (Nakul T Krishnan, nl:ges/the-gtm-engineer-pulse-40).
- **Custom data points per ICP**: 20–30 custom data points per account (YouTube videos in the last 30 days for Descript; engineering share of headcount for Linear); real-time enrichment then decides agent flow versus human play (Druelle, nl:sig/infrastructure-for-agentic-gtm).
- **Three market slices with different refresh rates**: TAM yearly, ICP quarterly, the Signal-Based Market daily or weekly. Micro-campaigns are 50–250 contacts; relevance matters far more than personalization (nl:sig/micro-campaigns-2-0).
- **Signal clusters replace calendar timers** (nl:sig/the-best-ai-native-gtm-plays-youre-not-running). For closed-lost, timing follows signals, not the calendar, and the agent pulls the objection that killed the deal from the transcript. Tier 1 emails route to the rep for review; Tier 2 and below send automatically. Start with one signal source and one ICP segment.
- **Signals decay.** Signal alpha durability is halving (Crawford, nl:bp/people-dont-hate-ai-writing-they). When a signal vendor shut down, recency-based scores restarted from zero: export dated signal history and put a minimum wind-down notice in every signal-vendor contract (nl:ges/the-gtm-engineer-pulse-46).

### 2.9 Context files are the moat

- Skills are useless without context: the skills aren't the moat, your context is (Maja Voje, LinkedIn).
- **What to put in CLAUDE.md** (Benjamin Reed, LinkedIn): the ICP as filterable logic, not a persona; the CRM schema exported and pasted in; the GTM sequence as a numbered order of operations. Without the field names, the agent invents them.
- **Cargo's context rules** (`knowledge/web/factory/getcargo-ai-blog-software-factory-for-go-to-market.md`): one claim per file, with a confidence level; write the boundaries, not just the pitch; keep it beside the code that uses it.
- **Foundational versus runtime context**: what the agent always knows versus what it is given when running a campaign (nl:tge/how-airbyte-doubled-sdr-booking-rates, sponsored by Octave).
- **Fetch context; don't front-load it.** Pull context in real time, compartmentalized by use case; a static context layer goes stale and poisons outputs (Jai Toor, Deepline, nl:tge/putting-agents-to-work-on-your-go). Vercel put Gong, Slack and Salesforce data into the prompt, overflowed context windows almost immediately, and moved to per-account retrieval (nl:sig/9-lessons-from-11-growth-stage-companies).
- **Context is most of the work**: roughly 70% of an AI workflow is in the inputs (Jared Waxman, nl:ges/can-you-get-to-100m-with-five-people).
- **Version context like code**: context updates are proposed, reviewed and merged (nl:tge/a-context-engineering-deep-dive-for).
  - David Turewicz: one repo per client with an identical folder layout; every decision is its own dated file, never edited after the fact (nl:ges/the-gtm-engineer-pulse-40).
  - Crawford's context packages carry an owner, a release version and `DEPENDS_ON: pkg@vN`, so an upstream change flags stale downstream work; owners review versions to cut releases (nl:bp/your-context-is-the-bottleneck-not).
- **Skills that keep themselves current**: if a skill's "Last updated" header is more than 30 days old, it fetches current docs before answering (nl:bp/i-ab-tested-exa-against-itself-the). This matters for a beta CLI.
- **Four context layers** (Clearskies, nl:sig/clearskies, sponsored): customer, team, process and business. Process context is how you sell: stages, methodology, definitions, approval paths, exceptions, what good looks like.
- **Let the system draft its own knowledge base.** Joe Rhew's context files are markdown in GitHub, LLM-generated from emails, Slack, site copy and LinkedIn posts; his agent proposed a context edit (a new persona) mid-task (nl:sig/getting-agents-deployed).
- **MCP servers have a context cost.** Amplitude's 96-tool server used 57% of a 200K context window before any call; the rebuild merged tools by object and moved long instructions into skills (nl:ges/the-gtm-engineer-pulse-46).
- **Share one context across reps.** At Fable a workspace rule makes every Claude session pull shared context for any GTM prompt (nl:tge/how-fable-security-ramped-12-reps, sponsored by Octave). Scan Linear, Notion, Slack, Gmail and Cowork sessions for repeatable processes that should become skills (nl:tge/the-46-gtm-engineering-roundup-context).

---

## 3. Failure modes, complaints and gotchas

**Agents misread the goal.**
- In Clay's live demo, a prompt to build a workflow that finds open GTM-engineer postings and posts a Slack digest failed twice: the agent first tried to log in to the Clay UI in a browser, then ran a one-off MCP search instead of building a workflow. The fix: first create the company list, then monitor it; the request had been underspecified (yt:FFOZAl7wihE).
- "Multi-family" was read with its US real-estate meaning, caught only on the 25-lead sample (yt:i92U_eAh6DE).
- An agent took "test" literally and tried to send, and enriched 1,000 random rows before filtering (yt:Q9NIS30T1EM).

**Agents wire nodes wrong or add steps.**
- Segment wired straight to Salesforce, plus a stray node (yt:_KtVnRf8XEI).
- Agent-added qualification steps that cost credits (yt:RQbJYQq_2xM).
- Agents loop on CLI errors, retrying the same inputs without correcting them (Jeff Barg, yt:qjPcaZf_plo).

**Hallucination at scale.**
- Sample output can look good and still hallucinate heavily at scale (Spychalski, §2.7). An agent on a messy CRM hallucinates (Voje / Attio).
- "Looks right, but it's wrong": Claude read 5 of 30+ calls and didn't say so (Clearskies, nl:sig/operationalizing-ai-for-revenue-teams).
- A provider mapped a short-link domain to the wrong company (yt:O1ygUByjr54). An agent's dedupe treated every Gmail address as one company (yt:Ih8nPlcDLbk).

**Credit and token burns.**
- An agent plugged into Clay built hundreds of 1,000-row tables and spent $4,200 in API credits with nothing telling it to stop (Lieben, LinkedIn).
- Marty Kausas unknowingly spent $4,000 in a few days on a Claude Code closed-lost analysis (Kyle Poyar, LinkedIn).
- Half of 200 surveyed operators complained about Claude plan limits unprompted (Kyle Poyar, LinkedIn).
- The agent has no incentive to be efficient; token usage is the vendor's business model (Fryszer).
- The cost gap between good and bad fan-out orchestration can be orders of magnitude (Barg, yt:efBlbQahwng).

**Pricing makes builders hesitate.** With Actions, builders second-guess every safety check or extra column; customers can absorb higher prices but not uncertainty (Siddhant Bhansali, LinkedIn). Agencies running everything on a $350/mo plan with their own keys drove the change (Vacca).

**Drift and context rot.**
- Without structure, Claude drifts after a couple of sessions (Vacca / Ivan Falco, LinkedIn).
- Ask for the same list 5 times and get 5 different methods; the fix is skill files (Lieben, LinkedIn).
- If the agent improvises the work every run, you get a slightly different pipeline every week (runtm, `knowledge/web/factory/runtm-com-guides-gtm-agent-factory.md`).

**Self-improvement claims don't hold up.**
- Asking the agent to fix its own performance doesn't really work; skills are still largely handwritten (Barg, yt:qjPcaZf_plo).
- 54 "self-improving" cycles each reported improvement; 56% were flat or worse (yt:UUg5oij7ptw).

**Missing secrets stall unattended runs.** Codex stalled only on the Supabase key (Nowoslawski). A wrong key fails in ways that look like a broken tool, so confirm each key (runtm).

**The CLI has no built-in safety.** Clay's own agent uses an approval-object flow:
1. The bash command calls the CLI in an "intent" mode.
2. The CLI returns an approval object.
3. The agent calls a "present approval" tool.
4. The approval tool executes the command itself.

These protections are absent when you drive the CLI from Claude Code: before a bash command runs, it is very hard to know which CLI command and parameters it will call (Barg, yt:efBlbQahwng).

**CLI ergonomics and beta limits.**
- Not intuitive out of the box (Fine). Works well but slowly; skill files can be very token-inefficient (Barg).
- No Windows support for a while; tables are read-only; table querying is enterprise-gated; Workflows still lacked search-based sourcing and some waterfall steps (Rananjay Raj).
- A long-running MCP call hits a 60-second tool-call cap, so poll instead (Seth London, LinkedIn).
- Workflows confused users at launch, who asked for the spreadsheet back (Barg).

**Visibility is the reason to keep Clay.** Clay lets you trace one record's path for QA and spot errors (Varun Anand; Julien Lieben); complex orchestration in Claude Code gets messy and breaks data (Lohit Boruah). 0 to 1 in Claude Code, 1 to 100 in Clay, because silent production failures are costly (Jérémy Grandillon, LinkedIn).

**Handoff pain.**
- Clients did not take over the Clay workflows built for them (Vacca, LinkedIn).
- An SVP had nobody to manage the system after the agency left; a lead router degraded after its builder left (Kyle Norton) (nl:sig/build-vs-buy-in-the-ai-era).
- Single-player setups live in one person's workspace and run only when that person remembers (Henry Schuck, LinkedIn).

**Skill-repo slop.** Most public GTM skill repos are hallucinated content by people who never ran the play (Maja Voje, LinkedIn). Skills tend to be markdown files living in someone's Slack DMs (nl:gtme/why-every-gtm-org-will-need-ai-skill).

**Destructive actions.** Jordan Crawford deleted his entire home folder and now runs guardrails (Tim Yakubson, LinkedIn).

**Prompt injection through inbound email** is a demonstrated attack vector; treat every reply as untrusted (nl:gtme/agents-now-have-an-email-address).

**Client communication.** Almost every major client problem stemmed from not telling the client early (Spychalski, yt:pw8z2ukrYeU).

**"Looks done."**
- Crawford ran a 2,400-account churn analysis on CRM metadata and missed 72k call transcripts: valid files and a rendering dashboard prove nothing; read what went in (nl:bp/the-analysis-was-done-then-i-noticed).
- A plausible total over wrong splits is the failure nobody catches; the better model stopped when the rules doc was missing rather than improvising (nl:ges/the-gtm-engineer-pulse-42).

**Compound error.** 60 decisions at 99% each finish clean about 55% of the time (Kevin Payne, nl:ges/pulse-50-is-gtm-engineering-the-new).

**False positives that look like data.**
- Parked domains return HTTP 200, and OpenAI, Claude and Exa all accepted the parking page. A same-name organization in another state matched wrongly.
- An expensive agent re-derived a verdict a cheap step had already proven; rule: verdicts travel with the row (nl:bp/introducing-crawford-a-claude-code).
- In people search at scale, 39% of matches were the wrong person; Haiku validation at ~$0.0005 a row caught them (nl:bp/i-ab-tested-exa-against-itself-the).
- Clay's Reverse Contact behaved like a stored copy rather than live data, showing the new job for only 65% of recent hires (nl:bp/the-best-live-linkedin-profile-api).
- 250 hand-checked enriched contacts were ~60% right, with guesses shown at the same confidence as real records (Jay Mount, nl:ges/the-gtm-engineer-pulse-46).

**Silent successes and silent failures** (nl:tge/how-the-growth-team-at-slack-is-automating unless noted).
- A task that succeeds with no output looks like one that succeeded with output: alert on the absence of expected output, not just on errors.
- A tool that silently picks the "sensible" option is only safe in its author's hands.
- A Stripe webhook logged 22 deliveries and 22 failures over 3 weeks; the fix was a cron health check every 6 hours alerting Slack (nl:bp/six-research-agents-before-one-line).
- Undocumented API behavior: an Exa `includeText` must be a single-item array, because multi-item arrays fail silently (nl:bp/i-ab-tested-exa-against-itself-the); a documented remote filter was silently ignored (nl:bp/i-built-a-job-search-agent-live-it).
- A cost-report field read as USD was in cents, nearly shipping a deck off by 100× (nl:bp/a-claude-code-skill-for-ai-audits).

**Labels and records that mislead.**
- CRM churn labels were symptoms, not root causes: "Charges and Fees" was actually a bankruptcy (nl:bp/i-went-to-the-pool-the-swarm-did).
- Codex, connected to Slack, Notion and the CRM, traced CRM duplicates to a Slack thread describing someone's hacky workflow (nl:tge/the-modern-revops-gtme-skillset-with-6dd).

**Unapproved commitments.** An agent offered a customer a discount nobody had approved (Amos Bar-Joseph, nl:ges/can-you-get-to-100m-with-five-people).

**Secrets in source.** Fallback values in source code are hardcoded secrets (nl:bp/the-supabase-key-was-in-the-source).

**System drift and governance debt.**
- An agency ends up maintaining many copies of a system that quietly drift apart (nl:tge/how-revenue-architects-scaled-the).
- In Rippling's Dex, old failures came back as new ideas; the approval gate needs a clear owner and review cadence or it becomes one large bottleneck (nl:tge/the-experiment-pipeline-that-learns).
- Claude Skills are single-player and local to each machine, with no visibility into bugs (nl:tge/how-edgar-from-profound-automated).
- A rule can read as obviously sensible in a doc yet hide edge cases (Slack).
- Nearly every build-vs-buy answer came back to the hidden cost of maintenance (nl:sig/lessons-from-interviewing-20-gtm-operators-at-sculpt).

**Pilot traps.** Several vendor bake-offs at once with no owner almost always fail; assign one internal owner with real time (nl:sig/11x, sponsored).

**Platform metering.** Salesforce will meter registered agent calls, but sandboxes aren't metered (nl:ges/the-gtm-engineer-pulse-48): another reason to build sandbox-first.

**Adoption.** Adoption is the only metric; the build is about 30% of the job (Anis Nanai, nl:ges/gtm-engineer-pulse-39). When sales waits days or weeks for requests, they stop asking (nl:tge/how-revenue-architects-scaled-the).

**Counterpoint on hard caps.** Ramp tops up SDRs who hit their Clay credit limit mid-month (nl:sig/how-to-get-your-gtm-team-ai-pilled): caps should stop the run and ask for approval, not stall a working play silently.

---

## 4. How agencies and operators structure agent harnesses

### 4.1 Reference architectures

**ColdIQ / Frontal five layers** (Ivan Falco via Alex Vacca, LinkedIn):
- Identity: one CLAUDE.md with who the agent is, its rules, and how it routes each task.
- Rules: a folder that loads based on where you're working.
- Skills: activate only when a task matches.
- Agents: one job each (research, QA, code review), each in its own context.
- Memory: MEMORY.md.
- Governance: an execution agent never rewrites its own rules; it files a proposal, a human confirms it, and only then does the change go live and get logged.
- Scale: 32 skills, 12 agents and 2,108 files across 70+ clients (Michel Lieben, LinkedIn).

**Vacca's folder layout** (LinkedIn): `CLAUDE.md` (ICP, tone, order of actions), `skills/` (plays already run), `hooks/` (guardrails), `frameworks/` (copy that converted). Skill files checkpoint every successful API call so scripts are reused, not rebuilt.

**Kenny Damian's CLAUDE.md rules:** under 200 lines, clear and specific. Skills hold knowledge, MCP handles actions, hooks trigger on events, not prompts (via Alex Vacca, LinkedIn).

**Clay's own agent** (Barg, yt:efBlbQahwng):
- Built on off-the-shelf Pi in a Daytona sandbox, with about 20 skills and 8–10 tools; about 85% of calls are bash.
- Preloads core skills into the system prompt rather than reading files on demand.
- Two memory layers: a company Knowledge Hub (read-only to the agent, admin-approved suggestions) and a user-scoped agent memory (two folders).
- Schedules follow-ups against the artifacts it builds.
- Evals by user-journey bucket (e.g. inbound lead routing with 5–6 subtasks), scoring both trajectory and result: did it build the workflow, and does the workflow have the required properties.
- Before fixing anything, cluster and quantify failures rather than chasing 2% of traces. Debug traces by first summarizing each bash command.

**Hightouch repo** (nl:sig/how-a-100m-arr-company-runs-revops): four layers (Context; Coordination via a router agent; Memory, where an agent reads its last recommendation before running again; Prompts). n8n is a skeleton calling the repo's prompt files. Skill formula: where to look, what to do, what good looks like, what not to do. Rollback lesson: agents may diagnose metrics the team already trusts, never invent new ones.

**runtm GTM factory** (`knowledge/web/factory/runtm-com-guides-gtm-agent-factory.md`):
- One scheduled agent; a human brief (Who / What / How) is the input. To change direction, change the brief, not the machine.
- A repo of single-purpose scripts: the agent decides what and in what order; scripts do the work the same way every time.
- Scripts fail loudly when results are suspiciously low, which usually means a misconfigured filter.
- Skills record vendor API quirks, voice, and segments that already failed and why.
- New segments stop before spending money and open a conversation.
- Double-check before irreversible steps; some sender platforms report success for a request that silently did nothing.

**Cargo GTM-as-code** (`knowledge/web/factory/getcargo-ai-blog-gtm-as-code-complete-guide.md`):
- Per process, record inputs, context, decision and checkpoints.
- `plan` → PR comment showing what the merge can send and spend → evals in CI → `deploy` → `git revert` to roll back.
- An impact-approval label is required above 100 emails, 100 LinkedIn actions, 5,000 audience adds or 2,500 credits.
- One owner per resource.

**Alex Vacca's FDE packaging** (`knowledge/web/factory/x-com-itsalexvacca-article-2105304149877563584.md`):
- Each fix is `fixes/<name>/`: README (the problem in the client's words), `config.example.yaml` with client values removed, `build.md` (columns, providers and formulas in build order), `runbook.md`, `routine-test.md`, `changelog.md`. A `run_log.csv` records every run.
- Three-pass handover: you run it while they watch; they run it while you review; they run it and you read the log.

**Tiered spend confirmation** (Crawford's AI-audit skill, nl:bp/a-claude-code-skill-for-ai-audits): under $100 estimated, print and proceed; $100–1,000 needs a y/n; above $1,000 the operator types the amount as `--confirm-spend`; above $10k a second `--i-mean-it` flag is also required. The tiers are hardcoded so a runaway can't slip through.

**Session hygiene for long builds** (nl:bp/810-prompts-in-17-days-how-a-non): before killing a rotted session, have Claude write its own next prompt. A tilde before a dollar figure marks an estimate; keep estimated and measured costs visibly different. The agent that wrote something never grades it.

Also see §1c: proposal-only agents with a deterministic arbiter (Slack) and skills linked through shared records (Rippling Dex).

### 4.2 Multi-client patterns

- **Per-client folders and agents.** Kenny Damian runs 15 folders for 15 clients with 15 agents at once; Vacca notes this works only because he alone is on those accounts (Alex Vacca, LinkedIn).
- **Per-client bots, one shared brain.** ColdIQ runs one reply bot and one Client Ops bot per client; the brain is a GitHub repo with every skill, scraper and client context. Guardrails: human approval before anything goes out, credit limits, caps on lead magnets (Michel Lieben, LinkedIn).
- **The repo as the team brain**: every client's context lives in a repo Claude reads before touching anything; Supabase holds suppressions (Emil Jørgensen, LinkedIn).
- **Rerun the context chain.** Genesys keeps a client folder with `docs/` for raw inputs and dated output folders, and reruns the context-skill chain quarterly (yt:PlwnJWWmEd0).
- **Context at onboarding.** Taimoor Tariq had Claude audit a new client's Clay flow from Sculptor-generated table summaries plus past-client lessons before the onboarding call.
- **Client-owned Clay accounts** via affiliate link (yt:rlPCyWtjiFE). Frontal builds inside the client's own tools (Vacca FDE article).
- **Identical folder layout per client, with dated decision files** (Turewicz, §2.9). Claude branches and opens PRs the same way the team does.

### 4.3 Approval gates seen in the wild

Everyone puts a human gate before anything external happens:
- Slack approve/edit/kill for replies (ColdIQ). Nothing sends without your OK (Thomas Read).
- Rubric v1 approval and CRM-write approval with an owner snapshot (O'Rourke).
- Account owners confirm 80–90%-right drafts in Slack (Varun Anand). The Clay bug bot applies fixes only after human approval.
- Workflow publish gate: nothing runs until you publish (Voje, Sculptor plays).
- Read-only CRM MCP, writes require approval (MintMCP, nl:sig/6-ways-gtm-teams-are-using-claude). The Kiln keeps CRM writes in Clay (via Voje, §1b).
- Quality gate: evidence complete, fit and ownership checked before release, else back to review (Jan Rasmussen, LinkedIn).
- The agent may be wrong; it may not send (Mani Iyer, nl:ges/gtm-engineer-pulse-39).
- A Write Boundary Map sets every system to read-only, draft-only or write-approved, tracked with a reversal-rate metric (Kevin Payne); no agent grades itself (Ricardo Oliveira) (nl:ges/the-gtm-engineer-pulse-46).
- **Autonomy is earned, per play.** Genspark agents earn autonomy through acceptance rate; a human on every send is a gate that gets worse as the system improves (Joe Rhew) (nl:ges/the-gtm-engineer-pulse-44).
- **The GTM Agent Jobs Matrix** (Short and Schoenfeld, nl:sig/where-should-agents-work-in-your-gtm-org): three axes (single-player vs multiplayer; low vs high stakes; read vs write). Climb one rung at a time, except jump straight to high autonomy when errors are cheap and no human does the work today. Every deployment re-earns trust before scaling.
- The RB2B flow identifies the visitor, then stops and waits for a human: approvals are cheap, mistakes expensive (Rhew, nl:sig/getting-agents-deployed).
- The first 1,000 outputs need manual review (Kyle Norton, nl:sig/9-lessons-from-11-growth-stage-companies).
- Benyamin runs a rollback script saving the state of every enriched contact; write keys and read-only keys live in separate env files, and Claude must ask twice before using the write key (nl:tge/full-stack-gtm-engineering-with-benyamin).
- Confidence-based send: stage the campaign for review or auto-send based on a confidence threshold (nl:sig/the-best-ai-native-gtm-plays-youre-not-running).

### 4.4 Question bank (paraphrased, grouped by intake stage)

**A. Problem and outcome discovery**
1. Show me how you do X today. Who owns the process, which providers are used, where are the handoffs, and what do you think the bottleneck is? (Lindahl, nl:gtme/how-to-break-into-gtm-engineering)
2. What stops you moving faster on X, and where does your time go? (same source)
3. Pick a metric leadership already cares about: speed to lead, outbound capacity per rep, meetings per week, ad match rate, CRM data quality (same source)
4. Is this an efficiency (co-pilot), data-quality (CRM) or pure-pipeline (outbound) engagement? Each has its own success metric (Spychalski, yt:pw8z2ukrYeU)
5. How many sales team members spend how many hours a day on research, and what is the target (e.g. 2h → 15 min)? (Spychalski)
6. What is the overall goal, what are the tiny steps, which API docs belong to each step, and what does "done" look like for each step? (Nowoslawski)
7. Where does the data come from, when does it run, what does it throw out, what does good look like (with a real example), what does a human sign off before it goes, and what one number is it judged on? (Shad, yt:y6D700YdUAg)
8. How will we track this thing's value (volume, usage, quality as edit or cancel rate, time, outcomes)? If we can't, we're not ready to deploy (LangChain, yt:ID6SE3eY3PY)
9. How many meetings a month do you want, and so how many replies, sends and leads? Design right to left (Walker-Dobson, yt:LmH7zsIj0TI)
10. Which CRM? Is there an inbound enrichment system routing leads into it? When a hot signal comes in, does it go to a caller or SDR, or sit in a sequence? (Walker-Dobson)
43. What is the specific pipeline bottleneck whose removal produces more revenue? If it can't be said in one sentence, don't buy yet (nl:sig/11x, sponsored)
44. Hours per week × people × 48 weeks for each candidate workflow. Start with the biggest, but hours never override the authority line: what AI should not decide stays with a person (Shaun Devan, nl:ges/pulse-50-is-gtm-engineering-the-new)
45. The Monday test: would a revenue team run this next Monday? (Bogdan Liutic, nl:ges/the-gtm-engineer-pulse-49)
46. What was tried before, and what was rejected or failed, and why? Check the history before proposing (Rippling Dex, nl:tge/the-experiment-pipeline-that-learns)

**B. ICP and buyer**
11. Company fit: what they sell and to whom; headcount and funding stage; tools they already pay for; what churned accounts have in common (Lieben, LinkedIn)
12. User persona: title and team size, the number they're judged on, the words they complain with. Buyer: who brings you in, who signs, who can kill the deal (same source)
13. Who is the champion, who decides, and who gets blamed if it fails? (Vacca)
14. When these buyers buy, what situation are they coming from, and what language do they use? (Lieben, yt:i92U_eAh6DE)
15. What could we check (on their LinkedIn, site) that would indicate interest or need? (same source)
16. Why did this specific deal close, what happened the week before that made the timing right, and how would you recognize a perfect-fit account in the wild? (Matthew Silberman, nl:sig/sorting-the-world-into-your-crm)
17. Which 100 customers would you be proudest to have won by year end? (Soham Maniar, nl:sig/automating-signals-in-your-market)
18. Pull closed-won vs closed-lost and compare industry, headcount, country and who signed, then translate into filters: company, timing, how they sell, person (Lieben)
19. Which ICP type is this: LinkedIn-native, local business or ecom? It decides the waterfall (The Kiln via Voje)
20. The ICP as filterable logic, not a persona, plus an anti-ICP and hard-vs-soft filters (Benjamin Reed; Nishil Prasad, yt:sm23ZVpJG5s)
47. Have the won and lost labels been checked against reality? Distrust your own data first: quarantine failing records and get `data_confidence.md` approved (nl:bp/if-your-icp-is-just-a-filter-you)
48. What operational event came 6–18 months before the wins? Reject headcount, industry or revenue as the discriminator (same source)
49. What is the yes/no qualification bar, and what is the "more is better" quantification axis? (nl:bp/get-started-here-how-i-run-go-to)
50. Is the buyer defined by title, or by job function and ownership? What is the title-search hit rate against past closed-won buying committees? (nl:tge/how-to-find-6x-more-of-your-buyers)
51. Which golden accounts must rank at the top, and which records are held out from tuning? (nl:sig/sumble; nl:tge/how-to-find-6x-more-of-your-buyers)
52. What should lower a score? (Sabrina Carver, nl:ges/the-gtm-engineer-pulse-46)
53. Ask the best reps how they know an account is ready to buy, and which signals they already check by hand (nl:sig/micro-campaigns-2-0; nl:tge/how-unique-data-and-the-right-prioritization)
54. How many companies are in the market? Use the estimate as the target count to source toward (Grundwerk, nl:tge/gaining-data-edges-over-your-competitors)

**C. Signals and timing**
21. What is the specific reason to reach out to this company or person today? (nl:sig/how-to-automate-signal-based-selling)
22. What actually changed at the account? (Vacca) What changes in a business the week before they need you? That's the first signal (Shad)
23. Which signal came before your last wins? (Lieben)
24. Signal weights, e.g. fundraising 25, leadership hire 30, GTM job post 15 (O'Rourke)

**D. Data, suppression and CRM**
25. Exclusions: customers, open deals, competitors, churned accounts, partners, blocklist, DNC, recently contacted, already in another sequence (Kenny Damian; Maja Voje; Lieben; Vacca)
26. Do we have the data? Is it on the Do Not Contact list? Did we send recently? Did we enrich recently? (Benjamin Reed)
27. If an account exists in Snowflake, Salesforce and Clay, which is the source of truth? (Clay hiring guide, nl:clay/how-to-hire-a-go-to-market-engineer)
28. Which fields can we write, which are protected from overwrite, and which picklist values apply? (ZoomInfo playbook; Ankit Singh)
29. Clay-managed vs own API keys? Which provider plans do we hold (e.g. an unlimited plan with one provider)? (Marios Charalampous, LinkedIn; yt:nFmwe9uGrfQ)
30. Which org or workspace: sandbox or production? (O'Rourke; Yakubson on Sandbox mode, yt:2rFrV0eBvZY)
55. What is the unique key for contacts and for accounts, and what is today's duplicate rate? (nl:tge/building-gtm-infrastructure-that)
56. Which system owns each field we touch, and what else writes to it? (Mark Fisher, nl:ges/the-gtm-engineer-pulse-47)
57. What hidden rules does the current tool or sequencer enforce (customer blocks, removing people who reply)? List them before replacing it (nl:tge/how-50-bdrs-at-arctic-wolf-run-all)
58. Which records are off-limits to the automation, such as owned accounts or open opportunities? (Vanta, nl:sig/inside-vantas-ai-in-residence-program)
59. Before any CRM write: last buyer activity, close dates moved more than twice, days in stage, stages with no exit criteria, and the agent's write permissions (Feyisayo Daisi, nl:ges/the-gtm-engineer-pulse-47)

**E. Volume and budget** (Greenware never asks 32, and measures cost instead of estimating it)
31. How many inbound leads, which enrichments, and what should happen after they run? The volume and the paid steps drive the cost (Alex, Clay, yt:FFOZAl7wihE)
32. Hard spend cap per run? (Walker-Dobson capped a run at $10, yt:rAI-grm4ozI; Noor's $16.50 cap)
33. Sample size, and the stop rule if the sample fails (Kellen Casebeer: zero positives on 3% of the market means stop, yt:dPrI6L0dj4I)
60. Which credits and provider plans are already paid for and unused? Owned credits come first (nl:bp/introducing-crawford-a-claude-code)
61. For each step, the exact data source and the exact stop condition (David Small, nl:ges/the-gtm-engineer-pulse-42)

**F. Offer, copy and channel**
34. What is the best offer, one that makes it unreasonable not to entertain the idea, and what is the risk reversal? (Lieben)
35. Which well-known customers, proof points and case studies can we use? (Lieben)
36. Copy framework inputs: word count, subject-line rules, CTA format, what to cut (Vacca). Rules on what the CTA may offer, so it doesn't give the product away (Nowoslawski)
37. Language rule, with a fallback (Lieben)
62. Shown the message, would a prospect or customer call it really valuable? (nl:bp/get-started-here-how-i-run-go-to)

**G. Approval and operations**
38. Who is the named client-side owner of this play? A fix can only be handed to a named person (Vacca FDE)
39. What does a human sign off before it goes? (Shad) Which steps stay with the agent, become deterministic, or need human review? (Clay take-home, nl:clay/how-to-hire-a-go-to-market-engineer)
40. If an agent writes to Salesforce, what guardrails and monitoring apply? (same source)
41. Security and data rules collected on day 1 (Vacca FDE checklist)
63. Is the job single-player or multiplayer, low or high stakes, read or write, and is a human doing it today? (nl:sig/where-should-agents-work-in-your-gtm-org) For each system: read-only, draft-only or write-approved? (Kevin Payne, nl:ges/the-gtm-engineer-pulse-46)
64. Who owns the approval queue, and how often is it reviewed? (nl:tge/the-experiment-pipeline-that-learns)
65. Who can edit the shared context, and how are updates proposed and merged? (nl:tge/how-fable-security-ramped-12-reps; nl:tge/a-context-engineering-deep-dive-for)

**H. Agent-run checklist** (`/goal`-style unattended runs; Benjamin Lyons, LinkedIn)
42. What is the verifiable finish line? What is the safety clause? Was usage checked before walking away? Was it tested on a small batch first?

### 4.5 Reusable step sequences

- **Kenny Damian's 7 steps:** detect signals → score vs ICP → find 1–3 buyers → enrich across 3 providers → copy → push to campaign + CRM → update rules and templates from real results (LinkedIn).
- **Fivos Aresti's CRM enrichment:** Import → Validate → Normalize → Enrich → Score → Segment → Update CRM, with create/update rules set once (LinkedIn).
- **Rananjay Raj's starter blueprints**, each with human approval points and credit, permission and CRM checks (LinkedIn):
  - hiring signal → research → ICP score → owner review
  - inbound form → enrich → qualify → CRM routing
  - closed-lost → new signal → current contacts → reactivation review
- **Barg's account-scoring job:** closed-won and closed-lost → propose an algorithm → backtest → add signals → backtest again (yt:efBlbQahwng).
- **Seven Sculptor Workflow plays:** inbound routing, signal outbound, post-call deal update, monthly account scoring, weekly ABM re-stage, champion tracking, closed-lost reactivation; nothing runs until you publish (Maja Voje, LinkedIn).
- **Vacca's FDE build order:** take the seat → map one workflow handoff by handoff and time each step → pick the fix by minutes × runs → ship in the client's tools → three passes → hand over at day 90 → package for the next client (Vacca FDE article).

---

## 5. Notable quotes and positions

Positions not already covered above, one line each, paraphrased.

**Clay**
- Tables are for getting data, Audiences for storing it, Workflows for orchestrating; Clay screens GTME hires for agent guardrails and cost-consciousness (Varun Anand, LinkedIn).
- Clay's agent deliberately uses the same public CLI as external agents and isn't meant to beat Clay plus Claude Code; usage between Clay's harness and external ones is near 50/50, and most workflows are built via the CLI or agent (Jeff Barg, yt:qjPcaZf_plo, yt:efBlbQahwng).
- Memory came before the agent because GTM work is context-heavy. Any first agent pricing will be wrong; budget-scoped delegation ("spend up to N credits") is the direction, not yet live. Sculptor rated 3/10 and the new agent 7/10 on outcome orientation (Barg).
- Build in-house only where internal context beats a vendor. A successful write in one tool doesn't mean the next is ready, so waits, checks, retries, fan-out and joins belong in the control flow. Keep agent-written CRM fields separate from human and deterministic ones (Everett Berry, LinkedIn; `knowledge/web/factory/ai-engineer-talks-UhCY231d0FQ-*`).
- Yash Tekriwal, the first GTME, uses Claude Code for AppScripts and debugging Clay integrations (yt:xJBMTwArrWg).

**Practitioners**
- Do it manually first and earn the right to automate (Lindahl via Maja Voje, LinkedIn). Agent = AI + harness; the harness is tools, memory, workspace and guardrails (permissions, policies, approvals, monitoring). Skills are a unit of software needing a registry: one source of truth, a named owner, a model recommendation, a 10-input rubric eval, versioning (Alex Lindahl, LinkedIn; nl:gtme/why-every-gtm-org-will-need-ai-skill).
- The CLI democratizes Clay, and Workflows are the better substrate for CLI builds; Claude Code replaces Clay only "3" out of 10 (Patrick Spychalski, LinkedIn).
- Clay is still for Claygent, hiring signals, counting roles in a department, orchestration and AI on cached inputs, and beats raw Claude Code on maintenance and on queuing and rate limits across many tables. Narrate a manual task on video and use the transcript as the prompt (Eric Nowoslawski, LinkedIn; nl:sig/inside-eric-nowoslawskis-ai-powered-cold-outbound-machine).
- Clay is the team system and Claude the individual multiplier; once 5 people share a workflow, you need Clay's interface. A fix that works at one client only is consulting (Alex Vacca, LinkedIn; FDE article).
- Crawford: a hop counts only if the buyer would pay for what it adds (nl:bp/hops-make-ai-take-more-steps); a bad join between systems quietly ruins everything after it (nl:bp/get-started-here-how-i-run-go-to); fact-check passes only delete or hedge, never add, and in one run 33 of 37 docs needed a fix (nl:bp/live-pvp-build-for-my-chicago-talk); every quote is checked in code, a failing quote ships blank, and cost is stated before the spend and read from the ledger after (nl:bp/i-built-a-job-search-agent-live-it).
- Agents should use your software rather than live inside it (Brendan Short, nl:sig/i-dont-want-to-use-your-agent-i-want); GTM engineering builds freely outside the RevOps system as long as it respects the rules for what comes back in (nl:sig/the-swim-lanes-between-revops-and-gtm-engineering). Getting good at Clay takes 50–100 hours minimum (nl:sig/26-faqs-about-gtm-engineering-in).
- A solo GTME takes ~6 months to ramp, and SDRs ignore what is built at them rather than with them (Josh Whitfield, LinkedIn). Learning Clay cost one practitioner $11,000+ in credits (Tim Yakubson, LinkedIn).

**On harness governance**
- "Every correction becomes a rule" is how harnesses rot; a correction should become a proposal a human approves, with evals confirming nothing broke (Jonathan Kvarfordt, nl:ges/the-gtm-engineer-pulse-43).
- When someone corrects an agent, that case becomes a test the next change must pass (Laurens Nys, nl:ges/the-gtm-engineer-pulse-46).
- The controls are part of the product (Andrew McGuire, nl:ges/the-gtm-engineer-pulse-44); a system nobody can test, version or reason about is not engineering (Josh Marcus, nl:ges/the-gtm-engineer-pulse-40); a GTM engineer must be able to judge whether an agent's proposed build is right (Petra Hajal, nl:tge/the-modern-revops-gtme-skillset-with-6dd).
- Human-plus-agent beat full automation (Guillaume Cabane, nl:ges/s2e7-be-the-olympist-of-your-field-788); AI activation without an infrastructure layer is useless (Bruno, Clay, nl:sig/lessons-from-interviewing-20-gtm-operators-at-sculpt).

---

## 6. Implications for the factory: design rules

1. **The intake interview is mandatory and runs in plan mode.** Nothing that costs credits runs before the agent has interviewed the GTME, one question at a time, from the §4.4 bank. The output is a written brief. Evidence: Bhatta, Yakubson, Lindahl, the Sumble, Nishil and Gojiberry intakes.

2. **The brief is the source of truth, kept in a file.** `brief.md` holds objective, ICP as filterable logic, exclusions, signals and weights, outputs, destinations, a cost cap if a person set one, sample size, success criteria and a named owner. To change direction, edit the brief and rebuild; never patch the workflow ad hoc. Evidence: O'Rourke, runtm, Benjamin Reed.

3. **Classify the request before planning.** Workflow vs one-off search vs Function vs Audience segment, and efficiency vs data-quality vs pipeline engagement. Evidence: the live demo failed because "build a workflow" became "run a search" (yt:FFOZAl7wihE); Spychalski's three engagement types.

4. **Diagram first.** The planner emits a node graph (Mermaid) showing trigger, gates, enrichments, agent nodes, deterministic nodes, write-backs and which nodes are paid. The GTME approves it before any `clay` write. Evidence: Fivos, Frontal's Miro, Lirim's cost diagrams, Cargo graph.

5. **Gates go in a fixed order:** suppress → cheap firmographic filters → judgment → expensive enrichment → write. Exclusions (customers, open deals, competitors, partners, DNC, recently contacted, in another sequence) run before any credit is spent. Recheck eligibility right before send or write. Save a hold reason on every suppressed row. Evidence: Maja Voje, Benjamin Reed, Kenny Damian, Vacca.

6. **Deterministic where possible, agentic only for judgment.** Scoring, routing and tier assignment are formula or code nodes. Claygent nodes return constrained labels with a "not found"/"unclear" sentinel. Evidence: Lindahl's cost chain, Voje, O'Rourke, Kyle Norton.

7. **Every Claygent prompt is spec-linted before build.** Required: where to look, output format and enum, a not-found fallback, examples, a model choice. Reject prompts that lack them. Evidence: Khanal's 10 mistakes, Spychalski, LeadHaste.

8. **Reuse Functions before building new logic.** Search the existing Function and skill library (and marketplace.clay.com) first. Prefer small single-purpose Functions (qualification, buying committee, email waterfall) that take client config as inputs. Evidence: Berry, Yakubson, Rosenthal, Vacca.

9. **Waterfalls are ordered by cost and set by ICP type.** Cheapest first, the last diminishing-returns providers trimmed, BYOK where the client holds a plan, "reuse saved data from audiences" on. Evidence: Nowoslawski, The Kiln via Voje, Cassata, Berry.

10. **Count before every run, measure the cost, and enforce a hard cap.** Show the expected rows before any run. Pull counts before pulls. Run one row and read what it cost before running more; never put a predicted figure in a plan. Stop when the cap (`maxCreditsPerPlay`) is hit. Fail loudly on suspiciously low or high counts. Evidence: the $4,200 and $4,000 burns, Revcode "count first," runtm, Noor's caps.

11. **Run a ladder of samples with expected answers.** 3–5 golden records with expected outcomes, then 10–50 rows hand-labeled against the brief, then the segment. Each rung needs explicit approval. Store the golden set with the workflow as its regression test. Evidence: Druelle, O'Rourke, Lindahl's "label 20," Clay's test-before-scale.

12. **QA traces records, not just output.** The QA agent follows test records through Workflow runs node by node (the Runs tab and observability), checks each gate decision, samples outputs at scale against the spec, and reports failures as clusters with percentages. Evidence: Kenny Damian, Varun on record tracing, Barg on clustering.

13. **Our harness supplies its own approval gate for every irreversible action.** Publishing a Workflow, CRM writes, sequencer enrollment, sends, deletes and large runs go through an intent → approval object → execute pattern; the CLI does not provide this outside Clay's own agent. Snapshot state before CRM writes so they can be rolled back. Evidence: Barg, O'Rourke, the Clay bug bot, Cargo impact thresholds.

14. **Sandbox first.** Default to a Salesforce or HubSpot sandbox (or Clay Sandbox mode) and an unpublished workflow. Promote only on approval. Evidence: O'Rourke refuses the production org; Yakubson.

15. **The CLI is the primary interface; never use the browser UI.** Tell the agent explicitly to use the `clay` CLI or plugin. Clay conventions and CLI idioms live in a preloaded core skill or CLAUDE.md, not many on-demand files. Send CLI output to files, not into context. Evidence: the demo agent tried the UI; Barg on token-inefficient skill files and bash composition; Fine on CLI ergonomics.

16. **Detect and stop loops.** Cap identical CLI retries (for example, 2). On a repeat failure, summarize the error and ask rather than retrying blindly. Long runs are polled, never held open in a blocking call. Evidence: Barg; Seth London's 60-second cap.

17. **Preflight credentials.** Step zero verifies `clay login`/workspace, connections, CRM auth, provider keys and credits before planning finishes. Collect all secrets up front through a secret store, never in chat. Evidence: O'Rourke's step zero; Nowoslawski's stalled key; runtm.

18. **Per-client context lives in a versioned repo.** One folder per client: brief history, ICP, personas, exclusions, CRM schema and picklists, provider plans, past workflows and their run logs. Shared methodology lives in one team plugin, not forty personal setups. Evidence: The Kiln via Voje, ColdIQ's GitHub brain, Emil Jørgensen, Hightouch.

19. **Context files carry boundaries and confidence.** Write who is out and what we can't do, one claim per file, with a source. Never let the agent invent CRM field names; load the exported schema. Evidence: Cargo, Benjamin Reed.

20. **Execution agents propose changes to rules; humans merge them.** Lessons from a build become proposed edits to skills or context files, reviewed and logged. No self-rewriting. Evidence: Falco's governance layer; Barg on self-improvement; the 54-cycle result.

21. **Every build ships a handoff package.** README in the client's words, a config with client values separated out, `build.md` in build order, a runbook, golden-record tests, a changelog, a run log and a named owner. Evidence: Vacca FDE; the handoff failures in §3.

22. **Separate agent-written fields and stamp provenance.** Agent outputs go to dedicated fields with source, run ID, timestamp and confidence. Never overwrite human or deterministic fields. Evidence: Berry; ZoomInfo playbook.

23. **Model routing is explicit.** Frontier model for planning, building and QA reasoning. Cheapest adequate model per Claygent or LLM node, chosen by a small labeled bake-off when volume justifies it. Evidence: Barg, LeadHaste, Breton.

24. **Treat all inbound and scraped text as untrusted.** Reply-handling and research nodes must not take instructions from content. Evidence: Lindahl's prompt-injection note.

25. **Don't automate unproven plays.** If the GTME cannot point to a manual run or prior result, the factory proposes a small manual-equivalent pilot first and saves it as a skill only after it works. Evidence: Vacca's 25-by-hand rule, Lieben, Fryszer, Lindahl.

26. **Absence must be earned, and every row gets a confidence band.** A "not found" counts only after the named sources were checked; silence is never evidence. A parked domain or an HTTP 200 does not prove a company is alive. Each row is committed, committed as not found, or held; held rows go to a review queue, and a held category is fixed with one decision, never row by row. Corroboration needs independent sources, not aggregators reselling the same record. Evidence: Crawford (§1c); Kuiantsev; the 39% wrong-person and parked-domain failures (§3).

27. **Label provenance on every row and every field.** Each value is marked as a provider record or an AI inference, with the provider that supplied it. Never show guesses and records with the same confidence. Extends rule 22. Evidence: Jay Mount, Fenil Parekh (§2.5, §3).

28. **The golden set is split, blind and real.** Keep a tuning set and a held-out set; never tune on the held-out set. Include rich, metadata-only and thin records, and use real records rather than fixtures. Verifiers see the inputs but not the pipeline's answers. A run below the agreed score does not ship. Evidence: Mintlify's 20/10 split, Crawford's 20% holdout and blind answer key, the three-account difficulty test (§2.1).

29. **The builder never grades its own work.** QA runs as a separate agent, ideally on a different model, with no access to the builder's reasoning. Audits of agent output may only delete or hedge, never add. Evidence: Dual Brain, Oliveira, Swarm's Opus auditor, Crawford's fact-check rule.

30. **Corrections become regression tests, not self-applied rules.** When the GTME corrects the factory, the case is added to the workflow's test set, and the proposed rule change goes through rule 20's review. Evidence: Nys, Kvarfordt (§5).

31. **Stop on missing context; ask rather than default.** If the brief, a rules file, a picklist or a credential is missing or ambiguous, stop and ask. Never pick a "sensible" default silently. Evidence: the model that stopped rather than improvising; Slack on silent defaults (§3).

32. **Alert on missing output, not just errors.** Every scheduled Workflow ships with an expected-output check, such as rows processed or writes made per run; a zero gets the same alert as a failure. Webhook health is checked on a cron. Every write is verified after it is made. Evidence: Slack, Crawford's 22 failed webhook deliveries, the DailyRevOps write gate.

33. **The spend limit is hardcoded.** It lives in code (`maxCreditsPerPlay`, on what Clay metered), not in the prompt. Practitioners add tiers of confirmation on an estimate; Greenware asks for none. Show estimated and measured costs differently, and read actual spend from the ledger after the run. Evidence: Crawford's audit skill and session-hygiene notes (§4.1).

34. **Autonomy is set per play and earned.** The brief records each system as read-only, draft-only or write-approved, plus whether the job is single-player or multiplayer and high or low stakes. A new play starts draft-only; it gains write or send autonomy only on acceptance and reversal rates, and human review restarts at each scale step. Evidence: the Write Boundary Map, the Jobs Matrix, Genspark, Norton's first 1,000 outputs.

35. **Foundations come before signals.** Before any signal play, intake confirms the primary keys (contact LinkedIn URL; account domain plus LinkedIn page), which system owns each field, and the duplicate rate. A stale-data audit runs before any CRM write. Evidence: Revenue Architects' order, Omni on keys, Fisher's ownership race, Daisi's five checks.

36. **Inventory the implicit rules of any system being replaced.** When a Workflow replaces a table, sequencer rule set or Zap, list what the old system silently enforced (customer blocks, reply removal). Each rule needs an explicit equivalent before cutover. Converting legacy tables is also a documentation step. Evidence: Arctic Wolf, Viglietta's 155-column table.

37. **Benchmark providers independently before fixing waterfall order.** When volume justifies it, run the candidate providers in parallel on a fixed sample chosen before results are seen. Keep the empty responses, and verify results independently. Only then set the cost-ordered waterfall (rule 9). Evidence: Crawford's phone benchmark, Ghilchik's 646-lead test.

38. **Budget context for tools.** Measure what each MCP server and skill costs in context before connecting it. Prefer free count and price tools before paid pulls. Skills carry a "Last updated" date and re-fetch CLI docs when stale, because the CLI is still changing. Evidence: Amplitude's 57%, Cognism and Snitcher, Crawford's self-refreshing skills.

39. **Check the build and lesson history before proposing.** The planner searches past briefs, run logs and rejected ideas for the client and the play type. A prior failure blocks a proposal unless the brief says what changed. Evidence: Rippling Dex.

40. **Run samples where Clay counts them as Workflow runs.** Direct action test runs were capped at 25 a day in July. Use published-version test runs (CLI v1.0) and small Workflow runs for samples, and plan sample size within the limit. Evidence: Crawford's benchmark; CLI v1.0 notes (§0).
