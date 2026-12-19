import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Engine, type Sampler, type Status, Store } from "@headroom/core";
import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";

// The page has no build step, so no typecheck reads its script. This test runs the script of the page in a DOM. The status
// comes from a real engine, so a change of the status format also fails here.

const PAGE = readFileSync(join(import.meta.dirname, "dashboard.html"), "utf8");
const MINUTE = 60_000;

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 6000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
  processes: () => [],
  close: () => undefined,
};

/** This function gives the status of an outer lease with two inner leases, and of a lease of another holder between them. */
function nestedStatus(): Status {
  const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere", reserveMb: 1000 });
  try {
    engine.tick();
    const outer = engine.request({ holder: "worker-1", job: "outer job", amounts: { memory: 2000 }, ttlMs: 10 * MINUTE });
    engine.request({ holder: "worker-1", job: "first inner job", amounts: { memory: 600 }, ttlMs: 10 * MINUTE, parent: outer.id });
    engine.request({ holder: "worker-2", job: "other job", amounts: { memory: 1000 }, ttlMs: 10 * MINUTE });
    engine.request({ holder: "worker-1", job: "second inner job", amounts: { memory: 500 }, ttlMs: 10 * MINUTE, parent: outer.id });
    return engine.status();
  } finally {
    engine.close();
  }
}

interface Row {
  readonly state: string;
  readonly holder: string;
  readonly job: string;
  readonly indent: string;
  readonly note: string;
}

/** This function loads the page with a daemon that gives only this status. It gives the rows of the active leases. */
async function leaseRows(status: Status): Promise<Row[]> {
  const window = new Window({
    url: "http://127.0.0.1:4730/",
    settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true },
  });
  try {
    const body = JSON.stringify(status);
    window.fetch = (async (path: string) =>
      path === "/api/resources/status" ? new window.Response(body) : new window.Response("", { status: 503 })) as unknown as typeof window.fetch;
    window.document.write(PAGE);
    const rows = () => [...window.document.querySelectorAll("#leases tbody tr")];
    await expect.poll(() => rows().length).toBeGreaterThan(0);
    return rows().map((row) => {
      const cells = [...row.querySelectorAll("td")];
      const text = (i: number): string => cells[i]?.textContent ?? "";
      const job = cells[2]?.querySelector("div");
      return { state: text(0), holder: text(1), job: text(2), indent: job?.style.paddingLeft ?? "", note: text(6) };
    });
  } finally {
    await window.happyDOM.close();
  }
}

describe("the lease tree of the dashboard", () => {
  it("shows each inner lease under its outer lease, with the parts of its grant", async () => {
    const rows = await leaseRows(nestedStatus());
    expect(rows).toEqual([
      { state: "runs", holder: "worker-1", job: "outer job", indent: "", note: "" },
      { state: "runs", holder: "worker-1", job: "└ first inner job", indent: "0px", note: "draws 600 MB: 600 MB from its outer leases, 0 MB free, 0 MB lent" },
      { state: "runs", holder: "worker-1", job: "└ second inner job", indent: "0px", note: "draws 500 MB: 500 MB from its outer leases, 0 MB free, 0 MB lent" },
      { state: "runs", holder: "worker-2", job: "other job", indent: "", note: "" },
    ]);
  });
});
