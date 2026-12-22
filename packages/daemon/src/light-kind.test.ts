import { Engine, Store, type JobKey, type Sampler, type Suggestion } from "@headroom/core";
import { trace, type Span } from "@opentelemetry/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { callWithKey, type Connection } from "./client.ts";
import { fitsCommand } from "./fits-cli.ts";
import { resourceProcedures } from "./procedures.ts";

const KEY: JobKey = { kind: "git", repo: "shop", lock: null, filter: null, warm: null, packages: null, command: "git commit" };
const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
  processes: () => [],
  close: () => undefined,
};
afterEach(() => vi.restoreAllMocks());

/** This function gives a daemon that refuses some kinds, and the kinds that it saw. */
function daemon(refuse: readonly string[], code: string): { connection: Connection; kinds: (string | undefined)[] } {
  const kinds: (string | undefined)[] = [];
  const call = async <T>(_path: readonly string[], input: unknown): Promise<T> => {
    const kind = (input as { key?: JobKey }).key?.kind;
    kinds.push(kind);
    if (kind !== undefined && refuse.includes(kind)) throw Object.assign(new Error("refused"), { code });
    return "answer" as T;
  };
  return { connection: { endpoint: "http://127.0.0.1:1", call }, kinds };
}

describe("a light kind and a daemon of an older version (H222)", () => {
  it("sends the kind other when the daemon does not know the light kind", async () => {
    const old = daemon(["git", "read"], "VALIDATION_ERROR");
    expect(await callWithKey(old.connection, ["resources", "lease"], { key: KEY })).toBe("answer");
    expect(await callWithKey(old.connection, ["resources", "lease"], { key: { ...KEY, kind: "read" } })).toBe("answer");
    expect(old.kinds).toEqual(["git", "other", "read", "other"]);
  });

  it("does not repeat another error or another kind", async () => {
    const floor = daemon(["git"], "PEAK_FLOOR");
    await expect(callWithKey(floor.connection, ["resources", "lease"], { key: KEY })).rejects.toMatchObject({ code: "PEAK_FLOOR" });
    const test = daemon(["test"], "VALIDATION_ERROR");
    await expect(callWithKey(test.connection, ["resources", "lease"], { key: { ...KEY, kind: "test" } })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect([floor.kinds, test.kinds]).toEqual([["git"], ["test"]]);
  });
});

describe("the suggestion of a light kind (H222)", () => {
  it("takes the kind through the schema, and puts the kind and the rung on the span of the call", async () => {
    const attributes: Record<string, unknown> = {};
    vi.spyOn(trace, "getActiveSpan").mockReturnValue({ setAttributes: (each: object) => Object.assign(attributes, each) } as unknown as Span);
    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere" });
    const suggest = resourceProcedures(engine, () => null).find((each) => each.path.join(".") === "resources.suggest");
    const input = (suggest?.input as unknown as { parse(value: unknown): unknown }).parse({ job: "commit a", key: KEY });
    const answer = (await (suggest?.handler as unknown as (value: unknown, context: unknown) => Promise<Suggestion>)(input, {})) as Suggestion;
    expect(answer).toMatchObject({ memoryMb: null, rung: "none" });
    expect(attributes).toEqual({ "headroom.job.kind": "git", "headroom.memory.rung": "none" });
    engine.close();
  });

  it("asks the small default for a git command with no run in headroom fits", async () => {
    const inputs: unknown[] = [];
    const connection: Connection = {
      endpoint: "http://127.0.0.1:1",
      call: async <T>(path: readonly string[], input: unknown): Promise<T> => {
        inputs.push(input);
        return (path[1] === "suggest" ? { memoryMb: null, runs: 0 } : { fits: true }) as T;
      },
    };
    await fitsCommand(["--mem", "auto", "--", "git", "commit", "-m", "a"], connection, { out: () => undefined, err: () => undefined });
    expect(inputs[1]).toMatchObject({ amounts: { memory: 256 } });
  });
});
