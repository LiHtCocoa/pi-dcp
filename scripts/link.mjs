import { readFileSync, writeFileSync } from "node:fs";

// Isolate Dafny's Euclidean modulo setting from other Pi extensions.
const source = readFileSync("build/core.js", "utf8").replaceAll("\r\n", "\n");
const dependency = "require('bignumber.js')";
if (!source.includes(dependency)) throw Error("Unexpected Dafny runtime");
writeFileSync(
  "build/core.cjs",
  source.replace(dependency, dependency + ".clone()") +
    "\nmodule.exports = { ..._module, D: _module.__default, Seq: _dafny.Seq, Tuple: _dafny.Tuple, BigNumber };\n",
);
