import { type Host } from "./config.js";
import { getJson, kubectl, UnreachableError } from "./cluster.js";
import { type Item, PROJECT_LABEL, type Release, RELEASE_LABEL, SPEC_LABEL, WEB_SERVICE } from "./render.js";

type KubeObject = {
  kind: string;
  metadata: { name: string; generation?: number; labels?: Record<string, string> };
  spec?: { template?: { metadata?: { labels?: Record<string, string> } } };
  status?: {
    observedGeneration?: number;
    replicas?: number;
    updatedReplicas?: number;
    availableReplicas?: number;
    containerStatuses?: ContainerStatus[];
  };
};
type ContainerStatus = {
  ready: boolean;
  restartCount: number;
  state?: { waiting?: { reason?: string; message?: string }; running?: object };
};
export type RolloutState =
  | { state: "ready" }
  | { state: "waiting"; running: string[] }
  | { state: "failed"; service: string; reason: string };
export type StoredRelease = Release & { at: string };

const MAX_RESTARTS = 3;
const FATAL_REASONS = new Set(["ImagePullBackOff", "InvalidImageName", "CreateContainerConfigError", "CreateContainerError"]);
const POLL_MS = 2000;
/** The Pi took 3m49s to pull a 0.73 GB image, so downloads get a long limit and starting gets a short one. */
const PULL_LIMIT_MS = 10 * 60_000;
const START_LIMIT_MS = 2 * 60_000;
const PRUNED_KINDS = "deployment,service,secret,ingress";
const FAILURE_LOG_LINES = 30;
const CURRENT = "dj-release-current";
const PREVIOUS = "dj-release-previous";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function isReady(d: KubeObject | undefined): boolean {
  const s = d?.status;
  return Boolean(s && s.observedGeneration === d.metadata.generation && s.replicas === 1 && s.updatedReplicas === 1 && s.availableReplicas === 1);
}

function failure(status: ContainerStatus): string | null {
  const waiting = status.state?.waiting;
  if (waiting?.reason && FATAL_REASONS.has(waiting.reason)) return `${waiting.reason}: ${waiting.message ?? ""}`.trim();
  return !status.ready && status.restartCount >= MAX_RESTARTS ? "keeps crashing" : null;
}

/** Looks only at pods of the version being rolled out: an older release may still be crashing next to it. */
export function rolloutState(objects: KubeObject[], services: string[]): RolloutState {
  const deployment = (name: string) => objects.find((o) => o.kind === "Deployment" && o.metadata.name === name);
  const unready = services.filter((name) => !isReady(deployment(name)));
  if (unready.length === 0) return { state: "ready" };
  const containers = unready.flatMap((service) => {
    const spec = deployment(service)?.spec?.template?.metadata?.labels?.[SPEC_LABEL];
    return objects
      .filter((o) => o.kind === "Pod" && o.metadata.labels?.app === service && o.metadata.labels?.[SPEC_LABEL] === spec)
      .flatMap((o) => (o.status?.containerStatuses ?? []).map((status) => ({ service, status })));
  });
  for (const { service, status } of containers) {
    const reason = failure(status);
    if (reason) return { state: "failed", service, reason };
  }
  return { state: "waiting", running: containers.filter((c) => c.status.state?.running).map((c) => c.service) };
}

async function waitFor(host: Host, project: string, services: string[], startSeconds: Record<string, number>): Promise<Exclude<RolloutState, { state: "waiting" }>> {
  const began = Date.now();
  const limitMs = (service: string) => START_LIMIT_MS + startSeconds[service] * 1000;
  let runningSince: Record<string, number> = {};
  while (Date.now() - began < PULL_LIMIT_MS) {
    try {
      const list = getJson<{ items: KubeObject[] }>(host, ["deployment,pod", "-n", project]);
      const now = rolloutState(list?.items ?? [], services);
      if (now.state !== "waiting") return now;
      runningSince = Object.fromEntries(now.running.map((s) => [s, runningSince[s] ?? Date.now()]));
      const stuck = now.running.find((s) => Date.now() - runningSince[s] > limitMs(s));
      if (stuck) return { state: "failed", service: stuck, reason: `didn't become ready within ${Math.round(limitMs(stuck) / 1000)} seconds of starting. If it needs longer, set healthcheck.start_period` };
    } catch (err) {
      if (!(err instanceof UnreachableError)) throw err; // a dropped connection doesn't stop the rollout
    }
    await sleep(POLL_MS);
  }
  return { state: "failed", service: services[0], reason: `didn't start within ${PULL_LIMIT_MS / 60_000} minutes` };
}

export function apply(host: Host, items: Item[], namespace?: string): void {
  if (items.length === 0) return;
  const list = JSON.stringify({ apiVersion: "v1", kind: "List", items });
  // With -n, kubectl refuses any object that names another namespace.
  kubectl(host, ["apply", "--server-side", "--force-conflicts", "--field-manager=dj", ...(namespace ? ["-n", namespace] : []), "-f", "-"], list);
}

/** Applies a release in start order, then removes what it no longer has. Volumes are never removed. */
async function activate(host: Host, project: string, r: Release, log: (message: string) => void): Promise<RolloutState> {
  const isPod = (i: Item) => i.kind === "Deployment";
  // Visitors stay on the old release until the new one runs.
  const isWeb = (i: Item) => i.kind === "Ingress" || i.metadata.name === WEB_SERVICE;
  apply(host, r.items.filter((i) => !isPod(i) && !isWeb(i)), project);
  for (const stage of r.stages) {
    log(`Starting ${stage.join(", ")} ...`);
    apply(host, r.items.filter((i) => isPod(i) && stage.includes(i.metadata.name)), project);
    const result = await waitFor(host, project, stage, r.startSeconds);
    if (result.state === "failed") return result;
  }
  apply(host, r.items.filter(isWeb), project);
  const old = `${PROJECT_LABEL}=${project},${RELEASE_LABEL}!=${r.id}`;
  kubectl(host, ["delete", PRUNED_KINDS, "-n", project, "-l", old, "--ignore-not-found"]);
  return { state: "ready" };
}

function failureLogs(host: Host, project: string, r: Release, service: string): string {
  const deployment = r.items.find((i) => i.kind === "Deployment" && i.metadata.name === service);
  const spec = (deployment?.spec as KubeObject["spec"])?.template?.metadata?.labels?.[SPEC_LABEL];
  try {
    return kubectl(host, ["logs", "-n", project, "-l", `app=${service},${SPEC_LABEL}=${spec}`, `--tail=${FAILURE_LOG_LINES}`]).trim();
  } catch (err) {
    return (err as Error).message;
  }
}

/** Runs activate and turns every way it can go wrong into one message, or null when the release is up. */
async function tryRelease(host: Host, project: string, r: Release, log: (message: string) => void): Promise<string | null> {
  try {
    const result = await activate(host, project, r, log);
    if (result.state !== "failed") return null;
    console.error(`${failureLogs(host, project, r, result.service)}\n`);
    return `${result.service} ${result.reason}.`;
  } catch (err) {
    return (err as Error).message;
  }
}

/** Switches a project to `next`. If that fails in any way, puts `live` back and throws. */
export async function replaceRelease(host: Host, project: string, next: Release, live: Release | null, log: (message: string) => void): Promise<void> {
  const problem = await tryRelease(host, project, next, log);
  if (!problem) return;
  if (!live) throw new Error(`${problem}\nNo release was live before, so nothing is live now. Fix it and run dj deploy up again.`);
  log(`Putting release ${live.id} back ...`);
  const again = await tryRelease(host, project, live, log);
  throw new Error(`${problem}\n${again ? `Release ${live.id} didn't come back either: ${again} Run: dj deploy status` : `Release ${live.id} is live again.`}`);
}

/** Releases hold env values, so they are stored as Secrets, which k3s can encrypt. */
function readRelease(host: Host, project: string, secret: string): StoredRelease | null {
  const found = getJson<{ data: { release: string } }>(host, ["secret", secret, "-n", project]);
  return found ? (JSON.parse(Buffer.from(found.data.release, "base64").toString("utf-8")) as StoredRelease) : null;
}

export const currentRelease = (host: Host, project: string) => readRelease(host, project, CURRENT);
export const previousRelease = (host: Host, project: string) => readRelease(host, project, PREVIOUS);

export function recordRelease(host: Host, project: string, next: StoredRelease, last: StoredRelease | null): void {
  const secret = (name: string, r: StoredRelease): Item => ({
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name, namespace: project },
    stringData: { release: JSON.stringify(r) },
  });
  apply(host, [secret(CURRENT, next), ...(last ? [secret(PREVIOUS, last)] : [])], project);
}
