// Other processes: whether one is alive and which program it runs. Used to tell saywhat's own processes (its
// core, a nemo-speech it started) from whatever else may hold a pid.

/** Whether process `pid` is alive. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The file name of the program process `pid` runs, lower case, without `.exe` ("bun", "nemo-speech"); null when it cannot be told. */
export function programOf(pid: number): string | null {
  const argv =
    process.platform === "win32"
      ? ["tasklist", "/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]
      : ["ps", "-o", "comm=", "-p", String(pid)];
  try {
    const r = Bun.spawnSync(argv, { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 5_000, windowsHide: true });
    if (r.exitCode !== 0) return null;
    const out = r.stdout.toString().trim();
    // tasklist: "nemo-speech.exe","1234","Console","1","1,234 K"; it says "INFO: No tasks…" for no such pid.
    const name = process.platform === "win32" ? (/^"([^"]+)","(\d+)"/.exec(out)?.[2] === String(pid) ? /^"([^"]+)"/.exec(out)![1]! : null) : out;
    if (name === null || name === "") return null;
    return name.split(/[\\/]/).at(-1)!.toLowerCase().replace(/\.exe$/, "");
  } catch {
    return null;
  }
}
