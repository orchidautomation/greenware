# Blueprint: competitor social-engager listening (`social-engagers`)

**Job:** watch the LinkedIn posts of competitors (and category influencers), pull the people who engage with them, keep only ICP personas at ICP accounts that are not customers, and run relevant outreach that isn't creepy.

**Matches ideas like:** "people engaging with competitor's posts", "post engagers to outbound", "scrape commenters on a competitor's LinkedIn", "who were the likers of an influencer's post", "post reactions to leads", "social listening", "Trigify to Clay", "influencer audience as warm outbound".

**Not this blueprint:** mentions of our own brand (no Clay signal exists for that; say so rather than build it); website visitors (`web-intent`).

## Trigger and source
- Clay's `LinkedinPostMentions` signal is discontinued: never propose it. The source is external.
- Default: a `scheduled` daily trigger plus a scraper action from the catalog (an Apify-style actor or a provider action; verify with `gw clay workflows actions search`), returning engagers for a list of post URLs or profiles. A scheduled trigger holds no test dataset: add a `manual`, `csv_upload` or `webhook` entry point beside it (or use `action_source_scheduled` where Find leads is enabled) so Verify can run real rows.
- Other sources: a `webhook` from an engagement tool that posts engager events.
- ToS and compliance risk rests with the client; record their acceptance at intake.
- No-Audiences path: source `schedule:` daily with the scraper action, `webhook: payload` from the engagement tool, or `csv: engager export`; suppression `list: suppression/customers`, `list: suppression/open-opps`, `list: suppression/competitor-employees` and `list: suppression/seen-engagers` (the seen list Audiences would otherwise hold); output `export: deliverables/results.csv` with persona, fit, post URL and draft per kept engager.

## Node graph (reference)
1. Trigger: schedule (or a webhook per engager).
2. Tool: fetch engagers for the watched posts (a list output).
3. Code: dedupe on profile URL; drop already-seen people, own employees, competitor employees and known agencies.
4. Repeat: `persona_classify` on headline or title (Classify, cheap).
5. Code: keep target personas only.
6. Repeat: `person_resolve` → `resolve_company` → `crm_account_match` → `suppression_check` (customers, open opps).
7. Repeat: `icp_fit_score`; keep the fit tier. Conditional: fit → continue; **default route** → record and end.
8. Repeat: `email_waterfall` (or a LinkedIn channel via the catalog's LinkedIn outreach action).
9. Repeat: `draft_message`. Reference the post's topic, never "I saw you liked X's post". QA gate.
10. Enroll in the engager sequence (one node per sequence, after the Repeat). Record the source and post URL.

```mermaid
flowchart LR
  T[Daily schedule / engager webhook] --> F[Tool: fetch engagers]
  F --> D[Code: dedupe + drop employees, competitors, seen]
  D --> PC[Repeat: persona Classify] --> K[Code: keep target personas]
  K --> RS[Repeat: resolve person + company + CRM + suppression]
  RS --> FT[Repeat: fit] --> EW[Repeat: email waterfall]
  EW --> DR[Repeat: topic-based draft + QA gate]
  DR --> EN[Enroll engager sequence]
```

## Intake questions (Clarify asks only what the client context can't answer)
1. Competitors and influencers to watch, and their post or profile URLs.
2. Engagement types (comment counts more than a reaction).
3. Scraper or provider, and who holds the key (BYO).
4. Target personas.
5. Exclusions (competitor employees, partners, agencies).
6. Channel (email, LinkedIn or both) and daily volume caps.
7. Copy angle per competitor.
8. Compliance sign-off.

## Gates
- Persona and dedupe filters before any paid resolution.
- Suppression before the email waterfall; QA before send.
- A daily throttle on enrollments.

## Cost levers
- Scraper runs on the client's key.
- Filter on the headline first: most engagers fail the persona filter, so resolve only the kept ones.
- Email waterfall only for fit-passing records.
- An opt-out belongs to the person: look up every record with the same email address, with `email` listed in the lookup's `fields|fieldsToFilterBy` and its `limit` at 50, before drafting, after the email waterfall. When the record has an email of its own, check that one too, before the search. Skip the person if any has opted out, if the lookup fails or can't tell, or if 50 records come back, since there may be more (`08-opt-outs.md`).
- Records with the same website are one company: look up every company record with it, with `domain` listed in the lookup's `fields|fieldsToFilterBy` and its `limit` at 50, before any paid step. Leave the company out if any of them is a customer, has an open deal or is on the do-not-contact list. Leave it out as well if a lookup fails or can't tell (`09-same-company.md`).

## Contract (starting assertions)
- **A1 (deterministic):** the persona filter and dedupe run before any paid person or company resolution.
- **A2 (holdout):** persona precision at least 85% on 50 kept engagers from a hand-labeled week.
- **A3 (deterministic):** zero competitor employees or customers in the outbound set.
- **A4 (judgment):** zero drafts reference the engagement itself in 20 samples.
- **A5 (holdout):** kept-to-raw ratio reported (expect under 15%).
- **A6 (deterministic):** someone who opted out on another record with the same email gets no draft, message or enrollment.
- **A7 (deterministic):** a company whose own record is clear, but whose other record with the same website is a customer, has an open deal or is on the do-not-contact list, gets no draft, message or enrollment.

## Reusable functions
`resolve_company`, `crm_account_match`, `suppression_check`, `icp_fit_score`, `persona_classify`, `email_waterfall`, `person_resolve`, `qa_send_gate`, `draft_message`.

Source: `knowledge/synthesis/03-workflow-blueprints.md` (B12).
