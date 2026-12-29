/**
 * A project with false tools, for the tests of the leases. Each tool holds 60 MB for a short time and writes one line with
 * its arguments, its lease and its trace. Thus a test sees the command that ran, and it needs no browser and no containers.
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

/** One start of a false tool. */
export interface ToolStart {
  readonly name: string;
  readonly args: readonly string[];
  /** The path of the script that ran. */
  readonly script: string;
  readonly pid: number;
  /** The process that the tool started in a process group of its own, or `null`. */
  readonly child: number | null;
  readonly lease: string | null;
  readonly trace: string | null;
}

export interface FalseProject {
  readonly cwd: string;
  /** The variables that make the procedures find the false tools. */
  readonly env: Readonly<Record<string, string>>;
  readonly starts: () => readonly ToolStart[];
  readonly remove: () => void;
}

/** The variable that makes a tool run until a signal, with a child process in a process group of its own. */
export const STAY = "LEASED_TEST_STAY";

const TOOL = `
const { appendFileSync, writeFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
module.exports = (name) => {
  const args = process.argv.slice(2);
  const held = Buffer.alloc(60e6, 1);
  const stay = process.env.${STAY} === "1";
  const child = stay ? spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" }).pid : null;
  appendFileSync(process.env.LEASED_TEST_LOG, JSON.stringify({ name, args, script: process.argv[1], pid: process.pid, child, lease: process.env.HEADROOM_LEASE ?? null, trace: process.env.TRACEPARENT ?? null }) + "\\n");
  const report = args.indexOf("--outputFile.json");
  if (report >= 0) writeFileSync(args[report + 1], JSON.stringify({ success: true, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0 }));
  if (stay) setInterval(() => held.length, 1000);
  else setTimeout(() => held.length, 1200);
};
`;

/** This function makes the project in a new folder. */
export function falseProject(): FalseProject {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "headroom-leased-")));
  const log = join(cwd, "starts.jsonl");
  const tool = join(cwd, "tool.cjs");
  writeFileSync(tool, TOOL);
  const script = (name: string): string => `#!${process.execPath}\nrequire(${JSON.stringify(tool)})(${JSON.stringify(name)});\n`;
  // Each tool has the script path of the real package, so a test can map the real arguments of a start back to its call.
  const install = (name: string, bin: string, path: string): void => {
    const file = join(cwd, "node_modules", name, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(join(cwd, "node_modules", name, "package.json"), JSON.stringify({ name, version: "0.0.0", bin: { [bin]: path } }));
    writeFileSync(file, path.endsWith(".mjs") ? `import start from ${JSON.stringify(pathToFileURL(tool).href)};\nstart(${JSON.stringify(bin)});\n` : script(bin));
  };
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "false-project", version: "0.0.0", private: true }));
  install("vitest", "vitest", "vitest.mjs");
  install("typescript", "tsc", "bin/tsc");
  install("@playwright/test", "playwright", "cli.js");
  // The procedures of pnpm start the script of npm_execpath, and docker comes from PATH.
  const pnpm = join(cwd, "pnpm.cjs");
  writeFileSync(pnpm, script("pnpm"));
  const programs = join(cwd, "programs");
  mkdirSync(programs);
  writeFileSync(join(programs, "docker"), script("docker"));
  chmodSync(join(programs, "docker"), 0o755);
  return {
    cwd,
    env: { npm_execpath: pnpm, LEASED_TEST_LOG: log, PATH: `${programs}${delimiter}${process.env["PATH"] ?? ""}` },
    starts: () =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .split("\n")
            .filter((line) => line !== "")
            .map((line) => JSON.parse(line) as ToolStart)
        : [],
    remove: () => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }),
  };
}
