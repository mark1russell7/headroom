/**
 * The seal of Windows: the Data Protection API, through the FFI of koffi. It starts no process and shows no window.
 *
 * - `CryptProtectData` of `crypt32.dll` encrypts bytes with a key of the user. It also adds a check of the bytes.
 * - `CryptUnprotectData` gives the bytes back, only to the same user on the same computer.
 * - `LocalFree` of `kernel32.dll` frees the bytes that both calls allocate.
 *
 * Only `userSeal()` of `seal.ts` imports this file.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { SYSTEM_CALL } from "./error-kinds.ts";
import koffi from "koffi";
import type { Seal } from "./seal.ts";

const crypt32 = koffi.load("crypt32.dll");
const kernel32 = koffi.load("kernel32.dll");

koffi.struct("HEADROOM_DATA_BLOB", { cbData: "uint32_t", pbData: "void *" });
/** `CRYPTPROTECT_UI_FORBIDDEN`: a call that needs a window fails, because the daemon has no user at its screen. */
const UI_FORBIDDEN = 0x1;
const PARAMETERS = "void *entropy, void *reserved, void *prompt, uint32_t flags, _Out_ HEADROOM_DATA_BLOB *output";
const protectData = crypt32.func(`int __stdcall CryptProtectData(const HEADROOM_DATA_BLOB *input, const char16_t *description, ${PARAMETERS})`);
const unprotectData = crypt32.func(`int __stdcall CryptUnprotectData(const HEADROOM_DATA_BLOB *input, void *description, ${PARAMETERS})`);
const localFree = kernel32.func("void * __stdcall LocalFree(void *memory)");
const getLastError = kernel32.func("uint32_t __stdcall GetLastError()");

interface Blob {
  cbData: number;
  pbData: unknown;
}

function run(name: string, call: (input: Blob, output: Blob) => number, bytes: Uint8Array): Uint8Array {
  const output: Blob = { cbData: 0, pbData: null };
  if (call({ cbData: bytes.byteLength, pbData: bytes }, output) === 0) throw withErrorKind(new Error(`${name} failed with the error ${String(getLastError())}`), SYSTEM_CALL);
  try {
    // The copy leaves the memory of the system before `LocalFree`.
    return Uint8Array.from(koffi.decode(output.pbData, koffi.array("uint8_t", output.cbData)) as ArrayLike<number>);
  } finally {
    localFree(output.pbData);
  }
}

/** This function gives the seal of the Data Protection API for the user of this process. */
export function dpapiSeal(): Seal {
  return {
    name: "dpapi",
    seal: (plain) => run("CryptProtectData", (input, output) => protectData(input, null, null, null, null, UI_FORBIDDEN, output) as number, plain),
    open: (sealed) => run("CryptUnprotectData", (input, output) => unprotectData(input, null, null, null, null, UI_FORBIDDEN, output) as number, sealed),
  };
}
