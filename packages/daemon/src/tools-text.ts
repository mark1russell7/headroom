/**
 * The names and the instructions of the tools of headroom. The face of the daemon and the module of the one procedures
 * server use the same text. This file imports nothing, so the one procedures server does not load the daemon.
 */

/** The procedures that are tools. */
export const TOOL_KEYS: readonly string[] = [
  "resources.status",
  "resources.suggest",
  "resources.lease",
  "resources.wait",
  "resources.renew",
  "resources.release",
  "resources.job",
  "resources.alerts",
];

/** The text that the model of the session gets about the tools. */
export const TOOLS_INSTRUCTIONS: string = [
  "headroom shares the memory and the cores of this computer between sessions.",
  "Before a heavy job, call resources_suggest for its size, then resources_lease with a holder (your session name), a job and amounts.",
  "A lease in the state waiting has no slot yet. Call resources_wait with its id, as a task when your client can.",
  "Start the job only when the state is granted.",
  "A lease with no pid ends without a heartbeat: call resources_renew before each ttlMs ends, or give a larger ttlMs.",
  "Call resources_release at the end of the job.",
  "In a shell, prefer `headroom run -- <command>`: it does all of these steps itself.",
].join(" ");
