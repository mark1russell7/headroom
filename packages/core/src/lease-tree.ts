/**
 * The rules of a lease inside a lease, from `@mark1russell7/scheduler/lease-tree`. One rule gives the
 * draw of an inner lease from its outer leases. The others check a cycle of waits and give the tree of the leases for a
 * view. The scheduler is their one home.
 */
export { blocksItself, deadlockStep, drawnOf, drawOf, footOf, heldNodes, isStuck, leaseTreeOrder, liveTempIds, unusedOf } from "@mark1russell7/scheduler/lease-tree";
export type { DeadlockStep, Draw, DrawPart, DrawSource, TreeFacts, TreeLease, TreeRow, Waiter, WaitNode } from "@mark1russell7/scheduler/lease-tree";
