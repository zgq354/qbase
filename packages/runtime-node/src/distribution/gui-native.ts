import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, sep } from "node:path";

declare const QBASE_TEAM_ID: string;
declare const QBASE_WINDOWS_PUBLISHER: string;
const team = typeof QBASE_TEAM_ID === "undefined" ? "" : QBASE_TEAM_ID;
const publisher = typeof QBASE_WINDOWS_PUBLISHER === "undefined" ? "" : QBASE_WINDOWS_PUBLISHER;
export const mac = process.platform === "darwin";
export const signer = mac ? team : publisher;
export const run = promisify(execFile);
export const guiBundleId = "me.zgq.app.qbase";
export class DuplicateOrRelocatedGuiError extends Error {
  constructor(message = "Resolve duplicate or relocated qbase applications first") {
    super(message);
    this.name = "DuplicateOrRelocatedGuiError";
  }
}
export function guard(condition: unknown, message: string): asserts condition {
  if (!condition) throw Error(message);
}
export async function present(path: string) {
  try {
    const stat = await lstat(path);
    guard(!stat.isSymbolicLink() && (await realpath(path)) === path, "Unsafe GUI path");
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}
const plist = async (path: string, key: string) =>
  (await run("/usr/libexec/PlistBuddy", ["-c", "Print :" + key, join(path, "Contents/Info.plist")])).stdout.trim();
export async function guiTarget() {
  if (!mac) {
    guard(
      process.platform === "win32" && process.arch === "x64" && process.env.LOCALAPPDATA,
      "Unsupported GUI platform",
    );
    return windowsGuiPath(process.env.LOCALAPPDATA);
  }
  const user = join(homedir(), "Applications");
  const system = "/Applications";
  const copies: string[] = [];
  for (const dir of [user, system]) {
    if (!(await present(dir))) continue;
    for (const name of await readdir(dir)) {
      if (!name.endsWith(".app")) continue;
      const path = join(dir, name);
      if ((await plist(path, "CFBundleIdentifier").catch(() => "")) === guiBundleId) copies.push(path);
    }
  }
  const shared = join(system, "qbase.app");
  const target = (await present(shared)) ? shared : join(user, "qbase.app");
  if (!(copies.length <= 1 && (!copies.length || copies[0] === target))) {
    throw new DuplicateOrRelocatedGuiError();
  }
  return target;
}
async function hashFile(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
export async function bundleDigest(path: string) {
  const files: string[] = [];
  async function walk(dir: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const child = join(dir, entry.name);
      guard(!entry.name.includes("\n") && !entry.isSymbolicLink(), "Unsafe bundle entry");
      if (entry.isDirectory()) await walk(child);
      else {
        guard(entry.isFile(), "Unexpected bundle entry");
        files.push(child);
      }
    }
  }
  const contents = join(path, "Contents");
  guard(await present(contents), "Missing Contents");
  await walk(contents);
  const hash = createHash("sha256");
  for (const file of files.sort()) {
    hash.update(relative(path, file).split(sep).join("/") + "\0" + (await hashFile(file)) + "\n");
  }
  return hash.digest("hex");
}
async function powershell(script: string, env: Record<string, string> = {}) {
  return (
    await run(
      join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop';" + script],
      { env: { ...process.env, ...env }, windowsHide: true, timeout: 30000 },
    )
  ).stdout.trim();
}
const CPU_TYPE_ARM64 = 0x0100000c;
export function hasArm64MachO(bytes: Buffer): boolean {
  if (bytes.length < 8) return false;
  const le = bytes.readUInt32LE(0);
  if (le === 0xfeedfacf) return bytes.readUInt32LE(4) === CPU_TYPE_ARM64;
  const be = bytes.readUInt32BE(0);
  if (be === 0xcafebabe || be === 0xcafebabf) {
    const stride = be === 0xcafebabf ? 32 : 20;
    const count = bytes.readUInt32BE(4);
    if (count === 0 || count > 64 || 8 + count * stride > bytes.length) return false;
    for (let i = 0; i < count; i++) {
      if (bytes.readUInt32BE(8 + i * stride) === CPU_TYPE_ARM64) return true;
    }
  }
  return false;
}
async function verifyArm64MachO(path: string) {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(4096);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    guard(hasArm64MachO(buf.subarray(0, bytesRead)), "Missing arm64 architecture");
  } finally {
    await fh.close();
  }
}
export function codesignRequirement(teamId: string): string {
  guard(/^[A-Z0-9]{10}$/.test(teamId), "Missing pinned Team ID");
  return (
    '=anchor apple generic and certificate leaf[subject.OU] = "' +
    teamId +
    '" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists'
  );
}
async function codesign(path: string) {
  await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", "-R", codesignRequirement(team), path]);
  await verifyArm64MachO(path);
}
export async function inspect(path: string) {
  if (!(await present(path))) return null;
  guard(signer, "GUI publisher trust anchor unavailable in this build");
  if (mac) {
    guard((await plist(path, "CFBundleIdentifier")) === guiBundleId, "Wrong bundle");
    const binary = await plist(path, "CFBundleExecutable");
    guard(binary === "qbase", "Wrong executable");
    await codesign(join(path, "Contents/MacOS", binary));
    await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", path]);
    await run("/usr/sbin/spctl", ["--assess", "--type", "execute", "--verbose=2", path]);
    return { sha: await bundleDigest(path), version: await plist(path, "CFBundleShortVersionString") };
  }
  const version = await powershell(
    `
    $s=Get-AuthenticodeSignature -LiteralPath $env:TARGET
    if ($s.Status -ne 'Valid' -or $s.SignerCertificate.Subject -cne $env:PUBLISHER) {throw 'Invalid publisher'}
    (Get-Item -LiteralPath $env:TARGET).VersionInfo.ProductVersion`,
    { TARGET: path, PUBLISHER: publisher },
  );
  guard(version, "Missing product version");
  return { sha: await hashFile(path), version };
}
export async function competitors() {
  if (mac) {
    const script =
      'ObjC.import("AppKit"); $.NSRunningApplication.runningApplicationsWithBundleIdentifier("' + guiBundleId + '").count';
    return Number((await run("/usr/bin/osascript", ["-l", "JavaScript", "-e", script])).stdout.trim());
  }
  return Number(await powershell("@(Get-Process -Name qbase -ErrorAction SilentlyContinue).Count"));
}
export function windowsGuiPath(localAppData: string): string {
  return join(localAppData, "Programs/qbase/qbase.exe");
}
export async function place(source: string, target: string, backup: string, first: boolean, verifiedNew: string) {
  if (mac) {
    const helper = join(verifiedNew, "Contents/Helpers/qbase-swap-helper");
    const digest = await hashFile(helper);
    await codesign(helper);
    guard(digest === (await hashFile(helper)), "Changed swap helper");
    await run(helper, [first ? "install" : "swap", source, target], { timeout: 15000 });
    return;
  }
  await powershell(
    String.raw`
Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
public static class Placement {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern bool MoveFileExW(string src,string dst,uint flags);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern bool ReplaceFileW(string dst,string src,string bak,uint flags,System.IntPtr a,System.IntPtr b);
}
'@
for($i=0;$i -lt 6;$i++){
  if ($env:FIRST -eq 'yes') { $ok=[Placement]::MoveFileExW($env:SRC,$env:DST,8) }
  else { $ok=[Placement]::ReplaceFileW($env:DST,$env:SRC,$env:BAK,0,[IntPtr]::Zero,[IntPtr]::Zero) }
  if($ok){exit 0}
  $code=[Runtime.InteropServices.Marshal]::GetLastWin32Error()
  if($code -notin 5,32,33){throw "placement failed $code"}
  Start-Sleep -Milliseconds (100 * [Math]::Pow(2,$i))
}
throw 'File still locked'
`,
    { SRC: source, DST: target, BAK: backup, FIRST: first ? "yes" : "no" },
  );
}
