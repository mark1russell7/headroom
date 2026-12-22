/** The lines of `headroom peer` for a person. They are in this file because `cli.ts` starts its command at each import. */

import { programName, type Peer } from "@headroom/core";
import { SET_ROLES_FILE } from "./status-lines.ts";

/**
 * This function gives the lines of a peer: the process, the walk to Claude Code, the session and the role. The daemon tells
 * if a Claude Code process has no session file. A daemon of an older version does not tell it, so the walk and the name decide.
 */
export function peerLines(peer: Peer): string[] {
  const lines = [`Peer: ${peer.exe} (process ${peer.pid})`];
  if (peer.via.length > 1) lines.push(`Via: ${peer.via.join(" > ")} (the last is Claude Code)`);
  if (peer.session === undefined) {
    const claude = peer.noSessionFile === true || peer.via.length > 1 || programName(peer.exe) === "claude";
    lines.push(claude ? "Session: none (this Claude Code process has no session file)" : "Session: none (no Claude Code process above the peer: anonymous)");
    return lines;
  }
  lines.push(`Session: ${peer.session}${peer.sessionId === undefined ? "" : ` (${peer.sessionId})`}`);
  lines.push(`Role: ${peer.role ?? (peer.rolesUnknown === true ? `unknown (no roles file is set. ${SET_ROLES_FILE})` : "none (no role of the registry matches the session)")}`);
  return lines;
}
