import { spawn } from "node:child_process";

/**
 * Spawns argv[1] (a JSON [command, ...args]) in a new session with no stdio,
 * reports its PID once it exists, and exits at once.
 */
const LAUNCHER_SOURCE = `
const { spawn } = require("node:child_process");
const [command, ...args] = JSON.parse(process.argv[1]);
const child = spawn(command, args, { detached: true, stdio: "ignore" });
child.once("error", (error) => {
  process.stderr.write(String(error && error.message ? error.message : error));
  process.exit(1);
});
child.once("spawn", () => process.exit(0));
`;

/**
 * Starts a process that must outlive the caller and the caller's whole process
 * tree. A direct detached child keeps its parent's PID as its PPID until the
 * parent exits, and agent hosts reap by ancestry: T3 Code polls the process
 * table while an agent CLI works and SIGKILLs every recorded descendant when it
 * closes the idle session, which took durable review workers down with the MCP
 * server. A short-lived launcher spawns the real process and exits right away,
 * so the process is reparented to init before a host can see it as a descendant.
 */
export function launchDetached(
  command: string,
  args: string[],
  onFailure?: (message: string) => void,
): void {
  if (process.platform === "win32") {
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.once("error", (error) => onFailure?.(`launch failed: ${error.message}`));
    child.unref();
    return;
  }
  const launcher = spawn(
    process.execPath,
    ["-e", LAUNCHER_SOURCE, JSON.stringify([command, ...args])],
    { detached: true, stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderr = "";
  launcher.stderr.setEncoding("utf8");
  launcher.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  launcher.once("error", (error) => onFailure?.(`launcher failed: ${error.message}`));
  launcher.once("close", (code, signal) => {
    if (code === 0) return;
    const detail = stderr.trim() || `code ${code ?? "none"}, signal ${signal ?? "none"}`;
    onFailure?.(`launch failed: ${detail}`);
  });
  launcher.unref();
  (launcher.stderr as { unref?: () => void }).unref?.();
}
