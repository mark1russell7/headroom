import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "./engine.ts";
import { SAFE_STOP_IMAGES_DEFAULT, SAFE_STOP_NOTICE_MS } from "./safe-stop.ts";
import { askAllows, newSafeStopImages, parseSafeStopAsk, readSafeStopAsk, SAFE_STOP_ASK_CODE, SafeStopAskError, safeStopListText, type SafeStopAsk, type SafeStopListEvent } from "./safe-stop-list.ts";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";

const T0 = 1_800_000_000_000;
const sampler: Sampler = {
  memory: () => ({ totalMb: 16_000, availableMb: 9000, commitMb: 0, commitLimitMb: 0, kernelPagedMb: 0, kernelNonpagedMb: 0 }),
  processes: () => [],
  close: () => undefined,
};
const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0).reverse()) close();
});

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), "headroom-asks-"));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** This function writes an ask to the folder. */
function writeAsk(dir: string, id: string, document: Record<string, unknown>): void {
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, status: "answered", answeredBy: "ana", ask: "May the safe stop stop Widgets.exe? Yes = allow Widgets.exe", answer: "yes", ...document }));
}

function engineOn(store: Store = new Store(":memory:"), clock = { now: T0 }) {
  const engine = new Engine({ sampler, store, now: () => clock.now, sessionsDir: "/nowhere" });
  closers.push(() => engine.close());
  const events: SafeStopListEvent[] = [];
  engine.onSafeStopList((event) => events.push(event));
  return { engine, events, clock, images: () => engine.config().safeStopImages };
}

const ask = (document: { answer: string; title?: string; ask?: string; questions?: { id: string; text: string }[] }): SafeStopAsk => {
  const parsed = parseSafeStopAsk("a", "/asks/a.json", JSON.stringify({ status: "answered", ...document }));
  if (typeof parsed === "string") throw new Error(parsed);
  return parsed;
};

describe("the lock on the list of the safe stop", () => {
  it("refuses a new program with no ask, and changes no setting", () => {
    const { engine, events, images } = engineOn();
    expect(() => engine.setConfig({ safeStopImages: ["SystemSettings.exe", "Widgets.exe"], spawnHeavy: 7 }, { by: "shop" })).toThrow(SafeStopAskError);
    expect(images()).toEqual(SAFE_STOP_IMAGES_DEFAULT);
    expect(engine.config().spawnHeavy).toBe(600);
    expect(engine.safeStopListChanges()).toEqual([]);
    expect(engine.status().alerts.filter((alert) => alert.kind === "safe-stop-list")).toEqual([]);
    expect(events).toMatchObject([{ by: "shop", added: ["Widgets.exe"], ask: null, refused: "the change names no ask" }]);
  });

  it("keeps a new program with an ask in which the owner allows it, and writes the record and the alert", () => {
    const dir = folder();
    writeAsk(dir, "stop-widgets", {});
    const { engine, events, images } = engineOn();
    engine.setConfig({ asksFolder: dir });
    engine.setConfig({ safeStopImages: ["SystemSettings.exe", "Widgets.exe"] }, { by: "shop", ask: "stop-widgets" });
    expect(images()).toEqual(["SystemSettings.exe", "Widgets.exe"]);
    const change = { at: T0, by: "shop", before: ["SystemSettings.exe"], after: ["SystemSettings.exe", "Widgets.exe"], ask: "stop-widgets", askFile: join(dir, "stop-widgets.json"), answeredBy: "ana" };
    expect(engine.safeStopListChanges()).toEqual([change]);
    expect(events).toEqual([{ ...change, added: ["Widgets.exe"], refused: null }]);
    const [alert] = engine.status().alerts.filter((each) => each.kind === "safe-stop-list");
    expect(alert).toMatchObject({ id: `safe-stop-list:${T0}`, severity: "warning", since: T0 });
    expect(alert?.message).toBe("The list of the safe stop changed from SystemSettings.exe to SystemSettings.exe, Widgets.exe, by shop. The ask is stop-widgets, answered by ana.");
  });

  it("needs the word for each new program, and none for a program that the list has", () => {
    const dir = folder();
    writeAsk(dir, "one", {});
    writeAsk(dir, "two", { ask: "Allow Panel.exe in the safe stop?" });
    const { engine, images } = engineOn();
    engine.setConfig({ asksFolder: dir });
    expect(() => engine.setConfig({ safeStopImages: ["Widgets.exe", "Panel.exe"] }, { ask: "one" })).toThrow(/cannot get Panel\.exe: the answer of the ask one does not have the words "allow Panel\.exe"/);
    engine.setConfig({ safeStopImages: ["Widgets.exe"] }, { ask: "one" });
    engine.setConfig({ safeStopImages: ["widgets.EXE", "Panel.exe"] }, { ask: "two" });
    expect(images()).toEqual(["widgets.EXE", "Panel.exe"]);
    // A removed program is new again.
    engine.setConfig({ safeStopImages: ["Widgets.exe"] });
    expect(() => engine.setConfig({ safeStopImages: ["Widgets.exe", "Panel.exe"] })).toThrow(SafeStopAskError);
  });

  it("needs no ask for a removal, the value off, the default list and the dry run, and records each change of the list", () => {
    const { engine, clock } = engineOn();
    const step = (change: Parameters<Engine["setConfig"]>[0]): void => {
      clock.now += 1000;
      engine.setConfig(change, { by: "ana" });
    };
    step({ safeStopImages: [] });
    step({ safeStopImages: null });
    step({ safeStopDryRun: true });
    // The same programs are not a change of the list.
    step({ safeStopImages: ["systemsettings.exe"] });
    expect(engine.safeStopListChanges().map(({ at, by, before, after, ask: id }) => ({ at: at - T0, by, before, after, id }))).toEqual([
      { at: 2000, by: "ana", before: [], after: ["SystemSettings.exe"], id: null },
      { at: 1000, by: "ana", before: ["SystemSettings.exe"], after: [], id: null },
    ]);
    expect(safeStopListText(engine.safeStopListChanges()[1] as never)).toBe("The list of the safe stop changed from SystemSettings.exe to off, by ana.");
  });

  it("does not read the folder that the same change sets", () => {
    const dir = folder();
    writeAsk(dir, "one", {});
    const { engine } = engineOn();
    expect(() => engine.setConfig({ asksFolder: dir, safeStopImages: ["Widgets.exe"] }, { ask: "one" })).toThrow(/the folder of the asks is not set/);
    expect(engine.config().asksFolder).toBeNull();
    expect(() => engine.setConfig({ asksFolder: "asks" })).toThrow(RangeError);
  });

  it("shows the alert again after a restart, until 24 hours after the change", () => {
    const dir = folder();
    const clock = { now: T0 };
    const first = engineOn(new Store(join(dir, "a.db")), clock);
    first.engine.setConfig({ safeStopImages: [] }, { by: "ana" });
    const alertsOf = (engine: Engine) => engine.status().alerts.filter((alert) => alert.kind === "safe-stop-list");
    clock.now = T0 + 60_000;
    expect(alertsOf(engineOn(new Store(join(dir, "a.db")), clock).engine)).toMatchObject([{ since: T0 }]);
    clock.now = T0 + SAFE_STOP_NOTICE_MS;
    expect(alertsOf(engineOn(new Store(join(dir, "a.db")), clock).engine)).toEqual([]);
  });
});

describe("the ask of the owner", () => {
  it("allows a program for the two forms of an answer", () => {
    for (const document of [
      { answer: "yes", ask: "Allow Widgets.exe in the safe stop?" },
      { answer: "Yes, go", title: "allow `widgets.exe`" },
      { answer: "Allow Widgets.exe." },
      { answer: "Choices:\n- widgets = yes — 1. Yes, add it", ask: "Allow Widgets.exe?", questions: [{ id: "widgets", text: "Your choice" }] },
      { answer: "Choices:\n- which = b — 2. Allow Widgets.exe\n\nthanks", questions: [{ id: "which", text: "Which program?" }, { id: "when", text: "When?" }] },
      { answer: "Choices:\n- a = no — No\n- b = yes — Yes", questions: [{ id: "a", text: "Allow Panel.exe?" }, { id: "b", text: "Allow Widgets.exe?" }] },
    ]) expect(askAllows(ask(document), "Widgets.exe"), JSON.stringify(document)).toBe(true);
  });

  it("allows nothing for each other answer", () => {
    for (const document of [
      { answer: "no", ask: "Allow Widgets.exe in the safe stop?" },
      { answer: "yes", ask: "Is Widgets.exe slow?" },
      { answer: "yes, but do not allow Widgets.exe now", ask: "Allow Widgets.exe?" },
      { answer: "Do not allow Widgets.exe" },
      { answer: "yes", ask: "Allow MyWidgets.exe or allow Widgets.exe.bak?" },
      { answer: "yes", ask: "We disallow Widgets.exe" },
      { answer: "Later", ask: "Allow Widgets.exe?" },
      // The text of a choice that the owner did not take allows nothing.
      { answer: "Choices:\n- which = a — Allow Panel.exe", ask: "Allow Panel.exe or allow Widgets.exe?" },
      { answer: "Choices:\n- a = no — No\n- b = yes — Yes", ask: "Allow Widgets.exe?", questions: [{ id: "a", text: "Allow Widgets.exe?" }, { id: "b", text: "Do you agree?" }] },
    ]) expect(askAllows(ask(document), "Widgets.exe"), JSON.stringify(document)).toBe(false);
  });

  // With `(.*)` after the spaces, this line takes more than the 5 seconds of a test: the time grows with the square of its length.
  it("reads a choice with many spaces in a time that grows with its length", () => {
    const answer = `Choices:\n- a = yes — ${" ".repeat(200_000)}\u2028x`;
    expect(askAllows(ask({ answer, ask: "Allow Widgets.exe?" }), "Widgets.exe")).toBe(false);
  });

  it("is an answered document with its own ID", () => {
    const dir = folder();
    writeAsk(dir, "open", { status: "open", answer: undefined });
    writeAsk(dir, "empty", { answer: " " });
    writeAsk(dir, "copy", { id: "other" });
    writeFileSync(join(dir, "bad.json"), "{");
    writeFileSync(join(dir, "list.json"), "[]");
    const reasons = ["open", "empty", "copy", "bad", "list", "absent", "../open", ".open", "a/b", ""].map((id) => readSafeStopAsk(dir, id));
    expect(reasons).toEqual([
      "the ask open has no answer: its status is open",
      "the ask empty has no answer",
      "the file of the ask copy has a different ID",
      "the file of the ask bad is not JSON",
      "the file of the ask list is not an ask",
      "the folder of the asks has no readable ask absent",
      '"../open" is not the ID of an ask',
      '".open" is not the ID of an ask',
      '"a/b" is not the ID of an ask',
      '"" is not the ID of an ask',
    ]);
    writeFileSync(join(dir, "large.json"), " ".repeat(1_048_577));
    expect(readSafeStopAsk(dir, "large")).toBe("the file of the ask large is too large");
    expect(readSafeStopAsk(null, "open")).toMatch(/folder of the asks is not set/);
    expect(new SafeStopAskError(["a.exe"], "x")).toMatchObject({ code: SAFE_STOP_ASK_CODE, images: ["a.exe"] });
  });

  it("is necessary for a program that is in no list, in each set of names", () => {
    const names = fc.uniqueArray(fc.constantFrom("SystemSettings.exe", "SYSTEMSETTINGS.exe", "a.exe", "A.exe", "b.exe", "c.exe"), { selector: (name) => name.toLowerCase() });
    fc.assert(
      fc.property(names, names, (current, next) => {
        const has = (list: readonly string[], name: string): boolean => list.some((each) => each.toLowerCase() === name.toLowerCase());
        const added = newSafeStopImages(current, next);
        expect(added.every((name) => has(next, name) && !has(current, name) && !has(SAFE_STOP_IMAGES_DEFAULT, name))).toBe(true);
        expect(next.filter((name) => !has(added, name)).every((name) => has(current, name) || has(SAFE_STOP_IMAGES_DEFAULT, name))).toBe(true);
      }),
      { seed: seedOf("safe-stop-list/new"), numRuns: 500 },
    );
  });
});
