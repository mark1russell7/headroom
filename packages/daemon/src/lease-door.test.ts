import { describe, expect, it } from "vitest";
import { doorLine, doorOf, PUSH_DOOR } from "./lease-door.ts";
import { intervalText } from "./job-key.ts";

const cwd = import.meta.dirname;
const door = (command: string, options: Parameters<typeof doorOf>[3] = {}): string | null => doorOf(command.split(" "), cwd, null, options);

describe("doorOf", () => {
  it.each([
    ["pnpm install --frozen-lockfile", "pnpm.install"],
    ["pnpm exec vitest run a.test.ts", "vitest.run"],
    ["tsc -p tsconfig.json", "tsc.check"],
    ["playwright test", "playwright.test"],
    ["docker build -t app .", "docker.build"],
    ["git push", PUSH_DOOR],
    ["git -C packages/core push origin main", PUSH_DOOR],
  ])("opens for %s, as %s", (command, name) => {
    expect(door(command)).toBe(name);
  });

  it("stays closed for a command that the mapper does not read, and for a git command that is not a push", () => {
    expect(["node a.mjs", "git status", "git commit -m push", "vitest run --unknown-option"].map((command) => door(command))).toEqual([null, null, null, null]);
  });

  it("stays closed with a stated size, also with auto, and with --limit or --loan", () => {
    expect(["2g", "auto"].map((mem) => door("git push", { mem }))).toEqual([null, null]);
    expect(door("git push", { limit: true })).toBeNull();
    // A loan sets a memory limit, so its amount comes from the person.
    expect(door("vitest run", { loan: "60s" })).toBeNull();
    expect(door("git push", { limit: false })).toBe(PUSH_DOOR);
  });

  it("takes the procedure of a typed call, whatever program runs", () => {
    expect(doorOf(["node", "a.mjs"], cwd, { procedure: "work.run", kind: "test", input: {} } as never, {})).toBe("work.run");
  });
});

describe("the lines of the door", () => {
  const mb = (value: number): string => `${value} MB`;

  it("names the procedure", () => {
    expect(doorLine("vitest.run")).toBe("headroom: this run states no memory. The command is vitest.run, so it takes the predicted amount, as with --mem auto.");
  });

  it("gives the interval with its chance, and no text when one run tells nothing", () => {
    expect(intervalText({ lowMb: 400, highMb: 900, coverage: 0.9 }, mb)).toBe(" The next peak is from 400 MB to 900 MB, with a chance of 90%.");
    expect([intervalText(undefined, mb), intervalText({ lowMb: 9, highMb: 9, coverage: 0 }, mb)]).toEqual(["", ""]);
  });
});
