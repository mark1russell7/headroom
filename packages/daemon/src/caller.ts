/**
 * The connection of the caller of a procedure. The request hook of the daemon copies the ports of the TCP connection into
 * the principal of the call. A handler gives them to the peer resolver, which finds the process and the session of the caller.
 *
 * The ports come from the socket only. No header, input or metadata of a request can change them.
 */
import type { PeerInput } from "@headroom/core";
import type { Principal, PrincipalOf } from "@procedures/client";

/** The claim of the principal that holds the ports of the connection. */
const CONNECTION_CLAIM = "connection";

/**
 * The request hook of the daemon. It adds the ports of the connection to the principal of the token. The token check of
 * the host runs after the hook, so a request without the token stays refused. The ID of the principal stays `token`.
 */
export const withConnection: PrincipalOf = ({ connection }) => {
  const localPort = connection?.localPort;
  const remotePort = connection?.remotePort;
  if (localPort === undefined || remotePort === undefined) return {};
  const ports: PeerInput = { localPort, remotePort };
  return { principal: { id: "token", via: "token", claims: { [CONNECTION_CLAIM]: ports } } };
};

/** This function gives the ports of the connection of a call, or `undefined` for a call of this process. */
export function connectionOf(principal: Principal | undefined): PeerInput | undefined {
  return principal?.claims?.[CONNECTION_CLAIM] as PeerInput | undefined;
}
