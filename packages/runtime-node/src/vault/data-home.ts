import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function resolveLocalDataHome(): string {
  const override = process.env.QBASE_DATA_HOME?.trim();
  if (override) return resolve(override);

  const home = homedir();
  if (process.platform === "darwin") {
    return join(home, "Library", "Application Support", "qbase");
  }
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA?.trim() || join(home, "AppData", "Local");
    return join(localAppData, "qbase");
  }
  const xdgData = process.env.XDG_DATA_HOME?.trim() || join(home, ".local", "share");
  return join(xdgData, "qbase");
}
