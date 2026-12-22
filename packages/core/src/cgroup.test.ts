import { describe, expect, it } from "vitest";
import {
  cgroupPathOf,
  cpuQuotaPercentOf,
  cpuQuotaUsecOf,
  cpuWeightOf,
  createLinuxJob,
  pidsOf,
  scopeProperties,
  startScopeArgs,
  usageMsOf,
  type CgroupHost,
  type JobSignal,
} from "./cgroup.ts";

const PID = 4242;
const SESSION = "/user.slice/user-1000.slice/session-3.scope";
const APP = "/user.slice/user-1000.slice/user@1000.service/app.slice";

interface FakeOptions {
  readonly from?: string | null;
  readonly busctl?: { code: number; err: string };
  /** False: the fake is a systemd before 253, which refuses the property OOMPolicy of a scope. */
  readonly oomPolicy?: boolean;
  readonly moves?: boolean;
  readonly controllers?: string;
  readonly killFile?: boolean;
  readonly systemctl?: number;
}

/** A fake computer: the files are a map, and the scope appears when busctl operates. Each step goes into `steps`. */
function fakeHost(options: FakeOptions = {}) {
  const files = new Map<string, string>();
  const steps: string[] = [];
  const alive = new Set<number>([PID, 501, 502]);
  let count: (() => void) | null = null;
  let stoppedCount = false;
  if (options.from !== null) files.set(`/proc/${PID}/cgroup`, `0::${options.from ?? SESSION}\n`);
  const host: CgroupHost = {
    pid: PID,
    processors: 16,
    exec(file, args) {
      steps.push(`${file} ${args.join(" ")}`);
      if (file === "busctl") {
        const old = options.oomPolicy === false && args.includes("OOMPolicy");
        const answer = old ? { code: 1, err: "Call failed: Cannot set property OOMPolicy, or unknown property." } : (options.busctl ?? { code: 0, err: "" });
        if (answer.code === 0 && options.moves !== false) {
          const unit = args[7];
          const dir = `/sys/fs/cgroup${APP}/${unit}`;
          files.set(`/proc/${PID}/cgroup`, `0::${APP}/${unit}\n`);
          files.set(`${dir}/cgroup.controllers`, options.controllers ?? "cpu io memory pids");
          files.set(`${dir}/cgroup.procs`, `${PID}\n501\n`);
          files.set(`${dir}/cpu.stat`, "usage_usec 2500000\nuser_usec 2000000\nsystem_usec 500000\n");
          files.set(`${dir}/memory.peak`, String(300 * 1024 * 1024));
          files.set(`${dir}/memory.current`, String(200 * 1024 * 1024));
        }
        return { code: answer.code, out: "", err: answer.err };
      }
      return { code: options.systemctl ?? 0, out: "", err: "" };
    },
    read: (path) => files.get(path) ?? null,
    write(path, text) {
      if (path.endsWith("cgroup.kill") && options.killFile === false) throw new Error("ENOENT");
      steps.push(`write ${path.split("/").pop()} ${text}`);
    },
    signal(pid, signal: JobSignal) {
      steps.push(`${signal} ${pid}`);
      return alive.has(pid);
    },
    sleep: async () => {},
    now: () => 1_000_000,
    every(_ms, step) {
      count = step;
      return () => {
        stoppedCount = true;
      };
    },
  };
  const dir = (): string => {
    const path = cgroupPathOf(files.get(`/proc/${PID}/cgroup`) ?? "") ?? "";
    return `/sys/fs/cgroup${path}`;
  };
  return { host, files, steps, dir, tick: () => count?.(), countStopped: () => stoppedCount };
}

describe("the properties of the scope of a lease (H7)", () => {
  it("gives the memory limit and no swap, and no high mark, because a job with no swap freezes above it", () => {
    expect(scopeProperties({ memoryMb: 100 }, 16)).toEqual([
      ["Description", "s", "a lease of headroom"],
      ["CollectMode", "s", "inactive-or-failed"],
      ["OOMPolicy", "s", "continue"],
      ["MemoryMax", "t", 104_857_600],
      ["MemorySwapMax", "t", 0],
    ]);
  });

  it("gives a CPU cap in µs for each second, and a cap wins over a weight", () => {
    expect(scopeProperties({ cpuRate: 1250, cpuWeight: 9 }, 16).slice(3)).toEqual([["CPUQuotaPerSecUSec", "t", 2_000_000]]);
    expect(scopeProperties({ cpuWeight: 5 }, 16).slice(3)).toEqual([["CPUWeight", "t", 100]]);
  });

  it("maps the Windows weights and rates to systemd", () => {
    expect([1, 5, 9, 0, 12].map(cpuWeightOf)).toEqual([20, 100, 180, 20, 180]);
    expect(cpuQuotaUsecOf(1250, 16)).toBe(2_000_000);
    expect(cpuQuotaUsecOf(1, 1)).toBe(10_000);
    expect(cpuQuotaPercentOf(1250, 16)).toBe(200);
    expect(cpuQuotaPercentOf(1, 1)).toBe(1);
  });

  it("keeps the high mark under the limit, and the quota at 1 % or more, for each limit", () => {
    for (let mb = 1; mb <= 70_000; mb = Math.ceil(mb * 1.7)) {
      const [, , , max, high] = scopeProperties({ memoryMb: mb }, 8).map((property) => Number(property[2]));
      expect(high).toBeLessThan(max ?? 0);
    }
    for (let rate = 1; rate <= 10_000; rate += 333) {
      for (const processors of [1, 2, 16, 64]) {
        const quota = cpuQuotaUsecOf(rate, processors);
        expect(quota).toBeGreaterThanOrEqual(10_000);
        expect(quota).toBeLessThanOrEqual(processors * 1_000_000);
      }
    }
  });

  it("gives the argv of busctl, with the process as the first property", () => {
    expect(startScopeArgs("headroom-job-1-a.scope", 1, [["MemoryMax", "t", 5]])).toEqual([
      "--user",
      "call",
      "org.freedesktop.systemd1",
      "/org/freedesktop/systemd1",
      "org.freedesktop.systemd1.Manager",
      "StartTransientUnit",
      "ssa(sv)a(sa(sv))",
      "headroom-job-1-a.scope",
      "fail",
      "2",
      "PIDs",
      "au",
      "1",
      "1",
      "MemoryMax",
      "t",
      "5",
      "0",
    ]);
  });
});

describe("the readings of the cgroup files", () => {
  it("reads the cgroup v2 path, also next to the lines of cgroup v1", () => {
    expect(cgroupPathOf("0::/user.slice/a.scope\n")).toBe("/user.slice/a.scope");
    expect(cgroupPathOf("12:memory:/x\n1:name=systemd:/y\n0::/z\n")).toBe("/z");
    expect(cgroupPathOf("12:memory:/x\n")).toBeNull();
    expect(cgroupPathOf("")).toBeNull();
  });

  it("reads the processor time and the process IDs", () => {
    expect(usageMsOf("usage_usec 2500000\nuser_usec 1\n")).toBe(2500);
    expect(usageMsOf("nr_periods 0\n")).toBe(0);
    expect(pidsOf("12\n13\n\n")).toEqual([12, 13]);
    expect(pidsOf("")).toEqual([]);
  });
});

describe("createLinuxJob", () => {
  it("starts a scope with the limits, and waits until the process is in it", async () => {
    const fake = fakeHost();
    const job = await createLinuxJob({ memoryMb: 100, cpuRate: 1250 }, fake.host);
    expect(fake.steps[0]).toBe(
      "busctl --user call org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager StartTransientUnit " +
        "ssa(sv)a(sa(sv)) headroom-job-4242-lfls.scope fail 7 PIDs au 1 4242 Description s a lease of headroom " +
        "CollectMode s inactive-or-failed OOMPolicy s continue MemoryMax t 104857600 MemorySwapMax t 0 CPUQuotaPerSecUSec t 2000000 0",
    );
    expect(job.limitMb).toBe(100);
    expect(job.cpu).toEqual({ mode: "cap", rate: 1250 });
    expect(job.cpuError).toBeNull();
    expect(job.cpuMs()).toBe(2500);
    expect(job.peakMb()).toBe(300);
    expect(job.pids()).toEqual([PID, 501]);
  });

  it("tells why the cpu controller is missing, and keeps no memory limit without the memory controller", async () => {
    const fake = fakeHost({ controllers: "pids" });
    const job = await createLinuxJob({ memoryMb: 100, cpuWeight: 3 }, fake.host);
    expect(job.limitMb).toBeNull();
    expect(job.cpu).toBeNull();
    expect(job.cpuError).toBe("the user manager of systemd has no cpu controller (Delegate= of user@.service)");
  });

  it("counts each process that it saw in the scope, also after its end", async () => {
    const fake = fakeHost();
    const job = await createLinuxJob({}, fake.host);
    expect(job.processes()).toBe(2);
    fake.files.set(`${fake.dir()}/cgroup.procs`, `${PID}\n503\n`);
    fake.tick();
    fake.files.set(`${fake.dir()}/cgroup.procs`, `${PID}\n`);
    expect(job.processes()).toBe(3);
  });

  it("reads the count of the processes that the kernel stopped at the memory limit", async () => {
    const fake = fakeHost();
    const job = await createLinuxJob({ memoryMb: 300 }, fake.host);
    expect(job.limitKills()).toBeNull();
    fake.files.set(`${fake.dir()}/memory.events`, "low 0\nhigh 12\nmax 4\noom 2\noom_kill 2\noom_group_kill 0\n");
    expect(job.limitKills()).toBe(2);
  });

  it("keeps the highest memory reading when memory.peak is missing", async () => {
    const fake = fakeHost();
    const job = await createLinuxJob({}, fake.host);
    fake.files.delete(`${fake.dir()}/memory.peak`);
    fake.files.set(`${fake.dir()}/memory.current`, String(400 * 1024 * 1024));
    expect(job.peakMb()).toBe(400);
    fake.files.set(`${fake.dir()}/memory.current`, String(10 * 1024 * 1024));
    expect(job.peakMb()).toBe(400);
  });

  it("puts the job in efficiency mode one time, and back to its weight", async () => {
    const fake = fakeHost();
    const job = await createLinuxJob({ cpuWeight: 7 }, fake.host);
    expect(job.eco(true)).toBe(1);
    expect(job.eco(true)).toBe(0);
    expect(job.eco(false)).toBe(1);
    const unit = fake.dir().split("/").pop();
    expect(fake.steps.slice(1)).toEqual([
      `systemctl --user set-property --runtime ${unit} CPUWeight=1`,
      `systemctl --user set-property --runtime ${unit} CPUWeight=140`,
    ]);
  });

  it("gives 0 when systemd refuses the efficiency mode", async () => {
    const fake = fakeHost({ systemctl: 1 });
    const job = await createLinuxJob({}, fake.host);
    expect(job.eco(true)).toBe(0);
  });

  it("sets a CPU cap in percent of one processor, and gives false when systemd refuses it", async () => {
    const fake = fakeHost();
    const job = await createLinuxJob({}, fake.host);
    expect(job.capCpu(1250)).toBe(true);
    expect(fake.steps.at(-1)).toMatch(/set-property --runtime headroom-job-\S+ CPUQuota=200%$/);
    expect((await createLinuxJob({}, fakeHost({ systemctl: 1 }).host)).capCpu(1250)).toBe(false);
    expect((await createLinuxJob({}, fakeHost({ controllers: "memory pids" }).host)).capCpu(1250)).toBe(false);
  });

  it("suspends each other process one time, and resumes only the processes that it suspended", async () => {
    const fake = fakeHost();
    const job = await createLinuxJob({}, fake.host);
    expect(job.suspend(true)).toBe(1);
    fake.files.set(`${fake.dir()}/cgroup.procs`, `${PID}\n501\n502\n`);
    expect(job.suspend(true)).toBe(1);
    expect(job.suspend(false)).toBe(2);
    expect(job.suspend(false)).toBe(0);
    expect(fake.steps.slice(1)).toEqual(["SIGSTOP 501", "SIGSTOP 502", "SIGCONT 501", "SIGCONT 502"]);
  });

  it("closes the scope with cgroup.kill, or stops each process and itself last", async () => {
    const fake = fakeHost();
    const job = await createLinuxJob({}, fake.host);
    job.close();
    expect(fake.steps.at(-1)).toBe("write cgroup.kill 1");
    expect(fake.countStopped()).toBe(true);
    const old = fakeHost({ killFile: false });
    (await createLinuxJob({}, old.host)).close();
    expect(old.steps.slice(1)).toEqual(["SIGKILL 501", `SIGKILL ${PID}`]);
  });

  it("refuses with no cgroup v2, in the scope of a lease, and when systemd refuses or the process does not move", async () => {
    await expect(createLinuxJob({}, fakeHost({ from: null }).host)).rejects.toThrow("/proc/4242/cgroup has no cgroup v2 path");
    await expect(createLinuxJob({}, fakeHost({ from: `${APP}/headroom-job-1-x.scope` }).host)).rejects.toThrow(
      "the process runs in the lease headroom-job-1-x.scope already, and keeps its limits (H286)",
    );
    const refused = fakeHost({ busctl: { code: 1, err: "Failed to connect to bus: No medium found\nmore" } });
    await expect(createLinuxJob({}, refused.host)).rejects.toThrow("the user manager of systemd refused the scope (Failed to connect to bus: No medium found)");
    await expect(createLinuxJob({}, fakeHost({ busctl: { code: 3, err: "" } }).host)).rejects.toThrow("(busctl exit code 3)");
    await expect(createLinuxJob({}, fakeHost({ moves: false }).host)).rejects.toThrow("the process did not move into the scope headroom-job-4242-lfls.scope");
    // Only a refusal of OOMPolicy starts a second call.
    expect(refused.steps.filter((step) => step.startsWith("busctl"))).toHaveLength(1);
  });

  it("starts the scope again with no OOMPolicy on a systemd before 253", async () => {
    const old = fakeHost({ oomPolicy: false });
    const job = await createLinuxJob({ memoryMb: 100 }, old.host);
    const calls = old.steps.filter((step) => step.startsWith("busctl"));
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain("fail 6 PIDs au 1 4242 Description s a lease of headroom CollectMode s inactive-or-failed OOMPolicy s continue MemoryMax");
    expect(calls[1]).toContain("fail 5 PIDs au 1 4242 Description s a lease of headroom CollectMode s inactive-or-failed MemoryMax");
    expect(job.limitMb).toBe(100);
    job.close();
  });
});
