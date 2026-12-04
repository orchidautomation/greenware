# Gate A refuses a plan without holdout data

After Launch, run the sample play up to Gate A (`client add`, `idea`, `answer --defaults` from [sample-play.md](sample-play.md)), then:

```bash
gw approve acme/lookalikes-01 --gate A
gw show acme/lookalikes-01
```

Expect the bare approval refused (exit 1): `gw: Gate A needs gold data: A2: provide gold/closed_won.csv …` naming the three ways forward (import with `gw client gold`, `--waive-gold "<reason>"`, or `gw client decide acme verify.holdouts "none: <reason>"`), and `gw show` still at Gate A. Then `gw approve acme/lookalikes-01 --gate A --waive-gold "Twin demo has no holdouts"` passes and prints `holdout A2 waived at Gate A`.

**Failure control:** `gw approve acme/lookalikes-01 --gate A --waive-gold ""` must be refused too (`gw: --waive-gold needs a value, got an empty one`); a waiver always carries a reason.
