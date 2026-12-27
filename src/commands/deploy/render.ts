import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { type Mount, type Project, type Service, volumeName } from "./compose.js";

export type Item = {
  apiVersion: string;
  kind: string;
  metadata: { name: string; namespace?: string; labels?: Record<string, string>; annotations?: Record<string, string> };
  spec?: unknown;
  data?: Record<string, string>;
  stringData?: Record<string, string>;
};
export type Release = { id: string; url: string; host: string; stages: string[][]; startSeconds: Record<string, number>; items: Item[] };
export type RenderOptions = { domain: string; node: string; images: Record<string, string> };

export const PROJECT_LABEL = "dj.dev/project";
export const RELEASE_LABEL = "dj.dev/release";
export const SPEC_LABEL = "dj.dev/spec";
export const SOURCE_ANNOTATION = "dj.dev/source";
/** The Service the web address points at. Separate from the per-service names, so it can switch last. */
export const WEB_SERVICE = "dj-web";
const VOLUME_SIZE = "5Gi";
const MB = 1024 * 1024;
const DEFAULT_MEMORY = 512 * MB;
const MEMORY_REQUEST = 128 * MB;
/** Without a healthcheck, a service has to stay up this long to count as started. */
const STEADY_SECONDS = 10;
const MAX_PROBE_PERIOD = 10;

const hash = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 10);
/** Kubernetes expands $(VAR) and $$ in commands. Compose doesn't. */
const literal = (args: string[]): string[] => args.map((a) => a.split("$").join("$$"));

const UNIT_SECONDS: Record<string, number> = { h: 3600, m: 60, s: 1, ms: 0.001 };
function seconds(duration: string | undefined, fallback: number): number {
  const parts = [...(duration ?? "").matchAll(/([\d.]+)(ms|h|m|s)/g)];
  return parts.length ? Math.max(1, Math.ceil(parts.reduce((sum, [, n, unit]) => sum + Number(n) * UNIT_SECONDS[unit], 0))) : fallback;
}

function readinessProbe(s: Service, webPort?: number): object | undefined {
  const [kind, ...rest] = s.healthcheck?.disable ? [] : (s.healthcheck?.test ?? []);
  if (kind === "CMD" || kind === "CMD-SHELL") {
    return {
      exec: { command: kind === "CMD-SHELL" ? ["sh", "-c", rest[0]] : rest },
      periodSeconds: Math.min(MAX_PROBE_PERIOD, seconds(s.healthcheck?.interval, MAX_PROBE_PERIOD)),
      timeoutSeconds: seconds(s.healthcheck?.timeout, 5),
      failureThreshold: s.healthcheck?.retries ?? 3,
    };
  }
  return webPort ? { tcpSocket: { port: webPort }, periodSeconds: 2 } : undefined;
}

type Rendered = { volume: object; mount: object; item?: Item };

function renderMount(service: string, m: Mount): Rendered {
  if (m.type === "volume") {
    const name = volumeName(m.source!);
    return { volume: { name, persistentVolumeClaim: { claimName: name } }, mount: { name, mountPath: m.target, readOnly: Boolean(m.read_only) } };
  }
  const file = path.posix.basename(m.target);
  const data = { [file]: fs.readFileSync(m.source!).toString("base64") };
  const name = `${service}-${hash([m.target, data])}`;
  return {
    volume: { name, secret: { secretName: name, defaultMode: 0o755 } },
    mount: { name, mountPath: m.target, subPath: file, readOnly: true },
    item: { apiVersion: "v1", kind: "Secret", metadata: { name }, data },
  };
}

function renderService(name: string, s: Service, webPort: number | undefined, dependencies: string[], opts: RenderOptions): Item[] {
  const env = Object.fromEntries(Object.entries(s.environment ?? {}).flatMap(([k, v]) => (v === null ? [] : [[k, String(v)]])));
  // Named after its content: a changed value restarts the pod, and the old release keeps its own copy.
  const secret: Item = { apiVersion: "v1", kind: "Secret", metadata: { name: `${name}-env-${hash(env)}` }, stringData: env };
  const mounts = (s.volumes ?? []).map((m) => renderMount(name, m));
  const probe = readinessProbe(s, webPort);
  const memory = s.mem_limit ? Number(s.mem_limit) : DEFAULT_MEMORY;
  // An empty entrypoint clears the image's own, so the command takes its place.
  const [command, args] = s.entrypoint?.length === 0 ? [s.command, null] : [s.entrypoint, s.command];
  const container = {
    name,
    image: opts.images[name] ?? s.image,
    envFrom: [{ secretRef: { name: secret.metadata.name } }],
    volumeMounts: mounts.map((m) => m.mount),
    resources: { requests: { memory: String(Math.min(memory, MEMORY_REQUEST)), cpu: "50m" }, limits: { memory: String(memory) } },
    ...(command?.length ? { command: literal(command) } : {}),
    ...(args?.length ? { args: literal(args) } : {}),
    ...(probe ? { readinessProbe: probe } : {}),
  };
  const podSpec = {
    // Images and volumes live on the machine dj checked, so pods stay on it.
    nodeSelector: { "kubernetes.io/hostname": opts.node },
    automountServiceAccountToken: false,
    enableServiceLinks: false,
    containers: [container],
    volumes: [...new Map(mounts.map((m) => [JSON.stringify(m.volume), m.volume])).values()],
  };
  const hasVolume = (s.volumes ?? []).some((m) => m.type === "volume");
  return [
    secret,
    ...mounts.flatMap((m) => (m.item ? [m.item] : [])),
    {
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: { name },
      spec: {
        replicas: 1,
        revisionHistoryLimit: 1,
        ...(probe && "exec" in probe ? {} : { minReadySeconds: STEADY_SECONDS }),
        // Both spelled out: Kubernetes won't switch to Recreate while default rollingUpdate values that dj didn't set remain.
        strategy: hasVolume ? { type: "Recreate" } : { type: "RollingUpdate", rollingUpdate: { maxSurge: 1, maxUnavailable: 0 } },
        selector: { matchLabels: { app: name } },
        template: { metadata: { labels: { app: name, [SPEC_LABEL]: hash([podSpec, dependencies]) } }, spec: podSpec },
      },
    },
    {
      // Headless: the name resolves to the pod, so any port works between services, as in compose.
      apiVersion: "v1",
      kind: "Service",
      metadata: { name },
      spec: { clusterIP: "None", selector: { app: name } },
    },
  ];
}

function claims(p: Project): Item[] {
  const sources = Object.values(p.services).flatMap((s) => (s.volumes ?? []).filter((m) => m.type === "volume").map((m) => volumeName(m.source!)));
  return [...new Set(sources)].map((name) => ({
    apiVersion: "v1",
    kind: "PersistentVolumeClaim",
    metadata: { name },
    spec: { accessModes: ["ReadWriteOnce"], resources: { requests: { storage: VOLUME_SIZE } } },
  }));
}

const networkPolicy: Item = {
  apiVersion: "networking.k8s.io/v1",
  kind: "NetworkPolicy",
  metadata: { name: "project-only" },
  spec: {
    podSelector: {},
    policyTypes: ["Ingress"],
    ingress: [{ from: [{ podSelector: {} }, { namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } } }] }],
  },
};

/** In start order, so each service knows the version of what it depends on and restarts when that changes:
 *  a program such as nginx keeps using the address it looked up at start. */
function renderServices(p: Project, stages: string[][], web: { service: string; port: number }, opts: RenderOptions): Item[] {
  const versions = new Map<string, string>();
  return stages.flat().flatMap((name) => {
    const s = p.services[name];
    const dependencies = Object.keys(s.depends_on ?? {}).sort().map((d) => versions.get(d) ?? "");
    const items = renderService(name, s, name === web.service ? web.port : undefined, dependencies, opts);
    versions.set(name, hash(items.map((i) => i.spec)));
    return items;
  });
}

const webService = (web: { service: string; port: number }): Item => ({
  apiVersion: "v1",
  kind: "Service",
  metadata: { name: WEB_SERVICE },
  spec: { selector: { app: web.service }, ports: [{ port: web.port }] },
});

const ingress = (name: string, host: string, web: { service: string; port: number }): Item => ({
  apiVersion: "networking.k8s.io/v1",
  kind: "Ingress",
  metadata: { name },
  spec: {
    ingressClassName: "traefik",
    rules: [{ host, http: { paths: [{ path: "/", pathType: "Prefix", backend: { service: { name: WEB_SERVICE, port: { number: web.port } } } }] } }],
  },
});

/** Groups services so each one starts after everything in its depends_on. */
function startOrder(services: Record<string, Service>): string[][] {
  const stages: string[][] = [];
  let left = Object.keys(services);
  while (left.length) {
    const ready = left.filter((n) => !Object.keys(services[n].depends_on ?? {}).some((d) => left.includes(d)));
    if (!ready.length) throw new Error(`depends_on loops between ${left.join(", ")}`);
    stages.push(ready);
    left = left.filter((n) => !ready.includes(n));
  }
  return stages;
}

/** Kept out of releases: going back to an old release must not change who owns the project. */
export const namespaceFor = (name: string, source: string): Item => ({
  apiVersion: "v1",
  kind: "Namespace",
  metadata: {
    name,
    labels: { [PROJECT_LABEL]: name, "pod-security.kubernetes.io/enforce": "baseline" },
    annotations: { [SOURCE_ANNOTATION]: source },
  },
});

/** Turns a project that passed checkProject into the Kubernetes objects of one release. */
export function render(p: Project, opts: RenderOptions): Release {
  if ("problem" in p.web) throw new Error(p.web.problem);
  const web = p.web;
  const stages = startOrder(p.services);
  const host = `${p.name}.${opts.domain}`;
  const body = [
    networkPolicy,
    ...claims(p),
    ...renderServices(p, stages, web, opts),
    webService(web),
    ingress(p.name, host, web),
  ];
  const id = hash(body);
  const labels = { [PROJECT_LABEL]: p.name, [RELEASE_LABEL]: id };
  const items = body.map((i) => ({ ...i, metadata: { ...i.metadata, namespace: p.name, labels } }));
  const startSeconds = Object.fromEntries(Object.entries(p.services).map(([name, s]) => [name, seconds(s.healthcheck?.start_period, 0)]));
  return { id, url: `https://${host}`, host, stages, startSeconds, items };
}
