/**
 * The connection of the caller of a procedure. The request hook of the daemon copies the ports of the TCP connection into
 * the principal of the call. A handler gives them to the peer resolver, which finds the process and the session of the caller.
 *
 * The ports come from the socket only. No header, input or metadata of a request can change them.
 *
 * A call of a box over the tailnet also has the name of the box. The face of the tailnet proves it with the token of the
 * box, and it writes the name in a header of the request. It takes the same header away from each request of a caller.
 */
import type { PeerInput } from "@headroom/core";
import type { Principal, PrincipalOf } from "@procedures/client";

/** The claim of the principal that holds the ports of the connection. */
const CONNECTION_CLAIM = "connection";
/** The claim of the principal that holds the name of the box. */
const BOX_CLAIM = "box";

/** The header with the name of the box, as URI text. Only the face of the tailnet writes it. */
export const BOX_HEADER = "x-headroom-box";

/**
 * The request hook of the daemon. It adds the ports of the connection to the principal of the token. The token check of
 * the host runs after the hook, so a request without the token stays refused. The ID of the principal stays `token`.
 */
export const withConnection: PrincipalOf = ({ connection, headers }) => {
  const localPort = connection?.localPort;
  const remotePort = connection?.remotePort;
  const box = boxName(headers?.[BOX_HEADER]);
  if (box === undefined && (localPort === undefined || remotePort === undefined)) return {};
  const ports: PeerInput | undefined = localPort === undefined || remotePort === undefined ? undefined : { localPort, remotePort };
  // A box is a principal of its own, so the cache of the idempotency keys keeps the calls of two boxes apart.
  return { principal: { id: box === undefined ? "token" : `box:${box}`, via: "token", claims: { ...(ports === undefined ? {} : { [CONNECTION_CLAIM]: ports }), ...(box === undefined ? {} : { [BOX_CLAIM]: box }) } } };
};

/** This function reads the name of the box from its header. A header with bad URI text gives the text itself, which is the name of no box. */
function boxName(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  try {
    return decodeURIComponent(header);
  } catch {
    return header;
  }
}

/** This function gives the name of the box that made a call, or `undefined` for a call that no box made. */
export function boxOf(principal: Principal | undefined): string | undefined {
  return principal?.claims?.[BOX_CLAIM] as string | undefined;
}

/** This function gives the ports of the connection of a call, or `undefined` for a call of this process. */
export function connectionOf(principal: Principal | undefined): PeerInput | undefined {
  return principal?.claims?.[CONNECTION_CLAIM] as PeerInput | undefined;
}
