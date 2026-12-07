/**
 * Typed client for the Firecracker API (v1.18 swagger) over its Unix
 * socket. Only the calls this provider makes are modelled.
 *
 * Errors are structured: an error status becomes `FirecrackerApiError`
 * carrying the HTTP status and Firecracker's `fault_message`; transport
 * failures become `FirecrackerError` with a code. Nothing parses free text.
 *
 * Trust: the API socket lives inside the jail, which only the host
 * operator (root) and the jailed uid can reach. The guest cannot reach it.
 * Responses are still treated as untyped JSON and checked before use.
 */
import { request } from "node:http";
import { FirecrackerApiError, FirecrackerError, isUnreachable } from "./errors.js";

export interface BootSource {
  kernel_image_path: string;
  boot_args?: string;
}

export interface Drive {
  drive_id: string;
  path_on_host: string;
  is_root_device: boolean;
  is_read_only: boolean;
}

export interface MachineConfiguration {
  vcpu_count: number;
  mem_size_mib: number;
  smt?: boolean;
}

export interface NetworkInterface {
  iface_id: string;
  host_dev_name: string;
  guest_mac?: string;
}

export interface Vsock {
  guest_cid: number;
  uds_path: string;
}

export interface SnapshotCreateParams {
  snapshot_type: "Full";
  snapshot_path: string;
  mem_file_path: string;
}

export interface SnapshotLoadParams {
  snapshot_path: string;
  mem_backend: { backend_type: "File"; backend_path: string };
  resume_vm: boolean;
  network_overrides?: Array<{ iface_id: string; host_dev_name: string }>;
  vsock_override?: { uds_path: string };
  /** x86_64, host kernel >= 5.16: advance kvmclock by the time spent paused. */
  clock_realtime?: boolean;
}

export type InstanceState = "Not started" | "Running" | "Paused";

export interface InstanceInfo {
  id: string;
  state: InstanceState;
  vmm_version: string;
}

/** The subset of the Firecracker API the provider uses. */
export interface FirecrackerApi {
  putBootSource(body: BootSource): Promise<void>;
  putDrive(body: Drive): Promise<void>;
  putMachineConfig(body: MachineConfiguration): Promise<void>;
  putNetworkInterface(body: NetworkInterface): Promise<void>;
  putVsock(body: Vsock): Promise<void>;
  startInstance(): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  createSnapshot(body: SnapshotCreateParams): Promise<void>;
  loadSnapshot(body: SnapshotLoadParams): Promise<void>;
  describe(): Promise<InstanceInfo>;
}

export interface ApiClientOptions {
  /** Default 10s. Snapshot calls get `snapshotTimeoutMs`. */
  timeoutMs?: number;
  /** Creating or loading a snapshot writes/maps all guest memory. Default 120s. */
  snapshotTimeoutMs?: number;
}

const MAX_RESPONSE_BYTES = 64 * 1024;

export function firecrackerApi(socketPath: string, options: ApiClientOptions = {}): FirecrackerApi {
  const timeout = options.timeoutMs ?? 10_000;
  const snapshotTimeout = options.snapshotTimeoutMs ?? 120_000;
  const put = (path: string, body: unknown, ms = timeout) =>
    call(socketPath, "PUT", path, body, ms).then(() => undefined);
  const patch = (path: string, body: unknown) =>
    call(socketPath, "PATCH", path, body, timeout).then(() => undefined);
  return {
    putBootSource: (body) => put("/boot-source", body),
    putDrive: (body) => put(`/drives/${encodeURIComponent(body.drive_id)}`, body),
    putMachineConfig: (body) => put("/machine-config", body),
    putNetworkInterface: (body) =>
      put(`/network-interfaces/${encodeURIComponent(body.iface_id)}`, body),
    putVsock: (body) => put("/vsock", body),
    startInstance: () => put("/actions", { action_type: "InstanceStart" }),
    pause: () => patch("/vm", { state: "Paused" }),
    resume: () => patch("/vm", { state: "Resumed" }),
    createSnapshot: (body) => put("/snapshot/create", body, snapshotTimeout),
    loadSnapshot: (body) => put("/snapshot/load", body, snapshotTimeout),
    describe: async () => parseInstanceInfo(await call(socketPath, "GET", "/", undefined, timeout)),
  };
}

function parseInstanceInfo(body: unknown): InstanceInfo {
  const info = body as Partial<InstanceInfo> | null;
  const states: InstanceState[] = ["Not started", "Running", "Paused"];
  if (
    typeof info?.id !== "string" ||
    typeof info.vmm_version !== "string" ||
    !states.includes(info.state as InstanceState)
  ) {
    throw new FirecrackerError("api_protocol", "firecracker GET / returned an unexpected body");
  }
  return { id: info.id, state: info.state as InstanceState, vmm_version: info.vmm_version };
}

/** One request; resolves the parsed JSON body (or `undefined` for 204). */
function call(
  socketPath: string,
  method: string,
  path: string,
  body: unknown,
  timeoutMs: number,
): Promise<unknown> {
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        method,
        path,
        // Firecracker ignores Host, but HTTP/1.1 requires one.
        headers: {
          host: "localhost",
          accept: "application/json",
          ...(payload
            ? { "content-type": "application/json", "content-length": payload.length }
            : {}),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            req.destroy(
              new FirecrackerError(
                "api_protocol",
                `firecracker ${method} ${path}: response too large`,
              ),
            );
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          const text = Buffer.concat(chunks).toString("utf8");
          let json: unknown;
          if (text.length > 0) {
            try {
              json = JSON.parse(text);
            } catch {
              return reject(
                new FirecrackerError(
                  "api_protocol",
                  `firecracker ${method} ${path} returned non-JSON (status ${status})`,
                ),
              );
            }
          }
          if (status >= 200 && status < 300) return resolve(json);
          const fault = (json as { fault_message?: unknown } | undefined)?.fault_message;
          reject(
            new FirecrackerApiError(
              method,
              path,
              status,
              typeof fault === "string" ? fault : undefined,
            ),
          );
        });
        res.on("error", reject);
      },
    );
    req.on("timeout", () =>
      req.destroy(
        new FirecrackerError(
          "api_timeout",
          `firecracker ${method} ${path} timed out after ${timeoutMs}ms`,
        ),
      ),
    );
    req.on("error", (error) => {
      if (error instanceof FirecrackerError) return reject(error);
      if (isUnreachable(error)) {
        return reject(
          new FirecrackerError(
            "api_unreachable",
            `firecracker API at ${socketPath} is not running`,
            {
              cause: error,
            },
          ),
        );
      }
      reject(
        new FirecrackerError("api_protocol", `firecracker ${method} ${path}: ${error.message}`, {
          cause: error,
        }),
      );
    });
    req.end(payload);
  });
}
