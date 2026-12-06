import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONSOLE_SUBSYSTEM, keepReason, readImageSubsystem, systemRootOf } from "./reap-class.ts";

// The reads use advapi32 and kernel32, so this test runs only on Windows. The job windows of CI names this file in the
// script test:windows. The job ci runs on Linux, and there the test skips.
const windows = process.platform === "win32";

/** One row of `tasklist /svc`: a process with the short names of its services. */
interface TaskRow {
  readonly name: string;
  readonly pid: number;
  readonly services: readonly string[];
}

/** This function reads the processes and their services from `tasklist /svc`, the view of Windows itself. */
function tasklist(): TaskRow[] {
  const text = execFileSync("tasklist", ["/svc", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true });
  return text.split(/\r?\n/).flatMap((line) => {
    const match = /^"([^"]*)","(\d+)","([^"]*)"/.exec(line);
    if (match === null) return [];
    const services = match[3] ?? "N/A";
    return [{ name: match[1] ?? "", pid: Number(match[2]), services: services === "N/A" ? [] : services.split(",") }];
  });
}

describe.runIf(windows)("the facts of the keep rule of headroom reap on Windows (H214)", () => {
  it("reads the services of each process, as tasklist /svc gives them", async () => {
    const { readServices } = await import("./windows-services.ts");
    const rows = tasklist();
    const hosts = rows.filter((row) => row.services.length > 0);
    expect(hosts.length).toBeGreaterThan(5);
    const read = readServices(rows.map((row) => row.pid));
    expect(read).toBeDefined();
    // A service that starts or stops between the two reads changes a row, so most rows, not each row, match.
    const same = hosts.filter((row) => read?.get(row.pid)?.length === row.services.length);
    expect(same.length / hosts.length).toBeGreaterThan(0.8);
    expect(read?.has(process.pid)).toBe(false);
    // The display names point into the buffer of the read. The service host of the event log gives its display name.
    const eventLog = hosts.find((row) => row.services.includes("EventLog"));
    expect(eventLog).toBeDefined();
    expect(read?.get(eventLog?.pid ?? -1)).toContain("Windows Event Log");
    // A filter with no process of a service gives an empty map, not a failed read.
    expect(readServices([process.pid])?.size).toBe(0);
  });

  it("reads the program of a process by its ID, and gives null for a process that it does not open", async () => {
    const { processImagePath } = await import("./windows-process-facts.ts");
    expect(processImagePath(process.pid)?.toLowerCase()).toBe(realpathSync.native(process.execPath).toLowerCase());
    // The idle process has the ID 0, and no handle opens it.
    expect(processImagePath(0)).toBeNull();
  });

  it("reads the PE subsystem of a console program and of a program with windows", () => {
    const root = systemRootOf();
    expect(root).not.toBeNull();
    expect(readImageSubsystem(process.execPath)).toBe(CONSOLE_SUBSYSTEM);
    expect(readImageSubsystem(join(root ?? "", "System32", "cmd.exe"))).toBe(CONSOLE_SUBSYSTEM);
    expect(readImageSubsystem(join(root ?? "", "explorer.exe"))).toBe(2);
    const winlogon = readImageSubsystem(join(root ?? "", "System32", "winlogon.exe"));
    expect(winlogon).not.toBeNull();
    expect(winlogon).not.toBe(CONSOLE_SUBSYSTEM);
  });

  it("gives the class of real processes and programs from the reads of the computer", async () => {
    const { readServices } = await import("./windows-services.ts");
    const { processImagePath } = await import("./windows-process-facts.ts");
    const context = { systemRoot: systemRootOf(), subsystemOf: readImageSubsystem };
    const root = context.systemRoot ?? "";
    // This test process is a program of a session: a reap case.
    const own = { name: "node.exe", command: process.argv.join(" "), image: processImagePath(process.pid), services: readServices([process.pid])?.get(process.pid) ?? [] };
    expect(keepReason(own, context)).toBeNull();
    // The process of the event log.
    const host = tasklist().find((row) => row.services.includes("EventLog"));
    const services = readServices([host?.pid ?? -1])?.get(host?.pid ?? -1) ?? [];
    expect(keepReason({ name: "svchost.exe", command: null, image: join(root, "System32", "svchost.exe"), services }, context)).toMatchObject({ kind: "service" });
    // A console tool of the Windows folder stays a reap case. A program of Windows with windows does not.
    expect(keepReason({ name: "cmd.exe", command: "cmd /C npm test", image: join(root, "System32", "cmd.exe"), services: [] }, context)).toBeNull();
    expect(keepReason({ name: "explorer.exe", command: null, image: join(root, "explorer.exe"), services: [] }, context)).toMatchObject({ kind: "system" });
  });
});
