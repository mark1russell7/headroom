import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { accountOf, linuxReboot, systemServiceOf, systemdUnit } from "./linux-system.ts";
import { linuxSampler } from "./linux.ts";
import { rebootBudget, rebootLines } from "./reboot.ts";

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "headroom-linux-system-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("the systemd service of a process", () => {
  it.each([
    ["0::/system.slice/tailscaled.service\n", "tailscaled.service"],
    ["0::/system.slice/system-getty.slice/getty@tty1.service\n", "getty@tty1.service"],
    // The groups that a service makes under its unit have no effect.
    ["0::/system.slice/ci.service/tailscaled.service\n", "ci.service"],
    ["0::/system.slice/_cgroup.service\n", "cgroup.service"],
    // A hybrid computer has the path of systemd on its own line.
    ["12:cpu,cpuacct:/system.slice\n1:name=systemd:/system.slice/ssh.service\n0::/\n", "ssh.service"],
    // A login, a container, a lease and the first process are no service.
    ["0::/user.slice/user-1001.slice/session-3.scope\n", null],
    ["0::/system.slice/docker-0a1b.scope\n", null],
    ["0::/init.scope\n", null],
    ["0::/\n", null],
    ["", null],
    // A user can give any name to a unit of the own manager, so such a unit is no proof.
    ["0::/user.slice/user-1001.slice/user@1001.service/app.slice/tailscaled.service\n", null],
    ["0::/user.slice/user-1001.slice/user@1001.service/init.scope\n", null],
    // A process outside the cgroup namespace of the reader.
    ["0::/../../system.slice/ssh.service\n", null],
  ])("gives the unit of %j", (text, unit) => {
    expect(systemServiceOf(text)).toBe(unit);
  });

  it("gives the account of the process", () => {
    expect(accountOf("Name:\tx\nUid:\t0\t0\t0\t0\n")).toBe("root");
    expect(accountOf("Uid:\t1000\t1001\t1001\t1001\n")).toBe("uid 1001");
    expect(accountOf("Name:\tx\n")).toBeNull();
  });

  it("gives the service through the sampler, from the files of /proc", () => {
    const folder = join(root, "42");
    mkdirSync(folder);
    writeFileSync(join(folder, "cgroup"), "0::/system.slice/tailscaled.service\n");
    writeFileSync(join(folder, "status"), "Name:\ttailscaled\nUid:\t0\t0\t0\t0\n");
    const sampler = linuxSampler(root, root);
    // The fixture has no link `exe`, as for a process of another user.
    expect(sampler.servicesOfProcess?.(42)).toEqual([{ name: "tailscaled.service", pid: 42, program: null, account: "root" }]);
    writeFileSync(join(folder, "cgroup"), "0::/user.slice/user-1001.slice/session-3.scope\n");
    expect(sampler.servicesOfProcess?.(42)).toEqual([]);
    // An ended process gives an error and not an empty answer, so the peer cache keeps nothing.
    expect(() => sampler.servicesOfProcess?.(43)).toThrow(/ENOENT/);
  });
});

describe("the unit of a process", () => {
  it.each([
    ["a unit of a user", "0::/user.slice/user-1001.slice/user@1001.service/app.slice/backup.service\n", "backup.service"],
    ["a service of the system", "0::/system.slice/tailscaled.service\n", "tailscaled.service"],
    ["a group below a service", "0::/system.slice/tailscaled.service/worker\n", "tailscaled.service"],
    ["a scope", "0::/user.slice/user-1001.slice/user@1001.service/app.slice/headroom-job-7-1.scope\n", "headroom-job-7-1.scope"],
    ["the login of a person", "0::/user.slice/user-1001.slice/session-3.scope\n", null],
    ["the user manager", "0::/user.slice/user-1001.slice/user@1001.service/init.scope\n", null],
    ["a kernel thread", "0::/\n", null],
    ["a hybrid computer", "4:memory:/x\n1:name=systemd:/system.slice/cron.service\n0::/\n", "cron.service"],
  ])("gives the unit of %s", (_name, text, unit) => {
    expect(systemdUnit(text)).toBe(unit);
  });

  it("comes from the files of /proc, and not for a kernel thread or an ended process", () => {
    mkdirSync(join(root, "44"));
    writeFileSync(join(root, "44", "cgroup"), "0::/system.slice/cron.service\n");
    const sampler = linuxSampler(root, root);
    expect(sampler.unitOf?.({ pid: 44, ppid: 1 })).toBe("cron.service");
    expect(sampler.unitOf?.({ pid: 44, ppid: 2 })).toBeNull();
    expect(sampler.unitOf?.({ pid: 45, ppid: 1 })).toBeNull();
  });
});

describe("the mark of a reboot that waits", () => {
  const put = (path: string, text: string): void => {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const lines = (): string[] =>
    rebootLines(rebootBudget({ at: 0, pools: [], windows: linuxReboot(root), bootedAt: null, drain: null, resumePlan: null }));

  it("reads /var/run/reboot-required and names the packages", () => {
    put("etc/debian_version", "13.2\n");
    expect(linuxReboot(root)).toEqual({ system: "Linux", pending: false, sources: [] });
    expect(lines()).toContain("Linux: no update waits for a reboot.");
    put("var/run/reboot-required", "*** System restart required ***\n");
    expect(linuxReboot(root)).toEqual({ system: "Linux", pending: true, sources: ["/var/run/reboot-required"] });
    put("var/run/reboot-required.pkgs", "linux-image-6.12\nlinux-image-6.12\nlibc6\n");
    expect(linuxReboot(root)?.sources).toEqual(["linux-image-6.12", "libc6"]);
    expect(lines()[0]).toBe("Reboot: Reboot when it suits you: a system update waits for a reboot.");
    expect(lines()).toContain("Linux: an update waits for a reboot (linux-image-6.12, libc6).");
    put("var/run/reboot-required.pkgs", "a\nb\nc\nd\ne\nf\n");
    expect(linuxReboot(root)?.sources).toEqual(["a", "b", "c", "d", "2 more"]);
  });

  it("gives no answer on a distribution with no such mark", () => {
    expect(linuxReboot(root)).toBeNull();
    expect(lines()).toContain("Updates: headroom cannot read if an update waits for a reboot.");
  });
});
