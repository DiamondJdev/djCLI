import { spawnSync } from "child_process";
import type { Host } from "./config.js";

export class UnreachableError extends Error {}

export const shellQuote = (arg: string): string => `'${arg.replace(/'/g, `'\\''`)}'`;

const SSH_OPTIONS = [
  "-T",
  "-o", "BatchMode=yes",
  "-o", "ConnectTimeout=10",
  "-o", "ServerAliveInterval=5",
  "-o", "ServerAliveCountMax=3",
];

export function remote(host: Host, args: string[], input?: string): { status: number; stdout: string; stderr: string } {
  const r = spawnSync("ssh", [...SSH_OPTIONS, host.ssh, args.map(shellQuote).join(" ")], {
    encoding: "utf-8",
    input: input ?? "",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (r.error) throw r.error;
  if (r.status === 255) throw new UnreachableError(`Can't reach ${host.ssh} over SSH: ${r.stderr.trim().split("\n").pop()}`);
  return { status: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
}

/** The kubeconfig on a k3s server is root-only, hence sudo. */
export function kubectl(host: Host, args: string[], input?: string): string {
  const r = remote(host, ["sudo", "-n", "k3s", "kubectl", ...args], input);
  if (r.status !== 0) throw new Error(`kubectl ${args[0]} failed on ${host.name}: ${r.stderr.trim()}`);
  return r.stdout;
}

/** Runs `kubectl get ... -o json`. Null when the object doesn't exist. */
export function getJson<T>(host: Host, args: string[]): T | null {
  const out = kubectl(host, ["get", ...args, "--ignore-not-found", "-o", "json"]).trim();
  return out ? (JSON.parse(out) as T) : null;
}
