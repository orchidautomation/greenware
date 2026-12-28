# 08 · Opt-outs: they belong to the person, not the record

One person is often on two records: a second list import, a newsletter form, an old employer. If they opted out on one of them, reading the opt-out only on the record that started the run lets the play contact them through the other.

**The rule, for every play that drafts, sends or enrolls people:** before the first step that writes to someone, look up every people record with the same email address. Skip the person if any of them has opted out, if the lookup fails, or if its answer can't be judged. An opt-out audience in the plan does nothing by itself: a step or the trigger has to use it, and it holds records too, so a person's other record isn't in it.

## The recipe

Simulated Clay runs this graph in a test. Put it after the step that settles which email is used, and before any Claygent, Use AI step, function, message, rep task or write outside Clay.

1. **Look up the records** (tool): Clay's own Look up in Audiences, `b1ab3d5d-b0db-4b30-9251-3f32d8b103c1` / `lookup-in-audiences`. Map exactly these four inputs, by these flat names:
   - `entityType`: static `CONTACT`.
   - `fields|fieldsToFilterBy`: static `["email"]`, the ids of the fields to look up by. `fields|email` is an input only once `email` is listed here. The nested form `{"fields": {"fieldsToFilterBy": ["email"]}}` doesn't show it.
   - `fields|email`: a reference to the email. No other field: every one given has to match, so a company domain can leave a record out, because a second record often names another company or none.
   - `limit`: static `50`, the most it takes. Without it Clay returns 5 records, and an opt-out on the sixth is never seen. It must be a fixed number.
   Leave out `segmentFilters`, `signalDaysLookback` and `dataToInclude`: each can take something away, and without the last everything comes back. On a real workspace read the inputs once with `gw clay workflows actions dynamic-fields b1ab3d5d-b0db-4b30-9251-3f32d8b103c1 lookup-in-audiences fields --type input --inputs '{"entityType":"CONTACT","fields|fieldsToFilterBy":["email"]}'`.
2. **Judge them** (code): the step below, unchanged except for its three settings. Pin `email` to the same step and path as the lookup's, and `lookup` to the lookup's whole output, `$`. Its outputs are `clear` (boolean), `reason`, `email` (the address it checked) and `records` (how many it found).
3. **Go on only when clear** (conditional, rules): one rule, `clear` `True`, with `clear` pinned to `$.clear`. Wire the rest of the play to that rule's route. The default route ends the run or records `reason`, and writes, drafts and sends nothing.

Steps after it take the address from the judging step's `$.email`, never from the record again.

```python
# [GREENWARE] opt-outs on every record with this email
# Copy it unchanged. Set only the next three lines. A field is written as its id, then its display name.
EMAIL_FIELD = ["email", "Email"]
OPT_OUT_FIELDS = [["audf_opt_out", "Email Opt-Out"]]  # every opt-out field on people
EMAIL_FOUND = False  # True only when an earlier step found this email, so no record may hold it yet. When the record has an email of its own, check that one too, before the search.


def handler(context):
    email = str(context.get_input("email") or "").strip().lower()
    lookup = context.get_input("lookup")

    def say(reason, records=0):
        return {"clear": reason == "", "reason": reason, "email": email, "records": records}

    def held(fields, field):
        return [fields[name] for name in field if name in fields] if isinstance(fields, dict) else []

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
    not_shown = False
    if len(records) >= 50:
        unclear = True  # the lookup returns no more than this, so there may be others
    for record in records:
        fields = record.get("fields") if isinstance(record, dict) else None
        emails = held(fields, EMAIL_FIELD)
        if not emails or any(str(x or "").strip().lower() != email for x in emails):
            unclear = True
            continue
        for field in OPT_OUT_FIELDS:
            values = held(fields, field)
            if any(x is True for x in values):
                return say("opted_out", len(records))
            if not values:
                not_shown = True
            elif any(x is not None and x is not False for x in values):
                unclear = True
    return say("opt_out_not_shown" if not_shown else "cannot_tell" if unclear else "", len(records))
```

**Its settings.** Write a field as its id and its display name, both from `gw clay audiences fields list --entity-type people`: Clay's own skills say that this lookup names fields by display name, and the step takes either. `OPT_OUT_FIELDS` holds every opt-out field on people. A do-not-contact or customer tick on people belongs in it too: it counts on every record with that email, just as an opt-out does. They must be yes-or-no fields: a blank one counts as not opted out, and any other value makes the step skip the person. Leave `EMAIL_FOUND` at `False` when the email comes from the record. An empty answer then means that the lookup didn't work, since that record should be in it.

**What it reads.** `$.success`, `$.result.records[]`, and in each record `fields` with the email and the opt-out fields. Clay declares no output for this lookup, so test it on an email that two records share. An answer in any other shape skips the person.

**Its reasons.** `opted_out`: a record says so. `opt_out_not_shown`: a record came back without an opt-out field in it, under its id or its name. If a run skips everybody for that, compare `OPT_OUT_FIELDS` with the lookup's output. `lookup_failed`, `no_records`, `cannot_tell` or `no_email`: nobody can say, so the person is skipped. 50 records or more is `cannot_tell` too, because there may be others.

## When a step finds a new email

Check the address you will write to. So an enrichment or a waterfall that finds one comes first, and the check of the new address after it, with `EMAIL_FOUND = True`, because no record may hold it yet. Whenever the record has an email of its own, that one must be checked too: the same three steps, with `EMAIL_FOUND = False`, before you pay for the search. With `EMAIL_FOUND = True` an empty answer counts as clear, and a lookup that wrongly finds nothing looks the same, so only the check on the record's own email shows that the lookup finds this person at all.

## What the gates say

Both gates have one line for a play that may draft, send or enroll. It names the opt-out field or list that the play reads, and says that Greenware hasn't confirmed that a second record with the same email is checked. It says so with this recipe in place too, because no run on real Clay has shown yet what the lookup returns. It warns when Greenware can't tell which field is read, when Clay has no such field on people, when it isn't a yes-or-no field, and when what goes live reads another one than the tested draft. It stops nothing.

Greenware takes the field from what a step is given, never from its name or description. At Gate A that is a step's `inputs:` and the filter of a source audience, so write the opt-out field in the judging step's inputs: ``Code: `Opted out on any record?`; inputs: `$.email`, `$.success`, `$.result.records`, `audf_opt_out`; outputs: …``. At Gate B it is the draft as it goes live, after `golive.md`: `OPT_OUT_FIELDS`, the paths steps read, and the filters of the audiences they are set to.

## Proving it

Test the pair, not only a person whose own record is ticked. Look for an email that two records share, where one has opted out and the other hasn't, and run **the record that isn't ticked**. It has to end skipped, with `reason` `opted_out`. If the client's data has no such pair, say so in the report: that isn't a failure.

## Without Audiences

There are no records to look up. The client's opt-out list is a saved suppression list of emails (`gw client suppression`), and its generated step matches the address itself. Put it after the step that settles the email.
