import { PeerResolver, type Peer, type PeerSources } from "@headroom/core";
import { describe, expect, it } from "vitest";
import { peerLines } from "./peer-lines.ts";

const NO_FILE = "Session: none (this Claude Code process has no session file)";
const ANONYMOUS = "Session: none (no Claude Code process above the peer: anonymous)";

/** This function resolves a peer that is one process with the name of a version, and no session file. */
function versioned(program: string): Peer {
  const sources: PeerSources = {
    tcpEndpoints: () => [{ pid: 15, state: "established", localAddress: "127.0.0.1", localPort: 51_000, remoteAddress: "127.0.0.1", remotePort: 4730 }],
    processes: () => [{ pid: 15, ppid: 1, name: "2.1.312", startedAt: 100 }],
    freshProcesses: () => [],
    processStart: () => 100,
    programPath: () => program,
    sessions: () => [],
    freshSessions: () => [],
    roles: () => [],
  };
  return new PeerResolver(sources).resolve({ localPort: 4730, remotePort: 51_000 });
}

describe("the lines of headroom peer", () => {
  it("says that a versioned Claude Code has no session file, by the check of the resolver", () => {
    expect(peerLines(versioned("/home/user/.local/share/claude/versions/2.1.312"))).toEqual(["Peer: 2.1.312 (process 15)", NO_FILE]);
    expect(peerLines(versioned("/usr/bin/python3.12"))).toEqual(["Peer: 2.1.312 (process 15)", ANONYMOUS]);
  });

  it("keeps the answer of a daemon of an older version, which does not tell of the session file", () => {
    expect(peerLines({ pid: 15, exe: "claude", via: [15] })).toContain(NO_FILE);
    expect(peerLines({ pid: 15, exe: "node", via: [15, 10] })).toEqual(["Peer: node (process 15)", "Via: 15 > 10 (the last is Claude Code)", NO_FILE]);
    expect(peerLines({ pid: 15, exe: "node", via: [15] })).toContain(ANONYMOUS);
  });

  it("names the session, and the role or why there is none", () => {
    const peer: Peer = { pid: 15, exe: "node", via: [15, 10], session: "shop", sessionId: "19f84d12" };
    expect(peerLines({ ...peer, role: "builder" }).slice(2)).toEqual(["Session: shop (19f84d12)", "Role: builder"]);
    expect(peerLines(peer).at(-1)).toBe("Role: none (no role of the registry matches the session)");
    expect(peerLines({ ...peer, rolesUnknown: true }).at(-1)).toMatch(/^Role: unknown/);
  });
});
