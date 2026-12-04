# The sample play, idea to done

After Launch, in `$W/factory`:

```bash
gw client add acme --domain acme.com --workspace-id ws_demo
gw idea acme "lookalikes off last 45 days of closed-won, routed to AEs" --id lookalikes-01
gw answer acme/lookalikes-01 --defaults
gw approve acme/lookalikes-01 --gate A --waive-gold "Twin demo has no holdouts"
gw approve acme/lookalikes-01 --gate B --accept-unverified "Twin demo has no holdouts"
gw status
```

Expect, in order: `✓ Added client acme.`; the idea stops at `Clarify · waiting_human · 2 questions waiting for you`; `gw answer … --defaults` runs Research → Spec → Plan and stops at Gate A naming the gold data it needs; Gate A prints `holdout A2 waived at Gate A` and stops at Gate B asking for `--accept-unverified`; Gate B ends with `acme/lookalikes-01 is done: read deliverables/README.md`; `gw status` shows

```txt
PLAY                STAGES        STATUS
acme/lookalikes-01  ✓✓✓✓✓✓✓✓✓✓✓✓  done
```

`plays/acme/lookalikes-01/` then holds `spec.md`, `contract.json`, `plan.md`, `workflow.mmd`, `verification.md`, `audit.md`, `published.json` and `deliverables/`.

**Failure control:** `unset GW_TWIN_WORKSPACE`, start a second play (`--id lookalikes-02`) and take it to Gate A. The twin workspace is now empty, so `gw approve acme/lookalikes-02 --gate A --waive-gold "x"` is refused: `Gate A: plan.md reuses audseg_closedwon45d, which Clay doesn't have in this workspace.` A change that lets Gate A approve it anyway is a regression.
