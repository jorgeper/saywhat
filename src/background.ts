// saywhat in the background: `start`, `stop` and `restart`, the `serve` they run, and `service install` (start at
// log-in). The same shape as daemon's: everything that touches the system comes in `BackgroundDeps`, so the tests
// start no process and register no task.
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, win32 } from "node:path";
import { type AppDef, type CommandIo, loadConfig, paths, start as startApp } from "spacemonkey";
import { readSettings } from "./config.ts";
import { alive, programOf } from "./procs.ts";

/** How long `start` waits for the core to be up and its stream answering. */
export const START_WAIT_MS = 20_000;
/** How long `stop` waits for the core to be gone. */
export const STOP_WAIT_MS = 30_000;
const POLL_MS = 250;
const LOG_TAIL_LINES = 10;
/** The Task Scheduler task `service install` makes. */
export const TASK_NAME = "saywhat";

export type RunResult = { code: number; stdout: string; stderr: string };
/** What the stream's /health says: the default model ready, still loading, or no answer at all. */
export type Health = "ready" | "loading" | null;

export interface BackgroundDeps {
  platform: string;
  /** saywhat's home, absolute. */
  home: string;
  /** Whether `home` is the default one (`~/.saywhat`), not one named by SAYWHAT_HOME. */
  defaultHome: boolean;
  /** The bun to run saywhat with: the one on the PATH, which stays put when bun is upgraded. */
  bun: string;
  /** src/main.ts, absolute. */
  main: string;
  /** The process holding the core's lock, and whether it runs bun (so it can be taken to be saywhat), or null. */
  holder: () => { pid: number; ours: boolean } | null;
  alive: (pid: number) => boolean;
  /** Starts `argv` detached from the terminal and hidden, its output appended to `logFile`. Its pid. */
  spawnDetached: (argv: string[], cwd: string, logFile: string) => number;
  /** Asks the core `pid` to stop cleanly: SIGINT, or on Windows, where no signal can be caught, the stop file. */
  interrupt: (pid: number) => void;
  health: () => Promise<Health>;
  /** Runs `argv`, never through a shell: only PowerShell, for the task. */
  run: (argv: string[]) => Promise<RunResult>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** The last `n` lines of a file ("" when it cannot be read). */
  tail: (file: string, n: number) => string;
}

/** A command's answer: the lines it prints, or a failure in one message. */
export class BackgroundError extends Error {}

export const outLog = (home: string) => join(home, "logs", "serve.out");
/** The file `stop` writes on Windows: the pid of the core asked to stop. */
export const stopFile = (home: string) => join(dirname(paths(home, "saywhat").lock), "core.stop");

const notOurs = (d: BackgroundDeps, pid: number) =>
  new BackgroundError(`The core's lock (${paths(d.home, "saywhat").lock}) names process ${pid}, which is not bun, so nothing was done. If saywhat is not running, delete that file.`);

const modelLine = (h: Health) =>
  h === "ready" ? "The model is ready." : "The model is loading: `saywhat models list` says when it is ready.";

/** Starts the core in the background and waits until its stream answers. */
export async function startCore(d: BackgroundDeps): Promise<string[]> {
  const h = d.holder();
  if (h !== null && !h.ours) throw notOurs(d, h.pid);
  if (h !== null) return [`saywhat is already running (process ${h.pid}).`];
  const log = outLog(d.home);
  let child: number;
  try {
    child = d.spawnDetached([d.bun, d.main, "serve"], dirname(dirname(d.main)), log);
  } catch (e) {
    throw new BackgroundError(`saywhat could not be started: ${e instanceof Error ? e.message : String(e)}`);
  }
  const end = d.now() + START_WAIT_MS;
  for (;;) {
    const now = d.holder();
    const health = now?.pid === child ? await d.health() : null;
    if (health !== null) return [`saywhat is running (process ${child}). ${modelLine(health)}`, `Its output goes to ${log}.`];
    if (!d.alive(child) || d.now() >= end) {
      const tail = d.tail(log, LOG_TAIL_LINES).trimEnd();
      const why = d.alive(child) ? `did not come up within ${START_WAIT_MS / 1000} s` : "stopped as it started";
      throw new BackgroundError(`saywhat ${why}; see ${log}.${tail === "" ? "" : `\nLast lines:\n${tail}`}`);
    }
    await d.sleep(POLL_MS);
  }
}

/** Asks the core to stop and waits until it is gone. Its own nemo-speech stops with it. */
export async function stopCore(d: BackgroundDeps): Promise<string[]> {
  const h = d.holder();
  if (h === null) return ["saywhat is not running."];
  if (!h.ours) throw notOurs(d, h.pid);
  d.interrupt(h.pid);
  const end = d.now() + STOP_WAIT_MS;
  while (d.alive(h.pid)) {
    if (d.now() >= end) {
      const kill = d.platform === "win32" ? `taskkill /F /PID ${h.pid}` : `kill -9 ${h.pid}`;
      throw new BackgroundError(`Process ${h.pid} is still running after ${STOP_WAIT_MS / 1000} s. \`${kill}\` is the last resort (saywhat does not do that itself).`);
    }
    await d.sleep(POLL_MS);
  }
  return ["saywhat is stopped."];
}

export async function restartCore(d: BackgroundDeps): Promise<string[]> {
  const stopped = d.holder() === null ? [] : await stopCore(d);
  return [...stopped, ...(await startCore(d))];
}

/** A text in single quotes for PowerShell. */
const ps = (s: string) => `'${s.replaceAll("'", "''")}'`;

/** PowerShell, run for one script; fails with what it said. */
async function powershell(d: BackgroundDeps, script: string): Promise<string> {
  // -Command exits 1 when its last command failed, even with the error silenced: only a thrown one fails here.
  const wrapped = `$ErrorActionPreference = 'Stop'; try { ${script}; exit 0 } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;
  const r = await d.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", wrapped]);
  if (r.code !== 0) throw new BackgroundError((r.stderr.trim() || r.stdout.trim() || `PowerShell exited with ${r.code}`).split("\n")[0]!.trim());
  return r.stdout.trim();
}

function windowsOnly(d: BackgroundDeps): void {
  if (d.platform !== "win32") throw new BackgroundError("saywhat service is for Windows for now. Elsewhere, run `saywhat start` after you log in, or `saywhat serve` under systemd.");
}

/**
 * The task's script: at log-in, `bun src/main.ts serve` under a console of its own that has no window
 * (`conhost --headless`), run as the person, with no time limit. Its paths are Windows paths whichever platform
 * makes it.
 */
export function taskScript(d: BackgroundDeps): string {
  const conhost = win32.join(process.env.WINDIR ?? "C:\\Windows", "System32", "conhost.exe");
  const args = `--headless "${d.bun}" "${d.main}" serve`;
  return [
    `$a = New-ScheduledTaskAction -Execute ${ps(conhost)} -Argument ${ps(args)} -WorkingDirectory ${ps(win32.dirname(win32.dirname(d.main)))}`,
    `$t = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME`,
    `$s = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)`,
    `Register-ScheduledTask -TaskName ${ps(TASK_NAME)} -Description 'saywhat: streaming speech-to-text for the tailnet' -Action $a -Trigger $t -Settings $s -Force | Out-Null`,
  ].join("; ");
}

async function taskState(d: BackgroundDeps): Promise<string | null> {
  const out = await powershell(d, `$t = Get-ScheduledTask -TaskName ${ps(TASK_NAME)} -ErrorAction SilentlyContinue; if ($t) { $t.State.ToString() }`);
  return out === "" ? null : out;
}

/** Registers the log-in task, then starts saywhat now when it is not running. */
export async function serviceInstall(d: BackgroundDeps, o: { force: boolean }): Promise<string[]> {
  windowsOnly(d);
  if (!d.defaultHome) throw new BackgroundError("The log-in task runs the saywhat in ~/.saywhat. Unset SAYWHAT_HOME to install it.");
  if ((await taskState(d)) !== null && !o.force) {
    return [`The log-in task "${TASK_NAME}" is already installed. \`saywhat service install --force\` makes it again (after moving this folder, or upgrading bun).`];
  }
  await powershell(d, taskScript(d));
  return [`Installed the log-in task "${TASK_NAME}": saywhat starts, with no window, each time you log in.`, ...(await startCore(d))];
}

/** Removes the log-in task. saywhat itself keeps running. */
export async function serviceUninstall(d: BackgroundDeps): Promise<string[]> {
  windowsOnly(d);
  if ((await taskState(d)) === null) return [`The log-in task "${TASK_NAME}" is not installed.`];
  await powershell(d, `Unregister-ScheduledTask -TaskName ${ps(TASK_NAME)} -Confirm:$false`);
  const h = d.holder();
  return [`Removed the log-in task "${TASK_NAME}".`, ...(h === null ? [] : [`saywhat keeps running (process ${h.pid}) until \`saywhat stop\`.`])];
}

export async function serviceStatus(d: BackgroundDeps): Promise<string[]> {
  windowsOnly(d);
  const state = await taskState(d);
  const h = d.holder();
  const health = h === null ? null : await d.health();
  return [
    state === null ? "Log-in task: not installed." : `Log-in task "${TASK_NAME}": installed (${state.toLowerCase()}).`,
    h === null ? "saywhat: not running." : `saywhat: running (process ${h.pid}). ${health === null ? "Its stream does not answer." : modelLine(health)}`,
  ];
}

/** The lock's pid, when it names a live process. */
function lockHolder(home: string): { pid: number; ours: boolean } | null {
  let pid: number;
  try {
    pid = Number(readFileSync(paths(home, "saywhat").lock, "utf8").split("\n")[0]!.trim());
  } catch {
    return null;
  }
  if (!Number.isInteger(pid) || pid <= 0 || !alive(pid)) return null;
  return { pid, ours: programOf(pid) === "bun" };
}

/** The stream's /health on the port config.toml (or SAYWHAT_STREAM_PORT) gives. */
async function streamHealth(home: string): Promise<Health> {
  let port: number;
  try {
    port = readSettings(loadConfig(home).values).stream.port;
  } catch {
    return null;
  }
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2_000) });
    return res.ok ? "ready" : "loading";
  } catch {
    return null;
  }
}

export function realDeps(home: string): BackgroundDeps {
  return {
    platform: process.platform,
    home,
    defaultHome: resolve(home) === resolve(homedir(), ".saywhat"),
    bun: Bun.which("bun") ?? process.execPath,
    main: join(import.meta.dir, "main.ts"),
    holder: () => lockHolder(home),
    alive,
    spawnDetached: (argv, cwd, logFile) => {
      mkdirSync(dirname(logFile), { recursive: true });
      const fd = openSync(logFile, "a");
      try {
        // No stdin, no window, output to the log, and a process of its own: it outlives this command and the terminal.
        const child = spawn(argv[0]!, argv.slice(1), { cwd, env: process.env, stdio: ["ignore", fd, fd], detached: true, windowsHide: true });
        child.unref();
        if (child.pid === undefined) throw new Error(`${argv[0]} could not be run`);
        return child.pid;
      } finally {
        closeSync(fd);
      }
    },
    interrupt: (pid) => (process.platform === "win32" ? writeFileSync(stopFile(home), String(pid)) : void process.kill(pid, "SIGINT")),
    health: () => streamHealth(home),
    run: async (argv) => {
      const p = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true });
      const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { code, stdout, stderr };
    },
    sleep: (ms) => Bun.sleep(ms),
    now: () => Date.now(),
    tail: (file, n) => {
      try {
        return readFileSync(file, "utf8").trimEnd().split("\n").slice(-n).join("\n");
      } catch {
        return "";
      }
    },
  };
}

/** Whether this process was asked to stop through the stop file. */
function stopAsked(home: string): boolean {
  try {
    return readFileSync(stopFile(home), "utf8").trim() === String(process.pid);
  } catch {
    return false;
  }
}

/**
 * `saywhat serve`, which takes the place of the kit's: the same, and it also stops when `saywhat stop` asks
 * through the stop file, as Windows has no signal another process can send and this one catch.
 */
export async function serve(def: AppDef, args: string[], io: CommandIo): Promise<number> {
  const as = args[0] === "--as" ? args[1] : args[0]?.startsWith("--as=") ? args[0].slice(5) : undefined;
  if (args.length > 0 && !as) {
    io.err("Use it as: saywhat serve [--as <login>]");
    return 2;
  }
  const home = io.target.home!;
  const problem = loadConfig(home).problem;
  if (problem !== null) io.err(problem);
  let running: Awaited<ReturnType<typeof startApp>>;
  try {
    running = await startApp(def, home, { as, say: io.out });
  } catch (e) {
    io.err(e instanceof Error ? e.message : String(e));
    return 1;
  }
  // Only now that this process holds the lock: a stop file left from before is for no one.
  rmSync(stopFile(home), { force: true });
  const stopped = Promise.withResolvers<void>();
  const stop = () => stopped.resolve();
  const watch = setInterval(() => stopAsked(home) && stop(), 500);
  try {
    io.out(`Core: http://127.0.0.1:${running.port}`);
    if (running.pagePort !== null) io.out(`Page: http://127.0.0.1:${running.pagePort}`);
    if (as !== undefined) io.out(`Everyone who opens the page is taken to be ${as}. Never publish it like this.`);
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    await stopped.promise;
    return 0;
  } finally {
    clearInterval(watch);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    running.stop();
    if (stopAsked(home)) rmSync(stopFile(home), { force: true });
  }
}

/** One of the commands above, as saywhat's command line runs it. */
export function command(about: string, act: (d: BackgroundDeps, args: string[]) => Promise<string[]>) {
  return {
    about,
    async run(args: string[], io: CommandIo): Promise<number> {
      try {
        for (const line of await act(realDeps(io.target.home!), args)) io.out(line);
        return 0;
      } catch (e) {
        if (!(e instanceof BackgroundError)) throw e;
        io.err(e.message);
        return 1;
      }
    },
  };
}
