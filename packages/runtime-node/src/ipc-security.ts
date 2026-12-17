import { execFile } from "node:child_process";
import { lstat, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { promisify } from "node:util";
import type { RuntimePaths } from "./runtime-registry.js";

export async function checkSocketDirectory(paths: RuntimePaths, create = false) {
  if (process.platform === "win32") return;
  const dir = dirname(paths.ipcPath);
  if (dir === paths.runtimeDir) return;
  if (create)
    await mkdir(dir, { mode: 0o700 }).catch((err) => {
      if (err.code !== "EEXIST") throw err;
    });
  const item = await lstat(dir);
  if (!item.isDirectory() || item.uid !== process.getuid!() || (item.mode & 0o7777) !== 0o700)
    throw Error("Unsafe daemon socket directory");
}

// Windows PowerShell exposes the .NET Framework ACL APIs for both pipes and files.
// Restrict runtime inheritance before creating any credential-bearing files.
const aclScript = `
$ErrorActionPreference='Stop'
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
$path=$env:QBASE_ACL_PATH
$kind=$env:QBASE_ACL_KIND
if ($kind -eq 'dir') {
  $acl=[IO.Directory]::GetAccessControl($path)
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin @($sid.Value,"S-1-5-32-544")) {throw "owner"}
  $acl.SetAccessRuleProtection($true,$false)
  foreach($r in $acl.Access){$acl.RemoveAccessRuleSpecific($r)}
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
  [IO.Directory]::SetAccessControl($path,$acl)
}
if ($kind -eq 'pipe') {
  $pipe=[IO.Pipes.NamedPipeClientStream]::new('.', $path, [IO.Pipes.PipeAccessRights]'ReadData,ReadPermissions,ChangePermissions', [IO.Pipes.PipeOptions]::None,[Security.Principal.TokenImpersonationLevel]::Identification,[IO.HandleInheritability]::None)
  $pipe.Connect(1500)
  $acl=$pipe.GetAccessControl()
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin @($sid.Value,"S-1-5-32-544")) {throw "owner"}
  $acl.SetAccessRuleProtection($true,$false)
  foreach($r in $acl.Access){$acl.RemoveAccessRuleSpecific($r)}
  $acl.AddAccessRule([IO.Pipes.PipeAccessRule]::new($sid,'FullControl','Allow'))
  $pipe.SetAccessControl($acl)
  $acl=$pipe.GetAccessControl()
} else {
  $acl=[IO.File]::GetAccessControl($path)
}
if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin @($sid.Value,"S-1-5-32-544")) {throw "owner"}
$allow=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | Where-Object AccessControlType -eq Allow)
if ($allow.Count -ne 1 -or $allow[0].IdentityReference -ne $sid) {throw 'unsafe ACL'}
`;

export async function windowsAcl(kind: "dir" | "pipe" | "file", path: string) {
  if (process.platform !== "win32") return;
  if (kind !== "pipe" && (await lstat(path)).isSymbolicLink()) throw Error("Unsafe runtime link");
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot) throw Error("Missing Windows system directory");
  await promisify(execFile)(
    systemRoot + "/System32/WindowsPowerShell/v1.0/powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", aclScript],
    {
      env: {
        SystemRoot: systemRoot,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        QBASE_ACL_KIND: kind,
        QBASE_ACL_PATH: kind === "pipe" ? path.slice(9) : path,
      },
      windowsHide: true,
      timeout: 12000,
    },
  );
}
