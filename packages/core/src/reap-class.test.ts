import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CONSOLE_SUBSYSTEM,
  keepReason,
  parseServiceProcesses,
  peSubsystem,
  readImageSubsystem,
  SERVICE_ENTRY_BYTES,
  serviceOfCgroup,
  systemRootOf,
  type KeepContext,
  type ProcessFacts,
} from "./reap-class.ts";

const WINDOWS = "C:\\WINDOWS";
/** The subsystem of each program of the fixture: 2 for a program with windows, 3 for a console program. */
const SUBSYSTEMS = new Map<string, number>([
  ["c:\\windows\\system32\\winlogon.exe", 2],
  ["c:\\windows\\system32\\csrss.exe", 1],
  ["c:\\windows\\system32\\curl.exe", CONSOLE_SUBSYSTEM],
  ["c:\\windows\\system32\\findstr.exe", CONSOLE_SUBSYSTEM],
  ["c:\\windows\\system32\\cmd.exe", CONSOLE_SUBSYSTEM],
]);
const CONTEXT: KeepContext = { systemRoot: WINDOWS, subsystemOf: (image) => SUBSYSTEMS.get(image.toLowerCase()) ?? null };

/** This function gives the facts of a process: by default no service. `services: null` is a computer with no read of the services. */
function facts(name: string, image: string | null | undefined, command: string | null = name, services: readonly string[] | null = []): ProcessFacts {
  return { name, command, image, services: services ?? undefined };
}

describe("the keep rule of the reap list (H214)", () => {
  it("keeps the OneDrive case of 2026-11-19, with the record of a session, as a program of OneDrive", () => {
    // The process 40692 had the owner session:alerts-be, because a process of that session was its parent.
    const onedrive = facts(
      "OneDrive.Sync.Service.exe",
      "C:\\Program Files\\Microsoft OneDrive\\25.000.0101.0001\\OneDrive.Sync.Service.exe",
      "OneDrive.Sync.Service /silentConfig",
    );
    expect(keepReason(onedrive, CONTEXT)).toEqual({ kind: "app", detail: "onedrive", text: "a program of OneDrive" });
    // With no read of the program, the name of the program decides.
    expect(keepReason(facts("OneDrive.exe", undefined), CONTEXT)).toMatchObject({ kind: "app", detail: "onedrive" });
    // A program in the folder of the app with a name that is not in the catalog.
    expect(keepReason(facts("Updater.exe", "C:\\Users\\<you>\\AppData\\Local\\Microsoft\\OneDrive\\Update\\Updater.exe"), CONTEXT)).toMatchObject({ detail: "onedrive" });
  });

  it("keeps the process of a service, with the names of its services", () => {
    expect(keepReason(facts("svchost.exe", "C:\\Windows\\System32\\svchost.exe", null, ["DHCP Client"]), CONTEXT)).toEqual({
      kind: "service",
      detail: "DHCP Client",
      text: "the process of the service DHCP Client",
    });
    const many = keepReason(facts("svchost.exe", null, null, ["A", "B", "C", "D", "E"]), CONTEXT);
    expect(many).toMatchObject({ kind: "service", detail: "A, B, C, D, E", text: "the process of the services A, B, C and 2 more" });
    expect(keepReason(facts("svchost.exe", null, null, ["A", "B"]), CONTEXT)?.text).toBe("the process of the services A and B");
    // A program of a session can be the program of a service too, so only the process ID of the service counts.
    expect(keepReason(facts("node.exe", "C:\\Program Files\\nodejs\\node.exe"), CONTEXT)).toBeNull();
  });

  it("keeps a program of Windows with windows, and lists a console program of Windows as a reap case", () => {
    expect(keepReason(facts("winlogon.exe", "C:\\Windows\\System32\\winlogon.exe", null), CONTEXT)).toEqual({
      kind: "system",
      detail: "C:\\Windows\\System32\\winlogon.exe",
      text: "a program of Windows (winlogon.exe)",
    });
    // A native program: csrss.exe.
    expect(keepReason(facts("csrss.exe", "C:\\Windows\\System32\\csrss.exe", null), CONTEXT)).toMatchObject({ kind: "system" });
    // The console programs of the Windows folder are tools of a session.
    expect(keepReason(facts("curl.exe", "C:\\Windows\\System32\\curl.exe", "curl -s https://example.com"), CONTEXT)).toBeNull();
    expect(keepReason(facts("findstr.exe", "c:\\windows\\system32\\findstr.exe", "findstr /c:x"), CONTEXT)).toBeNull();
    // A folder that only starts with the name of the Windows folder is not in it.
    expect(keepReason(facts("tool.exe", "C:\\WINDOWS.old\\tool.exe"), CONTEXT)).toBeNull();
  });

  it("keeps a program of the Windows folder whose subsystem is not readable", () => {
    // A false keep leaves a process that runs. A false reap stops a process of the system.
    expect(keepReason(facts("LogonUI.exe", "C:\\Windows\\System32\\LogonUI.exe", null), CONTEXT)).toMatchObject({ kind: "system" });
    expect(keepReason(facts("LogonUI.exe", "C:\\Windows\\System32\\LogonUI.exe", null), { systemRoot: WINDOWS })).toMatchObject({ kind: "system" });
  });

  it("keeps a process whose program is not readable, and skips each rule with no read", () => {
    expect(keepReason(facts("Registry", null, null), CONTEXT)).toMatchObject({ kind: "protected", detail: "Registry" });
    expect(keepReason(facts("Registry", null, null), CONTEXT)?.text).toContain("not readable");
    // No read of the program and no read of the services: only the names of the catalog apply.
    expect(keepReason(facts("winlogon.exe", undefined, null, null), CONTEXT)).toBeNull();
    // Linux has no Windows folder.
    expect(keepReason(facts("sshd", "/usr/sbin/sshd"), { systemRoot: null })).toBeNull();
  });

  it("keeps a shell that starts a program of an app, and lists a shell whose arguments only name the app", () => {
    const amd = facts("cmd.exe", "C:\\Windows\\System32\\cmd.exe", 'cmd /C "C:\\Program Files\\AMD\\CNext\\CNext\\AMDRSServ.exe"');
    expect(keepReason(amd, CONTEXT)).toEqual({ kind: "app", detail: "amd", text: "a shell that starts a program of the AMD software" });
    // The program with no folder, by its .exe.
    expect(keepReason(facts("powershell.exe", null, "powershell -NoProfile -Command Start-Process RadeonSoftware.exe"), CONTEXT)).toMatchObject({ detail: "amd" });
    // A pattern of grep is an argument, not a program, so the process stays a reap case.
    expect(keepReason(facts("grep.exe", "C:\\Program Files\\Git\\usr\\bin\\grep.exe", "grep -i onedrive notes.txt"), CONTEXT)).toBeNull();
    expect(keepReason(facts("bash.exe", "C:\\Program Files\\Git\\usr\\bin\\bash.exe", "bash -c 'tail -f onedrive.log'"), CONTEXT)).toBeNull();
    // A shell of the Windows folder that starts no app is a console program, so it stays a reap case.
    expect(keepReason(facts("cmd.exe", "C:\\Windows\\System32\\cmd.exe", "cmd /C npm test"), CONTEXT)).toBeNull();
    // A shell with no command line.
    expect(keepReason(facts("cmd.exe", "C:\\Windows\\System32\\cmd.exe", null), CONTEXT)).toBeNull();
  });

  it("keeps the browser and the editor of the user, and lists a browser that a session controls", () => {
    const edge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
    expect(keepReason(facts("msedge.exe", edge, `"${edge}" --profile-directory=Default`), CONTEXT)).toMatchObject({ kind: "app", detail: "browser" });
    expect(keepReason(facts("msedge.exe", edge, `"${edge}" --headless --disable-gpu --screenshot`), CONTEXT)).toBeNull();
    const chrome = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
    expect(keepReason(facts("chrome.exe", chrome, "chrome --remote-debugging-port=9222 about:blank"), CONTEXT)).toBeNull();
    expect(keepReason(facts("chrome.exe", chrome, "chrome --remote-debugging-pipe"), CONTEXT)).toBeNull();
    // A word that only starts with the flag is not the flag.
    expect(keepReason(facts("chrome.exe", null, "chrome --headlessish"), CONTEXT)).toMatchObject({ detail: "browser" });
    expect(keepReason(facts("Code.exe", "C:\\Users\\<you>\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe"), CONTEXT)).toMatchObject({ text: "a program of VS Code" });
  });

  it("keeps a session program with no fact as a reap case", () => {
    expect(keepReason(facts("tail", undefined, "tail -f /tmp/out.log", null), { systemRoot: null })).toBeNull();
    expect(keepReason(facts("grep.exe", "C:\\Program Files\\Git\\usr\\bin\\grep.exe", 'grep -c "tool_use" a.jsonl'), CONTEXT)).toBeNull();
  });

  it("uses the catalog of the context", () => {
    const own: KeepContext = { systemRoot: null, apps: [{ id: "player", name: "the player", programs: ["player"], folders: [] }] };
    expect(keepReason(facts("player.exe", null), own)).toMatchObject({ kind: "app", text: "a program of the player" });
    expect(keepReason(facts("OneDrive.exe", "C:\\Program Files\\Microsoft OneDrive\\OneDrive.exe"), own)).toBeNull();
  });

  it("finds the Windows folder only on Windows", () => {
    expect(systemRootOf({ SystemRoot: "C:\\WINDOWS" }, "win32")).toBe("C:\\WINDOWS");
    expect(systemRootOf({ windir: "D:\\Windows" }, "win32")).toBe("D:\\Windows");
    expect(systemRootOf({}, "win32")).toBeNull();
    expect(systemRootOf({ SystemRoot: "C:\\WINDOWS" }, "linux")).toBeNull();
  });
});

/** This function makes the start of a PE file with a magic of the optional header and a subsystem. */
function peBytes(magic: number, subsystem: number, header = 0x80, length = 512): Uint8Array {
  const bytes = new Uint8Array(length);
  const view = new DataView(bytes.buffer);
  view.setUint16(0, 0x5a4d, true);
  view.setUint32(0x3c, header, true);
  if (header + 94 <= length) {
    view.setUint32(header, 0x4550, true);
    view.setUint16(header + 24, magic, true);
    view.setUint16(header + 92, subsystem, true);
  }
  return bytes;
}

describe("the PE subsystem of a program (H214)", () => {
  it("reads the subsystem of a 64-bit and of a 32-bit program", () => {
    expect(peSubsystem(peBytes(0x20b, 2))).toBe(2);
    expect(peSubsystem(peBytes(0x10b, CONSOLE_SUBSYSTEM))).toBe(CONSOLE_SUBSYSTEM);
    // A view into a larger buffer.
    const larger = new Uint8Array(600);
    larger.set(peBytes(0x20b, 1), 40);
    expect(peSubsystem(larger.subarray(40, 552))).toBe(1);
  });

  it("gives null for bytes that are not a PE file", () => {
    expect(peSubsystem(new Uint8Array(32))).toBeNull();
    const elf = peBytes(0x20b, 2);
    elf.set([0x7f, 0x45, 0x4c, 0x46], 0);
    expect(peSubsystem(elf)).toBeNull();
    // The header is past the end of the bytes.
    expect(peSubsystem(peBytes(0x20b, 2, 0x200, 512))).toBeNull();
    // No "PE" signature.
    const unsigned = peBytes(0x20b, 2);
    unsigned[0x80] = 0;
    expect(peSubsystem(unsigned)).toBeNull();
    // An unknown magic of the optional header.
    expect(peSubsystem(peBytes(0x107, 2))).toBeNull();
  });

  it("reads the subsystem of a file, and gives null when the read fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-pe-"));
    try {
      const program = join(dir, "tool.exe");
      writeFileSync(program, peBytes(0x20b, CONSOLE_SUBSYSTEM));
      expect(readImageSubsystem(program)).toBe(CONSOLE_SUBSYSTEM);
      writeFileSync(program, "#!/bin/sh\n");
      expect(readImageSubsystem(program)).toBeNull();
      expect(readImageSubsystem(join(dir, "absent.exe"))).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the service of a Linux process (H214)", () => {
  it("reads a service of the system from the cgroup", () => {
    expect(serviceOfCgroup("0::/system.slice/sshd.service\n")).toBe("sshd");
    expect(serviceOfCgroup("0::/system.slice/system-getty.slice/getty@tty1.service\n")).toBe("getty@tty1");
    expect(serviceOfCgroup("0::/system.slice/docker.service/subgroup\n")).toBe("docker");
    // Version 1: one line for each controller.
    expect(serviceOfCgroup("12:pids:/system.slice/cron.service\n1:name=systemd:/system.slice/cron.service\n")).toBe("cron");
  });

  it("gives no service for a process of a user, a scope or the root", () => {
    expect(serviceOfCgroup("0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-term.scope\n")).toBeNull();
    expect(serviceOfCgroup("0::/user.slice/user-1000.slice/session-3.scope\n")).toBeNull();
    expect(serviceOfCgroup("0::/system.slice/run-r1.scope\n")).toBeNull();
    expect(serviceOfCgroup("0::/\n")).toBeNull();
    expect(serviceOfCgroup("")).toBeNull();
  });
});

/** One service of the buffer fixture of `EnumServicesStatusExW`. */
interface ServiceRow {
  readonly name: string;
  readonly display: string;
  readonly pid: number;
}

/** This function writes the entries of `EnumServicesStatusExW` with their names after them, as Windows does. */
function serviceBuffer(rows: readonly ServiceRow[], base: bigint): Buffer {
  const strings: Buffer[] = [];
  let offset = rows.length * SERVICE_ENTRY_BYTES;
  const pointers = rows.map((row) => {
    const at = [row.name, row.display].map((text) => {
      const bytes = Buffer.from(`${text}\0`, "utf16le");
      strings.push(bytes);
      const pointer = base + BigInt(offset);
      offset += bytes.length;
      return pointer;
    });
    return { name: at[0] ?? 0n, display: at[1] ?? 0n };
  });
  const entries = Buffer.alloc(rows.length * SERVICE_ENTRY_BYTES);
  rows.forEach((row, index) => {
    const at = index * SERVICE_ENTRY_BYTES;
    entries.writeBigUInt64LE(pointers[index]?.name ?? 0n, at);
    entries.writeBigUInt64LE(pointers[index]?.display ?? 0n, at + 8);
    // dwServiceType, dwCurrentState, then dwProcessId at 44.
    entries.writeUInt32LE(0x20, at + 16);
    entries.writeUInt32LE(4, at + 20);
    entries.writeUInt32LE(row.pid, at + 44);
  });
  return Buffer.concat([entries, ...strings]);
}

describe("the services of each process from EnumServicesStatusExW (H214)", () => {
  const rows: ServiceRow[] = [
    { name: "Dhcp", display: "DHCP Client", pid: 1500 },
    { name: "Dnscache", display: "", pid: 1500 },
    { name: "Spooler", display: "Print Spooler", pid: 0 },
    { name: "WSearch", display: "Windows Search", pid: 2600 },
  ];

  it("gives the display names of the services of each process, and skips a service with no process", () => {
    const base = 0x7ff6_1234_0000n;
    const services = parseServiceProcesses(serviceBuffer(rows, base), rows.length, base);
    expect([...services]).toEqual([
      [1500, ["DHCP Client", "Dnscache"]],
      [2600, ["Windows Search"]],
    ]);
  });

  it("adds a second call to the result of the first call, and stops at the end of the buffer", () => {
    const base = 4096n;
    const first = parseServiceProcesses(serviceBuffer(rows.slice(0, 2), base), 2, base);
    const both = parseServiceProcesses(serviceBuffer(rows.slice(2), base), 2, base, first);
    expect(both.get(1500)).toEqual(["DHCP Client", "Dnscache"]);
    expect(both.get(2600)).toEqual(["Windows Search"]);
    // A count larger than the buffer reads only the whole entries.
    const short = serviceBuffer(rows.slice(3), base).subarray(0, SERVICE_ENTRY_BYTES + 2);
    expect(() => parseServiceProcesses(short, 5, base)).not.toThrow();
  });
});
