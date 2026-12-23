import { describe, expect, it } from "vitest";
import { CGROUP_ROOT, OWN_GROUP, stopEndedClient } from "./cgroup.ts";
import { APP, fakeHost, PID, type FakeOptions } from "./fixtures/cgroup-host.ts";

/** The client that another process stopped. */
const CLIENT = 700;
const GROUP = `headroom-job-${CLIENT}-a1.scope`;

/** This function gives a computer with processes in cgroups below the user manager. The daemon is the process `PID`. */
function computer(groups: Readonly<Record<string, readonly number[]>>, options: FakeOptions = {}) {
  const fake = fakeHost(options);
  for (const [path, pids] of Object.entries(groups)) fake.files.set(`${CGROUP_ROOT}${APP}/${path}/cgroup.procs`, pids.map((pid) => `${pid}\n`).join(""));
  const writes: string[] = [];
  const write = fake.host.write;
  fake.host.write = (path, text) => {
    write(path, text);
    writes.push(path.slice(`${CGROUP_ROOT}${APP}/`.length));
  };
  return { ...fake, writes, stop: () => stopEndedClient(CLIENT, 1000, fake.host) };
}

describe("the processes that a client left when another process stopped it", () => {
  it("stops the full scope of the client in one step, and no other scope", () => {
    const { stop, steps, writes } = computer({ [GROUP]: [701, 702], "headroom-job-7001-a1.scope": [7002], "headroom-job-800-a1.scope": [801], "editor.service": [900] });
    expect(stop()).toEqual([{ unit: GROUP, pids: [701, 702] }]);
    expect(writes).toEqual([`${GROUP}/cgroup.kill`]);
    expect(steps).toEqual(["write cgroup.kill 1"]);
  });

  it("stops each process when the kernel has no cgroup.kill", () => {
    const { stop, steps } = computer({ [GROUP]: [701, 702] }, { killFile: false });
    expect(stop()).toEqual([{ unit: GROUP, pids: [701, 702] }]);
    expect(steps).toEqual(["SIGKILL 701", "SIGKILL 702"]);
  });

  it("stops nothing while the client is in its cgroup, also in the child for its own processes", () => {
    expect(computer({ [GROUP]: [CLIENT, 701] }).stop()).toEqual([]);
    const own = computer({ [GROUP]: [], [`${GROUP}/${OWN_GROUP}`]: [CLIENT, 701] });
    expect(own.stop()).toEqual([]);
    expect(own.steps).toEqual([]);
  });

  it("stops the old scope of a client whose process ID a new client has", () => {
    const { stop, writes } = computer({ [GROUP]: [701], [`headroom-job-${CLIENT}-b2.scope`]: [CLIENT, 702] });
    expect(stop()).toEqual([{ unit: GROUP, pids: [701] }]);
    expect(writes).toEqual([`${GROUP}/cgroup.kill`]);
  });

  it("keeps an inner lease whose client is alive, and stops an inner lease whose client ended", () => {
    const { stop, steps } = computer({ [GROUP]: [], [`${GROUP}/${OWN_GROUP}`]: [701], [`${GROUP}/headroom-job-710-a1`]: [710, 711], [`${GROUP}/headroom-job-720-a1`]: [721] });
    expect(stop()).toEqual([{ unit: GROUP, pids: [701, 721] }]);
    expect(steps).toEqual(["SIGKILL 701", "SIGKILL 721"]);
  });

  it("keeps the daemon when a job started it", () => {
    const { stop, steps } = computer({ [GROUP]: [701, PID] });
    expect(stop()).toEqual([{ unit: GROUP, pids: [701] }]);
    expect(steps).toEqual(["SIGKILL 701"]);
  });

  it("finds the client of an inner lease, and keeps its outer lease", () => {
    const outer = "headroom-job-600-a1.scope";
    const { stop, writes } = computer({ [`${outer}/${OWN_GROUP}`]: [600, 601], [`${outer}/headroom-job-${CLIENT}-a1`]: [701] });
    expect(stop()).toEqual([{ unit: `headroom-job-${CLIENT}-a1`, pids: [701] }]);
    expect(writes).toEqual([`${outer}/headroom-job-${CLIENT}-a1/cgroup.kill`]);
  });

  it("gives nothing for a client with no cgroup, and for a cgroup with no process", () => {
    expect(computer({ "headroom-job-800-a1.scope": [801] }).stop()).toEqual([]);
    expect(computer({ [GROUP]: [] }).stop()).toEqual([]);
  });
});
