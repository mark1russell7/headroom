/**
 * The discovery file of the daemon: the daemon writes it at its start and removes it at its stop, through the shared service
 * host. The write replaces the file in one step, so a client reads the old record or the new one, not a part of one.
 *
 * The clients read the file with `readDiscovery` of `paths.ts`, which imports no package. A hook and a header helper start
 * often, and the import of the shared host adds approximately 35 ms to each start.
 */

import { rmSync } from "node:fs";
import { nodeHostPorts, removeDiscovery as removeRecord, writeDiscovery as writeRecord, type Discovery as DiscoveryRecord } from "@mark1russell7/service/host";
import { discoveryPath, plannedStopPath, readPlannedStop, type Discovery } from "./paths.ts";

/** This function gives the port of an endpoint, or `null` when the endpoint names none. */
function portOf(endpoint: string): number | null {
  const port = Number(new URL(endpoint).port);
  return port > 0 ? port : null;
}

/** This function writes the discovery file. Only this user can read it, because it holds the token. */
export async function writeDiscovery(discovery: Discovery): Promise<void> {
  // The fields `endpoint` and `token` stay at the top, because the clients of headroom and the one procedures server read them there.
  const record: DiscoveryRecord & Discovery = { ...discovery, port: portOf(discovery.endpoint), url: discovery.endpoint };
  await writeRecord(discoveryPath(), record, nodeHostPorts(), { private: true });
}

/** This function removes the discovery file when the process `pid` wrote it, by default this process. */
export async function removeDiscovery(pid: number = process.pid): Promise<void> {
  await removeRecord(discoveryPath(), nodeHostPorts(), pid);
}

/**
 * This function writes the discovery file of a new daemon. Then it removes the mark of the planned stop of the old daemon `planned`.
 * Until the new daemon answers, `headroom run` thus finds the mark and waits. A mark of a later stop stays.
 */
export async function announceDaemon(discovery: Discovery, planned: number | null): Promise<void> {
  await writeDiscovery(discovery);
  if (planned !== null && readPlannedStop()?.pid === planned) rmSync(plannedStopPath(), { force: true });
}
