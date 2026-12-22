import { ownStartsLine, type OwnStarts } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { describe, expect, it } from "vitest";
import { OWN_STARTS_ALERT_ID, OWN_STARTS_METRIC, ownBudgetCheck, ownStartMetrics } from "./own-start-metrics.ts";

function starts(perMinute: number): OwnStarts {
  return {
    perMinute,
    budget: 5,
    paths: [
      { path: "worktree cleanup", asked: false, total: 9, lastHour: 9 },
      { path: "detached job", asked: true, total: 2, lastHour: 1 },
    ],
    helper: null,
  };
}

describe("the telemetry of the starts of the daemon", () => {
  it("gives one point for each path, and none after the stop or from a read that throws", async () => {
    const capture = captureTelemetry();
    ownStartMetrics(() => starts(1), capture.meterProvider.getMeter("stopped")).stop();
    const failing = ownStartMetrics(() => {
      throw new Error("no counter");
    }, capture.meterProvider.getMeter("failing"));
    const running = ownStartMetrics(() => starts(1), capture.meterProvider.getMeter("test"));
    expect(await capture.metricPoints()).toEqual([
      { name: OWN_STARTS_METRIC, attributes: { "headroom.daemon.path": "worktree cleanup", "headroom.daemon.asked": false } },
      { name: OWN_STARTS_METRIC, attributes: { "headroom.daemon.path": "detached job", "headroom.daemon.asked": true } },
    ]);
    failing.stop();
    running.stop();
    await capture.shutdown();
  });

  it("gives an alert while the daemon is over its budget, and one log line at each change", () => {
    let rate = 5;
    const notes: string[] = [];
    const ended: string[] = [];
    const lines: string[] = [];
    const check = ownBudgetCheck({ read: () => starts(rate), note: (alert) => notes.push(alert.id), endNote: (id) => ended.push(id), log: (line) => lines.push(line) });
    check();
    expect(notes).toEqual([]);
    rate = 115;
    check();
    check();
    expect(notes).toEqual([OWN_STARTS_ALERT_ID, OWN_STARTS_ALERT_ID]);
    expect(lines).toEqual(["The daemon starts 115 processes a minute for itself, over its budget of 5. The starts of the last hour: worktree cleanup 9, detached job 1."]);
    rate = 0.3;
    check();
    check();
    expect(ended).toEqual([OWN_STARTS_ALERT_ID]);
    expect(lines).toHaveLength(2);
    expect(ownStartsLine(starts(0.3))).toContain("0.3 a minute, budget 5");
  });
});
