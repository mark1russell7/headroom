/**
 * Each command that takes a job reference accepts the same three forms: the id of a lease, a prefix of 8 or more characters
 * of it, and the name of the job. A new command goes into the table of this test.
 */

import { Engine, Store, type CancelQuery, type HandReleaseQuery, type JobQuery, type Lease, type Sampler } from "@headroom/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cancelCommand } from "./cancel-cli.ts";
import type { Connection } from "./client.ts";
import { jobCommand, NO_JOB } from "./job-cli.ts";
import { releaseCommand } from "./release-cli.ts";

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
  processes: () => [],
  close: () => undefined,
};

const io = { out: () => undefined, err: () => undefined, now: () => 0 };

/** The commands that take a job reference. Each gives 0 for a match and `NO_JOB` for none. */
const COMMANDS: Readonly<Record<string, (reference: string, connection: Connection) => Promise<number>>> = {
  job: (reference, connection) => jobCommand([reference], connection, io),
  cancel: (reference, connection) => cancelCommand([reference], connection, "shop", io),
  release: (reference, connection) => releaseCommand([reference], connection, "shop", io),
};

/** The state of the waiting lease after each command. */
const AFTER: Readonly<Record<string, string>> = { job: "waiting", cancel: "cancelled", release: "cancelled" };

const FORMS: Readonly<Record<string, (lease: Lease) => string>> = {
  "the id": (lease) => lease.id,
  "a prefix of 8 characters": (lease) => lease.id.slice(0, 8),
  "the name of the job": (lease) => lease.job,
};

describe("a job reference", () => {
  let engine: Engine;
  let connection: Connection;

  beforeEach(() => {
    engine = new Engine({ sampler, store: new Store(":memory:"), now: () => 1_000_000, sessionsDir: "/nowhere" });
    connection = {
      endpoint: "http://127.0.0.1:0",
      call: async <T>(path: readonly string[], input: unknown): Promise<T> => (path[1] === "job" ? engine.jobs(input as JobQuery) : path[1] === "cancel" ? engine.cancel(input as CancelQuery) : engine.releaseByHand(input as HandReleaseQuery)) as T,
    };
  });
  afterEach(() => engine.close());

  /** A detached job that waits for memory: a lease with no process, and a log. */
  const queued = (): Lease => engine.request({ holder: "shop", job: "c31-checks", amounts: { memory: 20_000 }, log: "/tmp/c31.log" });

  for (const [command, run] of Object.entries(COMMANDS)) {
    for (const [form, reference] of Object.entries(FORMS)) {
      it(`headroom ${command} finds a waiting detached job by ${form}`, async () => {
        const lease = queued();
        expect(lease.state).toBe("waiting");
        expect(await run(reference(lease), connection)).toBe(0);
        expect(engine.get(lease.id)?.state).toBe(AFTER[command]);
      });
    }

    it(`headroom ${command} gives the exit code ${NO_JOB} for a reference with no match`, async () => {
      queued();
      expect(await run("c31", connection)).toBe(NO_JOB);
    });
  }
});
