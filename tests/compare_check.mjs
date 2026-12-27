// Reads {pairs, roads} on stdin and prints the online demo's comparison of them.
import { readFileSync } from "node:fs";
import { compare } from "../web/src/backend/compare.ts";

const { pairs, roads } = JSON.parse(readFileSync(0, "utf8"));
console.log(JSON.stringify(compare(pairs, roads)));
