import { errorKind, withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { openDatabase } from "@mark1russell7/sqlite";
import { describe, expect, it } from "vitest";
import { faultOf, settingsFault } from "./error-fault.ts";
import { BAD_CERTIFICATE, BAD_SETTINGS, COMMAND_FAILED, SYSTEM_CALL } from "./error-kinds.ts";

/** This function makes an error with a code, as Node gives it. */
const coded = (code: string, more: object = {}): Error => Object.assign(new Error(code), { code, ...more });
/** This function makes an error of `node:sqlite` with a result code. */
const database = (errcode: number): Error => coded("ERR_SQLITE_ERROR", { errcode });

describe("the kind of a thrown value", () => {
  it("is the kind that a library put on it, also on a cause", () => {
    expect(faultOf(withErrorKind(new TypeError("x"), COMMAND_FAILED))).toEqual(COMMAND_FAILED);
    expect(faultOf(new TypeError("fetch failed", { cause: coded("ECONNREFUSED") }))).toEqual({ kind: "unavailable", action: "retry" });
  });

  it("comes from the fault of SQLite", () => {
    const faults: [number, string, string][] = [
      [5, "busy", "retry"],
      [262, "busy", "retry"],
      [11, "corrupt", "report"],
      [26, "corrupt", "report"],
      [13, "exhausted", "report"],
      [7, "exhausted", "report"],
      [10, "system-call", "report"],
      [8, "system-call", "report"],
      [1, "bug", "report"],
      [787, "bug", "report"],
    ];
    for (const [code, kind, action] of faults) expect(faultOf(new Error("no write", { cause: database(code) })), String(code)).toEqual({ kind, action });
  });

  it("comes from the error of a real database", () => {
    const db = openDatabase(":memory:");
    try {
      let thrown: unknown;
      try {
        db.exec("SELECT * FROM no_table");
      } catch (error) {
        thrown = error;
      }
      expect(errorKind(thrown)).toBeUndefined();
      expect(faultOf(thrown)).toEqual({ kind: "bug", action: "report" });
    } finally {
      db.close();
    }
  });

  it("comes from the code of the operating system, of Node and of TLS", () => {
    expect(faultOf(coded("EADDRINUSE"))).toEqual({ kind: "conflict", action: "stop" });
    expect(faultOf(coded("EADDRNOTAVAIL"))).toEqual({ kind: "unavailable", action: "retry" });
    expect(faultOf(coded("ERR_WORKER_OUT_OF_MEMORY"))).toEqual({ kind: "exhausted", action: "report" });
    for (const code of ["EIO", "EROFS", "ERR_SYSTEM_ERROR"]) expect(faultOf(coded(code)), code).toEqual(SYSTEM_CALL);
    for (const code of ["CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "ERR_TLS_CERT_ALTNAME_INVALID"]) expect(faultOf(coded(code)), code).toEqual(BAD_CERTIFICATE);
  });

  it("is a fault of the program for the error classes of JavaScript, and nothing for another value", () => {
    for (const error of [new TypeError("x"), new RangeError("x"), new ReferenceError("x")]) expect(faultOf(error)).toEqual({ kind: "bug", action: "report" });
    for (const value of [new Error("x"), coded("NO_USER"), "a text", null, undefined, 4]) expect(faultOf(value)).toBeUndefined();
  });

  it("is the kind of the cause for a TypeError of a failed fetch, and not a fault of the program", () => {
    const failed = (code: string): Error => new TypeError("fetch failed", { cause: coded(code) });
    expect(faultOf(failed("CERT_HAS_EXPIRED"))).toEqual(BAD_CERTIFICATE);
    for (const code of ["UND_ERR_CLOSED", "UND_ERR_DESTROYED"]) expect(faultOf(failed(code)), code).toEqual({ kind: "unavailable", action: "retry" });
    expect(faultOf(failed("UND_ERR_OTHER"))).toBeUndefined();
    expect(faultOf(new Error("no report", { cause: new TypeError("x") }))).toEqual({ kind: "bug", action: "report" });
  });

  it("ends at a chain of causes that is a circle", () => {
    const error = new Error("x");
    error.cause = error;
    expect(faultOf(error)).toBeUndefined();
  });
});

describe("the kind of a failed read of a settings file", () => {
  it("is bad-settings for a wrong text and for a file that does not exist", () => {
    for (const error of [new SyntaxError("not JSON"), coded("ENOENT"), withErrorKind(new Error("a short token"), BAD_SETTINGS)]) expect(settingsFault(error)).toEqual(BAD_SETTINGS);
  });

  it("is the kind of the fault for a read that failed", () => {
    expect(settingsFault(coded("EACCES"))).toEqual({ kind: "refused", action: "stop" });
    expect(settingsFault(coded("EMFILE"))).toEqual({ kind: "exhausted", action: "report" });
    expect(settingsFault(coded("EIO"))).toEqual(SYSTEM_CALL);
  });
});
