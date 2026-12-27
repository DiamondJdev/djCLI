import { spawnSync } from "child_process";
import { createHash } from "crypto";
import chalk from "chalk";
import type { ComposeConfig } from "./compose.js";
import type { Host } from "./config.js";
import { diagnose, hasFailure, isUnrouted, printSections } from "./doctor.js";
import { render } from "./render.js";
import { currentRelease, recordRelease, replaceRelease } from "./rollout.js";

const URL_TRIES = 10;
const URL_WAIT_MS = 3000;

function docker(args: string[], opts: { input?: string } = {}): void {
  const r = spawnSync("docker", args, { stdio: [opts.input === undefined ? "ignore" : "pipe", "inherit", "inherit"], ...opts });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`docker ${args[0]} failed. Nothing on the host changed.`);
}

/** The tag comes from the image's content. Its id also covers build times, so it changes on every build. */
export function contentTag(image: { Config: unknown; RootFS: unknown }): string {
  return createHash("sha256").update(JSON.stringify([image.Config, image.RootFS])).digest("hex").slice(0, 12);
}

function inspectImage(image: string): { tag: string; arch: string } {
  const r = spawnSync("docker", ["image", "inspect", image], { encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`docker can't find ${image} after building it`);
  const [found] = JSON.parse(r.stdout);
  return { tag: contentTag(found), arch: found.Architecture };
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
  docker(["compose", "-p", `dj-${name}`, "-f", "-", "build"], { input: file });
  return Object.fromEntries(
    built.map(([service]) => {
      const { tag, arch: got } = inspectImage(`${repository(service)}:build`);
      if (got !== arch) throw new Error(`${service} was built for ${got}, but ${host.name} needs ${arch}`);
      const image = `${repository(service)}:${tag}`;
      docker(["tag", `${repository(service)}:build`, image]);
      docker(["push", "--quiet", image]);
      return [service, image];
    }),
  );
}

export async function urlStatus(url: string): Promise<{ up: boolean; detail: string }> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000), redirect: "manual" });
    const unrouted = await isUnrouted(res);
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
  await replaceRelease(host, project.name, release, last, log);
  // Deploying the same release twice must not lose the one to roll back to.
  if (last?.id !== release.id) recordRelease(host, project.name, { ...release, at: new Date().toISOString() }, last);
  await waitForUrl(release.url);
  console.log(chalk.green(`Live: ${release.url} (release ${release.id})`));
}
