import { describe, expect, it } from "vitest";
import { commandProgram, imageName, KNOWN_WASTE_PAIRS, PairCounter, type PairStart } from "./start-pairs.ts";

const GH = "C:\\Program Files\\GitHub CLI\\gh.exe";
const TZUTIL = "C:\\Windows\\System32\\tzutil.exe";
const BASH = "C:\\Program Files\\Git\\usr\\bin\\bash.exe";

/** A fixture start: no process log, only the fields that the counter reads. */
function start(pid: number, ppid: number | null, image: string | null, parentCommand: string | null = null, extra: Partial<PairStart<string>> = {}): PairStart<string> {
  return { pid, ppid, created: `c${pid}`, image, parentCommand, adopted: false, ...extra };
}

/** This function gives the result of one counter over 1 minute, with the keys as their own texts. */
function counted(feed: (counter: PairCounter<string>) => void): ReturnType<PairCounter<string>["result"]> {
  const counter = new PairCounter<string>();
  feed(counter);
  return counter.result(1, 20, (key) => key);
}

describe("the pairs of a program and its parent program", () => {
  it("gives the file name of a program in lower case", () => {
    expect(imageName(GH)).toBe("gh.exe");
    expect(imageName("/usr/bin/GH")).toBe("gh");
    expect(imageName("C:\\Windows\\")).toBeNull();
    expect(imageName(null)).toBeNull();
  });

  it("counts a gh with 2 tzutil children as one waste event of 2 starts, with the caller of the gh", () => {
    const { pairs, waste } = counted((counter) => {
      counter.start(start(10, 1, BASH, "claude"));
      counter.start(start(100, 10, GH, "bash -c 'gh pr view 12'"));
      counter.start(start(101, 100, TZUTIL, "gh pr view 12"));
      counter.exit(101, "c101");
      counter.start(start(102, 100, TZUTIL, "gh pr view 12"));
    });
    expect(waste).toEqual([
      {
        ...KNOWN_WASTE_PAIRS[0],
        starts: 2,
        perMinute: 2,
        events: 1,
        parentStarts: 1,
        callers: [{ text: "bash -c 'gh pr view 12'", events: 1, starts: 2, perMinute: 2 }],
      },
    ]);
    expect(pairs).toEqual([
      { child: "tzutil.exe", parent: "gh.exe", starts: 2, perMinute: 2 },
      { child: "bash.exe", parent: null, starts: 1, perMinute: 1 },
      { child: "gh.exe", parent: "bash.exe", starts: 1, perMinute: 1 },
    ]);
  });

  it("counts nothing for a gh with TZ: no tzutil child", () => {
    const { waste } = counted((counter) => {
      counter.start(start(100, 10, GH, "node sweep.mjs"));
      counter.start(start(103, 10, GH, "node sweep.mjs"));
    });
    expect(waste[0]).toMatchObject({ starts: 0, events: 0, parentStarts: 2, callers: [] });
  });

  it("gives an unknown pair only in the pairs", () => {
    const { pairs, waste } = counted((counter) => {
      counter.start(start(200, 1, "C:\\Program Files\\Git\\cmd\\git.exe", "claude"));
      counter.start(start(201, 200, "C:\\Windows\\System32\\conhost.exe", "git status"));
      counter.start(start(202, 200, "C:\\Windows\\System32\\conhost.exe", "git status"));
    });
    expect(pairs).toContainEqual({ child: "conhost.exe", parent: "git.exe", starts: 2, perMinute: 2 });
    expect(waste[0]).toMatchObject({ starts: 0, events: 0, parentStarts: 0, callers: [] });
  });

  it("ranks the callers by the tzutil starts of their gh children", () => {
    const { waste } = counted((counter) => {
      for (const [gh, caller] of [
        [100, "node old-script.mjs"],
        [110, "bash -c 'gh api x'"],
        [120, "bash -c 'gh api x'"],
      ] as const) {
        counter.start(start(gh, 10, GH, caller));
        counter.start(start(gh + 1, gh, TZUTIL));
        counter.start(start(gh + 2, gh, TZUTIL));
      }
    });
    expect(waste[0]).toMatchObject({ starts: 6, events: 3, parentStarts: 3 });
    expect(waste[0]?.callers).toEqual([
      { text: "bash -c 'gh api x'", events: 2, starts: 4, perMinute: 4 },
      { text: "node old-script.mjs", events: 1, starts: 2, perMinute: 2 },
    ]);
  });

  it("takes no ended process as a parent, also when a different process got its pid", () => {
    const { pairs, waste } = counted((counter) => {
      counter.start(start(100, 10, GH, "bash"));
      counter.exit(100, "c100");
      counter.start(start(101, 100, TZUTIL));
      // A node.exe got the pid 100 after the gh ended. Its child is not a child of gh.
      counter.start(start(100, 10, "C:\\nodejs\\node.exe", "bash", { created: "c100b" }));
      // An exit of an older process with the pid does not end the node.exe.
      counter.exit(100, "c100");
      counter.start(start(102, 100, TZUTIL));
    });
    expect(waste[0]).toMatchObject({ starts: 0, events: 0, parentStarts: 1 });
    expect(pairs).toContainEqual({ child: "tzutil.exe", parent: null, starts: 1, perMinute: 1 });
    expect(pairs).toContainEqual({ child: "tzutil.exe", parent: "node.exe", starts: 1, perMinute: 1 });
  });

  it("keeps a parent from before the time and an adopted parent, but counts no start of them", () => {
    const { pairs, waste } = counted((counter) => {
      counter.start(start(100, 10, GH, "bash -c 'gh run watch'"), false);
      counter.start(start(300, 10, GH, "explorer", { adopted: true }));
      counter.start(start(101, 100, TZUTIL));
      counter.start(start(301, 300, TZUTIL));
    });
    expect(waste[0]).toMatchObject({ starts: 2, events: 2, parentStarts: 0 });
    expect(pairs).toEqual([{ child: "tzutil.exe", parent: "gh.exe", starts: 2, perMinute: 2 }]);
  });
});

describe("the program of a command line", () => {
  it("gives the file name in lower case with no .exe, for a quoted, a short and an unquoted path with spaces", () => {
    expect(commandProgram('"C:\\Program Files\\nodejs\\node.exe" a.js --flag')).toBe("node");
    expect(commandProgram("bash -c 'node a.js'")).toBe("bash");
    expect(commandProgram("C:\\Program Files\\Git\\bin\\bash.exe --login -i")).toBe("bash");
    expect(commandProgram("C:\\Windows\\System32\\CMD.EXE /c git status")).toBe("cmd");
    expect(commandProgram("node C:\\tools\\b.exe")).toBe("node");
    expect(commandProgram("/usr/bin/git status")).toBe("git");
  });

  it("gives null for no command line and for an empty one", () => {
    expect(commandProgram(null)).toBeNull();
    expect(commandProgram("   ")).toBeNull();
    expect(commandProgram('""')).toBeNull();
  });
});
