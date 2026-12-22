/**
 * The graph of the waits between the leases. A job can hold one resource while it waits for a second one. Its wait then has
 * an edge to each lease that holds the second resource. A cycle of these edges ends no wait by itself: each job of the
 * cycle waits for a job of the same cycle. This module finds the leases that no end of a lease can help, and the cycles
 * between them. The broker breaks each cycle.
 *
 * This module has pure functions only. It knows no lease, no memory and no clock.
 */
import { stronglyConnectedComponents } from "@mark1russell7/collections/graph";

/** One lease in the graph of the waits. */
export interface WaitGraphNode {
  readonly id: string;
  /** The leases whose end this node waits for, for example the inner jobs of an outer job. The node waits for all of them. */
  readonly waitsFor: readonly string[];
  /** The amounts that a waiting node still needs, and the room that it can take at this time. A node with no wait for room has none. */
  readonly needs?: Readonly<Record<string, number>> | undefined;
  readonly room?: Readonly<Record<string, number>> | undefined;
  /** The room that the end of a granted node gives back. A waiting node holds nothing. */
  readonly gives: Readonly<Record<string, number>>;
  /** The nodes whose room is already in `room`: the outer leases of a waiting inner lease. */
  readonly counted?: ReadonlySet<string> | undefined;
}

/** One cycle of waits: its nodes, and the resources that the waiting nodes of the cycle are short of. */
export interface WaitCycle {
  readonly nodes: readonly string[];
  readonly short: readonly string[];
}

/** This function gives the ids of the resources that a node is short of when each node outside `stuck` ends. */
function shortOf(node: WaitGraphNode, nodes: readonly WaitGraphNode[], stuck: ReadonlySet<string>): string[] {
  const short: string[] = [];
  for (const [id, need] of Object.entries(node.needs ?? {})) {
    let room = node.room?.[id] ?? 0;
    for (const other of nodes) {
      if (other.id === node.id || stuck.has(other.id) || node.counted?.has(other.id) === true) continue;
      room += other.gives[id] ?? 0;
    }
    if (need > room) short.push(id);
  }
  return short;
}

/**
 * This function gives the nodes that no end of a node outside the set can help. It starts with each node that waits, and
 * removes a node when the nodes outside the set can end its wait. The rest is the largest set of stuck nodes.
 */
export function stuckNodes(nodes: readonly WaitGraphNode[]): Set<string> {
  const known = new Set(nodes.map((node) => node.id));
  const stuck = new Set(nodes.filter((node) => node.waitsFor.some((id) => known.has(id)) || node.needs !== undefined).map((node) => node.id));
  for (let more = true; more; ) {
    more = false;
    for (const node of nodes) {
      if (!stuck.has(node.id)) continue;
      if (node.waitsFor.some((id) => stuck.has(id)) || shortOf(node, nodes, stuck).length > 0) continue;
      stuck.delete(node.id);
      more = true;
    }
  }
  return stuck;
}

/**
 * This function gives the cycles of the waits between the stuck nodes. A wait for room has an edge to each stuck node that
 * holds a part of that room. Each cycle is one strongly connected component of two nodes or more. A stuck node outside
 * each cycle waits for a cycle, or for room that no node holds.
 */
export function waitCycles(nodes: readonly WaitGraphNode[]): WaitCycle[] {
  const stuck = stuckNodes(nodes);
  if (stuck.size < 2) return [];
  const live = nodes.filter((node) => stuck.has(node.id));
  const shorts = new Map(live.map((node) => [node.id, shortOf(node, nodes, stuck)]));
  const edges = new Map(
    live.map((node) => {
      const holders = live.filter((other) => other.id !== node.id && node.counted?.has(other.id) !== true && (shorts.get(node.id) ?? []).some((id) => (other.gives[id] ?? 0) > 0));
      return [node.id, [...node.waitsFor.filter((id) => stuck.has(id)), ...holders.map((other) => other.id)]] as const;
    }),
  );
  return stronglyConnectedComponents(live.map((node) => node.id), (id) => edges.get(id) ?? [])
    .filter((component) => component.length > 1)
    .map((component) => ({ nodes: component, short: [...new Set(component.flatMap((id) => shorts.get(id) ?? []))] }));
}
