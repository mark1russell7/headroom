import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Alert, type AlertKind, Engine, type History, type Lease, RESOURCES, type ResourceKind, type ResourceOwner, type ResourceStatus, type Sampler, type Status, Store, type Unit } from "@headroom/core";
import { Window } from "happy-dom";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The page has no build step, so no typecheck reads its script. This test runs the script of the page in a DOM, with a fixed
// status that has one resource of each kind of the model. Each kind needs a row in KINDS: the typecheck and the first test
// fail without it. The texts of the rows are literal, so they do not repeat the rules of the page.

const PAGE = readFileSync(join(import.meta.dirname, "dashboard.html"), "utf8");
const AT = Date.UTC(2026, 11, 20, 12);
const MINUTE = 60_000;

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 6000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
  processes: () => [],
  close: () => undefined,
};

/** A resource of the fixed status, and what its card shows. */
interface Row {
  readonly id: string;
  readonly unit: Unit;
  readonly capacity: number | null;
  readonly used: number | null;
  readonly free: number | null;
  readonly detail?: Partial<ResourceStatus>;
  /** The name of the card. */
  readonly name: string;
  /** The large text of the card: the free part, the used part or the state. */
  readonly amount: string;
  /** The name of the trend line. */
  readonly trend: string;
  /** The alert of the resource: its kind, and its id when that is not the id of the resource. */
  readonly alert: readonly [AlertKind, string?];
  /** The amount of a lease of this resource, and its text. Only some resources have leases. */
  readonly lease?: readonly [number, string];
  /** The text of the use of the largest owner, 40 in the unit of the owners. A kind with no owners has none. */
  readonly top?: readonly [Unit, string];
}

/** This function gives the writers of all drives. The page shows them in a card of their own, not in the card of a drive. */
function writers(): ResourceOwner[] {
  return [40, 30].map((value, i) => ({ owner: `session:writer-${i + 1}`, kind: "session", value, unit: "MB" }));
}

const KINDS: Readonly<Record<ResourceKind, Row>> = {
  memory: { id: "memory", unit: "MB", capacity: 28_672, used: 22_528, free: 6144, name: "Memory", amount: "6 GBfree of 28 GB", trend: "The free part in the window", alert: ["runaway", "runaway:77"], lease: [2048, "2 GB"], top: ["MB", "40 MB"] },
  commit: { id: "commit", unit: "MB", capacity: 81_920, used: 30_720, free: 51_200, name: "Commit charge", amount: "50 GBfree of 80 GB", trend: "The free part in the window", alert: ["commit"] },
  pool: { id: "pool:nonpaged", unit: "MB", capacity: null, used: 900, free: null, name: "Non-paged pool", amount: "900 MBin use", trend: "The used part in the window", alert: ["pool", "pool"] },
  desktop: { id: "desktop", unit: "count", capacity: null, used: 310, free: null, name: "Processes of the session", amount: "310in use", trend: "The used part in the window", alert: ["desktop"] },
  disk: { id: "disk:D:", unit: "MB", capacity: 512_000, used: 409_600, free: 102_400, name: "Drive D:", amount: "100 GBfree of 500 GB", trend: "The free part in the window", alert: ["forecast", "forecast:disk:D:"], lease: [3072, "3 GB"], detail: { owners: writers() } },
  cpu: { id: "cpu", unit: "cores", capacity: 16, used: 11.5, free: 4.5, name: "CPU", amount: "4.5 coresfree of 16 cores", trend: "The free part in the window", alert: ["cpu"], lease: [3, "3 cores"], top: ["cores", "40 cores"] },
  slot: { id: "browser", unit: "count", capacity: 2, used: 1, free: 1, name: "Slot browser", amount: "1free of 2", trend: "The free part in the window", alert: ["over"], lease: [1, "1"] },
  net: { id: "net:in", unit: "MB/s", capacity: 125, used: 12, free: 113, name: "Network in", amount: "12 MB/sin use", trend: "The used part in the window", alert: ["stop"] },
  ports: { id: "ports:tcp", unit: "count", capacity: 16_384, used: 384, free: 16_000, name: "Dynamic TCP ports", amount: "16000free of 16384", trend: "The free part in the window", alert: ["ports"], top: ["count", "40"] },
  service: {
    id: "service:registry", unit: "state", capacity: null, used: 40, free: null, name: "Package registry", amount: "slow40 ms", trend: "The used part in the window", alert: ["service"],
    detail: { health: { name: "registry", type: "url", title: "The package registry", target: null, critical: false, needs: null, state: "slow", latencyMs: 40, checkedAt: AT, since: AT, checks: 3, okAt: AT, error: null, errorAt: null } },
  },
  procs: { id: "procs", unit: "per minute", capacity: null, used: 240, free: null, name: "Process starts", amount: "240 a minuteon average over 10 minutes", trend: "The used part in the window", alert: ["churn", "churn"], top: ["per minute", "40 a minute"] },
  battery: {
    id: "battery", unit: "Wh", capacity: 60, used: 24, free: 36, name: "Battery", amount: "60%on battery", trend: "The charge in the window", alert: ["battery", "battery:low"],
    detail: { battery: { ac: false, charging: false, percent: 60, rateW: -18, minutesLeft: 120 } },
  },
  power: { id: "power", unit: "W", capacity: null, used: 21.5, free: null, name: "Power draw", amount: "21.5 Wfor the whole computer", trend: "The used part in the window", alert: ["stop"], top: ["W", "40.0 W"] },
  thermal: {
    id: "thermal", unit: "%", capacity: 100, used: 38, free: 62, name: "CPU speed and heat", amount: "62%of full speed: throttled", trend: "The speed in the window", alert: ["heat", "heat:throttle"], top: ["cores", "40 cores"],
    detail: {
      thermal: { at: AT, speed: 62, mhz: 2500, hottest: null, limited: true, throttled: true, since: AT, lastThrottledAt: AT, cool: false, hot: true, cause: null, performanceLimit: 62, performance: 62, nominalMhz: 4000, zones: [] },
    },
  },
  gpu: { id: "gpu:0", unit: "MB", capacity: 18_432, used: 2048, free: 16_384, name: "Gpu 0", amount: "16 GBfree of 18 GB", trend: "The free part in the window", alert: ["gpu"], lease: [1024, "1 GB"], top: ["MB", "40 MB"] },
  handles: { id: "handles", unit: "count", capacity: null, used: 90_000, free: null, name: "Handles", amount: "90000in use", trend: "The used part in the window", alert: ["handles", "handles:77"], top: ["count", "40"] },
  expiry: {
    id: "expiry:site", unit: "days", capacity: null, used: null, free: 12, name: "Certificate of the site", amount: "12 daysleft", trend: "The left part in the window", alert: ["expiry"],
    detail: { expiry: { name: "Certificate of the site", source: "certificate", value: "site.example:443", endsAt: AT + 12 * 1440 * MINUTE, daysLeft: 12, error: null } },
  },
};

/** A kind that the page and the model do not know. */
const NEW_KIND = "tokens";
const NEW_ROW: Row = { id: "tokens:week", unit: "count", capacity: 500, used: 380, free: 120, name: "Tokens week", amount: "120free of 500", trend: "The free part in the window", alert: ["stop"], lease: [25, "25"], top: ["count", "40"] };
const ROWS: readonly (readonly [string, Row])[] = [...Object.entries(KINDS), [NEW_KIND, NEW_ROW]];

/** This function gives the six largest owners of a resource. The card shows the first five. */
function ownersOf({ id, top }: Row): ResourceOwner[] {
  if (top === undefined) return [];
  return [40, 30, 20, 10, 5, 1].map((value, i) => ({ owner: `session:${id}-user-${i + 1}`, kind: "session", value, unit: top[0] }));
}

/** This function gives the fixed status. An engine gives each field that the cards do not read. */
function fixedStatus(): Status {
  const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere", reserveMb: 1000 });
  try {
    engine.tick();
    const lease = engine.request({ holder: "nobody", job: "nothing", amounts: { memory: 1 }, ttlMs: 10 * MINUTE });
    return {
      ...engine.status(),
      at: AT,
      resources: ROWS.map(([kind, row]): ResourceStatus => ({ id: row.id, kind: kind as ResourceKind, unit: row.unit, capacity: row.capacity, used: row.used, free: row.free, owners: ownersOf(row), ...row.detail })),
      alerts: ROWS.map(([, row]): Alert => ({ id: row.alert[1] ?? row.id, kind: row.alert[0], subject: row.id, pid: null, mb: 0, message: `The alert of ${row.id}.`, severity: "warning", since: AT })),
      leases: ROWS.filter(([, row]) => row.lease).map(([, row]): Lease => ({ ...lease, id: `lease-${row.id}`, holder: `holder-${row.id}`, job: `job of ${row.id}`, amounts: { [row.id]: row.lease?.[0] ?? 0 }, state: "granted" })),
    };
  } finally {
    engine.close();
  }
}

/** This function gives three points for each resource, with the used and the free part of each one. */
function fixedHistory(): Pick<History, "memory" | "owners" | "leases" | "resources" | "sleeps"> {
  const at = [AT - 20 * MINUTE, AT - 10 * MINUTE, AT];
  return { memory: [], owners: [], leases: [], sleeps: [], resources: Object.fromEntries(ROWS.map(([, row]) => [row.id, at.map((time) => [time, row.used, row.free] as const)])) };
}

interface Card {
  readonly name: string;
  readonly amount: string;
  readonly trend: string | null;
  readonly alerts: readonly string[];
  readonly leases: readonly string[];
  readonly users: readonly string[];
}

describe("the resource cards of the dashboard (H25)", () => {
  const cards = new Map<string, Card[]>();

  beforeAll(async () => {
    const answers: Record<string, string> = { "/api/resources/status": JSON.stringify(fixedStatus()), "/api/resources/history": JSON.stringify(fixedHistory()) };
    const window = new Window({
      url: "http://127.0.0.1:4730/",
      settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true },
    });
    try {
      window.fetch = (async (path: string) => {
        const body = answers[path.split("?")[0] ?? ""];
        return body ? new window.Response(body) : new window.Response("", { status: 503 });
      }) as unknown as typeof window.fetch;
      window.document.write(PAGE);
      // The history comes after the status. Its points draw the trends.
      await vi.waitFor(() => expect(window.document.querySelectorAll("#resources .trend svg").length).toBeGreaterThan(0), { timeout: 5000 });
      for (const card of window.document.querySelectorAll("#resources [data-id]")) {
        const texts = (selector: string) => [...card.querySelectorAll(selector)].map((each) => each.textContent ?? "");
        const id = card.getAttribute("data-id") ?? "";
        cards.set(id, [
          ...(cards.get(id) ?? []),
          {
            name: texts("h3").join(),
            amount: texts(".big").join(),
            trend: card.querySelector(".trend svg path")?.getAttribute("d") ? (card.querySelector(".trend svg")?.getAttribute("aria-label") ?? null) : null,
            alerts: texts(".note"),
            leases: texts(".list .row:not(.own)"),
            users: texts(".list .row.own"),
          },
        ]);
      }
    } finally {
      await window.happyDOM.close();
    }
  });

  afterAll(() => cards.clear());

  it("has a row in this test for each kind of the model", () => {
    expect(Object.keys(KINDS).sort()).toEqual([...RESOURCES.keys()].sort());
  });

  it("draws one card for each resource, and no other card with amounts", () => {
    const drawn = [...cards].flatMap(([id, all]) => all.filter((card) => card.amount !== "").map(() => id));
    expect(drawn.sort()).toEqual(ROWS.map(([, row]) => row.id).sort());
  });

  // The last row is the new kind: its card needs no change of the page.
  it.each(ROWS)("shows the amount, the trend, the alert, the leases and the top users of the kind %s", (_, row) => {
    const users = row.top ? ownersOf(row).slice(0, 5).map(({ owner }) => owner.slice("session:".length)) : [];
    const [card] = cards.get(row.id) ?? [];
    expect(card).toMatchObject({
      name: row.name,
      amount: row.amount,
      trend: row.trend,
      alerts: [`The alert of ${row.id}.`],
      leases: row.lease ? [expect.stringContaining(`holder-${row.id} · job of ${row.id}${row.lease[1]}`)] : [],
      users: users.map((name) => expect.stringContaining(name)),
    });
    if (row.top) expect(card?.users[0]).toBe(`${users[0]}${row.top[1]}`);
  });

  it("shows the top writers of the drives in a card of their own", () => {
    expect(cards.get("writes")).toEqual([expect.objectContaining({ name: "Writes to all drives", users: ["writer-140 MB", "writer-230 MB"] })]);
  });
});
