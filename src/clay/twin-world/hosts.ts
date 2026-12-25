/** Whose site a host is, so that `https://app.acme.example/pricing` counts as acme.example. */

/** Second parts of country endings, as in co.uk. The list in knowledge/synthesis/07-handoffs-graph.md, and asso.fr. */
const SECOND = new Set(["ac", "asso", "co", "com", "edu", "go", "gob", "gov", "gouv", "ltd", "me", "ne", "net", "nom", "or", "org", "plc", "sch"]);
/** Hosts that give each of their customers a name under them, so two names there are two companies. */
const SHARED = new Set([
  "azurewebsites.net", "blogspot.com", "br.com", "carrd.co", "cloudfront.net", "co.com", "de.com", "eu.com", "firebaseapp.com", "fly.dev", "framer.website", "github.io", "gitlab.io", "herokuapp.com", "hubspotpagebuilder.com",
  "jimdofree.com", "myshopify.com", "netlify.app", "notion.site", "onrender.com", "pages.dev", "square.site", "squarespace.com", "substack.com", "tumblr.com", "uk.com", "us.com", "vercel.app", "web.app", "webflow.io", "weebly.com",
  "wixsite.com", "wordpress.com", "workers.dev",
]);

/** The host of an address or a domain, in lower case; null when the text is neither, an email included. */
export function hostOf(text: string): string | null {
  const host = text.trim().toLowerCase().replace(/^(?:[a-z][a-z0-9+.-]*:)?\/\//, "").replace(/[/?#].*$/, "").replace(/:\d+$/, "").replace(/\.$/, "");
  return /^(?:[a-z0-9_-]+\.)+(?:[a-z]{2,}|xn--[a-z0-9-]+)$/.test(host) ? host : null;
}

/** The host and each domain above it, longest first: app.acme.example, then acme.example. */
export function domainsOf(host: string): string[] {
  const parts = host.split(".");
  return parts.slice(0, -1).map((_, i) => parts.slice(i).join("."));
}

/** The company's own domain: one name before the ending. Null for an ending alone, such as co.uk or weebly.com. */
export function siteOf(host: string): string | null {
  const parts = host.split(".");
  const last = parts.slice(-2).join(".");
  const ending = SHARED.has(last) || (parts.at(-1)!.length === 2 && SECOND.has(parts.at(-2)!)) ? 2 : 1;
  return parts.length > ending ? parts.slice(-ending - 1).join(".") : null;
}
