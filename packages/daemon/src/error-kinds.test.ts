import { readdirSync, readFileSync } from "node:fs";
import { BAD_ANSWER, BAD_CERTIFICATE, BAD_SETTINGS, COMMAND_FAILED, NOT_SUPPORTED, PEAK_FLOOR, PeerError, ReadOnlyError, SYSTEM_CALL } from "@headroom/core";
import { errorKind } from "@mark1russell7/otel-ts/error-kind";
import { describe, expect, it } from "vitest";
import { NoAnswer } from "./call-limit.ts";
import { FilesRefused } from "./remote-files.ts";
import { OtherBoxError } from "./rooms.ts";
import { WalkHeldError } from "./walk-guard.ts";

/** The source files of the core and of the daemon, without the tests. */
const sources = ["../../core/src/", "./"].flatMap((path) => {
  const folder = new URL(path, import.meta.url);
  return readdirSync(folder)
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
    .map((file) => ({ file: `${path}${file}`, text: readFileSync(new URL(file, folder), "utf8") }));
});

/** The two lines that make an error again from the text of another error. The kind is that of the first error, and it can be absent. */
const COPIES = ["const plain = new Error(error);", "markFailed(span, error instanceof Error ? error : new Error(message));"];

describe("the error kinds", () => {
  it("are on each error that the core and the daemon make", () => {
    const missing = sources.flatMap(({ file, text }) =>
      text.split("\n").flatMap((line, index) => (/^\s*(?:\*|\/\/)/.test(line) || COPIES.includes(line.trim()) || !/(?<!withErrorKind\()\bnew (?:Error|RangeError|TypeError)\(/.test(line) ? [] : [`${file}:${index + 1}`])),
    );
    expect(sources.length).toBeGreaterThan(200);
    expect(missing).toEqual([]);
    const lines = sources.flatMap(({ text }) => text.split("\n").map((line) => line.trim()));
    expect(COPIES.map((copy) => lines.filter((line) => line === copy).length)).toEqual([1, 1]);
  });

  it("are on each error class", () => {
    const classes = sources.flatMap(({ file, text }) => [...text.matchAll(/class (\w+) extends \w*Error \{[\s\S]*?\n\}/g)].map((match) => ({ name: `${file} ${match[1]}`, typed: match[0].includes("withErrorKind(this, ") })));
    expect(classes.length).toBeGreaterThanOrEqual(12);
    expect(classes.filter((each) => !each.typed)).toEqual([]);
  });

  it("are on each failed span: only the module of the spans sets the status of an error, and it gives the kind", () => {
    expect(sources.filter(({ text }) => text.includes("SpanStatusCode.ERROR")).map(({ file }) => file)).toEqual(["./spans.ts"]);
  });

  it("tell a caller what to do", () => {
    expect(errorKind(new WalkHeldError("the walk waited too long"))).toEqual({ kind: "busy", action: "retry" });
    expect(errorKind(new NoAnswer("no answer"))).toEqual({ kind: "timeout", action: "retry" });
    expect(errorKind(new FilesRefused("a secret"))).toEqual({ kind: "refused", action: "stop" });
    expect(errorKind(new OtherBoxError("one", "two"))).toEqual({ kind: "refused", action: "stop" });
    expect(errorKind(new ReadOnlyError("lease"))).toEqual({ kind: "refused", action: "stop" });
    expect(errorKind(new PeerError("no-row", "no row"))).toEqual({ kind: "not-found", action: "stop" });
    expect(errorKind(new PeerError("not-supported", "no reader"))).toEqual(NOT_SUPPORTED);
  });

  it("have a row in the README of the core, with the same action", () => {
    const readme = readFileSync(new URL("../../core/README.md", import.meta.url), "utf8");
    for (const { kind, action } of [BAD_ANSWER, BAD_CERTIFICATE, BAD_SETTINGS, COMMAND_FAILED, NOT_SUPPORTED, PEAK_FLOOR, SYSTEM_CALL]) expect(readme).toContain(`| \`${kind}\` | \`${action}\` |`);
  });
});
