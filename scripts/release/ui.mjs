import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
export function reference(module, bytes, format) {
  const hash = sha256(bytes);
  return { sha256: hash, size: bytes.length, format, path: `blobs/${module}/${hash.slice(0, 2)}/${hash}.${format}` };
}
export function packUi(dir = "packages/ui/dist") {
  const manifest = readFileSync(join(dir, "ui-manifest.json"));
  const { ui_version, files } = JSON.parse(manifest);
  const bytes = execFileSync(
    process.platform === "win32" ? "python" : "python3",
    [
      "-c",
      `
import gzip,sys,tarfile,os
with gzip.GzipFile(fileobj=sys.stdout.buffer,mode='wb',mtime=0,filename='') as stream:
 with tarfile.open(fileobj=stream,mode='w|',format=tarfile.USTAR_FORMAT) as archive:
  for name in sorted(sys.argv[1:]):
   entry=tarfile.TarInfo(name)
   entry.size=os.stat(name).st_size
   with open(name,'rb') as f: archive.addfile(entry,f)
`,
      "ui-manifest.json",
      ...files.map((f) => f.path),
    ],
    { cwd: dir, maxBuffer: 34 * 1024 ** 2 },
  );
  return { bytes, ref: { ...reference("ui", bytes, "tar.gz"), ui_version, ui_manifest_sha256: sha256(manifest) } };
}
