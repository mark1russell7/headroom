import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { holdLinuxProcess, type PidfdCalls } from "./linux-pidfd.ts";
import { stopStarted } from "./process-stop.ts";
import { createSampler } from "./sampler.ts";

const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
});

describe("the stop of a process on one handle", () => {
  it.runIf(process.platform === "win32" || process.platform === "linux")("stops a real process with its start, and no process with another start", async () => {
    const sampler = await createSampler();
    const hold = sampler.holdProcess?.bind(sampler);
    if (hold === undefined) throw new Error("the sampler has no holdProcess");
    try {
      const child = spawn(process.execPath, ["-e", "console.log(1); setInterval(() => {}, 1000)"], { stdio: ["ignore", "pipe", "ignore"] });
      children.push(child);
      await once(child.stdout, "data");
      const pid = child.pid ?? 0;
      const start = sampler.processStart?.(pid) ?? 0;
      expect(stopStarted(hold, pid, start - 60_000)).toBe("other");
      expect(child.exitCode ?? child.signalCode).toBeNull();
      const ended = once(child, "exit");
      expect(stopStarted(hold, pid, start)).toBe("stopped");
      await ended;
      // Node.js read the end of the child, so no process has the ID, or a new process has it.
      expect(stopStarted(hold, pid, start)).not.toBe("stopped");
    } finally {
      sampler.close();
    }
  });

  it("closes the pidfd after each answer, and gives the name of a refused call", () => {
    const steps: string[] = [];
    const calls = (open: number | string, signal: 0 | string): PidfdCalls => ({
      open: () => open,
      signal: (fd, sig) => (steps.push(`signal ${fd} ${sig}`), signal),
      close: (fd) => void steps.push(`close ${fd}`),
    });
    const hold = (open: number | string, signal: 0 | string) => (pid: number) => holdLinuxProcess(pid, () => 5000, calls(open, signal));
    expect(stopStarted(hold(9, 0), 42, 5000)).toBe("stopped");
    expect(stopStarted(hold(9, 0), 42, 9000)).toBe("other");
    // The process ended after the read of its start.
    expect(stopStarted(hold(9, "ESRCH"), 42, 5000)).toBe("ended");
    expect(() => stopStarted(hold(9, "EPERM"), 42, 5000)).toThrow("pidfd_send_signal gave EPERM");
    expect(steps).toEqual(["signal 9 15", "close 9", "close 9", "signal 9 15", "close 9", "signal 9 15", "close 9"]);
    expect(stopStarted(hold("ESRCH", 0), 42, 5000)).toBe("ended");
    expect(() => stopStarted(hold("ENOSYS", 0), 42, 5000)).toThrow("pidfd_open gave ENOSYS");
  });
});
