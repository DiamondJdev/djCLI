import { execFileSync, spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { repoKey } from "./config.js";

export type Mount = { type: string; source?: string; target: string; read_only?: boolean };
export type Service = {
  build?: { context: string; dockerfile?: string; target?: string };
  image?: string;
  platform?: string;
  environment?: Record<string, string | null>;
  ports?: { target: number }[];
  volumes?: Mount[];
  depends_on?: Record<string, { condition?: string }>;
  healthcheck?: { test?: string[]; interval?: string; timeout?: string; retries?: number; disable?: boolean };
  command?: string[] | null;
  entrypoint?: string[] | null;
  mem_limit?: string;
};
/** The parts dj reads from `docker compose config --format json`, which has already checked the file. */
export type ComposeConfig = {
  name: string;
  services?: Record<string, Service>;
  volumes?: Record<string, unknown>;
  "x-dj"?: { name?: string; public?: string; port?: number };
};
export type Project = {
  name: string;
  services: Record<string, Service>;
  /** The service that gets the web address. `problem` says why dj can't tell. */
  web: { service: string; port: number } | { problem: string };
};

const BASE_FILES = ["compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"];
export const OVERRIDE_FILE = "compose.deploy.yaml";
const LABEL_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
const MAX_NAME = 50;
const MAX_FILE_BYTES = 100_000;
const RESERVED = /^(default|kube-.*)$/;
/** Service keys dj understands, or can drop without changing how the app behaves on the server. */
const SUPPORTED = new Set([
  "build", "image", "platform", "environment", "env_file", "ports", "expose", "volumes", "depends_on",
  "healthcheck", "command", "entrypoint", "mem_limit", "restart", "networks", "container_name", "labels", "profiles",
]);

const isEmpty = (v: unknown): boolean =>
  v === null || v === undefined || v === false || (typeof v === "object" && Object.keys(v).length === 0);

/** `docker compose config` doubles every $ so its output can be read again. Undo that for the values we ship. */
function unescapeDollars<T>(value: T): T {
  if (typeof value === "string") return value.split("$$").join("$") as T;
  if (Array.isArray(value)) return value.map(unescapeDollars) as T;
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unescapeDollars(v)])) as T;
}

/** `raw` is safe to hand back to docker compose. Everything else uses the unescaped `config`. */
export function loadCompose(dir: string): { raw: ComposeConfig; config: ComposeConfig } {
  const base = BASE_FILES.find((f) => fs.existsSync(path.join(dir, f)));
  if (!base) throw new Error(`No compose file in ${dir}. Run dj deploy from the folder that has compose.yaml.`);
  const files = [base, ...(fs.existsSync(path.join(dir, OVERRIDE_FILE)) ? [OVERRIDE_FILE] : [])];
  const r = spawnSync("docker", ["compose", ...files.flatMap((f) => ["-f", f]), "config", "--format", "json"], {
    cwd: dir,
    encoding: "utf-8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (r.error) throw new Error("Can't run docker. Install Docker Desktop.");
  if (r.status !== 0) throw new Error(`docker compose can't read ${files.join(" + ")}:\n${r.stderr.trim()}`);
  const raw = JSON.parse(r.stdout) as ComposeConfig;
  return { raw, config: unescapeDollars(raw) };
}

function pickWeb(services: Record<string, Service>, x: NonNullable<ComposeConfig["x-dj"]>): Project["web"] {
  const candidates = Object.keys(services).filter((n) => services[n].build && services[n].ports?.length);
  const service = x.public ?? (candidates.length === 1 ? candidates[0] : undefined);
  if (!service) {
    const found = candidates.length ? candidates.join(", ") : "no built service has ports";
    return { problem: `Can't tell which service is public (${found}). Set x-dj.public in ${OVERRIDE_FILE}.` };
  }
  if (!Object.hasOwn(services, service)) return { problem: `x-dj.public names "${service}", which is not a service.` };
  const ports = [...new Set((services[service].ports ?? []).map((p) => p.target))];
  if (x.port !== undefined) {
    return ports.includes(x.port) ? { service, port: x.port } : { problem: `x-dj.port ${x.port} is not one of ${service}'s ports.` };
  }
  if (ports.length === 1) return { service, port: ports[0] };
  return { problem: `Can't tell which port of ${service} is public (${ports.join(", ") || "none"}). Set x-dj.port in ${OVERRIDE_FILE}.` };
}

export function toProject(config: ComposeConfig): Project {
  const x = config["x-dj"] ?? {};
  const services = config.services ?? {};
  return { name: x.name ?? config.name, services, web: pickWeb(services, x) };
}

function mountProblem(m: Mount): string | null {
  if (m.type === "volume") return m.source ? null : `anonymous volume ${m.target}`;
  if (m.type !== "bind" || !m.source) return `${m.type} mount ${m.target}`;
  const stat = m.read_only ? fs.statSync(m.source, { throwIfNoEntry: false }) : undefined;
  if (!m.read_only || !stat?.isFile()) return `bind mount ${m.target} (only read-only single files can be shipped)`;
  return stat.size > MAX_FILE_BYTES ? `bind mount ${m.target} is over ${MAX_FILE_BYTES / 1000} KB` : null;
}

function checkService(name: string, s: Service, arch?: string): string[] {
  const unsupported = Object.entries(s).filter(([k, v]) => !SUPPORTED.has(k) && !isEmpty(v)).map(([k]) => k);
  const oneShot = Object.entries(s.depends_on ?? {}).filter(([, d]) => d.condition === "service_completed_successfully");
  const mounts = (s.volumes ?? []).map(mountProblem).filter((p) => p !== null);
  return [
    ...(LABEL_RE.test(name) && name.length <= MAX_NAME ? [] : [`${name}: use only lowercase letters, digits and hyphens in the service name`]),
    ...unsupported.map((k) => `${name}: "${k}" is not supported`),
    ...(s.build?.target === "dev" ? [`${name}: builds the "dev" target. Set a production target in ${OVERRIDE_FILE}`] : []),
    ...(arch && s.platform && s.platform !== `linux/${arch}` ? [`${name}: is pinned to ${s.platform}, but the host is linux/${arch}`] : []),
    ...mounts.map((p) => `${name}: ${p}. Clear it with "volumes: !reset []" or "!override" in ${OVERRIDE_FILE}`),
    ...oneShot.map(([dep]) => `${dep}: one-shot services aren't supported. Run that step in ${name}'s command`),
  ];
}

/** Every reason this project can't be deployed, so an agent can fix them in one pass. */
export function checkProject(p: Project, arch?: string): string[] {
  if (Object.keys(p.services).length === 0) return ["The compose file has no services outside a profile."];
  const badName = !LABEL_RE.test(p.name) || p.name.length > MAX_NAME || RESERVED.test(p.name);
  return [
    ...(badName ? [`"${p.name}" can't be a project name. Set x-dj.name in ${OVERRIDE_FILE} to lowercase letters, digits and hyphens`] : []),
    ...("problem" in p.web ? [p.web.problem] : []),
    ...Object.entries(p.services).flatMap(([name, s]) => checkService(name, s, arch)),
  ];
}

/** Identifies the project on the host, so two folders with the same name can't overwrite each other. */
export function projectSource(dir: string): string {
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", dir, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    return `${repoKey(git("remote", "get-url", "origin"))}/${git("rev-parse", "--show-prefix")}`.replace(/\/+$/, "");
  } catch {
    return `local:${fs.realpathSync(dir)}`;
  }
}
