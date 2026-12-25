import { errorKind } from "@mark1russell7/otel-ts/error-kind";
import { describe, expect, it } from "vitest";
import { workerResult } from "./worker-result.ts";

/** This function runs a worker that throws the value of an expression, and gives the error of its promise. */
async function thrownBy(expression: string): Promise<unknown> {
  const home = new URL("worker-result.ts", import.meta.url).href;
  const source = `import { answerFromWorker } from ${JSON.stringify(home)}; answerFromWorker(() => { throw ${expression}; });`;
  return workerResult(new URL(`data:text/javascript,${encodeURIComponent(source)}`), null, { name: "the test" }).then(
    () => null,
    (error: unknown) => error,
  );
}

describe("the error of a worker thread", () => {
  it("gets no kind when no rule knows it, as in the thread of the daemon", async () => {
    const error = await thrownBy(`new Error("no rule knows this")`);
    expect(error).toMatchObject({ message: "no rule knows this" });
    expect(errorKind(error)).toBeUndefined();
  });

  it("keeps the kind and the code that a rule knows", async () => {
    expect(errorKind(await thrownBy(`new TypeError("a fault of the program")`))).toEqual({ kind: "bug", action: "report" });
    const full = await thrownBy(`Object.assign(new Error("no space"), { code: "ENOSPC" })`);
    expect(full).toMatchObject({ code: "ENOSPC" });
    expect(errorKind(full)?.kind).toBe("exhausted");
  });
});
