/**
 * The rooms that a hypervisor node grants to its boxes (H334). The file `rooms.json` in the folder of the settings turns
 * this on. With no file, the read-only daemon grants nothing.
 *
 * - A box is a virtual machine or a container with a daemon of its own. Its room is the most memory that its leases hold.
 * - A box with no token is a guest with no daemon. It counts at its full size at all times.
 * - The node still starts, stops and changes no guest. A grant is only an answer to the report of a box.
 * - Before a program starts a guest that it stopped, it calls `resources.boxSet` with `started`. The daemon does not free
 *   the memory of a guest that it only sees stopped. The node can start that guest again with no question.
 */
import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { BAD_SETTINGS, settingsFault } from "@headroom/core";
import { errorMessage } from "@mark1russell7/text";
import type { Engine } from "@headroom/core";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { z } from "zod";
import { changeShares } from "./rooms.ts";
import { TAILNET_TOKEN_MIN, type BoxToken } from "./tailnet.ts";

/** The value of `format` in a rooms file. A change that an old daemon cannot read gets a new number. */
export const ROOMS_FORMAT = "headroom-rooms/1";

/** One box of the node. */
export interface NodeBox {
  readonly box: string;
  /** The full size of the box, in MB. */
  readonly memoryMb: number;
  /** The token that the box sends with each report, or `null` for a guest with no daemon. */
  readonly token: string | null;
}

/** The rooms of a node. */
export interface NodeRooms {
  /** The memory that the node keeps for itself, in MB: the hypervisor and its disk cache. No box gets it. */
  readonly reserveMb: number;
  readonly boxes: readonly NodeBox[];
}

const size = z.number().int().positive().max(1e9);
const roomsSchema = z
  .object({
    format: z.literal(ROOMS_FORMAT),
    reserveMb: size,
    boxes: z.array(z.object({ box: z.string().trim().min(1).max(200), memoryMb: size, tokenFile: z.string().min(1).optional() }).strict()).min(1),
  })
  .strict()
  .refine((rooms) => new Set(rooms.boxes.map((each) => each.box)).size === rooms.boxes.length, "two boxes have the same name");

/** The readers of `loadRooms`. The tests give their own. */
export interface RoomsReaders {
  readonly readText?: ((path: string) => string) | undefined;
  /** The tokens that no box can have: the token of the tailnet. */
  readonly otherTokens?: readonly string[] | undefined;
}

/** This function reads the text of a rooms file and the tokens of its boxes. It throws with the cause when they are bad. */
export function parseRooms(text: string, readers: RoomsReaders = {}): NodeRooms {
  const readText = readers.readText ?? ((path: string) => readFileSync(path, "utf8"));
  const { reserveMb, boxes } = roomsSchema.parse(JSON.parse(text));
  const taken = new Set(readers.otherTokens ?? []);
  const read = boxes.map(({ box, memoryMb, tokenFile }): NodeBox => {
    if (tokenFile === undefined) return { box, memoryMb, token: null };
    let token: string;
    try {
      token = readText(tokenFile).trim();
    } catch (error) {
      throw withErrorKind(new Error(`the token file of ${box} cannot be read: ${errorMessage(error)}`, { cause: error }), settingsFault(error));
    }
    if (token.length < TAILNET_TOKEN_MIN) throw withErrorKind(new Error(`the token of ${box} has fewer than ${TAILNET_TOKEN_MIN} characters`), BAD_SETTINGS);
    // Two boxes with one token are one caller, so one of them could give away the room of the other one.
    if (taken.has(token)) throw withErrorKind(new Error(`the token of ${box} is also the token of another box or of the tailnet`), BAD_SETTINGS);
    taken.add(token);
    return { box, memoryMb, token };
  });
  return { reserveMb, boxes: read };
}

/** This function reads the rooms file `path`. It gives `null` when the file does not exist, and an error for a bad file. It does not throw. */
export function loadRooms(path: string, readers: RoomsReaders = {}): NodeRooms | Error | null {
  try {
    return parseRooms((readers.readText ?? ((file: string) => readFileSync(file, "utf8")))(path), readers);
  } catch (error) {
    if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT") return null;
    return withErrorKind(new Error(`${basename(path)} is not usable: ${errorMessage(error)}`, { cause: error }), settingsFault(error));
  }
}

/** This function gives the tokens of the boxes that report over the tailnet. */
export function boxTokens(rooms: NodeRooms): BoxToken[] {
  return rooms.boxes.flatMap(({ box, token }) => (token === null ? [] : [{ box, token }]));
}

/**
 * This function tells the engine the boxes of the node. A box that does not fit gets no share, so its reports get the
 * verdict `unknown`, and its room does not grow. A box in the store that the file does not have keeps its count.
 */
export function expectBoxes(engine: Pick<Engine, "setBox" | "rooms">, rooms: NodeRooms, log: (line: string) => void): void {
  for (const { box, memoryMb } of rooms.boxes) {
    const answer = changeShares("expect", box, () => engine.setBox({ do: "expect", box, mb: memoryMb }));
    if (!answer.ok) log(`headroom gives no new size to the box ${box}: ${answer.reason}.`);
  }
  const named = new Set(rooms.boxes.map((each) => each.box));
  for (const { box, countedMb } of engine.rooms().boxes) {
    if (!named.has(box) && countedMb > 0) log(`The box ${box} is not in the rooms file, and it still counts ${Math.round(countedMb)} MB. When it does not run any more, call resources.boxSet with stopped.`);
  }
}
