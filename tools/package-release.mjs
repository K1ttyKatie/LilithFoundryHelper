/**
 * Clean release packager for lilith-helper-module.
 * - Runs unit tests and syntax checks.
 * - Stages ONLY runtime module files (never .agents/, Individual_Scripts/, tests/, tools/, or releases/).
 * - Runs skill module_tool.py check and audit_api.py --strict if present.
 * - Builds releases/lilith-helper-module.zip with module files nested under lilith-helper-module/.
 */
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = resolve(import.meta.dirname, "..");
const MANIFEST = JSON.parse(readFileSync(join(ROOT, "module.json"), "utf8"));
const MODULE_ID = MANIFEST.id;
const RUNTIME_ENTRIES = ["module.json", "scripts", "styles", "templates", "lang", "assets", "icons"];
const COMPANION_ENTRIES = ["package.json", "server.mjs", "youtube-extractor.mjs", "start-companion.bat", "README.md"];
const SKILL_SCRIPTS = join(ROOT, ".agents", "skills", "foundry-v14-pf2e-module-engineer", "scripts");

function run(cmd, args, label) {
  const res = spawnSync(cmd, args, { cwd: ROOT, encoding: "utf8", stdio: "pipe" });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  if (res.status !== 0) {
    throw new Error(`${label} failed with exit code ${res.status}`);
  }
}

console.log(`=== Packaging ${MODULE_ID} v${MANIFEST.version} ===`);

// 1. Syntax & unit tests
run(process.execPath, ["tools/check-syntax.mjs"], "Syntax check");
run(process.execPath, ["--test", "tests/*.test.mjs"], "Unit tests");

// 2. Stage clean runtime files
const tempBase = mkdtempSync(join(tmpdir(), `${MODULE_ID}-stage-`));
const stageDir = join(tempBase, MODULE_ID);
mkdirSync(stageDir, { recursive: true });

try {
  for (const entry of RUNTIME_ENTRIES) {
    const src = join(ROOT, entry);
    if (existsSync(src)) {
      cpSync(src, join(stageDir, entry), { recursive: true });
    }
  }

  // Stage bundled local YouTube companion source files (excluding node_modules and test)
  const companionSrc = join(ROOT, "companion");
  if (existsSync(companionSrc)) {
    const companionDest = join(stageDir, "companion");
    mkdirSync(companionDest, { recursive: true });
    for (const file of COMPANION_ENTRIES) {
      const srcFile = join(companionSrc, file);
      if (existsSync(srcFile)) {
        cpSync(srcFile, join(companionDest, file));
      }
    }
  }

  // 3. Validate with Foundry v14 skill tools if available locally
  const moduleTool = join(SKILL_SCRIPTS, "module_tool.py");
  const auditTool = join(SKILL_SCRIPTS, "audit_api.py");
  const releasesDir = join(ROOT, "releases");
  mkdirSync(releasesDir, { recursive: true });
  const zipPath = join(releasesDir, `${MODULE_ID}.zip`);
  if (existsSync(zipPath)) rmSync(zipPath);

  if (existsSync(moduleTool)) {
    run("python", [moduleTool, "check", stageDir], "Foundry module_tool check");
  }
  if (existsSync(auditTool)) {
    run("python", [auditTool, "--strict", stageDir], "Foundry v14 API strict audit");
  }

  // 4. Build ZIP (use module_tool.py build if present, otherwise Python zipfile fallback)
  if (existsSync(moduleTool)) {
    run("python", [moduleTool, "build", stageDir, zipPath], "Build release ZIP");
  } else {
    const pyZip = [
      "import zipfile, pathlib, sys",
      "src = pathlib.Path(sys.argv[1])",
      "out = pathlib.Path(sys.argv[2])",
      "with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as zf:",
      "    for p in sorted(src.rglob('*')):",
      "        if p.is_file(): zf.write(p, (pathlib.Path(src.name) / p.relative_to(src)).as_posix())"
    ].join("\n");
    run("python", ["-c", pyZip, stageDir, zipPath], "Fallback ZIP creation");
  }

  // Ensure bundled companion/ files are present in the final ZIP (module_tool.py only packs standard Foundry dirs)
  const companionStage = join(stageDir, "companion");
  if (existsSync(companionStage)) {
    const pyAppendCompanion = [
      "import zipfile, pathlib, sys",
      "stage = pathlib.Path(sys.argv[1])",
      "out = pathlib.Path(sys.argv[2])",
      "comp = stage / 'companion'",
      "with zipfile.ZipFile(out, 'a', zipfile.ZIP_DEFLATED) as zf:",
      "    existing = set(zf.namelist())",
      "    for p in sorted(comp.rglob('*')):",
      "        if p.is_file():",
      "            arc = (pathlib.Path(stage.name) / p.relative_to(stage)).as_posix()",
      "            if arc not in existing: zf.write(p, arc)"
    ].join("\n");
    run("python", ["-c", pyAppendCompanion, stageDir, zipPath], "Bundle companion/ into release ZIP");
  }

  const hash = createHash("sha256").update(readFileSync(zipPath)).digest("hex");
  console.log(`\nRelease archive ready: ${zipPath}`);
  console.log(`SHA-256: ${hash}`);
} finally {
  rmSync(tempBase, { recursive: true, force: true });
}
