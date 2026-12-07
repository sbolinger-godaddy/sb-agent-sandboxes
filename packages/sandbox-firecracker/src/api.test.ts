import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { firecrackerApi } from "./api.js";
import { FirecrackerApiError, FirecrackerError } from "./errors.js";
import { type FakeResponder, fakeFirecrackerApi } from "./testing.js";

describe("firecrackerApi", () => {
  let dir: string;
  let socket: string;
  const closers: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sb-fc-api-"));
    socket = join(dir, "api.sock");
  });
  afterEach(async () => {
    await Promise.all(closers.splice(0).map((c) => c()));
    await rm(dir, { recursive: true, force: true });
  });

  async function serve(respond?: FakeResponder) {
    const fake = await fakeFirecrackerApi(socket, respond);
    closers.push(fake.close);
    return fake;
  }

  it("sends each call to the documented path and method with a JSON body", async () => {
    const fake = await serve();
    const api = firecrackerApi(socket);
    await api.putMachineConfig({ vcpu_count: 2, mem_size_mib: 1024, smt: false });
    await api.putBootSource({ kernel_image_path: "/vmlinux", boot_args: "quiet" });
    await api.putDrive({
      drive_id: "rootfs",
      path_on_host: "/rootfs.ext4",
      is_root_device: true,
      is_read_only: false,
    });
    await api.putNetworkInterface({ iface_id: "eth0", host_dev_name: "sbt0" });
    await api.putVsock({ guest_cid: 3, uds_path: "/v.sock" });
    await api.startInstance();
    await api.pause();
    await api.createSnapshot({
      snapshot_type: "Full",
      snapshot_path: "/snapshot/vm.snap",
      mem_file_path: "/snapshot/vm.mem",
    });
    await api.resume();
    await api.loadSnapshot({
      snapshot_path: "/snapshot/vm.snap",
      mem_backend: { backend_type: "File", backend_path: "/snapshot/vm.mem" },
      resume_vm: false,
    });
    expect(fake.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "PUT /machine-config",
      "PUT /boot-source",
      "PUT /drives/rootfs",
      "PUT /network-interfaces/eth0",
      "PUT /vsock",
      "PUT /actions",
      "PATCH /vm",
      "PUT /snapshot/create",
      "PATCH /vm",
      "PUT /snapshot/load",
    ]);
    expect(fake.calls[5]?.body).toEqual({ action_type: "InstanceStart" });
    expect(fake.calls[6]?.body).toEqual({ state: "Paused" });
    expect(fake.calls[8]?.body).toEqual({ state: "Resumed" });
  });

  it("parses the instance description", async () => {
    await serve(() => ({
      status: 200,
      body: { id: "fc-1", state: "Running", vmm_version: "1.18.0", app_name: "Firecracker" },
    }));
    expect(await firecrackerApi(socket).describe()).toEqual({
      id: "fc-1",
      state: "Running",
      vmm_version: "1.18.0",
    });
  });

  it("maps an error status to FirecrackerApiError with the fault message", async () => {
    await serve(() => ({
      status: 400,
      body: { fault_message: "The requested operation is not supported" },
    }));
    const error = await firecrackerApi(socket)
      .startInstance()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FirecrackerApiError);
    expect(error).toMatchObject({
      method: "PUT",
      path: "/actions",
      status: 400,
      faultMessage: "The requested operation is not supported",
      isBadRequest: true,
    });
  });

  it("keeps an error status without a fault message structured", async () => {
    await serve(() => ({ status: 500 }));
    await expect(firecrackerApi(socket).pause()).rejects.toMatchObject({
      status: 500,
      faultMessage: undefined,
    });
  });

  it("reports a missing socket as api_unreachable", async () => {
    await expect(firecrackerApi(join(dir, "nope.sock")).describe()).rejects.toMatchObject({
      name: "FirecrackerError",
      code: "api_unreachable",
    });
  });

  it("reports a non-JSON body and an unexpected description as api_protocol", async () => {
    await serve((call) =>
      call.path === "/"
        ? { status: 200, body: { id: "x", state: "Exploded" } }
        : { status: 200, raw: "<html>" },
    );
    const api = firecrackerApi(socket);
    await expect(api.describe()).rejects.toMatchObject({ code: "api_protocol" });
    await expect(api.pause()).rejects.toMatchObject({ code: "api_protocol" });
  });

  it("refuses an oversized response", async () => {
    await serve(() => ({ status: 200, raw: JSON.stringify({ x: "a".repeat(100_000) }) }));
    const error = await firecrackerApi(socket)
      .pause()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FirecrackerError);
    expect(error).toMatchObject({ code: "api_protocol" });
  });

  it("times out a request that is never answered", async () => {
    const fake = await serve();
    fake.server.removeAllListeners("request");
    await expect(firecrackerApi(socket, { timeoutMs: 100 }).describe()).rejects.toMatchObject({
      code: "api_timeout",
    });
  });
});
