import { parentPort } from "node:worker_threads";

// Fixed code only: no eval, Function, dynamic imports or host-object access from the pattern.
parentPort.on("message", ({ source, pattern, flags, maxChars }) => {
  try {
    const regex = new RegExp(pattern, flags);
    if (!regex.global) {
      const match = regex.exec(source);
      if (!match) return parentPort.postMessage({ code: "no_match" });
      if (match[0].length > maxChars) return parentPort.postMessage({ code: "output_limit" });
      return parentPort.postMessage({ text: match[0] });
    }
    const parts = [];
    let chars = 0;
    for (const match of source.matchAll(regex)) {
      chars += match[0].length + (parts.length ? 1 : 0);
      if (chars > maxChars || parts.length >= 100_000) {
        return parentPort.postMessage({ code: "output_limit" });
      }
      parts.push(match[0]);
    }
    parentPort.postMessage(parts.length ? { text: parts.join("\n") } : { code: "no_match" });
  } catch {
    parentPort.postMessage({ code: "invalid_regex" });
  }
});
