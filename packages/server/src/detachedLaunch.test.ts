import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
const launchModule = fileURLToPath(new URL("./detachedLaunch.ts", import.meta.url));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Every process whose parent chain reaches `root`, read from `ps` like an agent host does. */
function descendantsOf(root: number): number[] {
  const table = spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }).stdout;
  const children = new Map<number, number[]>();
  for (const line of table.split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (!pid || ppid === undefined) continue;
    children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  }
  const found: number[] = [];
  const pending = [root];
  for (let parent = pending.pop(); parent !== undefined; parent = pending.pop()) {
    for (const child of children.get(parent) ?? []) {
      found.push(child);
      pending.push(child);
    }
  }
  return found;
}

async function waitFor<T>(read: () => T | undefined, timeoutMs = 10_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() - started > timeoutMs) throw new Error("Timed out waiting for condition.");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe.skipIf(process.platform === "win32")("launchDetached", () => {
  it("keeps a launched worker alive when its launching client's process tree is reaped", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reviewer-detached-launch-"));
    const pidFile = join(dir, "worker.pid");
    const workerScript = join(dir, "worker.mjs");
    writeFileSync(
      workerScript,
      `import { writeFileSync } from "node:fs";
       writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
       setInterval(() => {}, 1_000);`,
    );
    // Stands in for the MCP server: it launches the worker the way production
    // does, then stays alive as the agent host's stdio child.
    const client = spawn(
      process.execPath,
      [
        tsxCli,
        "-e",
        `import { launchDetached } from ${JSON.stringify(launchModule)};
         launchDetached(process.execPath, [${JSON.stringify(workerScript)}]);
         setInterval(() => {}, 1_000);`,
      ],
      { stdio: "ignore" },
    );
    let workerPid: number | undefined;
    try {
      workerPid = await waitFor(() => {
        try {
          return Number(readFileSync(pidFile, "utf8")) || undefined;
        } catch {
          return undefined;
        }
      });
      // T3 Code polls the process table while an agent CLI works and, when it
      // closes the session, SIGKILLs every descendant it recorded.
      for (const pid of descendantsOf(client.pid!)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      client.kill("SIGKILL");
      await new Promise((resolve) => setTimeout(resolve, 300));

      expect(alive(workerPid)).toBe(true);
      expect(
        spawnSync("ps", ["-o", "ppid=", "-p", String(workerPid)])
          .stdout.toString()
          .trim(),
      ).toBe("1");
    } finally {
      client.kill("SIGKILL");
      if (workerPid && alive(workerPid)) process.kill(workerPid, "SIGKILL");
    }
  }, 20_000);

  it("reports a process that cannot be started", async () => {
    const { launchDetached } = await import("./detachedLaunch.js");
    const message = await new Promise<string>((resolve) =>
      launchDetached("/nonexistent/reviewer-worker", [], resolve),
    );
    expect(message).toMatch(/^launch failed: .*ENOENT/);
  });
});
