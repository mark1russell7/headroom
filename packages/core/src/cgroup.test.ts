import { errorKind } from "@mark1russell7/otel-ts/error-kind";
import { describe, expect, it } from "vitest";
import {
  CGROUP_ROOT,
  cgroupPathOf,
  cpuMaxOf,
  cpuQuotaPercentOf,
  cpuQuotaUsecOf,
  cpuWeightOf,
  createLinuxJob,
  innerFiles,
  OWN_GROUP,
  pidsOf,
  ScopeError,
  scopeProperties,
  startScopeArgs,
  usageMsOf,
  type CgroupHost,
  type ScopeStep,
} from "./cgroup.ts";
import { APP, fakeHost, PID } from "./fixtures/cgroup-host.ts";

describe("the properties of the scope of a lease (H7)", () => {
  it("gives the memory limit and no swap, and no high mark, because a job with no swap freezes above it", () => {
    expect(scopeProperties({ memoryMb: 100 }, 16)).toEqual([
      ["Description", "s", "a lease of headroom"],
      ["CollectMode", "s", "inactive-or-failed"],
      ["OOMPolicy", "s", "continue"],
      ["Delegate", "b", true],
      ["MemoryMax", "t", 104_857_600],
      ["MemorySwapMax", "t", 0],
    ]);
  });

  it("gives a CPU cap in µs for each second, and a cap wins over a weight", () => {
    expect(scopeProperties({ cpuRate: 1250, cpuWeight: 9 }, 16).slice(4)).toEqual([["CPUQuotaPerSecUSec", "t", 2_000_000]]);
    expect(scopeProperties({ cpuWeight: 5 }, 16).slice(4)).toEqual([["CPUWeight", "t", 100]]);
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
      const [, , , , max, high] = scopeProperties({ memoryMb: mb }, 8).map((property) => Number(property[2]));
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
        "ssa(sv)a(sa(sv)) headroom-job-4242-lfls.scope fail 8 PIDs au 1 4242 Description s a lease of headroom " +
        "CollectMode s inactive-or-failed OOMPolicy s continue Delegate b true MemoryMax t 104857600 MemorySwapMax t 0 CPUQuotaPerSecUSec t 2000000 0",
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

  it("caps the disk rate of the drive of a folder (H37)", async () => {
    const fake = fakeHost();
    const steps: ScopeStep[] = [];
    const disk = { path: "/srv/one/two words", mbPerSecond: 50 };
    const job = await createLinuxJob({ disk }, fake.host, (step) => steps.push(step));
    expect(fake.steps[0]).toContain("IOReadBandwidthMax a(st) 1 /srv/one/two words 52428800 IOWriteBandwidthMax a(st) 1 /srv/one/two words 52428800 0");
    expect([job.disk, job.diskError]).toEqual([disk, null]);
    expect(steps.at(-1)).toMatchObject({ step: "start", disk: "applied" });
  });

  it.each([
    ["no io controller", { controllers: "cpu memory pids" }, "the user manager of systemd has no io controller (Delegate= of user@.service)"],
    ["no drive for the folder", { drive: false }, "systemd found no drive for /mnt/share"],
    ["a lease in a lease", { from: `${APP}/headroom-job-1-a.scope` }, "a lease in a lease keeps the disk rate of its outer lease"],
  ])("tells why a job has no disk cap, and the job goes on: %s", async (_name, options, error) => {
    const steps: ScopeStep[] = [];
    const job = await createLinuxJob({ disk: { path: "/mnt/share", mbPerSecond: 50 } }, fakeHost(options).host, (step) => steps.push(step));
    expect([job.disk, job.diskError]).toEqual([null, error]);
    expect(steps.at(-1)).toMatchObject({ step: "start", disk: "refused", diskError: error });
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

  it("refuses with no cgroup v2, and when systemd refuses or the process does not move", async () => {
    await expect(createLinuxJob({}, fakeHost({ from: null }).host)).rejects.toThrow("/proc/4242/cgroup has no cgroup v2 path");
    const refused = fakeHost({ busctl: { code: 1, err: "Failed to connect to bus: No medium found\nmore" } });
    await expect(createLinuxJob({}, refused.host)).rejects.toThrow("the user manager of systemd refused the scope (Failed to connect to bus: No medium found)");
    await expect(createLinuxJob({}, fakeHost({ busctl: { code: 3, err: "" } }).host)).rejects.toThrow("(busctl exit code 3)");
    await expect(createLinuxJob({}, fakeHost({ moves: false }).host)).rejects.toThrow("the process did not move into the scope headroom-job-4242-lfls.scope");
    // Only a refusal of OOMPolicy starts a second call.
    expect(refused.steps.filter((step) => step.startsWith("busctl"))).toHaveLength(1);
  });

  it("gives the error of a refused scope its refusal as the kind, and no retry", async () => {
    const error = await createLinuxJob({}, fakeHost({ busctl: { code: 3, err: "" } }).host).then(() => undefined, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(ScopeError);
    expect(errorKind(error)).toEqual({ kind: (error as ScopeError).refusal, action: "stop" });
  });

  it("gives each run of a program and the result of the start as steps (H287)", async () => {
    const steps: ScopeStep[] = [];
    const job = await createLinuxJob({}, fakeHost().host, (step) => steps.push(step));
    job.capCpu(1250);
    expect(steps).toEqual([
      { step: "command", program: "busctl", operation: "StartTransientUnit", at: 1_000_000, ms: 0, exitCode: 0, pid: 77 },
      { step: "start", kind: "scope", unit: "headroom-job-4242-lfls.scope", at: 1_000_000, ms: 0 },
      { step: "command", program: "systemctl", operation: "set-property", at: 1_000_000, ms: 0, exitCode: 0, pid: 77 },
    ]);
  });

  it("gives the reason of each refusal in the step of the start (H287)", async () => {
    const refusal = async (host: CgroupHost, limits = {}): Promise<unknown> => {
      const steps: ScopeStep[] = [];
      await createLinuxJob(limits, host, (step) => steps.push(step)).catch(() => undefined);
      return steps.flatMap((step) => (step.step === "start" ? [[step.kind, step.refusal]] : []));
    };
    expect(await refusal(fakeHost({ from: null }).host)).toEqual([["scope", "no-cgroup-v2"]]);
    expect(await refusal(fakeHost({ busctl: { code: 1, err: "Failed to connect to bus: No medium found" } }).host)).toEqual([["scope", "no-user-manager"]]);
    expect(await refusal(fakeHost({ busctl: { code: 1, err: "Call failed: Access denied" } }).host)).toEqual([["scope", "scope-refused"]]);
    expect(await refusal(fakeHost({ moves: false }).host)).toEqual([["scope", "not-moved"]]);
    expect(await refusal(cgroupTree({ "": [PID] }).host)).toEqual([["inner", undefined]]);
    expect(await refusal(cgroupTree({ "": [PID] }, { delegate: "no" }).host)).toEqual([["inner", "no-delegate"]]);
    expect(await refusal(cgroupTree({ "": [PID] }, { refuse: "cgroup.subtree_control" }).host)).toEqual([["inner", "no-controllers"]]);
    expect(await refusal(cgroupTree({ "": [PID] }, { refuse: "memory.max" }).host, { memoryMb: 5 })).toEqual([["inner", "inner-refused"]]);
  });

  it("starts the scope again with no OOMPolicy on a systemd before 253", async () => {
    const old = fakeHost({ oomPolicy: false });
    const job = await createLinuxJob({ memoryMb: 100 }, old.host);
    const calls = old.steps.filter((step) => step.startsWith("busctl"));
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain("fail 7 PIDs au 1 4242 Description s a lease of headroom CollectMode s inactive-or-failed OOMPolicy s continue Delegate b true MemoryMax");
    expect(calls[1]).toContain("fail 6 PIDs au 1 4242 Description s a lease of headroom CollectMode s inactive-or-failed Delegate b true MemoryMax");
    expect(job.limitMb).toBe(100);
    job.close();
  });
});

/** The scope of the outer lease in the tests of the inner lease. */
const OUTER = "headroom-job-900-x.scope";
const OUTER_DIR = `${CGROUP_ROOT}${APP}/${OUTER}`;

/**
 * A model of the cgroup folders with the rules of the kernel that an inner lease meets: a cgroup with a process gives no
 * controller to its children, a child has only the controllers that its parent gives, and only an empty cgroup goes away.
 */
function cgroupTree(groups: Record<string, readonly number[]>, options: { readonly delegate?: string; readonly refuse?: string } = {}) {
  const steps: string[] = [];
  const children = new Map<string, Set<number>>();
  const files = new Map<string, string>();
  const parentOf = (dir: string): string => dir.slice(0, dir.lastIndexOf("/"));
  const make = (dir: string): void => {
    if (children.has(dir)) return;
    children.set(dir, new Set());
    files.set(`${dir}/cgroup.controllers`, dir === OUTER_DIR ? "cpu memory pids" : (files.get(`${parentOf(dir)}/cgroup.subtree_control`) ?? ""));
  };
  for (const [name, pids] of Object.entries(groups)) {
    const dir = name === "" ? OUTER_DIR : `${OUTER_DIR}/${name}`;
    make(dir);
    for (const pid of pids) children.get(dir)?.add(pid);
  }
  const groupOf = (pid: number): string | null => [...children].find(([, pids]) => pids.has(pid))?.[0] ?? null;
  const under = (dir: string): string[] => [...children.keys()].filter((each) => parentOf(each) === dir);
  const host: CgroupHost = {
    pid: PID,
    processors: 16,
    exec(file, args) {
      steps.push(`${file} ${args.join(" ")}`);
      return { code: 0, out: `${options.delegate ?? "yes"}\n`, err: "" };
    },
    read(path) {
      const pid = /^\/proc\/(\d+)\/cgroup$/.exec(path)?.[1];
      if (pid !== undefined) {
        const dir = groupOf(Number(pid));
        return dir === null ? null : `0::${dir.slice(CGROUP_ROOT.length)}\n`;
      }
      if (path.endsWith("/cgroup.procs")) return [...(children.get(parentOf(path)) ?? [])].join("\n");
      return files.get(path) ?? null;
    },
    write(path, text) {
      const dir = parentOf(path);
      const file = path.slice(dir.length + 1);
      if (!children.has(dir)) throw new Error("ENOENT");
      if (options.refuse === file) throw new Error(`EACCES ${file}`);
      if (file === "cgroup.procs") {
        const pid = Number(text);
        const from = groupOf(pid);
        if (from === null) throw new Error("ESRCH");
        if ((files.get(`${dir}/cgroup.subtree_control`) ?? "") !== "") throw new Error("EBUSY");
        children.get(from)?.delete(pid);
        children.get(dir)?.add(pid);
        return;
      }
      if (file === "cgroup.subtree_control") {
        if ((children.get(dir)?.size ?? 0) > 0) throw new Error("EBUSY");
        files.set(path, text.replaceAll("+", ""));
        for (const child of under(dir)) files.set(`${child}/cgroup.controllers`, text.replaceAll("+", ""));
        return;
      }
      files.set(path, text);
    },
    mkdir: make,
    rmdir(dir) {
      if ((children.get(dir)?.size ?? 0) > 0 || under(dir).length > 0) return false;
      steps.push(`rmdir ${dir.slice(OUTER_DIR.length + 1)}`);
      return children.delete(dir);
    },
    folders: (dir) => under(dir).map((each) => each.slice(dir.length + 1)),
    signal: () => true,
    sleep: async () => {},
    now: () => 1_000_000,
    every: () => () => {},
  };
  /** The group of a process, from the folder of the outer lease. */
  const at = (pid: number): string | null => groupOf(pid)?.slice(OUTER_DIR.length) ?? null;
  return { host, steps, at, children, file: (path: string) => files.get(`${OUTER_DIR}/${path}`), groups: () => [...children.keys()].map((dir) => dir.slice(OUTER_DIR.length)) };
}

describe("a lease in a lease (H286)", () => {
  const INNER = `headroom-job-${PID}-lfls`;

  it("gives the files of the limits, with the same numbers as the scope", () => {
    expect(innerFiles({ memoryMb: 100, cpuRate: 1250, cpuWeight: 9 }, 16)).toEqual([
      ["memory.max", "104857600"],
      ["memory.swap.max", "0"],
      ["cpu.max", "200000 100000"],
    ]);
    expect(innerFiles({ cpuWeight: 7 }, 16)).toEqual([["cpu.weight", "140"]]);
    // The kernel refuses a quota under 1 ms.
    expect(cpuMaxOf(1, 1)).toBe("1000 100000");
  });

  it("makes a child cgroup with its own limits below the outer lease, and no new scope", async () => {
    const tree = cgroupTree({ "": [900, PID, 901] });
    const job = await createLinuxJob({ memoryMb: 100, cpuRate: 1250 }, tree.host);
    expect(tree.steps).toEqual([`systemctl --user show --property=Delegate --value ${OUTER}`]);
    // The other processes of the outer lease go into the child with no limit, so the kernel can give the controllers.
    expect([900, 901, PID].map(tree.at)).toEqual([`/${OWN_GROUP}`, `/${OWN_GROUP}`, `/${INNER}`]);
    expect(tree.file("cgroup.subtree_control")).toBe("cpu memory");
    expect(["memory.max", "memory.swap.max", "cpu.max"].map((file) => tree.file(`${INNER}/${file}`))).toEqual(["104857600", "0", "200000 100000"]);
    expect(tree.file(`${OWN_GROUP}/memory.max`)).toBeUndefined();
    expect(job.limitMb).toBe(100);
    expect(job.cpu).toEqual({ mode: "cap", rate: 1250 });
    expect(job.pids()).toEqual([PID]);
  });

  it("puts a second inner lease next to the first, and an inner lease of an inner lease below it", async () => {
    const beside = cgroupTree({ "": [], [OWN_GROUP]: [900, PID], "headroom-job-901-a": [901] });
    await createLinuxJob({ memoryMb: 50 }, beside.host);
    expect([900, 901, PID].map(beside.at)).toEqual([`/${OWN_GROUP}`, "/headroom-job-901-a", `/${INNER}`]);
    const below = cgroupTree({ "": [], [OWN_GROUP]: [900], "headroom-job-901-a": [901, PID] });
    // The outer lease gave its controllers to the first inner lease.
    below.host.write(`${OUTER_DIR}/cgroup.subtree_control`, "+cpu +memory");
    await createLinuxJob({ memoryMb: 50 }, below.host);
    expect([901, PID].map(below.at)).toEqual([`/headroom-job-901-a/${OWN_GROUP}`, `/headroom-job-901-a/${INNER}`]);
  });

  it("counts the processes of the inner leases in the outer lease", async () => {
    const fake = fakeHost();
    let scope: string | null = null;
    fake.host.folders = (path) => (path === scope ? [OWN_GROUP, "headroom-job-501-a"] : []);
    const job = await createLinuxJob({}, fake.host);
    scope = fake.dir();
    fake.files.set(`${scope}/cgroup.procs`, "");
    fake.files.set(`${scope}/${OWN_GROUP}/cgroup.procs`, `${PID}\n`);
    fake.files.set(`${scope}/headroom-job-501-a/cgroup.procs`, "501\n502\n");
    expect(job.pids()).toEqual([PID, 501, 502]);
    expect(job.processes()).toBe(3);
    expect(job.suspend(true)).toBe(2);
  });

  it("changes the CPU limits of an inner lease in its files, not in the scope", async () => {
    const tree = cgroupTree({ "": [PID] });
    const job = await createLinuxJob({ cpuWeight: 7 }, tree.host);
    job.eco(true);
    expect(tree.file(`${INNER}/cpu.weight`)).toBe("1");
    job.eco(false);
    expect(tree.file(`${INNER}/cpu.weight`)).toBe("140");
    expect(job.capCpu(1250)).toBe(true);
    expect(tree.file(`${INNER}/cpu.max`)).toBe("200000 100000");
    expect(tree.steps.filter((step) => step.includes("set-property"))).toEqual([]);
  });

  it("removes the cgroups of the inner leases that ended, and keeps the live ones", async () => {
    const tree = cgroupTree({ "": [], [OWN_GROUP]: [901, PID], "headroom-job-800-a": [], [`headroom-job-800-a/${OWN_GROUP}`]: [], "headroom-job-801-a": [77], "headroom-job-901-b": [], other: [] });
    await createLinuxJob({}, tree.host);
    expect(tree.steps.slice(1)).toEqual([`rmdir headroom-job-800-a/${OWN_GROUP}`, "rmdir headroom-job-800-a"]);
    // The holder 801 ended, but its process 77 lives. The holder 901 lives, and it can be before its own move.
    expect(tree.groups()).toEqual(expect.arrayContaining(["/headroom-job-801-a", "/headroom-job-901-b", "/other"]));
  });

  it("keeps the outer limits only when the scope has no Delegate or the kernel refuses", async () => {
    await expect(createLinuxJob({}, cgroupTree({ "": [PID] }, { delegate: "no" }).host)).rejects.toThrow(`the outer lease ${OUTER} has no Delegate`);
    const shared = cgroupTree({ "": [PID] }, { refuse: "cgroup.subtree_control" });
    await expect(createLinuxJob({}, shared.host)).rejects.toThrow("the outer lease gives no controller to an inner lease (EACCES cgroup.subtree_control)");
    const limit = cgroupTree({ "": [PID] }, { refuse: "memory.max" });
    await expect(createLinuxJob({ memoryMb: 5 }, limit.host)).rejects.toThrow(`the system refused the inner lease in ${OUTER} (EACCES memory.max)`);
    expect(limit.groups()).toEqual(["", `/${OWN_GROUP}`]);
    // A kernel with no swap has no file memory.swap.max.
    expect((await createLinuxJob({ memoryMb: 5 }, cgroupTree({ "": [PID] }, { refuse: "memory.swap.max" }).host)).limitMb).toBe(5);
  });
});
