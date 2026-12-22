import { random } from "@mark1russell7/rigor-generators";
import { describe, expect, it } from "vitest";
import { MissCounter, missReason, type JobMessage } from "./start-misses.ts";

const start = (key: number, pid: number): JobMessage => ({ type: "start", key, pid });
const exit = (key: number, pid: number): JobMessage => ({ type: "exit", key, pid });

describe("the reason of a start with no program or command line", () => {
  const dead = (): number => 0;
  const alive = (): number => 259;
  it("tells an ended process from a refusal and from a failed read", () => {
    expect(missReason({ error: 87 })).toBe("gone");
    expect(missReason({ error: 5 })).toBe("refused");
    expect(missReason({ image: "C:\\a.exe", command: null, exitCode: dead })).toBe("gone");
    expect(missReason({ image: null, command: "a", exitCode: alive })).toBe("failed");
    expect(missReason({ image: null, exitCode: () => null })).toBe("gone");
  });

  it("gives no reason for a start with its texts, and reads no exit code for it", () => {
    const never = (): number => {
      throw new Error("the exit code was read");
    };
    expect(missReason({ image: "C:\\a.exe", command: "a", exitCode: never })).toBeNull();
    // With no start log, the reader reads no command line, so its absence is no miss.
    expect(missReason({ image: "C:\\a.exe", exitCode: never })).toBeNull();
  });
});

describe("the dropped starts of the trace", () => {
  it("counts an exit with no start while the job is open", () => {
    const counter = new MissCounter();
    for (const message of [start(1, 10), start(1, 11), exit(1, 10), exit(1, 12)]) counter.add(message, () => null);
    expect(counter.misses()).toMatchObject({ dropped: 1 });
    // The same pid in a second job is a message of that job. A nested job sends its own two messages.
    counter.add(exit(2, 11), () => null);
    expect(counter.misses()).toMatchObject({ dropped: 2 });
  });

  it("takes the count of Windows when the last process of the job ends, and does not count an exit two times", () => {
    const counter = new MissCounter();
    // Windows counted 5 processes. One lost its start message, and one lost its two messages.
    for (const message of [start(1, 10), start(1, 11), start(1, 12), exit(1, 13), exit(1, 10), exit(1, 11), exit(1, 12)]) counter.add(message, () => 5);
    expect(counter.misses()).toMatchObject({ dropped: 1 });
    expect(counter.unread(1, 5)).toBe(2);
    counter.add({ type: "empty", key: 1 }, () => 5);
    expect(counter.misses()).toMatchObject({ dropped: 2 });
    // A job with no message at all.
    counter.add({ type: "empty", key: 2 }, () => 3);
    expect(counter.misses()).toMatchObject({ dropped: 5 });
  });

  it("counts the reason of a start with no text, one time for the messages of nested jobs", () => {
    const counter = new MissCounter();
    counter.add({ type: "start", key: 1, pid: 10, miss: "gone" }, () => null);
    counter.add({ type: "start", key: 2, pid: 10, miss: "gone" }, () => null);
    counter.add({ type: "start", key: 1, pid: 11, miss: null }, () => null);
    counter.add({ type: "start", key: 2, pid: 11, miss: "gone" }, () => null);
    counter.add({ type: "start", key: 1, pid: 12, miss: "refused" }, () => null);
    counter.add({ type: "start", key: 1, pid: 13, miss: "failed" }, () => null);
    expect(counter.misses()).toEqual({ dropped: 0, gone: 1, refused: 1, failed: 1 });
  });

  it("gives the exact count of the dropped starts for each stream of messages", () => {
    const draw = random("dropped starts");
    for (let run = 0; run < 200; run++) {
      const counter = new MissCounter();
      const totals = new Map<number, number>();
      let dropped = 0;
      for (let key = 1; key <= 3; key++) {
        const processes = draw.int(1, 20);
        totals.set(key, processes);
        for (let each = 0; each < processes; each++) {
          // A pid comes back after its exit, as on Windows.
          const pid = 4 + (each % 7) * 4;
          if (draw.chance(0.2)) dropped++;
          else counter.add(start(key, pid), () => null);
          if (!draw.chance(0.1)) counter.add(exit(key, pid), () => null);
        }
        expect(counter.misses().dropped).toBeLessThanOrEqual(dropped);
        counter.add({ type: "empty", key }, (job) => totals.get(job) ?? null);
        expect(counter.misses().dropped).toBe(dropped);
      }
    }
  });
});
