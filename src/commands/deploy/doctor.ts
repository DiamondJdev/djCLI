import { spawnSync } from "child_process";
import chalk from "chalk";
import { compareVersions } from "../../utils/version.js";
import { type Check, c, printChecks } from "../doctor.js";
import { getJson, remote, UnreachableError } from "./cluster.js";
import { checkProject, type ComposeConfig, loadCompose, type Project, projectSource, toProject } from "./compose.js";
import type { Host } from "./config.js";
import { PROJECT_LABEL, SOURCE_ANNOTATION } from "./render.js";

const MIN_COMPOSE = "2.24.4"; // first version with !override; !reset is older
const WARN_DISK_GB = 5;
const FAIL_DISK_GB = 2;
const WARN_MEMORY_GB = 0.5;
const KB_PER_GB = 1024 * 1024;
const FETCH_TIMEOUT_MS = 8000;
/** What Traefik answers for a hostname no app uses. */
const TRAEFIK_404 = "404 page not found";

export type Probe = Record<string, string>;
export type Section = { title: string; checks: Check[] };
export type Facts = { node: string; arch: string };
export type Report = { sections: Section[]; facts?: Facts; project?: { raw: ComposeConfig; project: Project; source: string } };
type Named = { name: string; namespace?: string; labels?: Record<string, string>; annotations?: Record<string, string | undefined> };
export type NamespaceObject = { metadata: Named };
export type IngressObject = { metadata: Named; spec?: { rules?: { host?: string }[]; routes?: { match?: string }[] } };

/** One SSH call that only reads. $1 is the registry. It stops early when later answers would mean nothing. */
const PROBE_SCRIPT = `
yes() { if "$@" >/dev/null 2>&1; then echo yes; else echo no; fi; }
k() { sudo -n k3s kubectl "$@" 2>/dev/null; }
node=$(uname -n | tr A-Z a-z)
echo "node=$node"
sudo=$(yes sudo -n true); echo "sudo=$sudo"; [ "$sudo" = yes ] || exit 0
k3s=$(yes sudo -n k3s --version); echo "k3s=$k3s"; [ "$k3s" = yes ] || exit 0
api=no; k get --raw=/readyz >/dev/null && api=ok; echo "api=$api"; [ "$api" = ok ] || exit 0
echo "ready=$(k get node "$node" -o 'jsonpath={.status.conditions[?(@.type=="Ready")].status}')"
echo "disk_pressure=$(k get node "$node" -o 'jsonpath={.status.conditions[?(@.type=="DiskPressure")].status}')"
echo "arch=$(k get node "$node" -o 'jsonpath={.status.nodeInfo.architecture}')"
echo "traefik=$(yes sudo -n k3s kubectl get ingressclass traefik)"
echo "storage=$(k get storageclass -o 'jsonpath={.items[?(@.metadata.annotations.storageclass\\.kubernetes\\.io/is-default-class=="true")].metadata.name}')"
echo "registry=$(yes sudo -n grep -qF "$1" /etc/rancher/k3s/registries.yaml)"
echo "disk_kb=$(df -Pk /var/lib/rancher | awk 'NR==2 {print $4}')"
echo "mem_kb=$(awk '/^MemAvailable/ {print $2}' /proc/meminfo)"
`;

export const parseProbe = (out: string): Probe =>
  Object.fromEntries(out.split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));

const must = (good: boolean, name: string, okDetail: string, badDetail: string, fix: string): Check =>
  good ? c("ok", name, okDetail) : c("fail", name, badDetail, fix);

export function hostChecks(host: Host, p: Probe): Check[] {
  const sudo = must(p.sudo === "yes", "sudo", "works without a password", "needs a password", `Give the SSH user passwordless sudo on ${host.ssh}`);
  if (sudo.status === "fail") return [sudo];
  const k3s = must(
    p.k3s === "yes" && p.api === "ok", "k3s", "answering",
    p.k3s === "yes" ? "installed, but its API isn't ready" : "not installed",
    p.k3s === "yes" ? `On ${host.ssh}, read: sudo journalctl -u k3s -n 50` : `dj deploys to k3s servers only. Install k3s on ${host.ssh}`,
  );
  if (k3s.status === "fail") return [sudo, k3s];
  const freeGb = Number(p.disk_kb) / KB_PER_GB;
  const memoryGb = Number(p.mem_kb) / KB_PER_GB;
  const free = `${freeGb.toFixed(1)} GB free`;
  const freeUp = `Free space on ${host.ssh}. k3s keeps app images there`;
  return [
    sudo,
    k3s,
    must(p.ready === "True", "node", `${p.node} is Ready`, `${p.node} is ${p.ready ? "not Ready" : "not in the cluster"}`, `On ${host.ssh}, read: sudo k3s kubectl describe node ${p.node}`),
    must(p.traefik === "yes", "Traefik", "routes web traffic", "no traefik ingress class", "Turn on the Traefik that ships with k3s"),
    must(p.storage !== "", "storage", p.storage, "no default storage class", "Turn on the local-path storage that ships with k3s"),
    must(p.registry === "yes", "registry access", `k3s pulls from ${host.registry}`, `k3s doesn't know ${host.registry}`, `Add ${host.registry} to /etc/rancher/k3s/registries.yaml on ${host.ssh}`),
    p.disk_pressure === "True" || !(freeGb >= FAIL_DISK_GB)
      ? c("fail", "disk", free, freeUp)
      : c(freeGb < WARN_DISK_GB ? "warn" : "ok", "disk", free, freeUp),
    c(memoryGb >= WARN_MEMORY_GB ? "ok" : "warn", "memory", `${memoryGb.toFixed(1)} GB available`, `Stop an app on ${host.ssh}`),
  ];
}

export function composeVersionOk(version: string): boolean {
  const number = version.match(/\d+\.\d+\.\d+/)?.[0];
  return number !== undefined && compareVersions(number, MIN_COMPOSE) >= 0;
}

const run = (args: string[]) => {
  const r = spawnSync("docker", args, { encoding: "utf-8", timeout: 20_000 });
  return { ok: !r.error && r.status === 0, out: (r.stdout ?? "").trim() };
};

function localChecks(): Check[] {
  if (!run(["--version"]).ok) return [c("fail", "docker", "not found", "Install Docker Desktop")];
  const engine = run(["info", "--format", "{{.ServerVersion}}"]);
  const compose = run(["compose", "version", "--short"]).out;
  return [
    must(engine.ok && engine.out !== "", "docker", `running (${engine.out})`, "installed, but not running", "Start Docker Desktop: open -a Docker"),
    must(composeVersionOk(compose), "docker compose", compose, compose || "not found", `Update Docker Desktop. dj needs compose ${MIN_COMPOSE} or newer`),
  ];
}

/** True when the request reached Traefik and no app uses that hostname. */
export const isUnrouted = async (res: Response): Promise<boolean> => res.status === 404 && (await res.text()).trim() === TRAEFIK_404;

const get = (url: string) => fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), redirect: "manual" });

async function registryCheck(host: Host): Promise<Check> {
  // Docker also uses plain HTTP for a registry on this machine.
  const scheme = /^(localhost|127\.0\.0\.1)(:|$)/.test(host.registry) ? "http" : "https";
  const fix = "Connect this machine to the network the registry is on, such as Tailscale";
  try {
    const { status } = await get(`${scheme}://${host.registry}/v2/`);
    return must(status === 200, "registry", `${host.registry} answers`, `${host.registry} answered ${status}`, fix);
  } catch {
    return c("fail", "registry", `can't reach ${host.registry}`, fix);
  }
}

async function domainCheck(host: Host): Promise<Check> {
  const fix = `Point *.${host.domain} at this host's Traefik, or check this machine's internet connection`;
  try {
    const res = await get(`https://dj-doctor.${host.domain}/`);
    return must(await isUnrouted(res), "web address", `*.${host.domain} reaches Traefik`, `*.${host.domain} answered ${res.status}, not Traefik's 404`, fix);
  } catch {
    return c("fail", "web address", `can't reach *.${host.domain} over HTTPS`, fix);
  }
}

function probeHost(host: Host): { checks: Check[]; facts?: Facts } {
  try {
    const p = parseProbe(remote(host, ["sh", "-c", PROBE_SCRIPT, "sh", host.registry]).stdout);
    const checks = [c("ok", "ssh", `connected to ${host.ssh}`), ...hostChecks(host, p)];
    return p.node && p.arch ? { checks, facts: { node: p.node, arch: p.arch } } : { checks };
  } catch (err) {
    if (!(err instanceof UnreachableError)) throw err;
    return { checks: [c("fail", "ssh", err.message, `Check that "ssh ${host.ssh}" works and the machine is on`)] };
  }
}

/** Everything about the host and the path to it. Used before saving a host too. */
export async function checkHost(host: Host): Promise<{ section: Section; facts?: Facts }> {
  const { checks, facts } = probeHost(host);
  const network = await Promise.all([registryCheck(host), domainCheck(host)]);
  return { section: { title: `Host ${host.name}`, checks: [...checks, ...network] }, facts };
}

export function ownershipProblem(
  p: { name: string; host: string; source: string },
  namespace: NamespaceObject | null,
  ingresses: IngressObject[],
  adopt = false,
): string | null {
  const clash = ingresses.find((i) => i.metadata.namespace !== p.name && (i.spec?.rules?.some((r) => r.host === p.host) || i.spec?.routes?.some((r) => r.match?.includes(`\`${p.host}\``))));
  if (clash) return `${p.host} already belongs to ${clash.metadata.namespace}/${clash.metadata.name}. Set x-dj.name in compose.deploy.yaml to a free name`;
  if (!namespace) return null;
  if (namespace.metadata.labels?.[PROJECT_LABEL] !== p.name) {
    return `The namespace "${p.name}" exists and wasn't created by dj. Set x-dj.name in compose.deploy.yaml to a free name`;
  }
  const owner = namespace.metadata.annotations?.[SOURCE_ANNOTATION];
  if (owner === p.source || adopt) return null;
  return `"${p.name}" was deployed from ${owner}, not ${p.source}. Set x-dj.name in compose.deploy.yaml to a free name, or pass --adopt to "dj deploy up" if it's the same project`;
}

export function checkOwnership(host: Host, name: string, source: string, adopt = false): string | null {
  const namespace = getJson<NamespaceObject>(host, ["namespace", name]);
  // Traefik serves both kinds.
  const ingresses = ["ingress", "ingressroutes.traefik.io"].flatMap((kind) => getJson<{ items: IngressObject[] }>(host, [kind, "-A"])?.items ?? []);
  return ownershipProblem({ name, host: `${name}.${host.domain}`, source }, namespace, ingresses, adopt);
}

/** A name can also be taken outside the cluster, by its own DNS record or tunnel route. */
async function checkAddress(host: Host, name: string): Promise<string | null> {
  if (getJson(host, ["namespace", name])) return null; // ours: checkOwnership passed
  const url = `https://${name}.${host.domain}/`;
  try {
    const res = await get(url);
    return (await isUnrouted(res)) ? null : `${url} already answers (${res.status}). Set x-dj.name in compose.deploy.yaml to a free name`;
  } catch (err) {
    return `Can't check that ${url} is free: ${(err as Error).message}`;
  }
}

async function checkFolder(host: Host, dir: string, facts: Facts | undefined, adopt: boolean): Promise<Pick<Report, "project"> & { checks: Check[] }> {
  try {
    const { raw, config } = loadCompose(dir);
    const project = toProject(config);
    const source = projectSource(dir);
    const problems = checkProject(project, facts?.arch);
    if (problems.length) return { checks: problems.map((p) => c("fail", "compose", p)) };
    const taken = facts ? (checkOwnership(host, project.name, source, adopt) ?? (await checkAddress(host, project.name))) : null;
    if (taken) return { checks: [c("fail", "name", taken)] };
    const detail = facts ? `will be https://${project.name}.${host.domain}` : `${project.name}, not checked against the host`;
    return { checks: [c("ok", "compose", "can be deployed"), c(facts ? "ok" : "warn", "name", detail)], project: { raw, project, source } };
  } catch (err) {
    return { checks: [c("fail", "compose", (err as Error).message)] };
  }
}

/** The one answer to "would dj deploy work?". `dj deploy up` runs it first and stops on any failure. */
export async function diagnose(host: Host, dir: string | null, adopt = false): Promise<Report> {
  const local: Section = { title: "This machine", checks: localChecks() };
  const { section, facts } = await checkHost(host);
  if (dir === null) return { sections: [local, section], facts };
  const { checks, project } = await checkFolder(host, dir, facts, adopt);
  return { sections: [local, section, { title: "This project", checks }], facts, project };
}

export const hasFailure = (sections: Section[]): boolean => sections.some((s) => s.checks.some((k) => k.status === "fail"));

export function printSections(sections: Section[]): void {
  for (const s of sections) {
    console.log(chalk.bold(s.title));
    printChecks(s.checks);
  }
}
