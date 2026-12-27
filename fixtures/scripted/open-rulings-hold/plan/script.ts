// The open-rulings plan, where one recommendation is to hold records: "as recommended" can't settle that one.
import { readFileSync, writeFileSync } from "node:fs";

await import("../../open-rulings/plan/script.ts");
const plain = "Leave its similar companies out of the list";
const text = readFileSync("prereqs.json", "utf8");
if (!text.includes(plain)) throw new Error("open-rulings no longer has the option this scenario changes");
writeFileSync("prereqs.json", text.replace(plain, "Hold it, and tell nobody until an owner is set"));
