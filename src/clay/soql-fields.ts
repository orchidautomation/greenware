/**
 * The standard fields Salesforce publishes for the objects a handoff reads, by type: its Object Reference, API 67.0
 * (developer.salesforce.com/docs/get_document_content/object_reference/sforce_api_objects_<object>.htm/en-us/264.0, read
 * 2026-12-25). `ref` names the object a field points to when it is one of these; `Name` is what Salesforce answers from
 * when that can be more than one object, such as a lead's owner, a user or a queue. A client's own fields end in `__c`
 * and are never listed. `unfiltered` fields can't be filtered or sorted; `compound` ones can only be selected.
 */
export type FieldType = "id" | "ref" | "text" | "picklist" | "multi" | "number" | "date" | "datetime" | "boolean" | "unfiltered" | "compound";

const PUBLISHED: Record<string, Partial<Record<FieldType, string>>> = {
  Account: {
    ref: "ActivityMetricId ActivityMetricRollupId ConnectionReceivedId ConnectionSentId MasterRecordId:Account OperatingHoursId OwnerId:User ParentId:Account PersonActionCadenceAssigneeId:Name PersonActionCadenceId PersonIndividualId RecordTypeId:RecordType PersonContactId PersonReportsToId:Contact",
    text: "AccountNumber BillingCity BillingCountry BillingPostalCode BillingState BillingStreet CommerceCustomerReference CommerceGroupReference CommerceOrganizationReference DunsNumber Fax Jigsaw JigsawCompanyId NaicsCode NaicsDesc Name Phone PhotoUrl ShippingCity ShippingCountry ShippingPostalCode ShippingState ShippingStreet Sic SicDesc Site TickerSymbol Tradestyle Website YearStarted FirstName LastName MiddleName PersonAssistantName PersonAssistantPhone PersonDepartment PersonEmail PersonEmailBouncedReason PersonHomePhone PersonMailingState PersonMailingStreet PersonMobilePhone PersonOtherState PersonOtherPhone PersonOtherStreet PersonTitle Suffix",
    picklist: "AccountSource BillingCountryCode BillingGeocodeAccuracy BillingStateCode CleanStatus Industry Ownership PersonActionCadenceState Rating Salutation ShippingCountryCode ShippingGeocodeAccuracy ShippingStateCode Type PersonGenderIdentity PersonLeadSource PersonMailingStateCode PersonOtherStateCode PersonPronouns",
    number: "AnnualRevenue BillingLatitude BillingLongitude NumberOfEmployees ShippingLatitude ShippingLongitude PersonMailingLatitude PersonMailingLongitude PersonOtherLatitude PersonOtherLongitude",
    date: "LastActivityDate PersonBirthDate",
    datetime: "LastReferencedDate LastViewedDate PersonScheduledResumeDateTime PersonEmailBouncedDate",
    boolean: "IsBuyer IsCustomerPortal IsPartner IsPersonAccount PersonHasOptedOutOfEmail",
    unfiltered: "ChannelProgramLevelName ChannelProgramName Description IsPriorityRecord PersonMailingGeocodeAccuracy",
    compound: "BillingAddress ShippingAddress PersonMailingAddress",
  },
  Case: {
    ref: "AccountId:Account AssetWarrantyID BusinessHoursId CommunityId ConnectionReceivedId ConnectionSentId ContactId:Contact MasterRecordId:Case OwnerId:Name ParentId:Case QuestionId RecordTypeId:RecordType ServiceContractId SourceId",
    text: "CaseNumber ContactEmail ContactFax ContactMobile ContactPhone CreatorFullPhotoUrl CreatorName CreatorSmallPhotoUrl Subject SuppliedCompany SuppliedEmail SuppliedName SuppliedPhone",
    picklist: "Language Origin Priority Reason Status Type",
    datetime: "ClosedDate LastReferencedDate LastViewedDate SlaStartDate StopStartDate",
    boolean: "HasCommentsUnreadByOwner HasSelfServiceComments IsClosed IsClosedOnCreate IsDeleted IsEscalated IsSelfServiceClosed IsStopped IsVisibleInSelfService",
    unfiltered: "Comments Description FeedItemId",
  },
  Contact: {
    ref: "AccountId:Account ActionCadenceAssigneeId ActionCadenceId ActivityMetricId ActivityMetricRollupId ConnectionReceivedId ConnectionSentId IndividualId MasterRecordId:Contact OwnerId:User RecordTypeId:RecordType ReportsToId:Contact",
    text: "AssistantName AssistantPhone CommerceCustomerReference CommerceGroupReference CommerceOrganizationReference Department Email EmailBouncedReason Fax FirstName HomePhone Jigsaw JigsawContactId LastName MailingCity MailingCountry MailingPostalCode MailingState MailingStreet MiddleName MobilePhone Name OtherCity OtherCountry OtherPhone OtherPostalCode OtherState OtherStreet Phone PhotoUrl Suffix Title",
    picklist: "ActionCadenceState CleanStatus ContactSource DepartmentGroup GenderIdentity LeadSource MailingCountryCode MailingGeocodeAccuracy MailingStateCode OtherCountryCode OtherGeocodeAccuracy OtherStateCode Pronouns Salutation TitleType",
    multi: "BuyerAttributes",
    number: "ActiveTrackerCount MailingLatitude MailingLongitude OtherLatitude OtherLongitude",
    date: "Birthdate LastActivityDate",
    datetime: "EmailBouncedDate FirstCallDateTime FirstEmailDateTime LastReferencedDate LastViewedDate ScheduledResumeDateTime",
    boolean: "CanAllowPortalSelfReg DoNotCall HasOptedOutOfEmail HasOptedOutOfFax IsDeleted IsEmailBounced IsPersonAccount",
    unfiltered: "Description IsPriorityRecord",
    compound: "MailingAddress OtherAddress",
  },
  Lead: {
    ref: "ActionCadenceAssigneeId ActionCadenceId ActivityMetricId ActivityMetricRollupId ConvertedAccountId:Account ConvertedContactId:Contact ConvertedOpportunityId:Opportunity ConnectionReceivedId ConnectionSentId DandBCompanyId IndividualId MasterRecordId:Lead OwnerId:Name PartnerAccountId RecordTypeId:RecordType ScoreIntelligenceId",
    text: "City Company CompanyDunsNumber Country Email EmailBouncedReason Fax FirstName Jigsaw JigsawContactId LastName MiddleName MobilePhone Name Phone PhotoUrl PostalCode State Street Suffix Title Website",
    picklist: "ActionCadenceState CleanStatus CountryCode CurrencyIsoCode Division ExportStatus GeocodeAccuracy GenderIdentity Industry LeadSource Pronouns Rating Salutation StateCode Status",
    number: "ActiveTrackerCount AnnualRevenue Latitude Longitude NumberOfEmployees",
    date: "ConvertedDate LastActivityDate",
    datetime: "EmailBouncedDate FirstCallDateTime FirstEmailDateTime LastReferencedDate LastViewedDate ScheduledResumeDateTime",
    boolean: "HasOptedOutOfEmail HasOptedOutOfFax IsConverted IsDeleted IsUnreadByOwner",
    unfiltered: "Description IsPriorityRecord",
    compound: "Address",
  },
  Name: {
    ref: "ProfileId UserRoleId",
    text: "Alias Email FirstName LastName MiddleName Name Phone Suffix Title Username",
    picklist: "Type UserRole",
    datetime: "LastReferencedDate LastViewedDate",
    boolean: "IsActive",
  },
  Opportunity: {
    ref: "AccountId:Account ActivityMetricId ActivityMetricRollupId CampaignId ConnectionReceivedId ConnectionSentId ContactId ContractId LastAmountChangedHistoryId LastCloseDateChangedHistoryId OwnerId:User PartnerAccountId Pricebook2Id PricebookId RecordTypeId:RecordType SyncedQuoteID Territory2Id",
    text: "Fiscal Name NextStep",
    picklist: "CurrencyIsoCode ExportStatus ForecastCategory ForecastCategoryName LeadSource StageName Type",
    number: "AgeInDays Amount ExpectedRevenue FiscalQuarter FiscalYear IqScore LastActivityInDays LastStageChangeInDays Probability PushCount TotalOpportunityQuantity",
    date: "CloseDate LastActivityDate",
    datetime: "LastReferencedDate LastStageChangeDate LastSyncTime LastViewedDate",
    boolean: "HasOpportunityLineItem IsClosed IsDeleted IsExcludedFromTerritory2Filter IsPrivate IsSplit IsWon",
    unfiltered: "Description HasOpenActivity HasOverdueTask IsPriorityRecord",
  },
  RecordType: {
    ref: "BusinessProcessId",
    text: "Description DeveloperName Name NamespacePrefix",
    picklist: "SobjectType",
    boolean: "IsActive IsPersonType",
  },
  Task: {
    ref: "AccountId:Account ConnectionReceivedId ConnectionSentId OwnerId:Name RecurrenceActivityId WhatId:Name WhoId:Name",
    text: "CallDisposition CallObject Subject",
    picklist: "CallType Priority RecurrenceInstance RecurrenceMonthOfYear RecurrenceRegeneratedType RecurrenceTimeZoneSidKey RecurrenceType Status TaskSubtype Type",
    number: "CallDurationInSeconds RecurrenceDayOfMonth RecurrenceDayOfWeekMask RecurrenceInterval WhatCount WhoCount",
    date: "ActivityDate RecurrenceEndDateOnly RecurrenceStartDateOnly",
    datetime: "CompletedDateTime ReminderDateTime",
    boolean: "IsArchived IsClosed IsHighPriority IsRecurrence IsReminderSet IsVisibleInSelfService",
    unfiltered: "Description TaskWhoIds",
  },
  User: {
    ref: "AccountId:Account CallCenterId ContactId:Contact DelegatedApproverId IndividualId ManagerId:User ProfileId UserRoleId",
    text: "AboutMe Alias BadgeText BannerPhotoUrl City CommunityNickname CompanyName Country CurrentStatus Department Division Email EmployeeNumber Extension Fax FederationIdentifier FirstName FullPhotoUrl LastName MediumBannerPhotoUrl MiddleName MobilePhone Name Phone PostalCode SenderEmail SenderName Signature SmallBannerPhotoUrl SmallPhotoUrl State Street Suffix Title Username WirelessEmail",
    picklist: "CountryCode DefaultCurrencyIsoCode DefaultDivision DefaultGroupNotificationFrequency DigestFrequency EmailEncodingKey EndDay GeocodeAccuracy LanguageLocaleKey LocaleSidKey Manager PortalRole StartDay StateCode TimeZoneSidKey UserType",
    number: "JigsawImportLimitOverride Latitude Longitude NumberOfFailedLogins",
    date: "SuAccessExpirationDate",
    datetime: "LastLoginDate LastReferencedDate LastViewedDate OfflineTrialExpirationDate PasswordExpirationDate",
    boolean: "EmailPreferencesAutoBcc ForecastEnabled HasUserVerifiedEmail HasUserVerifiedPhone IsActive IsPartner IsPortalEnabled IsPortalSelfRegistered IsPrmSuperUser IsProfilePhotoActive ReceivesAdminInfoEmails ReceivesInfoEmails",
    compound: "Address",
  },
};

/** Fields every object has (Object Reference, "System Fields"); of these, Name has only `Id` (the SOQL reference reads `Who.Id`). User's own preferences and permissions are booleans, matched by prefix. */
const SYSTEM: Partial<Record<FieldType, string>> = { id: "Id", ref: "CreatedById:User LastModifiedById:User", datetime: "CreatedDate LastModifiedDate SystemModstamp", boolean: "IsDeleted" };

export interface PublishedField {
  name: string;
  type: FieldType;
  /** For a `ref`: the object it points to, when it is one of the published ones. */
  to?: string;
}

const FIELDS = new Map(Object.entries(PUBLISHED).map(([object, own]) => {
  const all = new Map<string, PublishedField>();
  for (const [type, names] of [...Object.entries(own), ...(object === "Name" ? [["id", "Id"]] : Object.entries(SYSTEM))]) {
    for (const [name, to] of names!.split(" ").map((x) => x.split(":"))) all.set(name!.toLowerCase(), { name: name!, type: type as FieldType, ...(to ? { to } : {}) });
  }
  return [object.toLowerCase(), { object, all }];
}));

/** The published object of that name in any letter case, or undefined for one this file doesn't list. */
export const publishedObject = (name: string): string | undefined => (name.toLowerCase() === "name" ? undefined : FIELDS.get(name.toLowerCase())?.object);

export function publishedField(object: string, name: string): PublishedField | undefined {
  if (object === "User" && /^User(?:Preferences|Permissions)\w+$/i.test(name)) return { name, type: "boolean" };
  return FIELDS.get(object.toLowerCase())?.all.get(name.toLowerCase());
}
