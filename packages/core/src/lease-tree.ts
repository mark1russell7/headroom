/**
 * The grants in a tree of leases (h243). A job can run inside a leased job, and an outer job waits for its inner jobs. A
 * tree of leases holds one room. The inner leases take the unused hold of their chain of outer leases first. Only the
 * rest comes from the free room of the pool. An outer job that waits for an inner job uses no more of its hold. Thus a
 * waiting tree can lend that idle hold to an inner job of another tree. A cycle of waits that no end of a lease can break
 * ends after a grace time: the youngest stuck inner lease is cancelled.
 *
 * This module has pure functions only, with no import, so a scheduler of any resource can use it. The amounts are in one
 * unit of one resource, for example MB of memory.
 */

/** The facts of the granted nodes of a lease tree for one resource. */
export interface TreeFacts {
  /** The granted direct children of a granted node. */
  readonly children: (id: string) => readonly string[];
  /** The hold of a granted node: the room that its own job can grow to. */
  readonly hold: (id: string) => number;
  /** The measured use of the own job of a node, with no use of an inner node. */
  readonly used: (id: string) => number;
  /** The room that inner nodes of other trees borrowed from the unused hold of a node. The default is 0. */
  readonly lent?: ((id: string) => number) | undefined;
}

/**
 * This function gives the room of the subtree of a granted node. The room is the larger of its hold, and its use plus its
 * lent room plus the rooms of its children. A node that uses more than its hold takes the rest from its parent. A node keeps the
 * room that it lent, so a lender that grows takes the rest from its parent too. A loop of parents stops at a node that it saw.
 */
export function footOf(id: string, facts: TreeFacts, seen: Set<string> = new Set()): number {
  if (seen.has(id)) return 0;
  seen.add(id);
  let below = 0;
  for (const child of facts.children(id)) below += footOf(child, facts, seen);
  return Math.max(facts.hold(id), facts.used(id) + (facts.lent?.(id) ?? 0) + below);
}

/** This function gives the part of the hold of a granted node that its children and its borrowers took. */
export function drawnOf(id: string, facts: TreeFacts): number {
  const seen = new Set<string>([id]);
  let drawn = facts.lent?.(id) ?? 0;
  for (const child of facts.children(id)) drawn += footOf(child, facts, seen);
  return drawn;
}

/**
 * This function gives the unused hold of a granted node: its hold, less its use, less the part that its children and its
 * borrowers took. Over a subtree, the sum of the unused holds is the room of the root less the uses and the lent rooms.
 * Thus each tree holds its room one time, and a lent room moves to the tree of its borrower.
 */
export function unusedOf(id: string, facts: TreeFacts): number {
  return Math.max(0, facts.hold(id) - facts.used(id) - drawnOf(id, facts));
}

/** A source of room for a draw: a granted node and its unused hold. */
export interface DrawSource {
  readonly id: string;
  readonly unused: number;
}

/** The part of a draw that one source gives. */
export interface DrawPart {
  readonly id: string;
  readonly amount: number;
}

/** The room of a request inside a tree, and the source of each part of its grant. */
export interface Draw {
  /** The most that the request can get at this time. */
  readonly room: number;
  /** The part of the room that other trees lend. */
  readonly lentRoom: number;
  /** True when the need fits in the room. */
  readonly fits: boolean;
  /** The parts from the unused holds of the chain of outer nodes, the nearest first. */
  readonly chain: readonly DrawPart[];
  /** The part from the free room of the pool. */
  readonly free: number;
  /** The parts that other trees lend from the idle holds of their waiting nodes. */
  readonly lent: readonly DrawPart[];
}

/**
 * This function gives the room and the sources of a request inside a tree. The room is the unused hold of the chain, plus
 * the free room, plus the idle holds that other trees lend. The lent room first fills a free room below 0, because the
 * pool already promised that part. The grant takes from the chain first (the nearest node first), then from the free
 * room, then from the lenders in their order. The parts of a request that does not fit are the parts that it can get.
 */
export function drawOf(need: number, chain: readonly DrawSource[], free: number, lenders: readonly DrawSource[] = []): Draw {
  const chainRoom = chain.reduce((sum, source) => sum + Math.max(0, source.unused), 0);
  const lendable = lenders.reduce((sum, source) => sum + Math.max(0, source.unused), 0);
  // The lent room that the pool can use: the part above a free room below 0.
  const usable = Math.max(0, free + lendable) - Math.max(0, free);
  const room = chainRoom + Math.max(0, free) + usable;
  let left = Math.max(0, need);
  const take = (sources: readonly DrawSource[], limit: number): DrawPart[] => {
    const parts: DrawPart[] = [];
    let rest = Math.min(left, limit);
    for (const source of sources) {
      if (rest <= 0) break;
      const amount = Math.min(rest, Math.max(0, source.unused));
      if (amount <= 0) continue;
      parts.push({ id: source.id, amount });
      rest -= amount;
      left -= amount;
    }
    return parts;
  };
  const fromChain = take(chain, chainRoom);
  const fromFree = Math.min(left, Math.max(0, free));
  left -= fromFree;
  const fromLent = take(lenders, usable);
  return { room, lentRoom: usable, fits: need <= room, chain: fromChain, free: fromFree, lent: fromLent };
}

/** A node of a lease tree for the check of the waits. */
export interface WaitNode {
  readonly id: string;
  readonly parent?: string | undefined;
  readonly state: "granted" | "waiting";
  /** True when no end of the job is expected, for example a server. */
  readonly endless?: boolean | undefined;
}

/**
 * This function gives the granted nodes that cannot end before a wait ends. Such a node has a waiting child, or it has
 * no expected end, or one of its granted children is such a node. The other granted nodes can end, and give their room back.
 */
export function heldNodes(nodes: readonly WaitNode[]): Set<string> {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const children = new Map<string, WaitNode[]>();
  for (const node of nodes) {
    if (node.parent === undefined || !byId.has(node.parent)) continue;
    const list = children.get(node.parent) ?? [];
    list.push(node);
    children.set(node.parent, list);
  }
  const memo = new Map<string, boolean>();
  const held = (node: WaitNode, seen: Set<string>): boolean => {
    const known = memo.get(node.id);
    if (known !== undefined) return known;
    if (seen.has(node.id)) return false;
    seen.add(node.id);
    const kids = children.get(node.id) ?? [];
    const result = node.state === "granted" && (node.endless === true || kids.some((kid) => kid.state === "waiting" || held(kid, seen)));
    memo.set(node.id, result);
    return result;
  };
  const out = new Set<string>();
  for (const node of nodes) if (held(node, new Set())) out.add(node.id);
  return out;
}

/**
 * A waiting inner node for the check of a cycle of waits, with an amount for each resource. Each room comes from `drawOf`,
 * with the room that the ends give back added to the free room.
 */
export interface Waiter {
  readonly id: string;
  readonly requestedAt: number;
  /** The need of each resource. */
  readonly need: Readonly<Record<string, number>>;
  /** The room of each resource after the end of each granted node outside its chain that can end. */
  readonly roomAfterEnds: Readonly<Record<string, number>>;
  /** The room of each resource after the end of each granted node outside its chain. */
  readonly roomAfterAll: Readonly<Record<string, number>>;
}

/** The result of one step of the check of a cycle of waits. */
export interface DeadlockStep {
  /** The time since when each stuck node is stuck. */
  readonly since: Map<string, number>;
  /** The node to cancel, or `null`. */
  readonly victim: string | null;
  /** The ids of the stuck nodes at this time. */
  readonly stuck: readonly string[];
}

/** This function tells if a need does not fit in a room for one resource or more. */
function short(need: Readonly<Record<string, number>>, room: Readonly<Record<string, number>>): boolean {
  return Object.entries(need).some(([id, amount]) => amount > (room[id] ?? 0));
}

/** This function tells if a waiting node cannot fit, also after the end of each granted node that can end. */
export function isStuck(waiter: Waiter): boolean {
  return short(waiter.need, waiter.roomAfterEnds);
}

/** This function tells if a waiting node cannot fit, also after the end of each other tree: its own tree blocks it. */
export function blocksItself(waiter: Waiter): boolean {
  return short(waiter.need, waiter.roomAfterAll);
}

/**
 * This function gives one step of the check of a cycle of waits. A stuck node needs more than its room and the room of
 * each granted node that can end. When a node was stuck for the grace time, the step cancels one stuck node. It cancels
 * the youngest node that its own tree blocks, else the youngest stuck node. Its own tree blocks a node that does not fit
 * also after the end of each other tree. Each other stuck node then gets a new grace time, because the cancel can free its room.
 */
export function deadlockStep(waiters: readonly Waiter[], since: ReadonlyMap<string, number>, now: number, graceMs: number): DeadlockStep {
  const stuck = waiters.filter(isStuck);
  const next = new Map<string, number>();
  for (const waiter of stuck) next.set(waiter.id, since.get(waiter.id) ?? now);
  const oldest = Math.min(...next.values());
  if (stuck.length === 0 || now - oldest < graceMs) return { since: next, victim: null, stuck: stuck.map((waiter) => waiter.id) };
  const youngest = (list: readonly Waiter[]): Waiter | undefined => [...list].sort((a, b) => b.requestedAt - a.requestedAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))[0];
  const victim = youngest(stuck.filter(blocksItself)) ?? youngest(stuck);
  next.delete(victim?.id ?? "");
  for (const id of next.keys()) next.set(id, now);
  return { since: next, victim: victim?.id ?? null, stuck: stuck.map((waiter) => waiter.id) };
}

/** A lease of a tree, as the status and the sweep of the temp folders read it (h321). */
export interface TreeLease {
  readonly id: string;
  readonly state: string;
  /** The lease of the outer job. A root lease has none. */
  readonly parent?: string | undefined;
}

/** A row of the tree of leases (h321): a lease and its depth below its root. A root has the depth 0. */
export interface TreeRow<T extends TreeLease> {
  readonly lease: T;
  readonly depth: number;
}

/**
 * This function orders leases as a tree (h321). Each inner lease comes after its outer lease, one level deeper. A lease
 * whose outer lease is not in the list is a root. The leases of one level keep the order of the list. A loop of
 * parents comes last, from its first lease in the list.
 */
export function leaseTreeOrder<T extends TreeLease>(leases: readonly T[]): TreeRow<T>[] {
  const ids = new Set(leases.map((lease) => lease.id));
  const children = new Map<string, T[]>();
  const roots: T[] = [];
  for (const lease of leases) {
    if (lease.parent === undefined || lease.parent === lease.id || !ids.has(lease.parent)) {
      roots.push(lease);
      continue;
    }
    const list = children.get(lease.parent) ?? [];
    list.push(lease);
    children.set(lease.parent, list);
  }
  const rows: TreeRow<T>[] = [];
  const seen = new Set<string>();
  const visit = (lease: T, depth: number): void => {
    if (seen.has(lease.id)) return;
    seen.add(lease.id);
    rows.push({ lease, depth });
    for (const child of children.get(lease.id) ?? []) visit(child, depth + 1);
  };
  for (const root of roots) visit(root, 0);
  // A loop of parents has no root, so its leases are not in the rows yet.
  for (const lease of leases) visit(lease, 0);
  return rows;
}

/**
 * This function gives the leases whose temp folder stays (h321): each active lease, and each outer lease of an active
 * lease. An inner job starts with the `TEMP` of its outer job, from its environment. Thus the temp folder of an ended
 * outer lease stays while an inner lease of it is active.
 */
export function liveTempIds(leases: readonly TreeLease[]): Set<string> {
  const parents = new Map(leases.map((lease) => [lease.id, lease.parent]));
  const live = new Set<string>();
  for (const lease of leases) {
    if (lease.state !== "waiting" && lease.state !== "granted") continue;
    live.add(lease.id);
    // The chain stops at a lease that is live already, so a loop of parents ends.
    for (let id = lease.parent; id !== undefined && !live.has(id); id = parents.get(id)) live.add(id);
  }
  return live;
}
