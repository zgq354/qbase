import { randomUUID } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { InstallIdentity } from "../distribution/install-identity.js";
import { guard, present } from "../distribution/gui-native.js";
import { gui as manageGui, runSelfUpdate as update, type SelfUpdateOptions } from "../distribution/distribution.js";
import type { UpdateHost } from "../distribution/update-host.js";
import {
  acquireStartupGate, getDaemonStatus, isProcessAlive, sendIpcRequest, startDaemonBackground, stopDaemon,
} from "./daemon.js";
import { checkSocketDirectory, windowsAcl } from "./ipc-security.js";
import { resolveRuntimePaths } from "./runtime-registry.js";

async function shell(id: InstallIdentity) {
  const paths = await resolveRuntimePaths();
  const file = join(paths.runtimeDir, "shell.json");
  if (!(await present(file))) return null;
  await windowsAcl("file", file);
  const meta = await lstat(file);
  guard(
    meta.isFile() &&
      meta.size <= 16384 &&
      (!process.getuid || (meta.uid === process.getuid() && (meta.mode & 0o777) === 0o600)),
    "Unsafe shell metadata",
  );
  const r = JSON.parse(await readFile(file, "utf8"));
  const endpoint = paths.ipcPath.endsWith("/daemon.sock")
    ? join(paths.runtimeDir, "shell.sock")
    : paths.ipcPath.replace("qbase-daemon-", "qbase-shell-");
  guard(
    r.ipc_protocol_version === 1 &&
      Number.isSafeInteger(r.pid) &&
      r.pid > 0 &&
      r.ipc_path === endpoint &&
      /^[a-f0-9]{64}$/.test(r.token) &&
      /^[a-f0-9]{64}$/.test(r.shell_instance_id),
    "Invalid shell metadata",
  );
  if (isProcessAlive(r.pid) === "dead") return null;
  guard(r.install_id === id.installId, "Foreign shell");
  await checkSocketDirectory({ ...paths, ipcPath: endpoint });
  async function call(op: "status" | "quit_for_update", payload: unknown = {}) {
    const { response } = await sendIpcRequest(endpoint, { op, payload, id: randomUUID(), token: r.token }, 25000);
    guard(response.ok, "Shell declined request");
    return response.data as Record<string, unknown>;
  }
  const status = await call("status");
  for (const field of ["install_id", "shell_instance_id", "pid", "canonical_path", "gui_version"])
    guard(status[field] === r[field], "Conflicting shell identity");
  guard(typeof status.has_window === "boolean", "Missing window state");
  return {
    status,
    quit: (transaction_id: string) =>
      call("quit_for_update", {
        transaction_id,
        expected_shell_instance_id: r.shell_instance_id,
        expected_install_id: id.installId,
      }),
  };
}

const host: UpdateHost = {
  acquireStartupGate, getDaemonStatus, isProcessAlive, shell, startDaemonBackground, stopDaemon,
};

export function runSelfUpdate(options?: SelfUpdateOptions) {
  return update(host, options);
}

export function gui(action: "install" | "update" | "status") {
  return manageGui(host, action);
}
