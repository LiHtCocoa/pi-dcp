import { readFileSync, readdirSync } from "node:fs";

// Physical lines, including comments and whitespace. Do not mix generated JS with sources.
function lines(...paths) {
  return paths.reduce((n, path) => {
    const text = readFileSync(path, "utf8");
    return n + (text.match(/\n/g)?.length ?? 0) + Number(!!text && !text.endsWith("\n"));
  }, 0);
}
function tree(dir) {
  return lines(
    ...readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile())
      .map((f) => `${f.parentPath}/${f.name}`),
  );
}
const src = tree("src"),
  kernel = lines("kernel/Core.dfy", "kernel/Economics.dfy", "kernel/Kernel.dfy");
console.table({
  src,
  kernel,
  handwrittenRuntime: src + kernel,
  proof: lines("kernel/Proofs.dfy", "kernel/EconomicsProofs.dfy"),
  demo: lines("kernel/Demo.dfy"),
  tests: tree("test"),
  scripts: tree("scripts"),
  generatedRuntime: lines("build/core.cjs"),
});
