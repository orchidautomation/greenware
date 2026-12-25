import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSoql, soqlProblems } from "../src/clay/soql.ts";
import { planQueryErrors } from "../src/core/plan-queries.ts";

/**
 * What the plan check must let through (ORCHID-776). It may refuse a plan only when the step is certain to fail, so a
 * correct query or step it refuses is a good play that gets stuck. Add every wrongly refused form found here.
 */
let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "gw-accepted-")); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));
function errors(...nodes: string[]): string[] {
  writeFileSync(join(dir, "plan.md"), `## Primitives\n${nodes.map((n, i) => `${i + 1}. ${n}`).join("\n")}\n\n## Graph\n`);
  return planQueryErrors(dir);
}
const lookup = (query: string) => `Tool (clay_action): Find it, \`salesforce-lookup-via-soql\`; one query; outputs: \`$\`\n   - \`${query}\``;

/** Printed as valid in the SOQL and SOSL Reference, by page. */
const REFERENCE: Record<string, string[]> = {
  select: ["SELECT Id, Name, BillingCity FROM Account", "SELECT count() FROM Contact", "SELECT Contact.Firstname, Contact.Account.Name FROM Contact", "SELECT Id, LastName, FirstName FROM Contact ORDER BY LastName, FirstName", "SELECT Account.Name, (SELECT Contact.LastName FROM Account.Contacts) FROM Account"],
  alias: ["SELECT count() FROM Contact c, c.Account a WHERE a.name = 'MyriadPubs'"],
  select_comparisonoperators: [
    "SELECT AccountId, FirstName, lastname FROM Contact WHERE lastname LIKE 'appl%'", "SELECT Name FROM Account WHERE BillingState NOT IN ('California', 'New York')", "SELECT Id, Name FROM Account WHERE Id IN ( SELECT AccountId FROM Opportunity WHERE StageName = 'Closed Lost' )",
    "SELECT Id FROM Task WHERE WhoId IN ( SELECT Id FROM Contact WHERE MailingCity = 'Twin Falls' )", "SELECT Id FROM Account WHERE Id NOT IN ( SELECT AccountId FROM Opportunity WHERE IsClosed = false )", "SELECT Id, Name FROM Account WHERE Id IN ( SELECT AccountId FROM Contact WHERE LastName LIKE 'apple%' ) AND Id IN ( SELECT AccountId FROM Opportunity WHERE isClosed = false )",
    "SELECT Id FROM Idea WHERE (Idea.Title LIKE 'Vacation%') AND (Idea.LastCommentDate > YESTERDAY) AND (Id IN (SELECT ParentId FROM Vote WHERE CreatedById = '005x0000000sMgYAAU' AND Parent.Type='Idea'))",
  ],
  select_conditionexpression: ["SELECT Id FROM Contact WHERE Name LIKE 'A%' AND MailingState='California'", "SELECT Name FROM Account WHERE CreatedDate > 2011-04-26T10:00:00-08:00", "SELECT Amount FROM Opportunity WHERE CALENDAR_YEAR(CreatedDate) = 2011"],
  select_logicaloperators: ["SELECT Id FROM Contact WHERE LastName = 'Young' or Account.Name = 'Quarry'", "SELECT Name FROM Account WHERE AnnualRevenue > 0 AND (NOT Type = 'Prospect')"],
  select_dateformats: ["SELECT Id FROM Account WHERE CreatedDate > 2005-10-08T01:02:03Z", "SELECT Id FROM Account WHERE CreatedDate = LAST_N_DAYS:365", "SELECT Id FROM Opportunity WHERE CloseDate > NEXT_N_MONTHS:2", "SELECT Id FROM Opportunity WHERE CloseDate = N_WEEKS_AGO:3", "SELECT Id FROM Account WHERE CreatedDate > LAST_N_FISCAL_YEARS:3"],
  select_quotedstringescapes: ["SELECT Id FROM Account WHERE Name LIKE 'Ter\\%%'"],
  select_reservedcharacters: ["SELECT Id FROM Account WHERE Name = 'Bob\\'s BBQ'"],
  select_fields: ["SELECT Name, Id, FIELDS(CUSTOM) FROM Account LIMIT 200", "SELECT someCustomField__c, FIELDS(STANDARD) FROM Account", "SELECT FIELDS(ALL) FROM Contact WHERE Id IN ('003R000000ATjnCIAT', '003R000000AZFUIIA5')", "SELECT Account.Name, (SELECT FIELDS(ALL) FROM Account.Contacts LIMIT 200) FROM Account"],
  select_orderby: ["SELECT Name FROM Account WHERE industry = 'media' ORDER BY BillingPostalCode ASC NULLS LAST LIMIT 125", "SELECT Id, CaseNumber, Account.Id, Account.Name FROM Case ORDER BY Account.Name", "SELECT Name, Industry FROM Account ORDER BY Industry DESC, Id"],
  select_offset: ["SELECT Name FROM Merchandise__c WHERE Price__c > 5.0 ORDER BY Name LIMIT 100 OFFSET 10", "SELECT Name, Id, ( SELECT Name FROM Opportunities LIMIT 10 OFFSET 2 ) FROM Account ORDER BY Name LIMIT 1"],
  select_agg_functions: ["SELECT CampaignId, AVG(Amount) FROM Opportunity GROUP BY CampaignId", "SELECT COUNT_DISTINCT(Company) FROM Lead", "SELECT SUM(Amount) FROM Opportunity WHERE IsClosed = false AND Probability > 60"],
  select_having: ["SELECT Name, Count(Id) FROM Account GROUP BY Name HAVING Count(Id) > 1"],
  select_tolabel: ["SELECT Company, Status, toLabel(Status) translatedStatus FROM Lead", "SELECT Company, toLabel(Recordtype.Name) FROM Lead"],
  select_date_functions: ["SELECT CALENDAR_YEAR(CreatedDate), SUM(Amount) FROM Opportunity GROUP BY CALENDAR_YEAR(CreatedDate)"],
  querying_multiselect_picklists: ["SELECT Id, MSP1__c from CustObj__c WHERE MSP1__c includes ('AAA;BBB','CCC')"],
  relationships_query_limits: ["SELECT TYPEOF What WHEN Account THEN Phone, NumberOfEmployees WHEN Opportunity THEN Amount, CloseDate ELSE Name, Email END FROM Event", "SELECT Account.Name, (SELECT Note.Body FROM Account.Notes WHERE Note.Body LIKE 'D%') FROM Account"],
  relationships_query_using: ["SELECT Name, ( SELECT LastName FROM Contacts WHERE CreatedBy.Alias = 'x') FROM Account WHERE Industry = 'media'", "SELECT Amount, Id, Name, (SELECT Quantity, ListPrice, PriceBookEntry.UnitPrice, PricebookEntry.Name, PricebookEntry.product2.Family FROM OpportunityLineItems) FROM Opportunity"],
  relationships_and_polymorph_keys: ["SELECT Id, Owner.Name FROM Event WHERE Owner.Type = 'User'", "SELECT Id, Who.FirstName, Who.LastName FROM Task WHERE Owner.FirstName LIKE 'B%'", "SELECT Id FROM Event WHERE What.Type IN ('Account', 'Opportunity')"],
  relationships_lookup: ["SELECT ID, Name, Parent__r.id, Parent__r.name FROM Child__c ORDER BY Parent__r.name", "SELECT Id FROM Case WHERE Contact.LastName = null"],
  geolocate: ["SELECT Name, Location__c FROM Warehouse__c WHERE DISTANCE(Location__c, GEOLOCATION(37.775,-122.418), 'mi') < 20 ORDER BY DISTANCE(Location__c, GEOLOCATION(37.775,-122.418), 'mi') LIMIT 10"],
};

/** What sales operations ask of a CRM every week. */
const EVERYDAY = [
  // Objects and fields that share a word with the language.
  "SELECT Id, Name FROM Group WHERE Type = 'Queue' AND DeveloperName = 'Inbound_Leads'", "SELECT Id, GroupId, UserOrGroupId FROM GroupMember WHERE Group.DeveloperName = 'Inbound_Leads'", "SELECT Id, Group.Name FROM GroupMember ORDER BY Group.Name", "SELECT Id, OrderNumber, TotalAmount FROM Order WHERE Status = 'Activated' ORDER BY EffectiveDate DESC LIMIT 100", "SELECT o.Id FROM Order o WHERE o.AccountId = '001000000000001AAA'", "SELECT Id FROM Order ORDER BY CreatedDate", "SELECT COUNT(Id) FROM Order GROUP BY Status", "SELECT Order.OrderNumber, Quantity FROM OrderItem WHERE Order.Status = 'Draft'", "SELECT Id, (SELECT Id FROM OrderItems) FROM Order", "SELECT Id FROM Account WHERE Id IN (SELECT AccountId FROM Order WHERE Status = 'Activated')",
  // Pipeline and won deals.
  "SELECT Id, Name, StageName, Amount, CloseDate, Owner.Name FROM Opportunity WHERE IsClosed = false AND CloseDate = THIS_QUARTER ORDER BY Amount DESC NULLS LAST LIMIT 200", "SELECT Id FROM Opportunity WHERE IsWon = true AND RecordType.DeveloperName = 'New_Business' AND CloseDate = LAST_N_DAYS:45", "SELECT Id FROM Opportunity WHERE StageName IN ('Negotiation', 'Proposal') AND (Amount >= 50000 OR Probability > 75)", "SELECT Id, Name FROM Opportunity WHERE CloseDate < TODAY AND IsClosed = false", "SELECT Id FROM Opportunity WHERE LastActivityDate < LAST_N_DAYS:30 AND IsClosed = false", "SELECT Id FROM Opportunity WHERE LastActivityDate = null AND CreatedDate < LAST_N_DAYS:14", "SELECT OwnerId, SUM(Amount) total FROM Opportunity WHERE IsWon = true AND CloseDate = THIS_FISCAL_QUARTER GROUP BY OwnerId", "SELECT Owner.Name, StageName, COUNT(Id) FROM Opportunity WHERE IsClosed = false GROUP BY Owner.Name, StageName ORDER BY COUNT(Id) DESC", "SELECT AccountId, MAX(CloseDate) latest FROM Opportunity WHERE IsWon = true GROUP BY AccountId HAVING MAX(CloseDate) < LAST_N_DAYS:365",
  "SELECT Id FROM Opportunity WHERE (NOT Name LIKE '%renewal%') AND Type != 'Existing Business'", "SELECT Id, ForecastCategoryName FROM Opportunity WHERE ForecastCategoryName = 'Commit' AND FiscalYear = 2026 AND FiscalQuarter = 3", "SELECT Id FROM Opportunity WHERE CloseDate >= 2026-01-01 AND CloseDate <= 2026-03-31", "SELECT Id, OldValue, NewValue FROM OpportunityFieldHistory WHERE Field = 'StageName' AND CreatedDate = LAST_WEEK", "SELECT Id, Contact.Email, Role FROM OpportunityContactRole WHERE OpportunityId = '006000000000001AAA' AND IsPrimary = true", "SELECT Id, Product2.Name, Quantity, UnitPrice FROM OpportunityLineItem WHERE Opportunity.IsWon = true AND Product2.Family = 'Platform'", "SELECT Id, CompetitorName FROM OpportunityCompetitor WHERE Opportunity.CloseDate = LAST_YEAR",
  // Accounts, leads and people.
  "SELECT Id, Name, Website, OwnerId, Owner.Name, Owner.IsActive FROM Account WHERE Website LIKE '%acme.com%' LIMIT 50", "SELECT Id FROM Account WHERE Owner.IsActive = false", "SELECT Id FROM Account WHERE ParentId = null AND NumberOfEmployees > 500 AND BillingCountryCode IN ('US', 'CA')", "SELECT Id FROM Account WHERE Id NOT IN (SELECT AccountId FROM Contact WHERE Email != null)", "SELECT Id, Name, (SELECT Id, Subject, ActivityDate FROM Tasks WHERE IsClosed = false ORDER BY ActivityDate LIMIT 5) FROM Account WHERE Type = 'Customer'", "SELECT Id, Parent.Name, Parent.Owner.Email FROM Account WHERE Parent.Industry = 'Banking'", "SELECT Id FROM Account WHERE Segment__c = 'Mid-Market' AND Health_Score__c < 60 AND CSM__r.IsActive = true", "SELECT Id FROM Account WHERE AnnualRevenue > 1e6 AND CreatedDate > 2026-01-31T09:00:00+0000", "SELECT Id, Name FROM Account WHERE Name = 'O\\'Neil \\\\ Sons' OR Name LIKE 'AT&T%'", "SELECT Id FROM Account WHERE LastModifiedDate >= 2026-05-01T00:00:00.000Z AND LastModifiedById != '005000000000001'",
  "SELECT Id, Company, Status, LeadSource FROM Lead WHERE IsConverted = false AND Status = 'Open - Not Contacted' AND CreatedDate = LAST_N_DAYS:7", "SELECT Id FROM Lead WHERE Email LIKE '%@acme.com' AND IsConverted = false", "SELECT Id, ConvertedOpportunity.Amount FROM Lead WHERE IsConverted = true AND ConvertedDate = LAST_MONTH", "SELECT LeadSource, COUNT(Id) n FROM Lead WHERE CreatedDate = THIS_MONTH GROUP BY LeadSource", "SELECT Id FROM Lead WHERE Owner.Type = 'Queue'", "SELECT Id, Owner.Name FROM Lead WHERE Rating IN ('Hot','Warm') AND HasOptedOutOfEmail = false AND DoNotCall__c = false",
  "SELECT Id, Name, Title, Account.Name FROM Contact WHERE Title LIKE '%VP%' AND Account.Industry = 'Technology' AND Email != ''", "SELECT Id, Email FROM Contact WHERE AccountId IN ('001000000000001AAA','001000000000002AAA') AND EmailBouncedDate = null", "SELECT Id, ReportsTo.Name FROM Contact WHERE ReportsToId != null", "SELECT Email, COUNT(Id) FROM Contact WHERE Email != null GROUP BY Email HAVING COUNT(Id) > 1",
  // Activity, campaigns, service, users and set-up.
  "SELECT Id, Subject, WhoId, WhatId FROM Task WHERE OwnerId = '005000000000001AAA' AND IsClosed = false AND ActivityDate <= TODAY", "SELECT Id FROM Task WHERE What.Type = 'Account' AND Subject = '[GREENWARE] Lookalike review: acme.com'", "SELECT Id, StartDateTime FROM Event WHERE StartDateTime = NEXT_N_DAYS:7 AND WhoId != null", "SELECT Id, ContactId, LeadId, Status FROM CampaignMember WHERE Campaign.Name = 'Spring Webinar' AND HasResponded = true", "SELECT Id, Name, NumberOfLeads FROM Campaign WHERE IsActive = true AND StartDate = THIS_YEAR", "SELECT Id, CaseNumber, Priority FROM Case WHERE IsEscalated = true AND ClosedDate = null AND Account.Type = 'Customer'", "SELECT Id, EndDate, Account.Name FROM Contract WHERE Status = 'Activated' AND EndDate = NEXT_N_DAYS:90", "SELECT Id, Name, GrandTotal FROM Quote WHERE Status = 'Approved' AND ExpirationDate > TODAY",
  "SELECT Id, Name, Email, UserRole.Name, Profile.Name FROM User WHERE IsActive = true AND UserType = 'Standard'", "SELECT Id FROM User WHERE Username = 'riley@acme.com' AND UserPermissionsMarketingUser = true", "SELECT DeveloperName, Name FROM RecordType WHERE SobjectType = 'Opportunity' AND IsActive = true", "SELECT Id, UserId, Territory2.Name FROM UserTerritory2Association WHERE Territory2.DeveloperName = 'EMEA_North'", "SELECT Id, ApiName, MasterLabel FROM OpportunityStage WHERE IsActive = true ORDER BY SortOrder", "SELECT Id FROM Deal_Desk_Request__c WHERE Opportunity__r.Owner.Email = 'riley@acme.com' AND Status__c = 'Open' AND Due__c <= NEXT_N_DAYS:3", "SELECT Id FROM Account USING SCOPE mine WHERE Type = 'Customer' FOR VIEW", "SELECT Id FROM Account WHERE Name = 'Acme' WITH SECURITY_ENFORCED LIMIT 1",
  "SELECT LeadSource, COUNT(Id) owner FROM Lead GROUP BY LeadSource ORDER BY owner", "SELECT Id FROM Opportunity WHERE RecordType.DeveloperName IN ('New_Business', 'New Business')", "SELECT Id FROM Opportunity WHERE RecordType.Name = 'New Business' OR RecordType.DeveloperName = 'New Business'", "SELECT Id FROM Opportunity WHERE RecordType.DeveloperName = 'acme__New_Business'",
  "SELECT Id, (SELECT Line__c.Name FROM Lines__r) FROM Order_Form__c", "SELECT Id, (SELECT Name, Line__c.Product__r.Name FROM Lines__r WHERE Line__c.Qty__c > 1) FROM Order_Form__c", "SELECT Id FROM Lead WHERE DAY_ONLY(CreatedDate) = TODAY", "SELECT Id FROM Opportunity WHERE IsWon = 1", "SELECT Opportunity.Name, Opportunity.Owner.Name FROM OpportunityLineItem WHERE Opportunity.StageName = 'Closed Won'",
  "select id, name from account where website like '%acme.com%' order by createddate desc limit 1",
];

/** Queries whose values a step fills in, in the ways planners write one. */
const FILLED = [
  "SELECT Id FROM Account WHERE CreatedDate > {{since}}T00:00:00Z", "SELECT Id FROM Opportunity WHERE CloseDate >= {{year}}-01-01", "SELECT Id FROM Opportunity WHERE CloseDate >= 2026-{{month}}-01", "SELECT Id FROM Opportunity WHERE Amount > USD{{min}}", "SELECT Id FROM Opportunity WHERE Amount > -{{min}}", "SELECT Id FROM Opportunity WHERE CloseDate = LAST_N_{{unit}}:3", "SELECT Id FROM Opportunity WHERE CloseDate = LAST_N_DAYS:{{days}}", "SELECT Id FROM Account WHERE Name = {{quoted_name}}", "SELECT Id FROM Account WHERE Id = {{quoted_id}}", "SELECT Id FROM Account WHERE Website LIKE {{pattern}}",
  "SELECT Id FROM Account WHERE Website LIKE '%{{domain}}%'", "SELECT Id FROM Account WHERE Id IN ({{ids}})", "SELECT Id FROM Account WHERE Id IN {{ids}}", "SELECT Id FROM Account WHERE Id IN ({','.join(ids)})", "SELECT Id FROM Account WHERE Id IN ('{\"','\".join(ids)}')", "SELECT Id FROM Account WHERE Id IN :ids", "SELECT Id FROM Account WHERE Name = :name", "SELECT Id FROM Account WHERE Name = '%s'", "SELECT Id FROM Account WHERE Name = '<company name>'", "SELECT Id FROM Account WHERE Website = domain", "SELECT Id FROM Account WHERE Website = COMPANY_DOMAIN", "SELECT Id FROM Account WHERE Website = Domain LIMIT N", "SELECT Id FROM Account WHERE Id IN (Ids)", "SELECT Id FROM Account WHERE Id IN Ids", "SELECT Id FROM Account WHERE Website = the company's domain", "SELECT Id FROM Account WHERE Website = node 2's domain AND Type = 'Customer'", "SELECT Id FROM Account WHERE OwnerId = '[owner id]'", "SELECT Id FROM Account WHERE OwnerId = 'OWNER_ID'", "SELECT Id FROM Account WHERE OwnerId = '005{{rest}}'",
  "SELECT {{fields}} FROM Account WHERE Id = '{{id}}'", "SELECT Id, {{more}} FROM {{object}} WHERE {{conditions}}", "SELECT Id FROM Account WHERE IsDeleted = false {{extra}} ORDER BY {{sort}} LIMIT {{n}}", "SELECT Id FROM Account WHERE NOT <condition>", "SELECT FIELDS(ALL) FROM Account LIMIT {{n}}", "SELECT Id {{more_fields}} Name FROM Account", "SELECT Id FROM Account {{where}} Name = 'a'", "SELECT Id FROM Account WHERE Name = 'a' {{and}} Phone = 'b'", "SELECT Id FROM Account WHERE {{field}} = 'x' AND Name {{op}} 'y'",
  "SELECT Id FROM Opportunity WHERE CloseDate <TODAY AND CloseDate >LAST_MONTH", "SELECT Id FROM Opportunity WHERE Amount <5000 AND (Amount >{{min}})",
];

test("the plan check passes every valid query, and simulated Salesforce never says Salesforce refuses one", () => {
  const written = [...Object.values(REFERENCE).flat(), ...EVERYDAY];
  expect(written.length).toBeGreaterThanOrEqual(100);
  expect(new Set(written).size).toBe(written.length);
  for (const query of [...written, ...FILLED]) expect([query, errors(lookup(query))]).toEqual([query, []]);
  for (const query of written) expect([query, soqlProblems(parseSoql(query)).map((e) => e.message)]).toEqual([query, []]);
});

test("the plan check passes a correct CRM or message step however the plan words it", () => {
  const sf = (inputs: string, action = "create-object", name = "Create task") => `Tool (clay_action): ${name}, \`${action}\`; inputs: ${inputs}; outputs: \`$.result.id\``;
  for (const step of [
    // Salesforce IDs: pinned, described, or written out.
    ...["{{owner}}", "$.owner_id", "owner.Id", "owner Id from node 4", "the account owner's Id", "$.result.records[0].Owner.Id", "{{account.owner_email_id}}", "005000000000001AAA", "\"{{owner}}\"", "Pick the account → owner", "`from node 4`"].map((v) => sf(`\`object_type: Task\`, \`object_fields|OwnerId: ${v.replaceAll("`", "")}\``)),
    sf("`object_fields\\|OwnerId = owner.Id`, `object_fields\\|WhatId = account.Id`"), sf("`object_type: Lead`, `object_fields|Company: {{company}}`, `object_fields|OwnerId: {{new_owner}}`"), sf("`recordId: $.account`, `object_type: Account`, `object_fields|OwnerId: {{owner}}`", "update-object"), sf("`object_type: User`, `dynamicFields|Email: riley@demo.example`, `exact_match: true`", "salesforce-lookup-record-v2"), sf("`object_type: Opportunity`, `object_fields|RecordTypeId: record type Id from node 2`"),
    // Slack: any recipient a step finds, whatever its variable is called.
    ...["`recipientType: email`, `recipient: $.owner_email`", "`recipientType: email`, `recipient: {{ae}}`", "`recipientType: email`, `recipient: the AE's address from node 3`", "`recipientType: email`, `recipient: riley@demo.example`", "`recipientType: id`, `recipient: $.result.id`", "`recipientType: id`, `recipient: {{email_lookup.id}}`", "`recipientType: id`, `recipient: $.slack_user_by_email`", "`recipientType: id`, `recipient: U0123ABCDE`", "`recipientType: email`, `recipient: USEREMAIL`", "`recipientType` id, recipient, `summary`", "recipient, `summary`"].map((x) => sf(x, "slack-send-message-to-dm", "Send DM")),
    "Code: Confirm sends; inputs: `$.messages`, `$.result.wasSent` of `slack-send-message-to-dm`; outputs: `$.to_write`", "Code: Build the message for `slack-send-message-to-dm`; outputs: `$.recipient`, `$.summary`", "Tool (clay_action): Find Slack user, `slack-lookup-user-by-email`; its id goes to `slack-send-message-to-dm`; outputs: `$.result.id`",
    // HubSpot and Outreach.
    ...["9001", "{{owner}}", "$.result.id", "owner id from hubspot-find-owner", "{{owner_by_email}}"].map((v) => sf(`\`objectTypeId: 0-27\`, \`fields|hs_task_subject: Review\`, \`fields|hubspot_owner_id: ${v}\``, "hubspot-create-object")), sf("`objectTypeId: 0-2`, `fields|domain: {{domain}}`, `limit: 5`", "hubspot-lookup-object", "Find company"), sf("`email: riley@demo.example`", "hubspot-find-owner", "Find owner"),
    ...["4", "$.result.id", "{{mailbox.userId}}", "the mailbox's user id"].map((v) => sf(`\`subject_id: 12\`, \`owner_id: ${v}\``, "outreach-create-task")),
    // Other CRMs have their own IDs: an address or a number may be right there.
    sf("`object_fields|OwnerId: riley@demo.example`, `recordId: 42`", "activecampaign-create-object"), sf("`object_fields|OwnerId: riley@demo.example`", "dynamics-365-create-object"), "Tool (clay_action): Create the Dynamics record, `create-object`; inputs: `object_fields|OwnerId: riley@demo.example`", sf("`recordId: 4211`, `fields|hubspot_owner_id: 9001`", "hubspot-update-object"),
  ]) expect([step, errors(step)]).toEqual([step, []]);
});

test("the plan check never refuses text that isn't the query the step runs", () => {
  const good = "`SELECT Id FROM Account WHERE Website LIKE '%acme.com%'`";
  for (const nodes of [
    ["Code: Read the warehouse; runs `SELECT DISTINCT owner, count(*) FROM crm.salesforce_accounts a JOIN crm.users u ON a.owner = u.id;` on the Salesforce export"], ["Tool (clay_action): Query Snowflake, `snowflake-query`; inputs: `SELECT * FROM salesforce.account WHERE name ILIKE 'a%'`"], ["Code: Build the SOQL; outputs: `$.query`; `SELECT Id FROM Account WHERE Id IN ({','.join(ids)})`"], ["Code: Build the SOQL; outputs: `$.query`; from `SELECT * FROM Account`"],
    ["Tool (clay_action): Find it, `salesforce-lookup-via-soql`; `Select one owner from the list`; `$.query` of node 2"], ["Tool (clay_action): Find it, `salesforce-lookup-via-soql`; `soql_query: {{query}}`"], [`Tool (clay_action): Find it, \`salesforce-lookup-via-soql\`; ${good}, not \`SELECT * FROM Account\``], [`Tool (clay_action): Find it, \`salesforce-lookup-via-soql\`; ${good}; a report in the CRM uses \`SELECT * FROM Account\``], ["Tool (clay_action): Find it, `salesforce-lookup-via-soql`; `SELECT DISTINCT id FROM analytics.accounts`"],
    ...["don't use `SELECT * FROM Account`", "do not send `SELECT * FROM Account`", "`SELECT * FROM Account` isn't allowed", "`SELECT * FROM Account` is not valid SOQL", "`SELECT * FROM Account` would fail"].map((x) => [`Tool (clay_action): Find it, \`salesforce-lookup-via-soql\`; the query of node 2; ${x}`]),
    ["Tool (clay_action): Find it, `salesforce-lookup-via-soql`; `$.query` of node 2, never `SELECT * FROM Account`"], ["Agent: Judge fit; the SOQL `SELECT * FROM Account` ran in node 1"],
  ]) expect([nodes, errors(...nodes)]).toEqual([nodes, []]);
});
