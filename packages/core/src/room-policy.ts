/**
 * The policy of a host that divides its memory between its boxes (H333).
 *
 * With no policy, a person or a program sets each limit. With the policy `fair`, each report of a box changes the limits:
 * each box gets its floor first. The rest goes to the boxes that want more, in equal parts, and no box gets more than it
 * wants. The policy gives only wishes: the shares (`room-shares.ts`) count each grow and each shrink as before. Thus the
 * sum of the counted memory stays in the memory of the host.
 *
 * This module has no clock and no input or output.
 */

/** The policy of the host. `floorMb` is the least room of each box that runs, in MB. */
export interface RoomPolicy {
  readonly kind: "fair";
  readonly floorMb: number;
}

/** The step of a wanted limit in MB. A small change of the leases of a box thus gives no new order. */
export const WANT_STEP_MB = 64;

/** One box for the policy. */
export interface PolicyBox {
  readonly box: string;
  readonly sizeMb: number;
  /** The memory that the leases of the box hold and wait for, in MB. */
  readonly wantMb: number;
}

/** This function divides an amount in equal parts, and no part is more than its wish. */
function level(amountMb: number, wishes: readonly number[]): number[] {
  const parts = wishes.map(() => 0);
  let rest = Math.max(0, amountMb);
  const order = [...wishes.keys()].sort((a, b) => (wishes[a] as number) - (wishes[b] as number));
  for (const [done, index] of order.entries()) {
    const part = Math.min(wishes[index] as number, Math.floor(rest / (order.length - done)));
    parts[index] = part;
    rest -= part;
  }
  return parts;
}

/** This function gives the fair limit of each box in MB. The sum of the limits is not above `memoryMb`. */
export function fairLimits(memoryMb: number, floorMb: number, boxes: readonly PolicyBox[]): number[] {
  const floors = boxes.map((box) => Math.min(floorMb, box.sizeMb));
  const first = level(memoryMb, floors);
  const more = boxes.map((box, index) => Math.max(0, Math.min(box.sizeMb, Math.ceil(box.wantMb / WANT_STEP_MB) * WANT_STEP_MB) - (floors[index] as number)));
  const second = level(memoryMb - first.reduce((sum, part) => sum + part, 0), more);
  return first.map((part, index) => part + (second[index] as number));
}
