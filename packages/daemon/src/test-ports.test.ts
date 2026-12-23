/**
 * The probe of the class "a test port from the process ID or from a fixed number". On 2026-12-12, the CI of a pull request
 * failed once: deferred.test.ts made the port of its daemon from the process ID, and the bind gave EADDRINUSE. Two test
 * processes, or another process on the runner, can get the same port. A test gets its port from the system: `serve --port
 * 0` through `startTestDaemon` (fixtures/test-daemon.ts), or `listen(0)`.
 *
 * The probe reads each test file of each package. An entry of the allow-list names a line that has a fixed port as data,
 * with no bind, and its reason.
 */

import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { findFiles, toPosix } from "@mark1russell7/files";
import { describe, expect, it } from "vitest";

/** One line of a test that makes a port from the process ID or from a fixed number. */
interface PortHit {
  readonly file: string;
  readonly line: number;
  readonly text: string;
  readonly rule: string;
}

/** A line with a fixed port that no process binds, and the reason. With no `text`, the entry covers the whole file. */
interface Allowed {
  readonly file: string;
  readonly text?: string;
  readonly reason: string;
}

const RULES: readonly { readonly name: string; readonly test: (line: string) => boolean }[] = [
  { name: "a port from the process ID", test: (line) => /process\.pid\s*%/.test(line) && /port/i.test(line) },
  {
    name: "a fixed port to --port",
    test: (line) => /["']--port["']\s*,\s*(?:["'][1-9]\d*["']|String\(\s*[1-9][\d_]*\s*\)|[1-9][\d_]*)/.test(line) || /["']--port=[1-9]/.test(line),
  },
  { name: "a fixed port to listen", test: (line) => /\.listen\(\s*(?:[1-9][\d_]*|\{\s*port:\s*[1-9][\d_]*)/.test(line) },
];

const ALLOWED: readonly Allowed[] = [
  { file: "packages/daemon/src/test-ports.test.ts", reason: "The probe itself: its cases keep the old lines as text." },
  { file: "packages/daemon/src/service-manager.test.ts", text: '"--port", "7071"', reason: "The arguments of a service definition as data. No process binds the port." }, // test-ports: text for the probe, no bind
  { file: "packages/daemon/src/service.test.ts", text: '"--port", "7777"', reason: "A parse of a Windows command line. No process binds the port." }, // test-ports: text for the probe, no bind
];

const ROOT = join(import.meta.dirname, "..", "..", "..");

function hitsOf(file: string, text: string): PortHit[] {
  const hits: PortHit[] = [];
  text.split(/\r?\n/).forEach((line, index) => {
    for (const rule of RULES) if (rule.test(line)) hits.push({ file, line: index + 1, text: line.trim(), rule: rule.name });
  });
  return hits;
}

function allowedBy(hit: PortHit): Allowed | undefined {
  return ALLOWED.find((entry) => entry.file === hit.file && (entry.text === undefined || hit.text.includes(entry.text)));
}

function testFiles(): string[] {
  return findFiles({ root: ROOT, include: ["packages/*/src/**/*.test.ts", "packages/*/src/**/*.test.tsx"] }).map((path) => toPosix(relative(ROOT, path)));
}

describe("the ports of the tests", () => {
  it("flags the old lines of the class, and not a port from the system", () => {
    const old = [
      "    const port = String(47_000 + (process.pid % 1000));", // test-ports: text for the probe, no bind
      '    const daemon = spawn(process.execPath, [cli, "serve", "--port", "4730", "--reserve", "1"]);', // test-ports: text for the probe, no bind
      '    start([cli, "serve", "--port", String(4730)]);', // test-ports: text for the probe, no bind
      '    server.listen(4731, "127.0.0.1", resolve);', // test-ports: text for the probe, no bind
      "    server.listen({ port: 4732 });", // test-ports: text for the probe, no bind
    ];
    expect(old.map((line) => hitsOf("a.test.ts", line).map((hit) => hit.rule))).toEqual([
      ["a port from the process ID"],
      ["a fixed port to --port"],
      ["a fixed port to --port"],
      ["a fixed port to listen"],
      ["a fixed port to listen"],
    ]);
    const fromTheSystem = [
      '    const child = spawn(process.execPath, [options.cli, "serve", "--port", "0", ...options.args]);',
      '    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));',
      '    daemon = spawn(process.execPath, [cli, "serve", "--port", String(port)]);',
      "    expect(engine.ports()).toMatchObject({ listening: [{ port: 5173, pid: 4242 }] });",
    ];
    for (const line of fromTheSystem) expect(hitsOf("a.test.ts", line)).toEqual([]);
  });

  it("finds no port from the process ID or from a fixed number in the test files", () => {
    const files = testFiles();
    // A wrong pattern finds no file, and then the probe passes with no read. The count of 2026-12-12 was more than 100.
    expect(files.length).toBeGreaterThan(100);
    expect(files).toContain("packages/daemon/src/deferred.test.ts");
    const hits = files.flatMap((file) => hitsOf(file, readFileSync(join(ROOT, file), "utf8")));
    expect(hits.filter((hit) => allowedBy(hit) === undefined)).toEqual([]);
  });

  it("has a reason and a live line for each entry of the allow-list", () => {
    const hits = testFiles().flatMap((file) => hitsOf(file, readFileSync(join(ROOT, file), "utf8")));
    for (const entry of ALLOWED) {
      expect(entry.reason.length, entry.file).toBeGreaterThan(20);
      expect(hits.some((hit) => allowedBy(hit) === entry), `${entry.file} ${entry.text ?? ""}`).toBe(true);
    }
  });
});
