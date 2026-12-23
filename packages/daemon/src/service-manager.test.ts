import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ServiceCommand } from "./service-definition.ts";
import { serviceManagerOf, systemdUserManager, windowsTaskManager, type ExecResult, type ServiceHost } from "./service-manager.ts";

const command: ServiceCommand = {
  node: "/usr/bin/node",
  nodeOptions: ["--title=headroom-daemon"],
  cli: "/opt/headroom/current/packages/daemon/src/cli.ts",
  // test-ports: arguments of a definition, no bind
  args: ["serve", "--background", "--log", "/home/a/.headroom/daemon.log", "--port", "7071"],
};

/** A fake host: each step goes to `steps`, and `answers` gives the result of a command by the start of its line. */
function fakeHost(dir: string, answers: readonly (readonly [string, ExecResult])[] = []): { host: ServiceHost; steps: string[] } {
  const steps: string[] = [];
  const host: ServiceHost = {
    exec(file, args, quiet) {
      const line = [file, ...args].join(" ");
      steps.push(`${quiet ? "exec quiet" : "exec"}: ${line}`);
      return answers.find(([start]) => line.startsWith(start))?.[1] ?? { code: 0, out: "" };
    },
    home: dir,
    logPath: join(dir, "daemon.log"),
    unitPath: join(dir, "config", "systemd", "user", "headroom.service"),
    taskUser: "HOST\\a",
    userName: "a",
    daemonPid: () => 41,
    isAlive: (pid) => pid === 41,
    stopDaemon: (pid) => void steps.push(`stopDaemon ${pid}`),
    planStop: (pid) => void steps.push(`planStop ${pid}`),
    unplanStop: () => void steps.push("unplanStop"),
    startOutsideJob: async (line, cwd) => {
      steps.push(`startOutsideJob in ${cwd === dir ? "home" : cwd}: ${line}`);
      return { pid: 7, breakaway: true, jobFlags: 0x2000 };
    },
    say: (line) => void steps.push(`say: ${line}`),
    fail: (line) => void steps.push(`fail: ${line}`),
  };
  return { host, steps };
}

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "headroom-service-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("serviceManagerOf (H269)", () => {
  it("gives the task on Windows, the user unit on Linux, and none on another platform", () => {
    const { host } = fakeHost("/none");
    expect(serviceManagerOf("win32", host)?.platform).toBe("win32");
    expect(serviceManagerOf("linux", host)?.platform).toBe("linux");
    expect(serviceManagerOf("darwin", host)).toBeNull();
  });
});

describe("the scheduled task on Windows (H269)", () => {
  it("writes the definition as UTF-16 with a byte order mark, registers it, and starts it", () => {
    const { host, steps } = fakeHost(dir);
    expect(windowsTaskManager(host).install(command)).toBe(0);
    const file = join(dir, "service.xml");
    const bytes = readFileSync(file);
    expect([bytes[0], bytes[1]]).toEqual([0xff, 0xfe]);
    expect(steps).toEqual([`exec: schtasks /Create /TN headroom /XML ${file} /F`, "exec: schtasks /Run /TN headroom", `say: The task "headroom" starts headroom at logon. The log is ${host.logPath}.`]);
  });

  it("reads the arguments after the CLI back from its definition", () => {
    const { host } = fakeHost(dir);
    const manager = windowsTaskManager(host);
    expect(manager.registeredArgs()).toBeNull();
    manager.define(command, true);
    expect(manager.registeredArgs()).toEqual(command.args);
  });

  it("does not start the task when the register fails", () => {
    const { host, steps } = fakeHost(dir, [["schtasks /Create", { code: 5, out: "Access is denied." }]]);
    expect(windowsTaskManager(host).install(command)).toBe(5);
    expect(steps).toEqual([`exec: schtasks /Create /TN headroom /XML ${join(dir, "service.xml")} /F`]);
  });

  it("stops the old daemon before the start of a restart, unless the caller waited for its exit", () => {
    const first = fakeHost(dir);
    expect(windowsTaskManager(first.host).restart(41, false)).toBe(0);
    expect(first.steps).toEqual(["stopDaemon 41", "exec quiet: schtasks /Run /TN headroom"]);
    const second = fakeHost(dir);
    windowsTaskManager(second.host).restart(41, true);
    expect(second.steps).toEqual(["exec quiet: schtasks /Run /TN headroom"]);
  });

  it("tells how to register the task when a restart does not start it", () => {
    const { host, steps } = fakeHost(dir, [["schtasks /Run", { code: 1, out: "" }]]);
    expect(windowsTaskManager(host).restart(null, false)).toBe(1);
    expect(steps.at(-1)).toBe('fail: The task "headroom" did not start. Register it with: headroom service install');
  });

  it("starts the task again at each 10th attempt while a restart waits", () => {
    const { host, steps } = fakeHost(dir);
    const manager = windowsTaskManager(host);
    for (let attempt = 1; attempt <= 30; attempt++) manager.kick(attempt);
    expect(steps).toEqual(Array.from({ length: 3 }, () => "exec quiet: schtasks /Run /TN headroom"));
  });

  it("marks the stop as planned, and starts the helper outside the job, from the daemon", async () => {
    const { host, steps } = fakeHost(dir);
    const lines: string[] = [];
    expect(await windowsTaskManager(host).restartFromDaemon(41, "helper line", (line) => lines.push(line))).toBe(true);
    expect(steps).toEqual(["planStop 41", "startOutsideJob in home: helper line"]);
    expect(lines).toEqual(["The helper (process 7) runs outside the job of the task. It starts the task after this daemon stops. The job of the daemon has the limit flags 0x2000."]);
  });

  it("disables the task before it stops the daemon, and stops nothing when the task is not registered", () => {
    const first = fakeHost(dir);
    expect(windowsTaskManager(first.host).stop()).toBe(0);
    expect(first.steps).toEqual(["exec quiet: schtasks /Change /TN headroom /DISABLE", "stopDaemon 41", 'say: headroom stopped. The task "headroom" is disabled until: headroom service start']);
    const second = fakeHost(dir, [["schtasks /Change", { code: 1, out: "" }]]);
    expect(windowsTaskManager(second.host).stop()).toBe(1);
    expect(second.steps).toEqual(["exec quiet: schtasks /Change /TN headroom /DISABLE", 'fail: The task "headroom" is not registered.']);
  });

  it("enables the task before it starts it, and ends the task before it deletes it", () => {
    const { host, steps } = fakeHost(dir);
    const manager = windowsTaskManager(host);
    manager.start();
    manager.remove();
    expect(steps).toEqual(["exec quiet: schtasks /Change /TN headroom /ENABLE", "exec: schtasks /Run /TN headroom", "exec quiet: schtasks /End /TN headroom", "exec: schtasks /Delete /TN headroom /F"]);
  });

  it("prints each line of the status one time, and only the lines of its keys", () => {
    const out = ["Folder: \\", "Status: Ready", "Last Run Time: 12/8/2026 2:00:00 PM", "Author: HOST\\a", "Status: Ready"].join("\r\n");
    const { host, steps } = fakeHost(dir, [["schtasks /Query", { code: 0, out }]]);
    expect(windowsTaskManager(host).status()).toBe(0);
    expect(steps.at(-1)).toBe("say: Status: Ready\nLast Run Time: 12/8/2026 2:00:00 PM");
  });
});

describe("the systemd user unit on Linux (H269)", () => {
  it("writes the unit in a new folder, enables it, and turns on linger, so the daemon starts at boot with no login", () => {
    const { host, steps } = fakeHost(dir, [["loginctl show-user", { code: 0, out: "no" }]]);
    expect(systemdUserManager(host).install(command)).toBe(0);
    expect(readFileSync(host.unitPath, "utf8")).toContain("ExecStart=/usr/bin/node --title=headroom-daemon");
    expect(steps).toEqual([
      "exec: systemctl --user daemon-reload",
      "exec: systemctl --user enable --now headroom.service",
      `say: The unit ${host.unitPath} starts headroom at login. Its log: journalctl --user -u headroom`,
      "exec quiet: loginctl show-user a --property=Linger --value",
      "exec quiet: loginctl enable-linger a",
      "say: Linger is on: systemd starts the unit at boot, also with no login.",
    ]);
  });

  it("does not turn on linger again when it is on", () => {
    const { host, steps } = fakeHost(dir, [["loginctl show-user", { code: 0, out: "yes\n" }]]);
    systemdUserManager(host).install(command);
    expect(steps.filter((step) => step.includes("enable-linger"))).toEqual([]);
  });

  it("tells the command of an administrator when the user cannot turn on linger", () => {
    const { host, steps } = fakeHost(dir, [
      ["loginctl show-user", { code: 1, out: "User a is not logged in or lingering." }],
      ["loginctl enable-linger", { code: 1, out: "Access denied" }],
    ]);
    expect(systemdUserManager(host).install(command)).toBe(0);
    expect(steps.at(-1)).toBe("fail: Linger is off: the unit stops at the last logout, and does not start at boot. An administrator turns it on with: loginctl enable-linger a");
  });

  it("does not enable the unit when the reload fails", () => {
    const { host, steps } = fakeHost(dir, [["systemctl --user daemon-reload", { code: 1, out: "Failed to connect to bus" }]]);
    expect(systemdUserManager(host).install(command)).toBe(1);
    expect(steps).toEqual(["exec: systemctl --user daemon-reload"]);
  });

  it("reads the arguments after the CLI back from its unit", () => {
    const { host } = fakeHost(dir);
    const manager = systemdUserManager(host);
    expect(manager.registeredArgs()).toBeNull();
    manager.define(command, true);
    expect(manager.registeredArgs()).toEqual(command.args);
  });

  it("gives each restart to systemd, with no second start", async () => {
    const { host, steps } = fakeHost(dir);
    const manager = systemdUserManager(host);
    expect(manager.restart(41, false)).toBe(0);
    for (let attempt = 1; attempt <= 30; attempt++) manager.kick(attempt);
    expect(await manager.restartFromDaemon(41, "helper line", () => undefined)).toBe(false);
    expect(steps).toEqual(["exec: systemctl --user restart headroom.service", "planStop 41", "exec quiet: systemctl --user --no-block restart headroom.service"]);
  });

  it("removes the mark of a planned stop when systemd refuses the restart from the daemon", async () => {
    const { host, steps } = fakeHost(dir, [["systemctl --user --no-block", { code: 1, out: "Unit not found" }]]);
    await expect(systemdUserManager(host).restartFromDaemon(41, "", () => undefined)).rejects.toThrow("systemctl did not restart the unit: Unit not found");
    expect(steps.at(-1)).toBe("unplanStop");
  });

  it("stops, starts and removes the unit, and deletes its file", () => {
    const { host, steps } = fakeHost(dir);
    const manager = systemdUserManager(host);
    manager.define(command, true);
    manager.stop();
    manager.start();
    manager.remove();
    expect(existsSync(host.unitPath)).toBe(false);
    expect(steps.slice(1)).toEqual([
      "exec: systemctl --user stop headroom.service",
      "exec: systemctl --user start headroom.service",
      "exec: systemctl --user disable --now headroom.service",
      "exec quiet: systemctl --user daemon-reload",
    ]);
  });

  it("tells the state of linger in the status of a registered unit", () => {
    const { host, steps } = fakeHost(dir, [["loginctl show-user", { code: 0, out: "no" }]]);
    const manager = systemdUserManager(host);
    manager.status();
    expect(steps).toEqual(["exec: systemctl --user status headroom.service --no-pager"]);
    manager.define(command, true);
    manager.status();
    expect(steps.at(-1)).toBe("say: Linger: off. The unit stops at the last logout. An administrator turns it on with: loginctl enable-linger a");
  });
});
