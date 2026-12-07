import { expect, test } from "bun:test";
import {
  type BackgroundDeps,
  BackgroundError,
  type Health,
  restartCore,
  serviceInstall,
  serviceStatus,
  serviceUninstall,
  START_WAIT_MS,
  startCore,
  STOP_WAIT_MS,
  stopCore,
  taskScript,
} from "../src/background.ts";

/** A computer with no real processes: `procs` are the live pids, the lock names `lock`, time moves on each sleep. */
function fake(o: { lock?: { pid: number; ours: boolean } | null; health?: Health; comesUp?: boolean; diesOnStart?: boolean; obeys?: boolean; task?: string | null } = {}) {
  const procs = new Set<number>();
  let lock = o.lock ?? null;
  if (lock) procs.add(lock.pid);
  let time = 0;
  let task: string | null = o.task ?? null;
  const spawned: string[][] = [];
  const asked: number[] = [];
  const scripts: string[] = [];
  const d: BackgroundDeps = {
    platform: "win32",
    home: "C:\\Users\\me\\.saywhat",
    defaultHome: true,
    bun: "C:\\bin\\bun.exe",
    main: "C:\\code\\saywhat\\src\\main.ts",
    holder: () => (lock && procs.has(lock.pid) ? lock : null),
    alive: (pid) => procs.has(pid),
    spawnDetached: (argv) => {
      spawned.push(argv);
      const pid = 500 + spawned.length;
      if (!o.diesOnStart) procs.add(pid);
      if (o.comesUp !== false && !o.diesOnStart) lock = { pid, ours: true };
      return pid;
    },
    interrupt: (pid) => {
      asked.push(pid);
      if (o.obeys !== false) procs.delete(pid);
    },
    health: async () => o.health ?? "ready",
    run: async (argv) => {
      const script = argv.at(-1)!;
      scripts.push(script);
      if (script.includes("Register-ScheduledTask")) task = "Ready";
      if (script.includes("Unregister-ScheduledTask")) task = null;
      return { code: 0, stdout: script.includes("Get-ScheduledTask") ? (task ?? "") : "", stderr: "" };
    },
    sleep: async (ms) => void (time += ms),
    now: () => time,
    tail: () => "error: Port 8093 is taken by another program.",
  };
  return { d, spawned, asked, scripts, procs };
}

test("start runs serve detached and waits for the stream", async () => {
  const f = fake({ health: "loading" });
  const lines = await startCore(f.d);
  expect(f.spawned).toEqual([["C:\\bin\\bun.exe", "C:\\code\\saywhat\\src\\main.ts", "serve"]]);
  expect(lines[0]).toBe("saywhat is running (process 501). The model is loading: `saywhat models list` says when it is ready.");
});

test("start leaves a running saywhat alone", async () => {
  const f = fake({ lock: { pid: 42, ours: true } });
  expect(await startCore(f.d)).toEqual(["saywhat is already running (process 42)."]);
  expect(f.spawned).toEqual([]);
});

test("start and stop refuse a lock that names something other than bun", async () => {
  const f = fake({ lock: { pid: 42, ours: false } });
  expect(startCore(f.d)).rejects.toThrow("names process 42, which is not bun");
  expect(stopCore(f.d)).rejects.toThrow("names process 42, which is not bun");
  expect(f.asked).toEqual([]);
});

test("start says why when serve stops at once, with the log's last lines", async () => {
  const f = fake({ diesOnStart: true });
  const e = await startCore(f.d).catch((e) => e);
  expect(e).toBeInstanceOf(BackgroundError);
  expect(e.message).toContain("stopped as it started");
  expect(e.message).toContain("Port 8093 is taken");
});

test("start gives up after its wait", async () => {
  const f = fake({ comesUp: false });
  const e = await startCore(f.d).catch((e) => e);
  expect(e.message).toContain(`did not come up within ${START_WAIT_MS / 1000} s`);
});

test("stop asks the core and waits until it is gone", async () => {
  const f = fake({ lock: { pid: 42, ours: true } });
  expect(await stopCore(f.d)).toEqual(["saywhat is stopped."]);
  expect(f.asked).toEqual([42]);
});

test("stop with nothing running says so", async () => {
  expect(await stopCore(fake().d)).toEqual(["saywhat is not running."]);
});

test("stop never kills a core that does not stop", async () => {
  const f = fake({ lock: { pid: 42, ours: true }, obeys: false });
  const e = await stopCore(f.d).catch((e) => e);
  expect(e.message).toContain(`still running after ${STOP_WAIT_MS / 1000} s`);
  expect(e.message).toContain("taskkill /F /PID 42");
  expect(f.procs.has(42)).toBe(true);
});

test("restart stops, then starts", async () => {
  const f = fake({ lock: { pid: 42, ours: true } });
  const lines = await restartCore(f.d);
  expect(lines[0]).toBe("saywhat is stopped.");
  expect(lines[1]).toStartWith("saywhat is running (process 501).");
});

test("the task runs serve with no window, at log-in, with no time limit", () => {
  const s = taskScript(fake().d);
  expect(s).toContain("conhost.exe");
  expect(s).toContain(`'--headless "C:\\bin\\bun.exe" "C:\\code\\saywhat\\src\\main.ts" serve'`);
  expect(s).toContain("-WorkingDirectory 'C:\\code\\saywhat'");
  expect(s).toContain("-AtLogOn");
  expect(s).toContain("[TimeSpan]::Zero");
});

test("a path with a quote stays one PowerShell text", () => {
  const f = fake();
  f.d.main = "C:\\Users\\o'brien\\saywhat\\src\\main.ts";
  expect(taskScript(f.d)).toContain("-WorkingDirectory 'C:\\Users\\o''brien\\saywhat'");
});

test("service install registers the task and starts saywhat; again, only with --force", async () => {
  const f = fake();
  const lines = await serviceInstall(f.d, { force: false });
  expect(lines[0]).toContain('Installed the log-in task "saywhat"');
  expect(lines[1]).toStartWith("saywhat is running");
  expect(f.scripts.filter((s) => s.includes("Register-ScheduledTask"))).toHaveLength(1);
  expect((await serviceInstall(f.d, { force: false }))[0]).toContain("already installed");
  await serviceInstall(f.d, { force: true });
  expect(f.scripts.filter((s) => s.includes("Register-ScheduledTask") && !s.includes("Unregister"))).toHaveLength(2);
});

test("service install refuses another home, and other systems", async () => {
  const f = fake();
  f.d.defaultHome = false;
  expect(serviceInstall(f.d, { force: false })).rejects.toThrow("Unset SAYWHAT_HOME");
  const g = fake();
  g.d.platform = "linux";
  expect(serviceInstall(g.d, { force: false })).rejects.toThrow("for Windows for now");
});

test("service uninstall removes the task and leaves saywhat running", async () => {
  const f = fake({ lock: { pid: 42, ours: true }, task: "Ready" });
  expect(await serviceUninstall(f.d)).toEqual(['Removed the log-in task "saywhat".', "saywhat keeps running (process 42) until `saywhat stop`."]);
  expect(f.asked).toEqual([]);
  expect(await serviceUninstall(f.d)).toEqual(['The log-in task "saywhat" is not installed.']);
});

test("service status says both", async () => {
  expect(await serviceStatus(fake({ lock: { pid: 42, ours: true }, task: "Ready" }).d)).toEqual([
    'Log-in task "saywhat": installed (ready).',
    "saywhat: running (process 42). The model is ready.",
  ]);
  expect(await serviceStatus(fake().d)).toEqual(["Log-in task: not installed.", "saywhat: not running."]);
});
