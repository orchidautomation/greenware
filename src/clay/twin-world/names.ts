/**
 * The vocabulary of the realistic twin workspace. Every company, person and address is assembled from these lists and
 * belongs to nobody: company names join two word halves, and every domain is under the reserved `.example`.
 */

export const HEADS = "Brindle Corvane Dapplin Eldrivar Fennoral Garrivar Hollivan Iverlan Jossamer Kelder Lorrim Marrik Nettrin Orrin Pellwick Quarrin Rushen Saltrin Tarnivel Umbrell Vessaly Wexlin Yarrel Zephrin Aldivar Brannoc Cindrel Dunvar Eskel Farrivel Gildern Haskivar Inglivar Jundar Kestrin Lathvar Mossivel Norrivan Osmivar Pindral".split(" ");
export const TAILS = "bank brook crest dale field ford gate grove haven holt land ley march mere mont more port ridge rock shaw stead stone vale wick worth".split(" ");

/** What the company's industry adds to its name. */
export const SUFFIXES: Record<string, string[]> = {
  "Medical Equipment Manufacturing": ["Medical Devices", "Surgical", "Diagnostics", "Imaging"],
  "Environmental Services": ["Environmental", "Water Testing", "Remediation", "Air Quality"],
  "Facilities Services": ["Facilities", "Building Services", "Maintenance Group", "Property Care"],
  Construction: ["Construction", "Builders", "Contracting", "Civil Works"],
  "Software Development": ["Software", "Labs", "Systems"],
  "Financial Services": ["Capital", "Lending", "Advisors"],
  Retail: ["Outfitters", "Home Stores", "Trading"],
  "Higher Education": ["College", "Institute"],
  "Truck Transportation": ["Freight", "Haulage"],
  "Food and Beverage Manufacturing": ["Foods", "Bakery Supply"],
  Insurance: ["Mutual", "Assurance"],
  Hospitality: ["Hotels", "Resorts"],
};

export const FIRST_NAMES = "Adaeze Bram Carys Dov Elif Farid Greta Hana Imran Joss Kofi Lena Mateo Nadia Oskar Priya Quinn Rosa Soren Tamsin Umar Vera Wes Xenia Yusuf Zola Amara Bastian Chidi Delphine Emeka Freya Gael Hollis Ines Jarek Keiko Linus Mirela Noor".split(" ");
export const LAST_NAMES = "Abara Bellweather Castane Dremmel Eastlake Fairbrook Gunnerson Hartigan Isaksen Jaworek Kestrel Lindqvist Mbeki Norling Okonjo Petrov Quennell Rosales Sundaram Thackery Ulvaeus Vantongeren Whitlock Xiong Yamada Zielinski Arkwright Birdsong Copperfield Dunaway".split(" ");
