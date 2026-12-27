import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";

// Call in each worker after reading the prior version, before acquiring a write lock.
export async function meetPeer(): Promise<void> {
  if (!process.send) throw new Error("meetPeer requires a fork with IPC");
  const start = once(process, "message");
  process.send("ready");
  const [message] = await start;
  if (message !== "go") throw new Error("unexpected barrier signal");
  process.disconnect();
}

// Each worker must meetPeer() exactly once, then print one JSON result on stdout.
// Fork has its own channel, even when the test runner also uses IPC.
export async function raceHosts<T>(
  worker: URL, first: string[], second: string[] = first,
): Promise<T[]> {
  const hosts: ChildProcess[] = [];
  const closed: Promise<void>[] = [];
  let ready = 0;
  const run = (args: string[]) => new Promise<T>((resolve, reject) => {
    const child = fork(worker, args, {
      execArgv: ["--import", "tsx"], silent: true, timeout: 15_000, killSignal: "SIGKILL",
    });
    hosts.push(child);
    closed.push(new Promise(done => child.once("close", () => done())));
    let stdout = "";
    let stderr = "";
    child.stdout!.setEncoding("utf8").on("data", data => { stdout += data; });
    child.stderr!.setEncoding("utf8").on("data", data => { stderr += data; });
    child.on("error", reject);
    child.once("message", message => {
      if (message !== "ready") return reject(new Error("worker did not report ready"));
      if (++ready === 2) for (const host of hosts) host.send("go");
    });
    child.once("close", (code, signal) => {
      if (code !== 0 || ready !== 2) {
        return reject(new Error(`host ${child.pid} exited ${code ?? signal}, ready=${ready}: ${stderr}`));
      }
      try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); }
    });
  });
  try {
    return await Promise.all([run(first), run(second)]);
  } finally {
    for (const host of hosts) if (host.exitCode === null && host.signalCode === null) host.kill("SIGKILL");
    await Promise.all(closed);
  }
}
