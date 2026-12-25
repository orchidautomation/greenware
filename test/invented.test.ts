/** A made-up event names nobody, whatever a plan's test case holds, and keeps the shape a real one has (ORCHID-739). */
import { describe, expect, test } from "bun:test";
import { inventedRecord, inventor } from "../src/core/invented.ts";
import { buildEvents } from "../src/core/made-events.ts";

const base = { type: "JobChange", records: [], cases: [], need: 1, room: 50, paths: [], topic: "", today: new Date("2026-12-24T00:00:00Z") };

describe("values that could be real", () => {
  test("ids, phone numbers, addresses, profiles and names are swapped for invented ones", () => {
    const real = {
      account_id: "001Ux00000ABCdeIAF", hubspotContactId: 51234567890, record_id: 88213, crm: "0035g00000Xy12ZAAZ", phone: "+1 415 867 5309", contact: "call 4158675309", email: "ada@stripe.com",
      linkedin_url: "https://www.linkedin.com/in/ada-park", website: "https://stripe.com/about", domain: "stripe.com", company_name: "Stripe", owner: "Ada Park", note: "Ada Park moved to Stripe", title: "Head of Growth at Stripe",
      nested: { new_employer: "Datadog", ids: ["001Ux00000ABCdeIAF", "other-1"] },
    };
    const swapped = inventor()(real);
    expect(JSON.stringify(swapped)).not.toMatch(/001Ux|0035g|5123|88213|867|stripe|ada|park|datadog|other-1|linkedin\.com/i);
    expect(swapped).toMatchObject({ email: "test.contact.1@sample.example", title: "Head of Growth", company_name: "Sample Company 1" });
    expect(Object.keys(swapped)).toEqual(Object.keys(real));
    expect(typeof swapped.hubspotContactId).toBe("number");
    expect(swapped.nested.ids[0]).toBe(swapped.account_id); // the same id stays the same id
    expect(swapped.nested.ids[1]).not.toBe(swapped.account_id);
  });

  test("what a workflow routes on, and what is plainly invented already, stays", () => {
    const kept = { type: "JobChange", confidence: 40, opted_out: true, region: "EMEA", stage: "closed_won", employees: 2_500_000, observedAt: "2026-12-01T10:00:00Z", owner_id: "", email: "x@a.example", domain: "fits.example", company_name: "Example Corp", phone: "+1 202-555-0101", none: null };
    expect(inventor()(kept)).toEqual(kept);
  });
});

test("the built-in sample keeps every field a route needs, account id included, and the ones the workflow reads", () => {
  const [made] = buildEvents({ ...base, reads: ["salesforce_account_id", "mobile_phone", "mystery"] });
  expect(made!.recordId).toBeNull();
  expect(made!.inputs.fields).toMatchObject({ recordId: 9_999_999_000_000, account_id: "sample-account-id", owner_id: "sample-owner-id", salesforce_account_id: "sample-id-1", mobile_phone: "+1 202-555-0101", email: "test.contact@sample.example" });
  expect(made!.inputs.fields).not.toHaveProperty("mystery");
  expect(inventedRecord()).toHaveProperty("account_id");
});

test("a plan's case on the sample: its shape and its empty values, none of its ids or names", () => {
  const cases = [{ id: "same-company", asserts: [], expect: "ends held", inputs: { fields: { account_id: "001Ux00000ABCdeIAF", owner_id: "", company_name: "Stripe" }, signal: { newCompany: "Stripe", newCompanyDomain: "stripe.com", confidence: 95 } } }];
  const made = buildEvents({ ...base, cases })[1]!;
  expect(made.inputs).toMatchObject({ fields: { account_id: "sample-id-1", owner_id: "", company_name: "Sample Company 1", email: "test.contact@sample.example" }, signal: { newCompany: "Sample Company 1", newCompanyDomain: "sample-1.example", confidence: 95 } });
});
