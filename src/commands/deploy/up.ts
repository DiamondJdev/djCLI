import { spawnSync } from "child_process";
import chalk from "chalk";
import { kubectl } from "./cluster.js";
import type { ComposeConfig } from "./compose.js";
import type { Host } from "./config.js";
import { diagnose, hasFailure, printSections } from "./doctor.js";
import { render } from "./render.js";
import { activate, currentRelease, recordRelease } from "./rollout.js";

const URL_TRIES = 10;
const URL_WAIT_MS = 3000;
const FAILURE_LOG_LINES = 30;

function docker(args: string[], opts: { input?: string; env?: NodeJS.ProcessEnv } = {}): void {
  const r = spawnSync("docker", args, { stdio: [opts.input === undefined ? "ignore" : "pipe", "inherit", "inherit"], ...opts });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`docker ${args[0]} failed. Nothing on the host changed.`);
}

function inspectImage(image: string): { id: string; arch: string } {
  const r = spawnSync("docker", ["image", "inspect", "-f", "{{.Id}} {{.Architecture}}", image], { encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`docker can't find ${image} after building it`);
  const [id, arch] = r.stdout.trim().split(" ");
  return { id, arch };
}

/** Builds with compose itself, so build args, contexts and secrets work as they do locally. */
function buildAndPush(host: Host, name: string, raw: ComposeConfig, arch: string): Record<string, string> {
  const repository = (service: string) => `${host.registry}/dj/${name}-${service}`;
  const built = Object.entries(raw.services ?? {}).filter(([, s]) => s.build);
  if (built.length === 0) return {};
  const services = Object.fromEntries(
    built.map(([service, s]) => [service, { build: s.build, image: `${repository(service)}:build`, platform: `linux/${arch}` }]),
  );
  const file = JSON.stringify({ ...raw, services });
  docker(["compose", "-p", `dj-${name}`, "-f", "-", "build"], { input: file, env: { ...process.env, BUILDX_NO_DEFAULT_ATTESTATIONS: "1" } });
  return Object.fromEntries(
    built.map(([service]) => {
      const { id, arch: got } = inspectImage(`${repository(service)}:build`);
      if (got !== arch) throw new Error(`${service} was built for ${got}, but ${host.name} needs ${arch}`);
      // Tagged by content: building the same source again changes nothing on the host.
      const image = `${repository(service)}:${id.replace("sha256:", "").slice(0, 12)}`;
      docker(["tag", `${repository(service)}:build`, image]);
      docker(["push", "--quiet", image]);
      return [service, image];
    }),
  );
}

export async function urlStatus(url: string): Promise<{ up: boolean; detail: string }> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000), redirect: "manual" });
    const unrouted = res.status === 404 && (await res.text()).trim() === "404 page not found";
    return { up: res.status < 500 && !unrouted, detail: unrouted ? "404, not routed yet" : String(res.status) };
  } catch (err) {
    return { up: false, detail: (err as Error).message };
  }
}

async function waitForUrl(url: string): Promise<void> {
  let last = "";
  for (let i = 0; i < URL_TRIES; i++) {
    const { up, detail } = await urlStatus(url);
    if (up) return;
    last = detail;
    await new Promise((resolve) => setTimeout(resolve, URL_WAIT_MS));
  }
  throw new Error(`The app is running, but ${url} doesn't answer (${last}). Run: dj deploy doctor`);
}

function failureLogs(host: Host, project: string, service: string): string {
  try {
    return kubectl(host, ["logs", "-n", project, `deployment/${service}`, `--tail=${FAILURE_LOG_LINES}`]).trim();
  } catch (err) {
    return (err as Error).message;
  }
}

export async function up(host: Host, dir: string, opts: { dryRun?: boolean; adopt?: boolean }): Promise<void> {
  const log = (message: string) => console.log(chalk.dim(message));
  log(`Checking this machine, ${host.name} and the project ...`);
  const { sections, facts, project: loaded } = await diagnose(host, dir, opts.adopt);
  const notOk = sections.map((s) => ({ ...s, checks: s.checks.filter((k) => k.status !== "ok") })).filter((s) => s.checks.length);
  printSections(notOk);
  if (hasFailure(sections) || !facts || !loaded) throw new Error("Not deployed. Fix the ✖ lines above and run it again.");

  const { raw, project, source } = loaded;
  const base = { domain: host.domain, node: facts.node, source };
  if (opts.dryRun) {
    const { items, url } = render(project, { ...base, images: {} });
    console.log(`Would deploy ${url}\n${items.map((i) => `  ${i.kind} ${i.metadata.name}`).join("\n")}`);
    return;
  }

  const images = buildAndPush(host, project.name, raw, facts.arch);
  const release = render(project, { ...base, images });
  const last = currentRelease(host, project.name);
  const result = await activate(host, project.name, release, log);
  if (result.state === "failed") {
    console.error(`${failureLogs(host, project.name, result.service)}\n`);
    const failed = `${result.service} ${result.reason}.`;
    if (!last) throw new Error(`${failed} This was the first release, so nothing is live. Fix it and run dj deploy up again.`);
    log(`Putting release ${last.id} back ...`);
    const restored = await activate(host, project.name, last, log);
    throw new Error(`${failed} ${restored.state === "ready" ? `Release ${last.id} is live again.` : `Release ${last.id} didn't come back either. Run: dj deploy status`}`);
  }
  // Deploying the same release twice must not lose the one to roll back to.
  if (last?.id !== release.id) recordRelease(host, project.name, { ...release, at: new Date().toISOString() }, last);
  await waitForUrl(release.url);
  console.log(chalk.green(`Live: ${release.url} (release ${release.id})`));
}
