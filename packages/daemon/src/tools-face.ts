/**
 * The tools of headroom for a Claude Code session (H4): the MCP server `headroom` at `/mcp/headroom`, on the listener of
 * the daemon. A session asks for a slot itself, waits for it, keeps it and gives it back, with no command line.
 *
 * - The face is `mcpFace()` of `@procedures/mcp-server`. Each tool is a procedure of the daemon, so a tool call gets the
 *   same checks and the same span as a call over HTTP. The token of the daemon applies (`headroom mcp config headroom`).
 * - `resources_wait` can run as an MCP task: the client gets the task at once, and polls it. The open wait is the heartbeat
 *   of the lease, so a long wait does not lose its place.
 * - The tools do not include a procedure that stops the work of others, for example `resources.cancel` or `config.set`.
 * - The module of the face loads at the first request. Thus a daemon with no such session does not pay its memory.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { HostFace, HostFaceFactory } from "@procedures/peer";
import { errorMessage } from "@mark1russell7/text";
import { GATEWAY_PATH } from "./gateway.ts";
import { TOOL_KEYS, TOOLS_INSTRUCTIONS } from "./tools-text.ts";

/** The name of the server. The gateway refuses another server with this name. */
export const TOOLS_NAME = "headroom";

/** The path of the server on the listener of the daemon. */
export const TOOLS_PATH: string = `${GATEWAY_PATH}${TOOLS_NAME}`;

/** The waits that run at one time as a task. A wait uses a timer and a listener, and no process. */
const MAX_WAITS = 32;

/** The options of the face. */
export interface ToolsFaceOptions {
  /** The version of the daemon, for the MCP handshake. */
  readonly version: string;
}

/** This function writes an error of the face itself, when the response is still open. */
function failed(res: ServerResponse, error: unknown): void {
  if (res.headersSent) return void res.end();
  res.writeHead(502, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { code: "BAD_GATEWAY", message: errorMessage(error) } }));
}

/** This function gives the face of the tools. Mount it before the gateway, because its path is below the path of the gateway. */
export function toolsFace(options: ToolsFaceOptions): HostFaceFactory {
  return (context) => {
    let open = true;
    let loaded: Promise<HostFace> | undefined;
    const load = async (): Promise<HostFace> => {
      const { mcpFace } = await import("@procedures/mcp-server");
      const face = mcpFace({
        path: TOOLS_PATH,
        serverInfo: { name: TOOLS_NAME, version: options.version },
        instructions: TOOLS_INSTRUCTIONS,
        toolName: (path) => path.join("_"),
        toolFilter: { include: (path: readonly string[]) => TOOL_KEYS.includes(path.join(".")) },
        tasks: { maxRunning: MAX_WAITS },
      })(context);
      await face.parts?.start();
      if (!open) face.parts?.stopIntake();
      return face;
    };
    const handler = (req: IncomingMessage, res: ServerResponse): boolean => {
      const path = new URL(req.url ?? "/", "http://localhost").pathname.replace(/\/+$/, "");
      if (path !== TOOLS_PATH) return false;
      loaded ??= load();
      loaded.then(
        (face) => {
          if (face.handler?.(req, res) !== true) failed(res, withErrorKind(new Error("The MCP face did not take the request."), "bug"));
        },
        (error: unknown) => {
          // The next request loads the module again.
          loaded = undefined;
          failed(res, error);
        },
      );
      return true;
    };
    return {
      // The face stays on the listener through the drain, as `mcpFace()` does, so a call in progress gets its answer.
      handler: Object.assign(handler, { until: "close transports" as const }),
      endpoint: { type: "mcp", scheme: "http", path: TOOLS_PATH },
      parts: {
        start: async () => undefined,
        stopIntake: () => {
          open = false;
          void loaded?.then((face) => face.parts?.stopIntake()).catch(() => undefined);
        },
        drain: async () => undefined,
        inFlight: () => 0,
        close: async () => {
          const face = await loaded?.catch(() => undefined);
          await face?.parts?.close();
        },
      },
    };
  };
}
