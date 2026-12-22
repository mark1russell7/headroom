import { spawn } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { endChild, endTree, processesEnded, removeFolder, withCleanup } from "./test-cleanup.ts";

/** This function gives the error of a promise, or `undefined` when it has none. */
const errorOf = (work: Promise<void>): Promise<unknown> => work.then(() => undefined, (error: unknown) => error);

const busy = (): never => {
  throw Object.assign(new Error("EPERM: operation not permitted, rm 'home'"), { code: "EPERM" });
};

describe("the cleanup of a test with real processes", () => {
  it("gives the error of the body, with no change, when the cleanup passes", async () => {
    const real = new Error("expected waiting, got granted");
    expect(await errorOf(withCleanup(() => Promise.reject(real), [() => undefined]))).toBe(real);
  });

  it("gives the result of the body next to the error of the cleanup", async () => {
    const real = new Error("expected waiting, got granted");
    const both = await errorOf(withCleanup(() => Promise.reject(real), [busy]));
    expect(both).toBeInstanceOf(AggregateError);
    expect((both as AggregateError).errors[0]).toBe(real);
    expect((both as AggregateError).message).toBe("The body of the test failed: expected waiting, got granted\nThe cleanup failed: EPERM: operation not permitted, rm 'home'");
  });

  it("tells that the body passed when only the cleanup fails", async () => {
    const only = (await errorOf(withCleanup(() => Promise.resolve(), [busy]))) as Error;
    expect(only.message).toContain("The body of the test passed.\nThe cleanup failed: EPERM");
  });

  it("runs each step, also after a step that fails", async () => {
    const ran: string[] = [];
    await errorOf(withCleanup(() => Promise.resolve(), [busy, () => ran.push("second"), () => ran.push("third")]));
    expect(ran).toEqual(["second", "third"]);
  });

  it("stops the tree of a live child only: the pid of a child that a signal ended can be the pid of another process", async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    const stopped: number[] = [];
    endTree(child, (pid) => stopped.push(pid));
    expect(stopped).toEqual([child.pid]);
    const ended = new Promise((resolve) => child.once("exit", resolve));
    child.kill();
    await ended;
    // The exit code does not tell that the child ended.
    expect(child.exitCode).toBeNull();
    endTree(child, (pid) => stopped.push(pid));
    expect(stopped).toHaveLength(1);
  });

  it("removes the folder after the end of the process that has it as its working folder", async () => {
    const folder = mkdtempSync(join(tmpdir(), "headroom-cleanup-"));
    const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},60000)"], { cwd: folder, stdio: "ignore" });
    const pid = child.pid ?? 0;
    // Windows refuses the removal while the process has the folder. The report has that error and the result of the body.
    if (process.platform === "win32") {
      const both = (await errorOf(withCleanup(() => Promise.reject(new Error("the real failure")), [() => removeFolder(folder, 0)]))) as Error;
      expect(both.message).toMatch(/^The body of the test failed: the real failure\nThe cleanup failed: (EPERM|EBUSY)/);
    }
    await expect(processesEnded([pid], 0)).rejects.toThrow(String(pid));
    await endChild(child);
    await processesEnded([pid]);
    await removeFolder(folder);
    expect(existsSync(folder)).toBe(false);
  }, 30_000);
});
