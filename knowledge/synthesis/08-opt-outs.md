# 08 · Opt-outs: they belong to the person, not the record

One person is often on two records: a second list import, a newsletter form, an old employer. If they opted out on one of them, reading the opt-out only on the record that started the run lets the play contact them through the other.

**The rule, for every play that drafts, sends or enrolls people:** before the first step that writes to someone, look up every people record with the same email address. Skip the person if any of them has opted out, if the lookup fails, or if its answer can't be judged. An opt-out audience in the plan does nothing by itself: a step or the trigger has to use it, and it holds records too, so a person's other record isn't in it.

## The recipe

Simulated Clay runs this graph in a test. Put it after the step that settles which email is used, and before any Claygent, Use AI step, function, message, rep task or write outside Clay.

1. **Look up the records** (tool): look people up by email, with the email and nothing else. Any other input, such as a company domain, can leave a record out, because a second record often names another company or none.
   - **Simulated Clay:** `pkg_clay` / `lookup-audiences-record`, with `entity_type` static `people` and `email` a reference to the email. Leave `domain` out.
   - **A real workspace:** Clay's action is `lookup-in-audiences`. Greenware has no recording of its inputs or of how many records it returns, so guess neither. Read the inputs with `gw clay workflows actions schema <packageId> lookup-in-audiences`, and test it on an email that two records share. If it returns only one of them, say so in the plan's risks: this check then can't be made with it.
2. **Judge them** (code): the step below, unchanged except for its two settings. Pin `email` to the same step and path as the lookup's, and `lookup` to the lookup's whole output, `$`. Its outputs are `clear` (boolean), `reason`, `email` (the address it checked) and `records` (how many it found).
3. **Go on only when clear** (conditional, rules): one rule, `clear` `True`, with `clear` pinned to `$.clear`. Wire the rest of the play to that rule's route. The default route ends the run or records `reason`, and writes, drafts and sends nothing.

Steps after it take the address from the judging step's `$.email`, never from the record again.

```python
# [GREENWARE] opt-outs on every record with this email
# Copy it unchanged. Set only the next two lines.
OPT_OUT_FIELDS = ["audf_opt_out"]  # every opt-out field on people, by id
EMAIL_FOUND = False  # True only when an earlier step found this email, so no record may hold it yet


def handler(context):
    email = str(context.get_input("email") or "").strip().lower()
    lookup = context.get_input("lookup")

    def say(reason, records=0):
        return {"clear": reason == "", "reason": reason, "email": email, "records": records}

    if email.count("@") != 1:
        return say("no_email")
    if not isinstance(lookup, dict) or lookup.get("success") is not True:
        return say("lookup_failed")
    result = lookup.get("result")
    records = result.get("records") if isinstance(result, dict) else None
    if not isinstance(records, list):
        return say("lookup_failed")
    if not records and not EMAIL_FOUND:
        return say("no_records")
    unclear = not OPT_OUT_FIELDS
    for record in records:
        fields = record.get("fields") if isinstance(record, dict) else None
        if not isinstance(fields, dict) or str(fields.get("email") or "").strip().lower() != email:
            unclear = True
            continue
        for name in OPT_OUT_FIELDS:
            if fields.get(name) is True:
                return say("opted_out", len(records))
            if name not in fields or fields[name] not in (None, False):
                unclear = True
    return say("cannot_tell" if unclear else "", len(records))
```

**Its settings.** `OPT_OUT_FIELDS` holds the ids of every opt-out field on people, from `gw clay audiences fields list --entity-type people`. They must be yes-or-no fields: a blank one counts as not opted out, and any other value makes the step skip the person. Leave `EMAIL_FOUND` at `False` when the email comes from the record. An empty answer then means that the lookup didn't work, since that record should be in it.

**Its reasons.** `opted_out`: a record says so. `lookup_failed`, `no_records`, `cannot_tell` or `no_email`: nobody can say, so the person is skipped.

## When a step finds a new email

Check the address you will write to. So an enrichment or a waterfall that finds one comes first, and the check of the new address after it, with `EMAIL_FOUND = True`, because no record may hold it yet. That says nothing about the person's own record, so check the email on the record as well: the same three steps, with `EMAIL_FOUND = False`, before you pay for the search.

## What the gates say

Both gates have one line for a play that may draft, send or enroll. It says that every record with the same email is checked only when Greenware can prove it from the built steps: the lookup, this exact code, and no way past the rule. Otherwise it warns that at most the person's own record is checked, and why. It stops nothing. In a plan nothing is built yet, so Gate A always warns. With Clay's own lookup Gate B warns too, until a recording shows that it returns every record.

## Proving it

Test the pair, not only a person whose own record is ticked. Look for an email that two records share, where one has opted out and the other hasn't, and run **the record that isn't ticked**. It has to end skipped, with `reason` `opted_out`. If the client's data has no such pair, say so in the report: that isn't a failure.

## Without Audiences

There are no records to look up. The client's opt-out list is a saved suppression list of emails (`gw client suppression`), and its generated step matches the address itself. Put it after the step that settles the email.
