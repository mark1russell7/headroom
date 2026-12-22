import { describe, expect, it } from "vitest";
import { DEFAULT_ALERT_RULES } from "./alerts.ts";
import { Engine } from "./engine.ts";
import { checkExpiry, EXPIRY_MAX, expiries, expiryRecordsOf, expiryText, leftText, type CertificateRead } from "./expiry.ts";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 0, 10);

describe("the records of the things that expire", () => {
  it("keeps a date, and keeps the origin of an address", () => {
    expect(checkExpiry({ trust: "2026-03-31", token: " 2026-03-31T12:00Z ", phone: "https://example.test:8443/path?q=1" })).toEqual({
      trust: "2026-03-31", token: "2026-03-31T12:00Z", phone: "https://example.test:8443",
    });
  });

  it.each(["2026-02-30", "2026-13-01", "soon", "31.03.2026", "2026-03-31T12:00", "http://example.test", "https://user:word@example.test", ""])("refuses %j", (value) => {
    expect(() => checkExpiry({ thing: value })).toThrow(/not an end date/);
  });

  it("does not repeat a refused value, because it can be a key", () => {
    expect(() => checkExpiry({ thing: "abc_SECRET" })).toThrow(expect.objectContaining({ message: expect.not.stringContaining("SECRET") }));
  });

  it("refuses a bad name and more records than the limit", () => {
    expect(() => checkExpiry({ "a b": "2026-03-31" })).toThrow(/name/);
    const many = (count: number): Record<string, string> => Object.fromEntries(Array.from({ length: count }, (_, index) => [`t${index}`, "2026-03-31"]));
    expect(Object.keys(checkExpiry(many(EXPIRY_MAX)))).toHaveLength(EXPIRY_MAX);
    expect(() => checkExpiry(many(EXPIRY_MAX + 1))).toThrow(/limit/);
  });

  it("reads a bad stored text as no record", () => {
    for (const text of [undefined, "{", "[]", "null", '{"a":"soon"}']) expect(expiryRecordsOf(text)).toEqual({});
    expect(expiryRecordsOf('{"a":"2026-03-31","b":4}')).toEqual({ a: "2026-03-31" });
  });
});

describe("the time that is left", () => {
  it("gives the nearest end first, and a certificate with no read last", () => {
    const read = new Map<string, CertificateRead>([["https://a.test", { endsAt: NOW + 5 * DAY, checkedAt: NOW, error: "no answer" }]]);
    const list = expiries({ late: "2026-02-10", unread: "https://b.test", cert: "https://a.test", ended: "2026-01-08" }, read, NOW);
    expect(list.map((each) => [each.name, each.source, each.daysLeft, each.error])).toEqual([
      ["ended", "date", -2, null], ["cert", "certificate", 5, "no answer"], ["late", "date", 31, null], ["unread", "certificate", null, null],
    ]);
  });

  it("writes days, and hours below 2 days", () => {
    expect([12.9, 2, 1.5, 0.05, -0.5, -3].map(leftText)).toEqual(["in 12 days", "in 2 days", "in 36 hours", "in 1 hour", "12 hours ago", "3 days ago"]);
  });

  it("tells the next step of a date and of a certificate", () => {
    const [date, cert] = expiries({ trust: "2026-01-20", phone: "https://a.test" }, new Map([["https://a.test", { endsAt: NOW + 20 * DAY, checkedAt: NOW, error: null }]]), NOW);
    if (date === undefined || cert === undefined) throw new Error("two records give two ends");
    expect(expiryText(date)).toBe("trust ends in 10 days, at 2026-01-20 00:00 UTC. Renew it, then write the new end: headroom config expiry trust <date>.");
    expect(expiryText(cert)).toContain("The certificate of phone (https://a.test) ends in 20 days");
  });
});

describe("the alert before an end", () => {
  const sampler: Sampler = {
    memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
    processes: () => [],
    close: () => undefined,
  };

  it("starts a warning, then a critical alert, and ends when the record has a later end", () => {
    let now = NOW;
    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere", now: () => now });
    engine.setConfig({ expiry: { trust: "2026-02-01" } });
    const alert = (): (string | undefined)[] => {
      // Each sample of the processes examines the alerts.
      now += 60_000;
      engine.tick();
      return engine.alerts().active.filter((each) => each.kind === "expiry").map((each) => `${each.id} ${each.severity}`);
    };
    // 22 days are left.
    expect(alert()).toEqual([]);
    now = Date.UTC(2026, 1, 1) - DEFAULT_ALERT_RULES.expiryWarnDays * DAY + 3_600_000 * 3;
    expect(alert()).toEqual(["expiry:trust warning"]);
    now = Date.UTC(2026, 1, 1) - DAY;
    expect(alert()).toEqual(["expiry:trust critical"]);
    // The alert stays after the end.
    now = Date.UTC(2026, 1, 3);
    expect(alert()).toEqual(["expiry:trust critical"]);
    expect(engine.status().resources.find((each) => each.kind === "expiry")).toMatchObject({ id: "expiry:trust", unit: "days", free: -2.1 });
    engine.setConfig({ expiry: { trust: "2027-02-01" } });
    expect(alert()).toEqual([]);
    engine.close();
  });

  it("uses the end of the certificate, and gives no alert before the first read", () => {
    const reads = new Map<string, CertificateRead>();
    let now = NOW;
    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere", now: () => now, certificates: () => reads });
    engine.setConfig({ expiry: { phone: "https://a.test/x" } });
    engine.tick();
    expect(engine.alerts().active.filter((each) => each.kind === "expiry")).toEqual([]);
    reads.set("https://a.test", { endsAt: NOW + 10 * DAY, checkedAt: NOW, error: null });
    now += 60_000;
    engine.tick();
    expect(engine.alerts().active.find((each) => each.kind === "expiry")).toMatchObject({ subject: "phone", severity: "warning" });
    engine.close();
  });

  it("changes no setting with a bad record", () => {
    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere", now: () => NOW });
    engine.setConfig({ expiry: { trust: "2026-02-01" } });
    expect(() => engine.setConfig({ jobTemp: null, expiry: { trust: "never" } })).toThrow();
    expect(engine.expiries().map((each) => each.value)).toEqual(["2026-02-01"]);
    expect(engine.setConfig({ expiry: null }).expiry).toEqual({});
    engine.close();
  });
});
