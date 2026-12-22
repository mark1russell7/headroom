import { describe, expect, it } from "vitest";
import { keptProgram, type ProgramFacts } from "./reap-kept.ts";

const facts = (name: string, image: string | null | undefined, services: readonly string[] = []): ProgramFacts => ({ name, image, services, systemFolder: "C:\\Windows" });
const classOf = (...args: Parameters<typeof facts>): string | null => keptProgram(facts(...args))?.class ?? null;

describe("the programs that headroom reap keeps", () => {
  it("keeps the image of a registered service, in each form of its path", () => {
    const services = ["C:\\Program Files\\Vendor\\Agent.exe"];
    expect(classOf("agent.exe", "c:/program files/vendor/AGENT.exe", services)).toBe("service");
    expect(classOf("Agent.exe", "\\\\?\\C:\\Program Files\\Vendor\\Agent.exe", services)).toBe("service");
    // Another program with the same name is no service.
    expect(classOf("Agent.exe", "D:\\work\\Agent.exe", services)).toBeNull();
  });

  it("does not take each node.exe for a service, when one service runs with node.exe", () => {
    const node = "C:\\Program Files\\nodejs\\node.exe";
    expect(classOf("node.exe", node, [node])).toBeNull();
  });

  it("keeps a program in the Windows folder, and not a program in a folder with a similar name", () => {
    expect(classOf("RuntimeBroker.exe", "C:\\WINDOWS\\System32\\RuntimeBroker.exe")).toBe("system");
    expect(classOf("tool.exe", "C:\\Windows-tools\\tool.exe")).toBeNull();
    expect(classOf("tool", "/home/me/windows/tool")).toBeNull();
  });

  it("keeps the known user apps, and not the browser of a test tool", () => {
    expect(classOf("OneDrive.Sync.Service.exe", "C:\\Program Files\\Microsoft OneDrive\\25.1\\OneDrive.Sync.Service.exe")).toBe("user-app");
    expect(classOf("RadeonSoftware.exe", "C:\\Program Files\\AMD\\CNext\\CNext\\RadeonSoftware.exe")).toBe("user-app");
    expect(classOf("Code.exe", undefined)).toBe("user-app");
    expect(classOf("chrome.exe", "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe")).toBe("user-app");
    expect(classOf("chrome.exe", "C:\\Users\\<you>\\AppData\\Local\\ms-playwright\\chromium-1200\\chrome-win\\chrome.exe")).toBeNull();
  });

  it("keeps a process with an image that the system refuses to show, and decides with the name only when no read exists", () => {
    expect(classOf("spoolsv.exe", null, ["C:\\Windows\\System32\\spoolsv.exe"])).toBe("service");
    expect(classOf("grep.exe", null)).toBe("unreadable");
    expect(classOf("grep.exe", undefined)).toBeNull();
  });

  it("keeps no program of a session", () => {
    for (const name of ["grep.exe", "node.exe", "bash.exe", "rg.exe"]) expect(classOf(name, `C:\\Program Files\\Git\\usr\\bin\\${name}`)).toBeNull();
  });
});
