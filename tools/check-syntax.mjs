/**
 * Syntax check for all .mjs files in scripts/, tests/, and tools/.
 */
import { readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = resolve(import.meta.dirname, "..");
const DIRS = ["scripts", "tests", "tools"];

function collectMjs(dir, out = []) {
  const full = join(ROOT, dir);
  let entries;
  try {
    entries = readdirSync(full);
  } catch {
    return out;
  }
  for (const name of entries) {
    const abs = join(full, name);
    const st = statSync(abs);
    if (st.isDirectory()) collectMjs(join(dir, name), out);
    else if (name.endsWith(".mjs")) out.push(abs);
  }
  return out;
}

const files = DIRS.flatMap((d) => collectMjs(d));
let failed = 0;

for (const file of files) {
  const res = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (res.status !== 0) {
    failed++;
    console.error(`Syntax error in ${file}:\n${res.stderr}`);
  }
}

if (failed > 0) {
  console.error(`Syntax check failed for ${failed} file(s).`);
  process.exit(1);
}

console.log(`Syntax check passed for ${files.length} .mjs file(s).`);
