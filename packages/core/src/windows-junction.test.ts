import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { junctionData, retargetJunction } from "./windows-junction.ts";

const windows = process.platform === "win32";

describe("junctionData", () => {
  it("has the layout of a mount point: the tag, the lengths and the two names with their zeros", () => {
    const data = junctionData("C:\\new release");
    const opened = "\\??\\C:\\new release";
    const shown = "C:\\new release";
    expect(data.readUInt32LE(0)).toBe(0xa000_0003);
    expect(data.readUInt16LE(4)).toBe(data.length - 8);
    expect(data.readUInt16LE(6)).toBe(0);
    const names = data.subarray(16);
    const nameAt = (field: number): string => names.toString("utf16le", data.readUInt16LE(field), data.readUInt16LE(field) + data.readUInt16LE(field + 2));
    expect([nameAt(8), nameAt(12)]).toEqual([opened, shown]);
    expect(names.toString("utf16le")).toBe(`${opened}\0${shown}\0`);
  });

  it("refuses a target that is on no drive, and a path that is too long", () => {
    expect(() => junctionData("\\\\server\\share\\release")).toThrow(/is not on one/);
    expect(() => junctionData(`C:\\${"x".repeat(5000)}`)).toThrow(/too long for a junction/);
  });
});

describe("retargetJunction", () => {
  it("gives the junction and the data of its new target to one call", () => {
    const calls: [string, Uint8Array][] = [];
    retargetJunction("C:\\releases\\current", "C:\\releases\\b", { setReparsePoint: (path, data) => (calls.push([path, data]), 0) });
    expect(calls).toEqual([["C:\\releases\\current", junctionData("C:\\releases\\b")]]);
  });

  it.each([
    [5, "this user has no access to it"],
    [32, "another program holds it open"],
    [4394, "it is a symbolic link and not a junction"],
    [1, "it gave the error 1"],
  ])("throws the cause of the error %i of Windows", (error, cause) => {
    expect(() => retargetJunction("C:\\current", "C:\\b", { setReparsePoint: () => error })).toThrow(`Windows did not change the target of C:\\current, because ${cause}`);
  });
});

describe.runIf(windows)("retargetJunction on a real drive", () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "headroom-junction-")));
    for (const name of ["one", "a longer name with ü"]) {
      mkdirSync(join(root, name));
      writeFileSync(join(root, name, "mark.txt"), name);
    }
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("points the junction to a longer and then to a shorter path, and changes no file of a target", () => {
    const link = join(root, "current");
    symlinkSync(join(root, "one"), link, "junction");
    for (const name of ["a longer name with ü", "one"]) {
      retargetJunction(link, join(root, name));
      expect(readFileSync(join(link, "mark.txt"), "utf8")).toBe(name);
      // `readlink` reads the stored name. Some versions of Node.js give it with a separator at its end.
      expect(readlinkSync(link).replace(/\\$/, "")).toBe(join(root, name));
      expect(realpathSync.native(link)).toBe(join(root, name));
    }
    expect(readFileSync(join(root, "a longer name with ü", "mark.txt"), "utf8")).toBe("a longer name with ü");
  });

  it("throws for a path that has nothing", () => {
    expect(() => retargetJunction(join(root, "gone"), join(root, "one"))).toThrow(/it gave the error 2/);
  });
});
