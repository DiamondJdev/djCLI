import { randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";

/** A k3s machine dj can deploy to. `ssh` must have passwordless sudo there. */
export type HostConfig = { ssh: string; domain: string; registry: string };
export type Host = HostConfig & { name: string };
export type Hosts = Record<string, HostConfig>;

const NAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
const SSH_RE = /^[A-Za-z0-9][A-Za-z0-9._@:-]*$/;
const DOMAIN_RE = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]+$/;
const REGISTRY_RE = /^[a-z0-9][a-z0-9.-]*(:\d+)?$/;

export function repoKey(remoteUrl: string): string {
  return remoteUrl
    .trim()
    .replace(/^[a-z+]+:\/\//, "")
    .replace(/^[^@/]+@/, "")
    .replace(/^([^/:]+):(?!\d+\/)/, "$1/")
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");
}

export function validateHost(name: string, h: HostConfig): HostConfig {
  const checks: [string, unknown, RegExp][] = [
    ["host name", name, NAME_RE],
    ["ssh host", h?.ssh, SSH_RE],
    ["domain", h?.domain, DOMAIN_RE],
    ["registry", h?.registry, REGISTRY_RE],
  ];
  for (const [label, value, re] of checks) {
    if (typeof value !== "string" || !re.test(value)) throw new Error(`Invalid ${label} "${value}"`);
  }
  return { ssh: h.ssh, domain: h.domain, registry: h.registry };
}

const configPath = (home: string): string => path.join(home, ".dj", "config.json");

function readConfig(home: string): Record<string, unknown> {
  const file = configPath(home);
  if (!fs.existsSync(file)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    return parsed;
  } catch {
    throw new Error(`Can't read ${file}. Fix or delete it.`);
  }
}

export function readHosts(home: string): Hosts {
  const saved = (readConfig(home).deployHosts ?? {}) as Hosts;
  return Object.fromEntries(Object.entries(saved).map(([name, h]) => [name, validateHost(name, h)]));
}

export function writeHost(home: string, name: string, host: HostConfig): void {
  // `deploy` held the retired bt-deploy targets. Nothing reads it any more.
  const { deploy: _retired, ...config } = readConfig(home);
  const next = { ...config, deployHosts: { ...readHosts(home), [name]: validateHost(name, host) } };
  const file = configPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(next, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function pickHost(hosts: Hosts, name?: string): Host {
  const names = Object.keys(hosts);
  if (names.length === 0) {
    throw new Error("No deploy host yet. Run: dj deploy host add <name> --ssh <host> --domain <domain> --registry <host:port>");
  }
  if (!name && names.length > 1) throw new Error(`Choose a host with --host: ${names.join(", ")}`);
  const picked = name ?? names[0];
  if (!Object.hasOwn(hosts, picked)) throw new Error(`No host "${picked}". Known hosts: ${names.join(", ")}`);
  return { name: picked, ...hosts[picked] };
}
