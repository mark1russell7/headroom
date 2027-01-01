/**
 * The start trace of Linux on the real kernel (H285). A container has no process connector, and Linux before 6.6 needs
 * `CAP_NET_ADMIN`. Then the test examines the reason of the failure. The CI job linux-leases sets HEADROOM_CGROUP_TEST=1,
 * and there the trace must operate.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { linuxSampler } from "./linux.ts";
import { linuxStartTrace } from "./trace-linux.ts";
import type { TraceEvent } from "./trace.ts";

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe.runIf(process.platform === "linux")("the start trace of Linux", () => {
  it("names each start under a covered process with its parent and its exit code, or tells why it cannot", async () => {
    const trace = linuxStartTrace();
    for (let tries = 0; tries < 250 && trace.ready?.() !== true && trace.failure() === null; tries++) await pause(20);
    if (trace.failure() !== null && process.env["HEADROOM_CGROUP_TEST"] !== "1") {
      expect(trace.failure()).toMatch(/process connector|process events/);
      expect(trace.cover(process.pid)).toBeNull();
      expect(trace.starts()).toBeUndefined();
      trace.close();
      return;
    }
    expect(trace.failure()).toBeNull();
    // The shell waits for a line, so its cover comes before its children. The last child waits for a line too: a process
    // that ends before the read of its name has the name null.
    const shell = spawn("/bin/sh", ["-c", "read line; /bin/sleep 0.05; (exit 3); /bin/sh -c 'read line; kill -9 $$'; read line; exit 0"], { stdio: ["pipe", "ignore", "ignore"] });
    try {
      await new Promise((resolve) => shell.once("spawn", resolve));
      const pid = shell.pid ?? 0;
      const key = trace.cover(pid);
      expect(key).not.toBeNull();
      expect(trace.jobs()).toBe(1);
      // The reader takes a new root at most 200 ms after the cover.
      await pause(500);
      const before = trace.starts() ?? 0;
      shell.stdin?.write("go\n");
      const events: TraceEvent[] = [];
      const until = async (done: () => boolean): Promise<void> => {
        for (let tries = 0; tries < 200 && !done(); tries++) {
          await pause(50);
          events.push(...trace.drain());
        }
      };
      await until(() => events.filter((event) => event.type === "start").length >= 3);
      shell.stdin?.write("kill\n");
      await until(() => events.filter((event) => event.type === "exit").length >= 3);
      const starts = events.filter((event) => event.type === "start");
      const codeOf = (child: number): number | null | undefined => events.flatMap((event) => (event.type === "exit" && event.pid === child ? [event.exitCode] : []))[0];
      expect(starts.map((event) => [event.key, event.ppid])).toEqual([[key, pid], [key, pid], [key, pid]]);
      // The subshell has no exec, so it has the name of its parent.
      expect(starts.map((event) => [event.name, codeOf(event.pid)])).toEqual([["sleep", 0], ["sh", 3], ["sh", 137]]);
      expect((trace.starts() ?? 0) - before).toBeGreaterThanOrEqual(3);
      shell.stdin?.end("end\n");
      await until(() => trace.jobs() === 0);
      expect(events.at(-1)).toMatchObject({ type: "empty", key });
      expect(trace.jobs()).toBe(0);
      expect(trace.cpuMs()).toBeGreaterThan(0);
      expect(trace.cover(pid)).toBeNull();
    } finally {
      shell.kill("SIGKILL");
      trace.close();
    }
  }, 30_000);

  it("reads the label of a git process, also of a shell that becomes git", async () => {
    const trace = linuxStartTrace();
    for (let tries = 0; tries < 250 && trace.ready?.() !== true && trace.failure() === null; tries++) await pause(20);
    if (trace.failure() !== null && process.env["HEADROOM_CGROUP_TEST"] !== "1") return trace.close();
    // Each git process reads the input of the shell, so it lives until the end of that input.
    // The pause of the second shell lets the trace read its first name.
    const shell = spawn("/bin/sh", ["-c", "read line; exec 3<&0; git hash-object --stdin <&3 & sh -c 'sleep 0.5; exec git hash-object --stdin' <&3 & wait"], { stdio: ["pipe", "ignore", "ignore"] });
    try {
      await new Promise((resolve) => shell.once("spawn", resolve));
      expect(trace.cover(shell.pid ?? 0)).not.toBeNull();
      await pause(500);
      shell.stdin?.write("go\n");
      const events: TraceEvent[] = [];
      const labels = (type: "start" | "exec"): unknown[] => events.flatMap((event) => (event.type === type && event.command != null ? [[event.name, event.command]] : []));
      const until = async (done: () => boolean): Promise<void> => {
        for (let tries = 0; tries < 200 && !done(); tries++) {
          await pause(50);
          events.push(...trace.drain());
        }
      };
      await until(() => labels("start").length > 0 && labels("exec").length > 0);
      expect(labels("start")).toEqual([["git", "git hash-object"]]);
      expect(labels("exec")).toEqual([["git", "git hash-object"]]);
      expect(trace.commands).toBe(true);
    } finally {
      shell.stdin?.end();
      shell.kill("SIGKILL");
      trace.close();
    }
  }, 30_000);

  it("gives the count of the starts through the sampler, and none before the trace", () => {
    const sampler = linuxSampler();
    expect(sampler.processSequence?.()).toBeUndefined();
    const trace = sampler.startTrace?.();
    expect(sampler.processSequence?.()).toBeUndefined();
    trace?.close();
    sampler.close();
  });
});

/**
 * The measure of the two forms (H285): the starts that each form finds, and its processor time. `cgroup.procs` gives only the
 * processes that live at a read. It operates only with HEADROOM_CGROUP_TEST=1.
 */
describe.runIf(process.platform === "linux" && process.env["HEADROOM_CGROUP_TEST"] === "1")("the cost of the two forms", () => {
  it("finds each start with the process events, and few short starts with a read of the processes each 250 ms", async () => {
    const trace = linuxStartTrace();
    for (let tries = 0; tries < 250 && trace.ready?.() !== true && trace.failure() === null; tries++) await pause(20);
    expect(trace.failure()).toBeNull();
    const count = 400;
    const child = spawn("/bin/sh", ["-c", `read line; i=0; while [ $i -lt ${count} ]; do /bin/true; i=$((i+1)); done; read line`], { stdio: ["pipe", "ignore", "ignore"] });
    try {
      await new Promise((resolve) => child.once("spawn", resolve));
      const pid = child.pid ?? 0;
      trace.cover(pid);
      await pause(1500);
      const cpuBefore = trace.cpuMs();
      const file = `/proc/${pid}/task/${pid}/children`;
      const seen = new Set<number>();
      let reads = 0;
      const events: TraceEvent[] = [];
      child.stdin?.write("go\n");
      const named = (): number => events.filter((event) => event.type === "start" && event.name === "true").length;
      const all = (): number => events.filter((event) => event.type === "start").length;
      for (let tries = 0; tries < 120 && all() < count; tries++) {
        await pause(250);
        for (const each of readFileSync(file, "utf8").split(" ")) if (each.trim() !== "") seen.add(Number(each));
        reads += 1;
        events.push(...trace.drain());
      }
      const cpu = trace.cpuMs() - cpuBefore;
      console.log(`process events: ${all()} of ${count} starts, ${named()} with their name, ${(cpu / count).toFixed(3)} ms of processor time for each start, ${trace.losses?.() ?? 0} losses`);
      console.log(`a read each 250 ms: ${seen.size} of ${count} starts in ${reads} reads`);
      expect(all()).toBe(count);
      expect(named()).toBeGreaterThan(count * 0.9);
      expect(seen.size).toBeLessThan(count / 2);
    } finally {
      child.kill("SIGKILL");
      trace.close();
    }
  }, 60_000);
});
