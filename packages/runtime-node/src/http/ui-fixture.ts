import { cp, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
export async function stageUi(home: string) {
  const release = await mkdtemp(join(home, "release."));
  await writeFile(join(release, "install.json"), JSON.stringify({ schema_version: 1, install_kind: "managed" }));
  await cp(join(import.meta.dirname, "../../../ui/dist"), join(release, "ui"), { recursive: true });
  return release;
}
