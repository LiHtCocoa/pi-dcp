import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

function count(directory) {
  let total = 0;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      total += count(path);
      continue;
    }
    const source = readFileSync(path, "utf8");
    const lines = source.split("\n").length - Number(!source || source.endsWith("\n"));
    console.log(String(lines).padStart(5), path);
    total += lines;
  }
  return total;
}

console.log(count("src"), "total");
