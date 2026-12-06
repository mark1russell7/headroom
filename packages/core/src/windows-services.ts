/**
 * The read of the running services of Windows (H214), for the keep rule of `headroom reap`. `EnumServicesStatusExW` of
 * `advapi32.dll` gives each running service with its process ID. The parser of the entries is in `reap-class.ts`, so the
 * tests of the parser operate on each platform. Only Windows imports this file.
 */

import koffi from "koffi";
import { parseServiceProcesses } from "./reap-class.ts";

const advapi32 = koffi.load("advapi32.dll");
const openScManager = advapi32.func("intptr_t __stdcall OpenSCManagerW(const char16_t *machine, const char16_t *database, uint32_t access)");
const enumServices = advapi32.func(
  "int __stdcall EnumServicesStatusExW(intptr_t manager, int level, uint32_t type, uint32_t state, _Out_ uint8_t *services, uint32_t size, _Out_ uint32_t *needed, _Out_ uint32_t *returned, _Inout_ uint32_t *resume, const char16_t *group)",
);
const closeServiceHandle = advapi32.func("int __stdcall CloseServiceHandle(intptr_t handle)");

const SC_MANAGER_ENUMERATE_SERVICE = 0x4;
/** The level `SC_ENUM_PROCESS_INFO`: each entry is an `ENUM_SERVICE_STATUS_PROCESSW` with the process ID. */
const SC_ENUM_PROCESS_INFO = 0;
/** `SERVICE_WIN32`: the services in a process of their own and the services that share a process. */
const SERVICE_WIN32 = 0x30;
const SERVICE_ACTIVE = 0x1;
/** The largest buffer of the read of the services, in bytes. A computer with 500 services needs less than 100 KB. */
const SERVICES_MAX_BYTES = 1024 * 1024;
/** The most calls of one read of the services. Each call continues at the resume handle of the call before. */
const SERVICES_MAX_CALLS = 64;
let serviceBuffer = Buffer.alloc(64 * 1024);

/**
 * This function reads the running services of Windows (H214) with `EnumServicesStatusExW`, and gives the services of each
 * process of `pids`. A process of the service host has many services. The read needs only the right to list the services.
 * It gives `undefined` when Windows refuses the read, or when the read does not end, because a part of a list is no proof.
 */
export function readServices(pids: readonly number[]): ReadonlyMap<number, readonly string[]> | undefined {
  const manager = Number(openScManager(null, null, SC_MANAGER_ENUMERATE_SERVICE));
  if (manager === 0) return undefined;
  try {
    const all = new Map<number, string[]>();
    const needed = [0];
    const returned = [0];
    const resume = [0];
    for (let call = 0; call < SERVICES_MAX_CALLS; call++) {
      const done = enumServices(manager, SC_ENUM_PROCESS_INFO, SERVICE_WIN32, SERVICE_ACTIVE, serviceBuffer, serviceBuffer.length, needed, returned, resume, null) !== 0;
      const count = returned[0] ?? 0;
      // The names point into the buffer, so the parser subtracts the address of the buffer from each pointer.
      if (count > 0) parseServiceProcesses(serviceBuffer, count, BigInt(koffi.address(serviceBuffer)), all);
      if (done) {
        const wanted = new Set(pids);
        return new Map([...all].filter(([pid]) => wanted.has(pid)));
      }
      if (count === 0) {
        // The buffer is smaller than one entry with its names. The next call starts at the same resume handle.
        const size = needed[0] ?? 0;
        if (size <= serviceBuffer.length || size > SERVICES_MAX_BYTES) return undefined;
        serviceBuffer = Buffer.alloc(size);
      }
    }
    return undefined;
  } finally {
    closeServiceHandle(manager);
  }
}
