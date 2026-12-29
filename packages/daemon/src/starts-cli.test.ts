import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { msFiletime, StartLogWriter, type ResourceRow, type StartRow } from "@headroom/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { keepStartsBeforeStop } from "./starts-before-stop.ts";
import { startsCommand, writeStartsBeforeStop, type ExplainedSlowStep, type StartsOutput } from "./starts-cli.ts";

const S = 1000;
const T0 = Date.UTC(2026, 10, 16, 7, 10, 16, 413);

function row(at: number, pid: number, ppid: number | null, image: string, command: string, extra: Partial<StartRow> = {}): StartRow {
  return { at, key: 1, pid, ppid, created: msFiletime(at - 30), image, command, parentCommand: null, reuseMs: null, ...extra };
}

function capture(): StartsOutput & { readonly lines: string[]; readonly errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  return { lines, errors, out: (text) => lines.push(text), err: (text) => errors.push(text) };
}

let folder = "";
let path = "";
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "headroom-starts-cli-"));
  path = join(folder, "starts.db");
  const writer = new StartLogWriter(path, { now: () => T0 });
  writer.write([row(T0 - 60 * S, 15400, 1, "C:\\Program Files\\Git\\usr\\bin\\bash.exe", "bash -c 'node hook.mjs'")], []);
  // An adoption: explorer.exe ran for 3 hours before the trace put it in a job.
  writer.write([row(T0 - 59 * S, 4100, 1, "C:\\Windows\\explorer.exe", "explorer", { created: msFiletime(T0 - 3 * 3600 * S) })], []);
  writer.write(
    [row(T0 - 2 * S, 31368, 15400, "C:\\nodejs\\node.exe", "node old.mjs")],
    [{ at: T0 - S, key: 1, pid: 31368, exitCode: 0, created: msFiletime(T0 - 2 * S - 30) }],
  );
  // The daemon gives the owners of the bash.exe and of the last node.exe. The first node.exe has no owner.
  writer.write(
    [row(T0, 31368, 15400, "C:\\nodejs\\node.exe", "node hook.mjs", { parentCommand: "bash -c 'node hook.mjs'", reuseMs: 970 })],
    [],
    [
      { key: 1, pid: 31368, at: T0, owner: "session:client", kind: "session" },
      { key: 1, pid: 15400, at: T0 - 60 * S, owner: "session:client", kind: "session" },
    ],
  );
  writer.close();
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

describe("headroom starts (H193)", () => {
  it("names the program, the parents and the pid reuse of the pid of a crash dump", () => {
    const output = capture();
    expect(startsCommand(["31368", "--at", new Date(T0 - 30).toISOString()], path, output)).toBe(0);
    const text = output.lines.join("\n");
    expect(text).toContain("Process 31368: in the log at 2026-11-16 07:10:16.413 UTC (created 2026-11-16 07:10:16.383 UTC). No exit is in the log.");
    expect(text).toContain("Command: node hook.mjs");
    expect(text).toContain("The pid was free for 970 ms");
    expect(text).toContain("Parent 15400: C:\\Program Files\\Git\\usr\\bin\\bash.exe");
    // The older start of the pid is 2 s before, inside the 10 minutes of --at, so it comes second.
    expect(text.indexOf("node hook.mjs")).toBeLessThan(text.indexOf("node old.mjs"));
    expect(text).toContain("It ended 2026-11-16 07:10:15.413 UTC with exit code 0.");
  });

  it("gives the reason of a start with no program and no command line", () => {
    const writer = new StartLogWriter(path, { now: () => T0 });
    const none = { created: null, image: null, command: null };
    writer.write([row(T0, 501, 1, "", "", { ...none, miss: "gone" }), row(T0, 502, 1, "", "", { ...none, miss: "refused" }), row(T0, 503, 1, "", "", { ...none })], []);
    writer.close();
    const outputFor = (pid: string): string => {
      const output = capture();
      expect(startsCommand([pid], path, output)).toBe(0);
      return output.lines.join("\n");
    };
    expect(outputFor("501")).toContain("Command: (not read)\n  Not read, because the process ended before the read.");
    expect(outputFor("502")).toContain("Not read, because Windows did not open the process.");
    expect(outputFor("503")).not.toContain("because");
  });

  it("gives the starts as JSON, with the parents", () => {
    const output = capture();
    expect(startsCommand(["31368", "--json"], path, output)).toBe(0);
    const found = JSON.parse(output.lines.join("\n")) as { command: string; parents: { pid: number }[] }[];
    expect(found.map((start) => start.command)).toEqual(["node hook.mjs", "node old.mjs"]);
    expect(found[0]?.parents.map((parent) => parent.pid)).toEqual([15400]);
  });

  it("ranks the starters of the last hour", () => {
    const output = capture();
    expect(startsCommand(["--top"], path, output)).toBe(0);
    const text = output.lines.join("\n");
    expect(text).toContain("3 starts in the log");
    expect(text).toMatch(/By program:\n\s+1\.\s+2\.0 a minute {2}C:\\nodejs\\node\.exe/);
    expect(text).toContain("Pid reuse: 33.3 % of the starts got a pid that a traced process left less than 60 s before, 33.3 % less than 1 s before.");
    expect(text).toContain("The ranking does not count 1 process that ran before the trace put it in a job.");
    expect(text).not.toContain("explorer.exe");
    expect(text).toMatch(/By program and the program of its parent:\n\s+1\.\s+2\.0 a minute {2}node\.exe under bash\.exe/);
    expect(text).toContain("Known waste: no start of a known wasteful pair.");
  });

  it("holds each owner to a budget of starts, and exits with 3 when an owner passes it", () => {
    const under = capture();
    expect(startsCommand(["--owners"], path, under)).toBe(0);
    expect(under.lines.join("\n")).toContain("session:client  (2 starts, 0 more of the harness)");
    expect(under.lines.join("\n")).toContain("No owner is over the budget.");
    expect(under.lines.join("\n")).toContain("1 starts have no owner in the log, so no budget counts them.");
    const over = capture();
    expect(startsCommand(["--owners", "--budget", "0.1", "--hours", "24"], path, over)).toBe(3);
    expect(over.lines.join("\n")).toContain("Over the budget: session:client, 0.2 a minute from 2026-11-16 07:09 UTC. Windows over the budget: 1.");
    const json = capture();
    expect(startsCommand(["--owners", "--budget", "0.1", "--json"], path, json)).toBe(3);
    expect(JSON.parse(json.lines.join("\n"))).toMatchObject({ budget: 0.1, unowned: 1, findings: [{ owner: "session:client", windows: 1 }] });
  });

  it("refuses --owners with another read, a wrong budget or a missing log", () => {
    for (const args of [["--owners", "--top"], ["--owners", "--budget", "0"], ["--owners", "--hours", "25"], ["--budget", "5"], ["--owners", "31368"], ["--owners", "--gate"]]) {
      const output = capture();
      expect(startsCommand(args, path, output)).toBe(2);
      expect(output.errors.join("\n")).toContain("--budget is more than 0.");
    }
    const none = capture();
    expect(startsCommand(["--owners"], join(folder, "none.db"), none)).toBe(1);
  });

  it("names each known wasteful pair with its cause, its fix and the callers of its parent", () => {
    const wasteful = join(folder, "waste.db");
    const writer = new StartLogWriter(wasteful, { now: () => T0 });
    const gh = "C:\\Program Files\\GitHub CLI\\gh.exe";
    const tzutil = "C:\\Windows\\System32\\tzutil.exe";
    writer.write(
      [
        row(T0 - 60 * S, 15400, 1, "C:\\Program Files\\Git\\usr\\bin\\bash.exe", "bash -c 'gh pr view 7'"),
        row(T0 - 50 * S, 200, 15400, gh, "gh pr view 7", { parentCommand: "bash -c 'gh pr view 7'" }),
        row(T0 - 49 * S, 201, 200, tzutil, "tzutil /g"),
        row(T0 - 49 * S, 202, 200, tzutil, "tzutil /g"),
        row(T0, 300, 15400, gh, "gh pr list", { parentCommand: "node sweep.mjs" }),
      ],
      [],
    );
    writer.close();
    const output = capture();
    expect(startsCommand(["--top"], wasteful, output)).toBe(0);
    const text = output.lines.join("\n");
    expect(text).toContain(
      [
        "Known waste:",
        "  tzutil.exe under gh.exe: 2.0 a minute (2 starts from 1 of 2 starts of gh.exe).",
        "    Cause: gh with no TZ starts tzutil two times.",
        "    Fix: give the gh child TZ (ghChildEnv of @procedures/gh/time-zone).",
        "    The callers of those gh.exe starts, by their command line:",
        "     1.      2.0 a minute  bash -c 'gh pr view 7'",
      ].join("\n"),
    );
    expect(text).toMatch(/\d\.\s+2\.0 a minute {2}tzutil\.exe under gh\.exe/);
    expect(text).toContain("bash.exe under (a parent that is not in the log)");
    const json = capture();
    expect(startsCommand(["--top", "--json"], wasteful, json)).toBe(0);
    const ranking = JSON.parse(json.lines.join("\n")) as Record<string, unknown>;
    expect(Object.keys(ranking)).toEqual(["from", "to", "starts", "perMinute", "images", "parents", "reusedUnder1s", "reusedUnder60s", "adopted", "pairs", "waste"]);
  });

  it("names an adoption as no start", () => {
    const output = capture();
    expect(startsCommand(["4100"], path, output)).toBe(0);
    expect(output.lines.join("\n")).toContain("It ran before the trace put it in a job: it is an adoption, not a start.");
  });

  it("says when no start of the pid is in the log, and when the file is not there", () => {
    const output = capture();
    expect(startsCommand(["4784"], path, output)).toBe(0);
    expect(output.lines.join("\n")).toContain("No start of process 4784 is in the start log");
    expect(startsCommand(["--top"], join(folder, "none.db"), output)).toBe(1);
    expect(output.errors.join("\n")).toContain("The start log is not there");
  });

  it("refuses wrong arguments", () => {
    for (const args of [[], ["abc"], ["--top", "--hours", "25"], ["--top", "12"], ["12", "--at", "never"], ["--nope"], ["--top", "--slow"], ["--slow", "--hours", "0"], ["--slow", "12"], ["--gate"], ["--top", "--gate"]]) {
      const output = capture();
      expect(startsCommand(args, path, output)).toBe(2);
      expect(output.errors.join("\n")).toContain("Usage: headroom starts");
    }
  });
});

describe("the starts of each day", () => {
  it("gives each day of the span with its total and its rows, by the program of the parent and the program", async () => {
    const output = capture();
    expect(await startsCommand(["--daily", "--days", "2"], path, output, { now: () => T0 })).toBe(0);
    const text = output.lines.join("\n");
    expect(text).toContain("The process starts of each UTC day of the last 2 days, by the program of the parent and the program:");
    expect(text).toContain("2026-11-15: not measured. The log starts on 2026-11-16.");
    // The adoption of explorer.exe is no start.
    expect(text).toContain("2026-11-16: 3 starts.");
    expect(text).not.toContain("explorer.exe");
    expect(text).toMatch(/\n {10}1 {2}bash {14}C:\\nodejs\\node\.exe/);
    expect(text).toMatch(/\n {10}1 {2}\(not read\) {8}C:\\Program Files\\Git\\usr\\bin\\bash\.exe/);
    expect(text.indexOf("2026-11-15")).toBeLessThan(text.indexOf("2026-11-16"));
  });

  it("gives the rows of 7 days as JSON by default", async () => {
    const output = capture();
    expect(await startsCommand(["--daily", "--json"], path, output, { now: () => T0 + 6 * 86_400_000 })).toBe(0);
    const rows = JSON.parse(output.lines.join("\n")) as { day: string; owner: string | null; image: string | null; starts: number }[];
    expect(rows).toHaveLength(3);
    expect(rows.every((each) => each.day === "2026-11-16")).toBe(true);
    expect(rows).toContainEqual({ day: "2026-11-16", owner: "bash", image: "C:\\nodejs\\node.exe", starts: 1 });
    // One day after the 7 days, the day of the rows is out of the span.
    const later = capture();
    expect(await startsCommand(["--daily", "--json"], path, later, { now: () => T0 + 7 * 86_400_000 })).toBe(0);
    expect(JSON.parse(later.lines.join("\n"))).toEqual([]);
  });

  it("gives the starts of each day by the owner of headroom status with --by holder", async () => {
    const output = capture();
    expect(await startsCommand(["--daily", "--days", "2", "--by", "holder"], path, output, { now: () => T0 })).toBe(0);
    const text = output.lines.join("\n");
    expect(text).toContain("The process starts of each UTC day of the last 2 days, by the owner of headroom status:");
    expect(text).toContain("2026-11-15: not measured. The log starts on 2026-11-16.");
    expect(text).toContain("2026-11-16: 3 starts.");
    expect(text).toMatch(/\n {10}2 {2}session:client +session\n/);
    expect(text).toMatch(/\n {10}1 {2}\(not known\)\n/);
    expect(text).toContain("(not known) is a start with no owner");
    // The default stays by the program, and --by program gives the same text.
    const programs = capture();
    expect(await startsCommand(["--daily", "--days", "2", "--by", "program"], path, programs, { now: () => T0 })).toBe(0);
    const plain = capture();
    expect(await startsCommand(["--daily", "--days", "2"], path, plain, { now: () => T0 })).toBe(0);
    expect(programs.lines).toEqual(plain.lines);
  });

  it("gives the rows by holder as JSON", async () => {
    const output = capture();
    expect(await startsCommand(["--daily", "--by", "holder", "--json"], path, output, { now: () => T0 })).toBe(0);
    expect(JSON.parse(output.lines.join("\n"))).toEqual([
      { day: "2026-11-16", holder: "session:client", holderKind: "session", starts: 2 },
      { day: "2026-11-16", holder: null, holderKind: null, starts: 1 },
    ]);
  });

  it("refuses wrong arguments", async () => {
    for (const args of [["--daily", "--days", "0"], ["--daily", "--days", "401"], ["--daily", "--days", "2.5"], ["--days", "3"], ["--daily", "--top"], ["--daily", "--hours", "2"], ["--daily", "12"], ["--daily", "--by", "x"], ["--by", "holder"], ["--daily", "--by", "holder", "--top"], ["--daily", "--owners"]]) {
      const output = capture();
      expect(await startsCommand(args, path, output), args.join(" ")).toBe(2);
      expect(output.errors.join("\n")).toContain("Usage: headroom starts");
    }
  });
});

describe("the slow steps of the start log (H199)", () => {
  // The log of the setup has 2 commits with a lag above 500 ms: the rows waited 60 s and 2 s before their commit at T0.
  const samples: ResourceRow[] = [
    { at: T0 - 20 * S, id: "memory", capacity: 28_310, used: 26_774, free: 1536 },
    { at: T0 - 20 * S, id: "cpu", capacity: 16, used: 15.4, free: 0.6 },
    { at: T0 - 20 * S, id: "drive:C:", capacity: 100, used: 96.6, free: 3.4 },
    { at: T0 - 20 * S, id: "drive:D:", capacity: 100, used: 2, free: 98 },
    // This sample is more than 90 s from each step, so it tells nothing about them.
    { at: T0 - 200 * S, id: "commit", capacity: 56_982, used: 46_372, free: 10_610 },
  ];

  it("gives the spread of the lag, and each slow step with its cause and the state of the system in its minute", () => {
    const output = capture();
    const asked: number[][] = [];
    const sources = { now: () => T0 + S, samples: (from: number, to: number) => (asked.push([from, to]), samples) };
    expect(startsCommand(["--slow"], path, output, sources)).toBe(0);
    const text = output.lines.join("\n");
    expect(asked).toEqual([[T0 + S - 3600 * S - 90 * S, T0 + S + 90 * S]]);
    expect(text).toContain("The start log over the last 1 h (2026-11-16 06:10 to 07:10 UTC):");
    // The lags are 30 ms, 2,030 ms and 60,030 ms. The adoption of explorer.exe does not count.
    expect(text).toMatch(/The time from the creation of a new process to its row on the disk: 2,0\d\d ms at the median, 60,030 ms at p99 and 60,030 ms at most \(3 starts\)\./);
    expect(text).toMatch(/The time of a commit: .+ \(4 commits\)\./);
    expect(text).toContain("2 steps of the writer were slow (above 500 ms, or a commit with a lag above it):");
    expect(text).toContain(
      "lag 60,030 ms: The rows waited in the reader: 60,000 ms of the lag of 60,030 ms passed before the commit started. In that minute: 1.5 GB of memory free, 15.4 of 16 cores in use, the drive C: busy for 97 % of the time.",
    );
    expect(text).toContain("lag 2,030 ms: The rows waited in the reader: 2,000 ms of the lag of 2,030 ms passed before the commit started.");
  });

  it("gives the spreads and the explained steps as JSON", () => {
    const output = capture();
    expect(startsCommand(["--slow", "--hours", "24", "--json"], path, output, { now: () => T0 + S, samples: () => samples })).toBe(0);
    const report = JSON.parse(output.lines.join("\n")) as { from: number; to: number; spreads: { lag: { count: number; max: number } }; steps: ExplainedSlowStep[] };
    expect(report.to - report.from).toBe(24 * 3600 * S);
    expect(report.spreads.lag).toMatchObject({ count: 3, max: 60_030 });
    expect(report.steps.map((step) => [step.kind, step.cause.kind, step.context?.memoryFreeMb, step.context?.commitFreeMb])).toEqual([
      ["commit", "queued", 1536, null],
      ["commit", "queued", 1536, null],
    ]);
  });

  it("gives the causes without the state of the system when the store cannot be read, and says so", () => {
    const output = capture();
    expect(startsCommand(["--slow"], path, output, { now: () => T0 + S, samples: () => null })).toBe(0);
    const text = output.lines.join("\n");
    expect(text).toContain("passed before the commit started.\n");
    expect(text).toContain("The samples of the store were not read, so the state of the system in each minute is not known.");
  });

  it("says when no step was slow and the log has no histogram of the span", () => {
    const output = capture();
    expect(startsCommand(["--slow"], path, output, { now: () => T0 + 5 * 3600 * S })).toBe(0);
    expect(output.lines.join("\n")).toBe(
      [
        "The start log over the last 1 h (2026-11-16 11:10 to 12:10 UTC):",
        "  The log has no histogram of this span. The writer writes the histograms of each 10 minutes.",
        "No step of the writer was slow (above 500 ms).",
      ].join("\n"),
    );
  });
});

describe("the gate of the lag of the start log", () => {
  /** This function writes a log with commits over `hours`, each with a start that has this lag, and gives its path. */
  const logWith = (hours: number, lagMs: number): string => {
    const file = join(folder, `gate-${hours}-${lagMs}.db`);
    let now = T0 - hours * 3600 * S;
    const writer = new StartLogWriter(file, { now: () => now });
    for (; now <= T0; now += 600 * S) {
      writer.write([row(now, 4 + (now % 40_000), null, "C:\\a.exe", "a", { created: msFiletime(now - lagMs) })], []);
    }
    writer.close();
    return file;
  };
  const run = (file: string, ...more: string[]) => {
    const output = capture();
    const code = startsCommand(["--slow", "--gate", ...more], file, output, { now: () => T0 + S, samples: () => [] });
    return { code, text: output.lines.join("\n") };
  };

  it("holds with a p99 of 60 ms over a day, and fails with a p99 of 400 ms", () => {
    const good = run(logWith(24, 60));
    expect(good.text).toMatch(/The gate of the lag holds: the p99 is (59|60|61) ms, and the limit is 250 ms\. The histograms cover \d+ % of the span\./);
    expect(good.code).toBe(0);
    const late = logWith(24, 400);
    const bad = run(late);
    expect(bad.text).toMatch(/The gate of the lag fails: the p99 is (39\d|40\d) ms, above the limit of 250 ms\./);
    expect(bad.code).toBe(1);
    const json = run(late, "--json");
    expect(JSON.parse(json.text)).toMatchObject({ gate: { state: "above", limitMs: 250 } });
    expect(json.code).toBe(1);
  }, 30_000);

  it("does not pass on 2 good hours of a day, and holds for the span of these hours", () => {
    const file = logWith(2, 60);
    const day = run(file);
    expect(day.text).toContain("The gate of the lag is not measured. The histograms cover 8 % of the span.");
    expect(day.code).toBe(1);
    expect(run(file, "--hours", "2").code).toBe(0);
  });
});

describe("the starts before an unclean stop (H193)", () => {
  it("keeps the starts of the 2 minutes before the last row of the daemon that stopped", () => {
    const kept = writeStartsBeforeStop(path, folder, T0 + 30 * S);
    expect(kept?.starts).toBe(4);
    const saved = JSON.parse(readFileSync(kept!.file, "utf8")) as { from: number; to: number; starts: { pid: number }[] };
    expect(saved.to).toBe(T0);
    expect(saved.starts.map((start) => start.pid)).toEqual([15400, 4100, 31368, 31368]);
    expect(writeStartsBeforeStop(path, folder, T0 - 120 * S)).toBeNull();
    expect(writeStartsBeforeStop(join(folder, "none.db"), folder, T0)).toBeNull();
  });

  it("writes the same file in a worker thread, after the bind of the daemon (H206)", async () => {
    const kept = await keepStartsBeforeStop({ path, folder, before: T0 + 30 * S });
    expect(kept?.starts).toBe(4);
    const saved = JSON.parse(readFileSync(kept!.file, "utf8")) as { to: number; starts: { pid: number }[] };
    expect(saved.to).toBe(T0);
    expect(saved.starts.map((start) => start.pid)).toEqual([15400, 4100, 31368, 31368]);
    await expect(keepStartsBeforeStop({ path: join(folder, "none.db"), folder, before: T0 })).resolves.toBeNull();
  });
});
