/**
 * The fake computer of the tests of a lease on Linux (H7, H287). The files are a map, and the scope appears when `busctl` operates.
 */
import { cgroupPathOf, type CgroupHost, type JobSignal } from "../cgroup.ts";

/** The process ID of the holder. */
export const PID = 4242;
const SESSION = "/user.slice/user-1000.slice/session-3.scope";
/** The cgroup of the apps of the user manager. */
export const APP = "/user.slice/user-1000.slice/user@1000.service/app.slice";

export interface FakeOptions {
  readonly from?: string | null;
  readonly busctl?: { code: number; err: string };
  /** False: the fake is a systemd before 253, which refuses the property OOMPolicy of a scope. */
  readonly oomPolicy?: boolean;
  readonly moves?: boolean;
  readonly controllers?: string;
  readonly killFile?: boolean;
  readonly systemctl?: number;
  /** False: systemd finds no drive for the path of a disk cap (H37). */
  readonly drive?: boolean;
  /** The answer of systemd about `Delegate` of the outer scope. */
  readonly delegate?: string;
}

/** The fake computer, with what a test reads and does on it. */
export interface FakeComputer {
  readonly host: { -readonly [Key in keyof CgroupHost]: CgroupHost[Key] };
  readonly files: Map<string, string>;
  /** Each command, write and signal, in order. */
  readonly steps: string[];
  /** This function gives the folder of the cgroup of the holder. */
  readonly dir: () => string;
  /** This function runs the count of the processes one time. */
  readonly tick: () => void;
  readonly countStopped: () => boolean;
}

/** A fake computer: the files are a map, and the scope appears when busctl operates. Each step goes into `steps`. */
export function fakeHost(options: FakeOptions = {}): FakeComputer {
  const files = new Map<string, string>();
  const steps: string[] = [];
  const alive = new Set<number>([PID, 501, 502]);
  let count: (() => void) | null = null;
  let stoppedCount = false;
  if (options.from !== null) files.set(`/proc/${PID}/cgroup`, `0::${options.from ?? SESSION}\n`);
  // A test can change a function of the host before the start of the job.
  const host: FakeComputer["host"] = {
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
          const rate = args[args.indexOf("IOReadBandwidthMax") + 4];
          if (args.includes("IOReadBandwidthMax")) files.set(`${dir}/io.max`, options.drive === false ? "" : `8:0 rbps=${rate} wbps=${rate} riops=max wiops=max\n`);
          files.set(`${dir}/cpu.stat`, "usage_usec 2500000\nuser_usec 2000000\nsystem_usec 500000\n");
          files.set(`${dir}/memory.peak`, String(300 * 1024 * 1024));
          files.set(`${dir}/memory.current`, String(200 * 1024 * 1024));
        }
        return { pid: 77, code: answer.code, out: "", err: answer.err };
      }
      if (args.includes("show")) return { pid: 77, code: 0, out: `${options.delegate ?? "yes"}\n`, err: "" };
      return { pid: 77, code: options.systemctl ?? 0, out: "", err: "" };
    },
    read: (path) => files.get(path) ?? null,
    write(path, text) {
      if (path.endsWith("cgroup.kill") && options.killFile === false) throw new Error("ENOENT");
      steps.push(`write ${path.split("/").pop()} ${text}`);
    },
    mkdir: () => {},
    rmdir: () => true,
    folders: (path) => [...new Set([...files.keys()].filter((file) => file.startsWith(`${path}/`)).map((file) => file.slice(path.length + 1).split("/")).filter((parts) => parts.length > 1).map((parts) => parts[0] ?? ""))],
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
