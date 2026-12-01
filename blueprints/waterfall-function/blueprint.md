# Blueprint: enrichment waterfall as a Function (`waterfall-function`)

**Job:** a reusable component, not a standalone play. It takes person or company corner pieces and returns a validated email (and optionally a phone) with the provider and status. Inside: cheapest-first provider order, BYO keys, validation and a catch-all policy. Every outbound play calls it instead of re-implementing it.

**Matches ideas like:** "find emails", "find work emails", "phones", "email waterfall", "phone waterfall", "best coverage across providers", "use our BYO keys", "use our own Apollo / Prospeo keys", "standardize enrichment across clients", "collapse 12 columns into one".

**Not this blueprint:** a full outbound play that needs emails (build that play, and have it call this function); a one-time email lookup on a list (a routine).

## Trigger and source
- Not triggered on its own. Callers invoke it as a `tool` + `clay_function` (table function) or a `subworkflow_call` (workflow function), with Repeat for lists. Decompose classifies it as a `function` deliverable.
- House rule: Functions are built in the UI, not the CLI; the factory writes the build sheet for a person. Inside a workflow, a native waterfall (`nodes insert`, `kind: waterfall`) is the alternative.
- No-Audiences path: none needed: a function reads only its inputs and writes nothing to Audiences, so it works the same with or without them. To test it without Audiences, feed it a `csv:` of known-good contacts through a routine and read the run export.

## Node graph (inside the function)
1. Inputs: `full_name`, `domain`, `linkedin_url`, `existing_email`, `need_phone`, `region`.
2. Conditional: `existing_email` present and verified recently → return it (skip path wired to the output); **default route** → continue.
3. Conditional: corner pieces present (name + domain, or a LinkedIn URL) → continue; **default route** → return `status=missing_inputs`.
4. Native waterfall: providers cheapest-first and by region, stopping on the first verified hit. BYO accounts bound per provider (read back after save).
5. Tool: email verification. Code: catch-all policy (conservative: "safe to send" only). Restricted countries are blocked here, so callers can't bypass it.
6. Conditional: `need_phone` AND seniority Director or above AND LinkedIn present → phone waterfall (region-aware); **default route** → skip.
7. Merge or code: outputs `email`, `email_status`, `email_provider`, `phone`, `phone_type`, `phone_provider`, `cost_hint`.

```mermaid
flowchart LR
  I[Inputs: name, domain, LinkedIn, existing email] --> X{Existing verified?}
  X -- yes --> O[Outputs]
  X -- default --> CP{Corner pieces?}
  CP -- default --> MI[status = missing_inputs] --> O
  CP -- yes --> WF[Native waterfall: cheapest first, BYO keys] --> VF[Verify + catch-all policy]
  VF --> PH{Phone needed and senior?}
  PH -- yes --> PW[Phone waterfall by region] --> O
  PH -- default --> O
```

## Intake questions (Clarify asks only what the client context can't answer)
1. Provider accounts the client owns (BYO keys) versus Clay credits.
2. Preferred provider order.
3. Regions.
4. Catch-all policy.
5. Phone policy: who qualifies?
6. Restricted countries.
7. Re-verification window for existing emails.

## Gates
- Existing data short-circuits the waterfall.
- The corner-piece gate before any provider call.
- The restricted-country block is inside the function, so no caller can skip it.

## Cost levers
- Provider order and BYO keys.
- Phone lookups are the expensive step: gate them on seniority.
- Re-verification windows prevent repeat spend.
- One function replaces about 12–13 waterfall columns and keeps tables under the column ceiling.

## Contract (starting assertions)
- **A1 (deterministic):** no provider is called when a recently verified email is supplied, or when corner pieces are missing.
- **A2 (holdout):** on 200 contacts with known-good emails: found rate at least 85% and accuracy at least 97%, with average credits per found email reported.
- **A3 (deterministic):** a restricted-country input returns no email or phone.
- **A4 (holdout):** phone right-party rate at least 60% on a 50-contact sample, where phones are used.

## Reusable functions
This is `email_waterfall` (F08) and `phone_waterfall` (F09); publish it once proven (`gw clay workflows groups publish-as-function`) and list it in the client's `functions.json`.

Source: `knowledge/synthesis/03-workflow-blueprints.md` (B14).
