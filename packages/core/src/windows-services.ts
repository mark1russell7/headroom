/**
 * The Windows services and their processes, from the Service Control Manager, through the FFI of koffi (H266).
 *
 * A user with no admin rights cannot open the process of a `LocalSystem` service. Thus the user cannot read the program
 * or the account of the service from its process. The Service Control Manager gives these facts to each user: the process
 * ID of each running service, and the program and the account of its configuration. Only an administrator can change them.
 *
 * Only `createSampler()` on Windows imports this file.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { SYSTEM_CALL } from "./error-kinds.ts";
import koffi from "koffi";
import { programOfCommand } from "./owners.ts";
import type { WindowsService } from "./types.ts";

const advapi32 = koffi.load("advapi32.dll");
const kernel32 = koffi.load("kernel32.dll");

const SERVICE_STATUS_PROCESS = koffi.struct("HEADROOM_SERVICE_STATUS_PROCESS", {
  dwServiceType: "uint32",
  dwCurrentState: "uint32",
  dwControlsAccepted: "uint32",
  dwWin32ExitCode: "uint32",
  dwServiceSpecificExitCode: "uint32",
  dwCheckPoint: "uint32",
  dwWaitHint: "uint32",
  dwProcessId: "uint32",
  dwServiceFlags: "uint32",
});
const ENUM_SERVICE_STATUS_PROCESSW = koffi.struct("HEADROOM_ENUM_SERVICE_STATUS_PROCESSW", {
  lpServiceName: "str16",
  lpDisplayName: "str16",
  ServiceStatusProcess: SERVICE_STATUS_PROCESS,
});
const QUERY_SERVICE_CONFIGW = koffi.struct("HEADROOM_QUERY_SERVICE_CONFIGW", {
  dwServiceType: "uint32",
  dwStartType: "uint32",
  dwErrorControl: "uint32",
  lpBinaryPathName: "str16",
  lpLoadOrderGroup: "str16",
  dwTagId: "uint32",
  lpDependencies: "str16",
  lpServiceStartName: "str16",
  lpDisplayName: "str16",
});

const openManager = advapi32.func("intptr_t __stdcall OpenSCManagerW(const char16_t *machine, const char16_t *database, uint32_t access)");
const openService = advapi32.func("intptr_t __stdcall OpenServiceW(intptr_t manager, const char16_t *name, uint32_t access)");
const closeService = advapi32.func("int __stdcall CloseServiceHandle(intptr_t handle)");
const enumServices = advapi32.func(
  "int __stdcall EnumServicesStatusExW(intptr_t manager, int level, uint32_t type, uint32_t state, void *services, uint32_t size, _Out_ uint32_t *needed, _Out_ uint32_t *returned, _Inout_ uint32_t *resume, const char16_t *group)",
);
const queryConfig = advapi32.func("int __stdcall QueryServiceConfigW(intptr_t service, void *config, uint32_t size, _Out_ uint32_t *needed)");
const getLastError = kernel32.func("uint32_t __stdcall GetLastError()");

const SC_MANAGER_ENUMERATE_SERVICE = 0x4;
const SC_ENUM_PROCESS_INFO = 0;
const SERVICE_WIN32 = 0x30;
const SERVICE_ACTIVE = 0x1;
/** The running services and the stopped services. */
const SERVICE_STATE_ALL = 0x3;
const SERVICE_QUERY_CONFIG = 0x1;
const ERROR_MORE_DATA = 234;
const ERROR_INSUFFICIENT_BUFFER = 122;
/** The size of the first buffer of the list of the services. A larger list gets a second call with the size that Windows needs. */
const LIST_BYTES = 128 * 1024;

/**
 * This function gives the name and the process ID of each service of its own process or of a shared process. `state`
 * selects the running services or all the services. A stopped service has the process ID 0.
 */
function listServices(manager: number, state: number): { readonly name: string; readonly pid: number }[] {
  let bytes = LIST_BYTES;
  for (let attempt = 0; attempt < 3; attempt++) {
    const buffer = koffi.alloc("uint8_t", bytes);
    try {
      const needed = [0];
      const returned = [0];
      const resume = [0];
      const ok = enumServices(manager, SC_ENUM_PROCESS_INFO, SERVICE_WIN32, state, buffer, bytes, needed, returned, resume, null);
      if (ok === 0) {
        const error = getLastError();
        if (error !== ERROR_MORE_DATA) throw withErrorKind(new Error(`EnumServicesStatusExW failed with the error ${error}`), SYSTEM_CALL);
        // The list did not fit. The next call reads the whole list again, into a buffer of the size that Windows needs.
        bytes = (needed[0] ?? 0) + bytes;
        continue;
      }
      const count = returned[0] ?? 0;
      if (count === 0) return [];
      const entries = koffi.decode(buffer, koffi.array(ENUM_SERVICE_STATUS_PROCESSW, count)) as {
        lpServiceName: string;
        ServiceStatusProcess: { dwProcessId: number };
      }[];
      return entries.map((entry) => ({ name: entry.lpServiceName, pid: entry.ServiceStatusProcess.dwProcessId }));
    } finally {
      koffi.free(buffer);
    }
  }
  throw withErrorKind(new Error("EnumServicesStatusExW gave a longer list at each call"), SYSTEM_CALL);
}

/** This function gives the program and the account of the configuration of one service, or `null` when Windows refuses. */
function configOf(manager: number, name: string): { readonly program: string | null; readonly account: string | null } | null {
  const service = Number(openService(manager, name, SERVICE_QUERY_CONFIG));
  if (service === 0) return null;
  try {
    const needed = [0];
    queryConfig(service, null, 0, needed);
    if (getLastError() !== ERROR_INSUFFICIENT_BUFFER || (needed[0] ?? 0) === 0) return null;
    const size = needed[0] ?? 0;
    const buffer = koffi.alloc("uint8_t", size);
    try {
      if (queryConfig(service, buffer, size, needed) === 0) return null;
      const config = koffi.decode(buffer, QUERY_SERVICE_CONFIGW) as { lpBinaryPathName: string | null; lpServiceStartName: string | null };
      return { program: config.lpBinaryPathName === null ? null : programOfCommand(config.lpBinaryPathName), account: config.lpServiceStartName };
    } finally {
      koffi.free(buffer);
    }
  } finally {
    closeService(service);
  }
}

/**
 * This function gives the services that run in the process `pid`, with the program and the account of each, from the
 * Service Control Manager. A process of no service gives an empty list. A failure of the Service Control Manager throws.
 */
export function servicesOfProcess(pid: number): WindowsService[] {
  if (pid === 0) return [];
  const manager = Number(openManager(null, null, SC_MANAGER_ENUMERATE_SERVICE));
  if (manager === 0) throw withErrorKind(new Error(`OpenSCManagerW failed with the error ${getLastError()}`), SYSTEM_CALL);
  try {
    const services: WindowsService[] = [];
    for (const entry of listServices(manager, SERVICE_ACTIVE)) {
      if (entry.pid !== pid) continue;
      const config = configOf(manager, entry.name);
      services.push({ name: entry.name, pid, program: config?.program ?? null, account: config?.account ?? null });
    }
    return services;
  } finally {
    closeService(manager);
  }
}

/**
 * This function gives the images of all the registered services, running or not, each one time. A service that Windows does
 * not show has no image here. A failure of the Service Control Manager throws.
 */
export function servicePrograms(): string[] {
  const manager = Number(openManager(null, null, SC_MANAGER_ENUMERATE_SERVICE));
  if (manager === 0) throw withErrorKind(new Error(`OpenSCManagerW failed with the error ${getLastError()}`), SYSTEM_CALL);
  try {
    const programs = new Set<string>();
    for (const { name } of listServices(manager, SERVICE_STATE_ALL)) {
      const program = configOf(manager, name)?.program;
      if (program) programs.add(program);
    }
    return [...programs];
  } finally {
    closeService(manager);
  }
}
