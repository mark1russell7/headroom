/**
 * The module of headroom for the one procedures server (`@procedures/mcp-dev-tools`). Name this file in `MCP_BUNDLES`,
 * and name the daemon and its tools in `MCP_PEERS`. Then a session gets the tools and the instructions of headroom there.
 *
 * - The module has no procedure: each tool comes from the running daemon.
 * - This file imports only a type of `@procedures/client`. Thus the server loads no second copy of the package.
 */

import type { ProcedureModule } from "@procedures/client";
import { TOOLS_INSTRUCTIONS } from "./tools-text.ts";

/** The instructions that the server gives to the model of the session. */
export const mcpInstructions: string = TOOLS_INSTRUCTIONS;

const oneServerModule: ProcedureModule = { name: "@headroom/one-server-module", procedures: [] };

export default oneServerModule;
