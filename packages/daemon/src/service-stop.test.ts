import { delay } from "@mark1russell7/algebra/clock";
import { fakeHost, type FakeHost, type FakeHostOptions } from "@mark1russell7/service/testing";
import { describe, expect, it } from "vitest";
import type { Connection } from "./client.ts";
import { serviceSpec, type ServiceCommand } from "./service-definition.ts";
import { endService } from "./service-stop.ts";

const PID = 4242;
const WALL = 1_000_000_000_000;
const DISCOVERY = "/srv/state/daemon.json";
const command: ServiceCommand = { node: "/usr/bin/node", nodeOptions: ["--title=headroom-daemon"], cli: "/srv/headroom/cli.ts", args: ["serve"] };

interface Setup {
  readonly platform: "win32" | "linux";
  /** This function answers the call `service.stop` of the daemon. */
  readonly answer?: (host: FakeHost) => unknown;
  readonly host?: FakeHostOptions;
  readonly connected?: boolean;
}

/** This function gives a host with a live daemon, and the parts of `endService` with a record of each step. */
function setup({ platform, answer = () => ({ stopping: true, handOff: 6 }), host: options = {}, connected = true }: Setup) {
  const steps: string[] = [];
  const lines: string[] = [];
  const problems: string[] = [];
  const host: FakeHost = fakeHost({
    platform,
    ...options,
    answer: (each) => {
      steps.push([each.file, ...each.args].join(" "));
      return options.answer?.(each);
    },
  });
  host.processes.set(PID, WALL - 60_000);
  host.files.set(DISCOVERY, JSON.stringify({ pid: PID, startedAt: new Date(WALL - 60_000).toISOString(), url: "http://127.0.0.1:1", port: 1, token: "test" }));
  const connection: Connection = {
    endpoint: "http://127.0.0.1:1/api",
    call: async <T>(path: readonly string[], input: unknown): Promise<T> => {
      steps.push(`${path.join(".")} ${JSON.stringify(input)}`);
      return answer(host) as T;
    },
  };
  const parts = {
    spec: serviceSpec(command, platform),
    ports: host.ports,
    discovery: DISCOVERY,
    pid: PID,
    connection: connected ? connection : null,
    waitMs: 5000,
    plan: (pid: number) => steps.push(`plan ${pid}`),
    unplan: () => steps.push("unplan"),
    say: (line: string) => lines.push(line),
    fail: (line: string) => problems.push(line),
  };
  return { host, steps, lines, problems, parts };
}

/** This function moves the clock of the host until the operation ends. */
async function finish(host: FakeHost, work: Promise<number>): Promise<number> {
  let done = false;
  void work.finally(() => (done = true));
  for (let turn = 0; turn < 200 && !done; turn += 1) {
    await host.settle();
    if (!done) await host.clock.advance(250);
  }
  return work;
}

/** This function ends the daemon after a time as a clean stop does: its discovery file goes too. */
const cleanEnd = (host: FakeHost, afterMs: number) => {
  void delay(host.ports.clock, afterMs).then(() => {
    host.processes.delete(PID);
    host.files.delete(DISCOVERY);
  });
  return { stopping: true, handOff: 6 };
};

describe("the stop of the service on Windows (H54)", () => {
  it("disables the task, asks the daemon for its clean stop, and then ends the task with no kill", async () => {
    const { host, steps, lines, parts } = setup({ platform: "win32", answer: (each) => cleanEnd(each, 2000) });
    expect(await finish(host, endService("stop", parts))).toBe(0);
    expect(steps).toEqual([
      "plan 4242",
      "schtasks /Change /TN headroom /DISABLE",
      'service.stop {"reason":"a stop of the service"}',
      "schtasks /End /TN headroom",
      "unplan",
    ]);
    expect(lines).toEqual([
      "headroom: the daemon (process 4242) stops cleanly. 6 detached jobs that waited get a client, which waits for the next daemon.",
      "headroom stopped. It stays stopped until: headroom service start",
    ]);
  });

  it("kills the process tree of a daemon that stays, and keeps the mark of the planned stop", async () => {
    const { host, steps, parts } = setup({ platform: "win32" });
    expect(await finish(host, endService("stop", parts))).toBe(0);
    expect(host.clock.now()).toBeGreaterThanOrEqual(5000);
    expect(steps.at(-1)).toBe("taskkill /T /F /PID 4242");
    expect(steps).not.toContain("unplan");
  });

  it("does not wait for a daemon that has no clean stop, or that does not answer", async () => {
    const old = setup({
      platform: "win32",
      answer: () => {
        throw new Error("No procedure service.stop");
      },
    });
    const silent = setup({ platform: "win32", connected: false });
    for (const { host, steps, lines, parts } of [old, silent]) {
      expect(await finish(host, endService("stop", parts))).toBe(0);
      expect(host.clock.now()).toBeLessThan(1000);
      expect(steps.at(-1)).toBe("taskkill /T /F /PID 4242");
      expect(lines[0]).toMatch(/did not take a clean stop: (No procedure service.stop|the daemon does not answer)/);
    }
  });

  it("removes the task after the clean stop", async () => {
    const { host, steps, lines, parts } = setup({ platform: "win32", answer: (each) => cleanEnd(each, 500) });
    expect(await finish(host, endService("remove", parts))).toBe(0);
    expect(steps).toEqual([
      "plan 4242",
      "schtasks /Change /TN headroom /DISABLE",
      'service.stop {"reason":"a removal of the service"}',
      "schtasks /End /TN headroom",
      "schtasks /Delete /TN headroom /F",
      "unplan",
    ]);
    expect(lines.at(-1)).toBe("headroom stopped, and its service is removed.");
  });

  it("gives the code 1 and the cause when the task does not exist", async () => {
    const { host, problems, parts } = setup({ platform: "win32", host: { answer: () => ({ code: 1, out: "ERROR: no such task" }) } });
    expect(await finish(host, endService("stop", { ...parts, pid: null, connection: null }))).toBe(1);
    expect(problems).toEqual([expect.stringMatching(/^headroom: the service did not stop: schtasks .*no such task/)]);
  });
});

describe("the stop of the service on Linux (H54)", () => {
  /** systemd sends SIGTERM to the daemon of its unit, and the daemon stops cleanly. */
  const systemd = (host: () => FakeHost): FakeHostOptions => ({
    answer: () => {
      host().processes.delete(PID);
      host().files.delete(DISCOVERY);
      return undefined;
    },
  });

  it("disables the unit, so the next login does not start the daemon again, and does not ask a daemon that ended", async () => {
    for (const operation of ["stop", "remove"] as const) {
      const test: ReturnType<typeof setup> = setup({ platform: "linux", host: systemd(() => test.host) });
      expect(await finish(test.host, endService(operation, test.parts))).toBe(0);
      expect(test.steps.slice(0, 2)).toEqual(["plan 4242", "systemctl --user disable --now headroom.service"]);
      expect(test.steps.filter((step) => step.startsWith("service.stop"))).toEqual([]);
      expect(test.steps.at(-1)).toBe("unplan");
    }
  });

  it("asks a daemon that systemd did not start for its clean stop", async () => {
    const { host, steps, parts } = setup({ platform: "linux", answer: (each) => cleanEnd(each, 1000) });
    expect(await finish(host, endService("stop", parts))).toBe(0);
    expect(steps).toEqual(["plan 4242", "systemctl --user disable --now headroom.service", 'service.stop {"reason":"a stop of the service"}', "unplan"]);
  });

  it("tells of a daemon that stays, with the code 1", async () => {
    const { host, problems, parts } = setup({ platform: "linux" });
    expect(await finish(host, endService("stop", parts))).toBe(1);
    expect(problems).toEqual(["headroom: the service is stopped, but the daemon (process 4242) still runs. Stop that process."]);
  });
});
