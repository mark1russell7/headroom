import { describe, expect, it } from "vitest";
import type { Connection } from "./client.ts";
import { acrossLines, argsAfterCli, CLEAN_STOP_WAIT_MS, helperCommandLine, stopCleanly, pendingLine, runningJobs, serviceCommand, systemdArg, systemdArgs, systemdUnit, windowsArg, windowsArgs, windowsTaskUser, windowsTaskXml, type ServiceCommand } from "./service.ts";

const command: ServiceCommand = {
  node: "C:\\Program Files\\nodejs\\node.exe",
  nodeOptions: ["--title=headroom-daemon"],
  cli: "C:\\Users\\a & b\\headroom\\cli.ts",
  args: ["serve", "--background", "--log", "C:\\Users\\a & b\\.headroom\\daemon.log"],
};

describe("windowsArg", () => {
  it("keeps a plain argument", () => expect(windowsArg("serve")).toBe("serve"));
  it("quotes spaces and doubles a final backslash", () => expect(windowsArg("C:\\a b\\")).toBe('"C:\\a b\\\\"'));
  it("escapes a quote", () => expect(windowsArg('say "hi"')).toBe('"say \\"hi\\""'));
  it("quotes an empty argument", () => expect(windowsArg("")).toBe('""'));
  it("doubles backslashes before a quote", () => expect(windowsArg('a\\\\"b c')).toBe('"a\\\\\\\\\\"b c"'));
  it("keeps backslashes in the middle", () => expect(windowsArg("a\\b c")).toBe('"a\\b c"'));
  it("is linear for a long run of backslashes", () => {
    const start = performance.now();
    const quoted = windowsArg(` ${"\\".repeat(200_000)}x`);
    expect(quoted.length).toBe(200_004);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe("windowsTaskXml", () => {
  const text = windowsTaskXml(command, "HOST\\mark", 3);
  it("starts Node through a hidden console", () => {
    expect(text).toMatch(/<Command>.*conhost\.exe<\/Command>/);
    expect(text).toContain(
      "<Arguments>--headless &quot;C:\\Program Files\\nodejs\\node.exe&quot; --title=headroom-daemon &quot;C:\\Users\\a &amp; b\\headroom\\cli.ts&quot; serve --background",
    );
  });
  it("starts at logon, again when it stops, and one copy only", () => {
    expect(text).toContain("<UserId>HOST\\mark</UserId>");
    expect(text).toContain("<LogonTrigger>");
    // The start of the repeats is in the past, so the task does not wait for a date.
    expect(Date.parse(/<StartBoundary>([^<]*)</.exec(text)?.[1] ?? "")).toBeLessThan(Date.now());
    expect(text).toContain("<Interval>PT3M</Interval>");
    expect(text).toContain("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>");
    expect(text).toContain("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>");
  });
});

describe("windowsTaskUser (h298)", () => {
  /** This function reads each UserId of a task definition. */
  const userIds = (text: string): string[] => [...text.matchAll(/<UserId>([^<]*)<\/UserId>/g)].map((match) => match[1] ?? "");

  it("gives the domain and the name to each UserId of the task", () => {
    const user = windowsTaskUser("CORP", "alice");
    expect(user).toBe("CORP\\alice");
    expect(userIds(windowsTaskXml(command, user))).toEqual(["CORP\\alice", "CORP\\alice"]);
  });

  it("gives the name only when no domain is set", () => {
    expect(userIds(windowsTaskXml(command, windowsTaskUser(undefined, "alice")))).toEqual(["alice", "alice"]);
    expect(windowsTaskUser("", "alice")).toBe("alice");
  });

  it("escapes a name for XML", () => expect(userIds(windowsTaskXml(command, windowsTaskUser("A&B", "c<d")))).toEqual(["A&amp;B\\c&lt;d", "A&amp;B\\c&lt;d"]));
});

describe("helperCommandLine", () => {
  const line = helperCommandLine(4242, command);
  it("runs the restart of the CLI after the daemon stops, with its own title", () => {
    expect(line).toMatch(/^"C:\\Program Files\\nodejs\\node\.exe" --title=headroom-restart "C:\\Users\\a & b\\headroom\\cli\.ts" service restart --after 4242 --log /);
    expect(line).not.toContain("headroom-daemon");
  });
});

describe("pendingLine", () => {
  it("tells the time of the request in UTC", () =>
    expect(pendingLine({ askedAt: Date.parse("2026-10-24T21:05:30Z") })).toBe("A restart waits for an idle queue (asked at 21:05 UTC)."));
});

describe("systemdUnit", () => {
  it("quotes the arguments and restarts after a failure", () => {
    const unit = systemdUnit({ node: "/usr/bin/node", nodeOptions: ["--title=headroom-daemon"], cli: "/home/m/my repo/cli.ts", args: ["serve", "--log", "/tmp/50%.log"] });
    expect(unit).toContain('ExecStart=/usr/bin/node --title=headroom-daemon "/home/m/my repo/cli.ts" serve --log /tmp/50%%.log');
    expect(unit).toContain("Restart=on-failure");
  });
  it("escapes a dollar sign, so systemd expands no variable", () => expect(systemdArg("$HOME/x")).toBe("$$HOME/x"));
  it("keeps the detached jobs across a restart of the daemon", () => {
    expect(systemdUnit(command)).toContain("KillMode=process");
    expect(systemdUnit(command)).toMatch(/^Restart=on-failure\nRestartSec=10$/m);
  });
  it("escapes a backslash and a quote", () => expect(systemdArg('a\\"b')).toBe('"a\\\\\\"b"'));
});

describe("the jobs across a restart (H202)", () => {
  const leases = [
    { id: "a1", job: "build", pid: 10, state: "granted" },
    { id: "a2", job: "serve", pid: 11, state: "granted" },
    { id: "w1", job: "later", pid: 12, state: "waiting" },
    { id: "g1", job: "no-process", pid: null, state: "granted" },
    { id: "r1", job: "done", pid: 13, state: "released" },
  ] as const;

  it("takes the granted leases with a process, and no other lease", () => {
    expect(runningJobs(leases)).toEqual([
      { id: "a1", job: "build", pid: 10 },
      { id: "a2", job: "serve", pid: 11 },
    ]);
  });

  it("has no line when no job runs", () => {
    expect(acrossLines([], () => true)).toEqual({ before: null, after: null });
  });

  it("names the jobs before the restart, and tells that each still runs after it", () => {
    const lines = acrossLines(runningJobs(leases), () => true);
    expect(lines.before).toBe("2 jobs run across the restart: build (process 10), serve (process 11).");
    expect(lines.after).toBe("The 2 jobs that ran before the restart still run.");
  });

  it("names each job that ended in the restart, with its lease for the exit", () => {
    expect(acrossLines(runningJobs(leases), (pid) => pid !== 11).after).toBe(
      "1 of 2 jobs still run. These jobs ended in the restart: serve (lease a2). The command headroom job <lease> tells the exit of each.",
    );
  });
});

describe("the arguments of a service definition (H234)", () => {
  const samples = ["serve", "C:\\a b\\", 'say "hi"', "", 'a\\\\"b c', "a\\b c", "--log", "C:\\Users\\x\\.headroom\\daemon.log", "100%", "$HOME", "a;b"];

  it("splits a Windows command line into the arguments that windowsArg quoted", () => {
    expect(windowsArgs(samples.map(windowsArg).join(" "))).toEqual(samples);
  });

  it("splits an ExecStart line into the arguments that systemdArg quoted", () => {
    expect(systemdArgs(samples.map(systemdArg).join(" "))).toEqual(samples);
  });

  it("gives the arguments after the CLI, so a new CLI keeps the options of the install", () => {
    // test-ports: a parse of a command line, no bind
    const line = ["--headless", command.node, ...command.nodeOptions, command.cli, ...command.args, "--port", "7777"].map(windowsArg).join(" ");
    // test-ports: a parse of a command line, no bind
    expect(argsAfterCli(windowsArgs(line))).toEqual([...command.args, "--port", "7777"]);
    expect(argsAfterCli(["node", "other.js"])).toBeNull();
  });

  it("gives a CLI path to the definition of the task", () => {
    const cli = "D:\\git\\tools-releases\\current\\packages\\daemon\\src\\cli.ts";
    expect(serviceCommand([], cli).cli).toBe(cli);
  });
});

describe("the clean stop before a kill (h291)", () => {
  function parts(answer: () => unknown, exits: boolean) {
    const calls: { path: readonly string[]; input: unknown }[] = [];
    const waits: number[] = [];
    const lines: string[] = [];
    const connection: Connection = {
      endpoint: "http://127.0.0.1:1/api",
      call: async <T>(path: readonly string[], input: unknown): Promise<T> => {
        calls.push({ path, input });
        return answer() as T;
      },
    };
    const exited = async (_pid: number, ms: number): Promise<boolean> => (waits.push(ms), exits);
    return { calls, waits, lines, parts: { connection, exited, say: (line: string) => lines.push(line) } };
  }

  it("asks the daemon for its clean stop, and waits for its exit", async () => {
    const test = parts(() => ({ stopping: true, handOff: 6 }), true);
    expect(await stopCleanly(20264, "a restart of the service", test.parts)).toBe(true);
    expect(test.calls).toEqual([{ path: ["service", "stop"], input: { reason: "a restart of the service" } }]);
    expect(test.waits).toEqual([CLEAN_STOP_WAIT_MS]);
    expect(test.lines).toEqual(["headroom: the daemon (process 20264) stopped cleanly. 6 detached jobs that waited got a client, which waits for the next daemon."]);
  });

  it("gives false with no wait when a daemon of an older version has no clean stop, so the caller kills it", async () => {
    const test = parts(() => {
      throw Object.assign(new Error("No procedure service.stop"), { code: "NOT_FOUND" });
    }, true);
    expect(await stopCleanly(7, "a restart of the service", test.parts)).toBe(false);
    expect(test.waits).toEqual([]);
    expect(test.lines[0]).toMatch(/did not take a clean stop: No procedure service.stop/);
  });

  it("gives false when the daemon does not exit in time, and when no daemon answers", async () => {
    const late = parts(() => ({ stopping: true, handOff: 0 }), false);
    expect(await stopCleanly(7, "a stop of the service", { ...late.parts, waitMs: 1000 })).toBe(false);
    expect(late.lines).toEqual(["headroom: the daemon (process 7) did not stop in 1 s after its clean stop."]);
    expect(await stopCleanly(7, "a stop of the service", { ...late.parts, connection: null })).toBe(false);
  });
});
