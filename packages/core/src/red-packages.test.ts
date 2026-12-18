import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// The test scripts of the root package.json run on a small workspace with the shape of this repository: daemon and site
// depend on core. A red package does not hide the result of a later package, and the end of the run names each red one.

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const MANIFEST = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { packageManager: string; scripts: Record<string, string> };

let folder = "";
afterEach(() => rmSync(folder, { recursive: true, force: true }));

/** Runs a root script on a workspace whose packages end with the given exit codes. A package with no code has no such script. */
function run(script: "test" | "test:windows", exits: { core: number; daemon: number; site: number | undefined }): { status: number | null; output: string; summary: string } {
  folder = mkdtempSync(join(tmpdir(), "red-packages-"));
  const write = (file: string, text: string): void => writeFileSync(join(folder, file), text);
  write("package.json", JSON.stringify({ name: "fixture", private: true, type: "module", packageManager: MANIFEST.packageManager, scripts: { [script]: MANIFEST.scripts[script] } }));
  write("pnpm-workspace.yaml", 'packages:\n  - "packages/*"\n');
  cpSync(join(ROOT, "scripts"), join(folder, "scripts"), { recursive: true });
  for (const [name, code] of Object.entries(exits)) {
    mkdirSync(join(folder, "packages", name), { recursive: true });
    write(`packages/${name}/t.cjs`, `console.log("ran ${name}"); process.exitCode = ${code ?? 0};`);
    write(
      `packages/${name}/package.json`,
      JSON.stringify({ name: `@fixture/${name}`, version: "1.0.0", scripts: code === undefined ? {} : { [script]: "node t.cjs" }, dependencies: name === "core" ? {} : { "@fixture/core": "workspace:*" } }),
    );
  }
  const summaryFile = join(folder, "step-summary.md");
  writeFileSync(summaryFile, "");
  // One command line with a shell: on Windows, pnpm can be a .cmd file.
  const result = spawnSync(`pnpm install --offline --no-frozen-lockfile && pnpm run ${script}`, {
    cwd: folder,
    shell: true,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, GITHUB_STEP_SUMMARY: summaryFile },
  });
  return { status: result.status, output: result.stdout + result.stderr, summary: readFileSync(summaryFile, "utf8") };
}

describe("a red package does not hide the other packages", () => {
  it.each([
    { script: "test", site: 0, result: "passed" },
    { script: "test:windows", site: undefined, result: "skipped" },
  ] as const)("$script: a red core and a red daemon are both in the report", ({ script, site, result }) => {
    const { status, output, summary } = run(script, { core: 1, daemon: 3, site });
    expect(output).toContain("ran core");
    expect(output).toContain("ran daemon");
    expect(output).toContain("Red packages: 2 of 3 (packages/core, packages/daemon)");
    expect(summary).toContain("| packages/core | failed |");
    expect(summary).toContain("| packages/daemon | failed |");
    expect(summary).toContain(`| packages/site | ${result} |`);
    expect(status).not.toBe(0);
  }, 70_000);

  it("a green run passes and gives no report", () => {
    const { status, output, summary } = run("test", { core: 0, daemon: 0, site: 0 });
    expect(output).toContain("ran daemon");
    expect(output).not.toContain("Red packages");
    expect(summary).toBe("");
    expect(status).toBe(0);
  }, 70_000);
});
