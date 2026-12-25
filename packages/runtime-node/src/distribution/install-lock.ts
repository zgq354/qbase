import { installLockPathForRoot } from "./legacy-preview-compat.js";
import { spawn } from "node:child_process";
import { once } from "node:events";

// Pipe EOF also releases the lock after SIGKILL of the Node parent.
export async function lockInstaller(root: string) {
  const file = installLockPathForRoot(root);
  const child =
    process.platform === "win32"
      ? spawn(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            String.raw`
      $ErrorActionPreference='Stop'
      $lock=[IO.File]::Open($env:QBASE_LOCK,[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
      try { [Console]::WriteLine('ready'); [Console]::ReadLine() | Out-Null }
      finally { $lock.Dispose() }`,
          ],
          { env: { ...process.env, QBASE_LOCK: file }, windowsHide: true },
        )
      : spawn("perl", [
          "-e",
          'umask 077; open my $f, ">>", $ARGV[0] or die; flock($f,6) or die; $|=1; print "ready\\n"; <STDIN>',
          file,
        ]);
  let releasing = false;
  child.stdin.on("error", () => {});
  child.stderr.resume();
  const closed = once(child, "close");
  try {
    const data = await Promise.race([once(child.stdout, "data", { signal: AbortSignal.timeout(10000) }), closed]);
    if (String(data[0]).trim() !== "ready" || child.exitCode !== null) throw Error("Installation lock busy");
    child.once("exit", () => {
      if (!releasing) process.exit(1); // never continue mutating without ownership
    });
    return async () => {
      releasing = true;
      child.stdin.end();
      await closed;
    };
  } catch (error) {
    child.kill();
    throw error;
  }
}
