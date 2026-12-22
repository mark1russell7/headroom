import { spawn } from "node:child_process";
import { closeSync, mkdtempSync, openSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { filetimeMs } from "./start-log.ts";

// The reads use kernel32 and ntdll, so this test runs only on Windows. The CI runners are Linux: it runs on the PC.
const windows = process.platform === "win32";

describe.runIf(windows)("the facts of a Windows process (H193)", () => {
  it("reads the program, the parent, the command line and the create time of a child", async () => {
    const facts = await import("./windows-process-facts.ts");
    const marker = `headroom-marker-${process.pid}-ünï`;
    const before = Date.now();
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)", marker], { stdio: "ignore" });
    try {
      const pid = child.pid;
      if (pid === undefined) throw new Error("the child did not start");
      const handle = facts.openQuery(pid);
      expect(handle).not.toBe(0);
      try {
        // Windows gives the path of the program after the links, for example of nvm.
        expect(facts.imagePath(handle)?.toLowerCase()).toBe(realpathSync.native(process.execPath).toLowerCase());
        expect(facts.parentPid(handle)).toBe(process.pid);
        const command = facts.commandLine(handle);
        expect(command).toContain(marker);
        expect(command).toContain("setTimeout");
        const created = facts.createTime(handle);
        expect(created).not.toBeNull();
        const createdAt = filetimeMs(created!);
        expect(createdAt).toBeGreaterThanOrEqual(before - 20);
        expect(createdAt).toBeLessThanOrEqual(Date.now());
        expect(facts.exitCode(handle)).toBe(259);
      } finally {
        facts.closeProcess(handle);
      }
    } finally {
      child.kill();
    }
  });

  it("reads the working folder of a child, and gives null for a pid with no process", async () => {
    const facts = await import("./windows-process-facts.ts");
    const cwd = realpathSync.native(tmpdir());
    const child = spawn(process.execPath, ["-e", "process.stdout.write('up'); setTimeout(() => {}, 5000)"], { cwd, stdio: ["ignore", "pipe", "ignore"] });
    try {
      await new Promise((resolve) => child.stdout.once("data", resolve));
      // Windows keeps the folder with a backslash at its end.
      expect(facts.workingFolder(child.pid ?? 0)?.replace(/\\$/, "").toLowerCase()).toBe(cwd.toLowerCase());
      expect(facts.workingFolder(3)).toBeNull();
    } finally {
      child.kill();
    }
  });

  it("reads the kind of the standard output of a child (H183)", async () => {
    const facts = await import("./windows-process-facts.ts");
    const folder = mkdtempSync(join(tmpdir(), "headroom-stdout-"));
    const file = openSync(join(folder, "out.txt"), "w");
    const kindWith = (stdout: number | "ignore"): string => {
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: ["ignore", stdout, "ignore"] });
      try {
        return facts.stdoutKind(child.pid ?? 0);
      } finally {
        child.kill();
      }
    };
    try {
      expect(kindWith(file)).toBe("file");
      expect(kindWith("ignore")).not.toBe("file");
      expect(facts.stdoutKind(3)).toBe("unknown");
    } finally {
      closeSync(file);
      rmSync(folder, { recursive: true, force: true, maxRetries: 10 });
    }
  });

  it("does not wait for a child that waits in a write to a full pipe", async () => {
    const facts = await import("./windows-process-facts.ts");
    // The child writes more than the pipe holds, and the first process does not read it.
    const child = spawn(process.execPath, ["-e", "process.stderr.write('up'); require('node:fs').writeSync(1, 'x'.repeat(4_000_000))"], { stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.pause();
    try {
      await new Promise((resolve) => child.stderr.once("data", resolve));
      await new Promise((resolve) => setTimeout(resolve, 500));
      const before = performance.now();
      expect(facts.stdoutKind(child.pid ?? 0)).not.toBe("file");
      expect(performance.now() - before).toBeLessThan(2000);
    } finally {
      child.kill();
    }
  });

  it("gives 0 for a pid with no process", async () => {
    const facts = await import("./windows-process-facts.ts");
    // A pid of Windows is a multiple of 4, so 3 is never a process.
    expect(facts.openQuery(3)).toBe(0);
    // ERROR_INVALID_PARAMETER: no process has the pid.
    expect(facts.openError()).toBe(87);
  });
});
