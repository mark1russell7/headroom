import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, Store, type JobKey, type Lease, type Sampler } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { runInIncomingSpan } from "@mark1russell7/otel-ts/incoming-span";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { afterEach, describe, expect, it } from "vitest";
import { HOOK_PATH, hookVerdict } from "./hook-face.ts";
import { hookRunTime } from "./hook-run-time.ts";
import type { Status } from "./hook-rating.ts";
import { keyOfRun } from "./job-key.ts";
import { HOOK_RATING_SPAN } from "./spans.ts";
import { startTelemetry } from "./telemetry.ts";

const undo: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const step of undo.splice(0).reverse()) await step();
});

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 700 }),
  processes: () => [],
  close: () => undefined,
};

const MIN = 60_000;
const QUEUE = (): Status => ({ free: { memory: 9000 }, leases: [{ state: "waiting", reason: "waits for memory: needs 3072, 1770 free" }] });

/** This function gives a folder `shop` with a git repository, and an engine whose store has past runs of `words` in it. */
function shopWith(words: readonly string[], runsMs: readonly number[]): { readonly shop: string; readonly engine: Engine } {
  const home = mkdtempSync(join(tmpdir(), "headroom-hook-run-"));
  undo.push(() => rmSync(home, { recursive: true, force: true }));
  const shop = join(home, "shop");
  mkdirSync(join(shop, ".git"), { recursive: true });
  const store = new Store(join(home, "headroom.db"));
  const now = 100 * MIN;
  runsMs.forEach((ms, at) => {
    const endedAt = now - (at + 1) * 1000;
    const id = `seed-run-000${at}`;
    store.saveLease({
      id, holder: "a past session", job: `past run ${at}`, amounts: { memory: 900 }, priority: 0, pid: null, ttlMs: MIN, state: "released",
      requestedAt: endedAt - ms - 100, grantedAt: endedAt - ms, endedAt, heartbeatAt: 0, reason: null, peakMb: 500, exitCode: 0,
    } as Lease);
    store.saveLeaseKey(id, keyOfRun(words, shop) as JobKey, { mb: null, rung: "none", runs: 0, peakMb: null }, { ms: 1000, from: "all", runs: 0 });
  });
  const engine = new Engine({ sampler, store, now: () => now, sessionsDir: "/nowhere" });
  undo.push(() => engine.close());
  return { shop, engine };
}

const event = (command: string, cwd: string | undefined, timeout: number): string =>
  JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command, timeout }, ...(cwd === undefined ? {} : { cwd }) });

describe("The run time of the job in the guard of foreground runs (H209)", () => {
  it("refuses a wait of 8 minutes when the key of the job gives a run of 5 minutes", async () => {
    const { shop, engine } = shopWith(["pnpm", "test"], [5 * MIN, 4 * MIN]);
    const ask = async (command: string, cwd: string | undefined = shop, options = { status: QUEUE, runTime: hookRunTime(engine) }): Promise<string> =>
      (await hookVerdict(event(command, cwd, 600_000), options)).json;
    // The job name is new, so the time comes from the key.
    const refused = await ask("headroom run --job new-name --wait 8m --mem 2g -- pnpm test");
    expect(refused).toContain('"permissionDecision":"deny"');
    expect(refused).toContain("waits up to 8 min for its grant and then runs for about 5 min (the 90th percentile of 2 past runs), and the tool call ends at 10 min");
    expect(refused).toContain("headroom run --detach --job new-name --wait 8m --mem 2g -- pnpm test");
    // The wait that the refusal gives passes the guard.
    expect(refused).toContain("for example --wait 4m with a timeout of 600000");
    expect(await ask("headroom run --job new-name --wait 4m --mem 2g -- pnpm test")).toBe("{}");
    // The folder of a leading cd gives the key too.
    expect(await ask("cd shop && headroom run --wait 8m -- pnpm test", join(shop, ".."))).toContain("deny");
    // A command with no past run, an event with no folder and a queue with no job stay as before.
    expect(await ask("headroom run --wait 8m -- pnpm build")).toBe("{}");
    expect((await hookVerdict(event("headroom run --wait 8m -- pnpm test", undefined, 600_000), { status: QUEUE, runTime: hookRunTime(engine) })).json).toBe("{}");
    expect(await ask("headroom run --wait 8m -- pnpm test", shop, { status: () => ({ free: { memory: 9000 }, leases: [] }), runTime: hookRunTime(engine) })).toBe("{}");
    // A timeout wrapper caps the wait and the run together.
    expect(await ask("timeout 9m headroom run --wait 8m -- pnpm test")).toBe("{}");
    // A detached run holds no tool call.
    expect(await ask("headroom run --detach --job t --wait 8m -- pnpm test")).toBe("{}");
  });

  it("adds the run times of two runs, and gives no short wait when the runs alone fill the call", async () => {
    const { shop, engine } = shopWith(["pnpm", "test"], [6 * MIN]);
    const { json } = await hookVerdict(event("headroom run --wait 1m -- pnpm test; headroom run --wait 1m -- pnpm test", shop, 600_000), { status: QUEUE, runTime: hookRunTime(engine) });
    expect(json).toContain("up to 2 min in all, for their grants and then runs for about 12 min");
    expect(json).not.toContain("Or give a wait");
  });

  it("puts the run time on the span of the rating, and a read that fails lets the command go on", async () => {
    const capture = captureTelemetry({ sdk: "external" });
    const context = startTelemetry({ version: "0.0.0-test", spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })], env: {} });
    undo.push(() => context.shutdown());
    const body = event("headroom run --wait 8m -- pnpm test", "/shop", 600_000);
    const ask = (runTime: () => { ms: number; runs: number }) => runInIncomingSpan(`POST ${HOOK_PATH}`, {}, () => hookVerdict(body, { status: QUEUE, runTime }));
    expect((await ask(() => ({ ms: 5 * MIN, runs: 3 }))).json).toContain("deny");
    expect((await ask(() => { throw new Error("the store is closed"); })).json).toBe("{}");
    const [first, second] = (await capture.spans()).filter((span) => span.name === HOOK_RATING_SPAN);
    expect(first?.attributes).toMatchObject({ "headroom.hook.run_time.ms": 5 * MIN, "headroom.hook.run_time.runs": 3 });
    expect(second?.attributes["headroom.hook.run_time.ms"]).toBeUndefined();
    expect(second?.events.map((each) => each.name)).toEqual(["exception"]);
  });
});
