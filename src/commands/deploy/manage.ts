import chalk from "chalk";
import { getJson, kubectl, remote } from "./cluster.js";
import { loadCompose, projectSource, toProject } from "./compose.js";
import type { Host } from "./config.js";
import { checkOwnership } from "./doctor.js";
import { currentRelease, previousRelease, recordRelease, replaceRelease, type StoredRelease } from "./rollout.js";
import { urlStatus } from "./up.js";

/** The deployed project for this folder. Refuses one that was deployed from somewhere else. */
function deployed(host: Host, dir: string): { name: string; current: StoredRelease | null } {
  const { name } = toProject(loadCompose(dir).config);
  const problem = checkOwnership(host, name, projectSource(dir));
  if (problem) throw new Error(problem);
  if (!getJson(host, ["namespace", name])) throw new Error(`${name} isn't deployed on ${host.name}. Run: dj deploy up`);
  return { name, current: currentRelease(host, name) };
}

export async function status(host: Host, dir: string): Promise<void> {
  const { name, current } = deployed(host, dir);
  if (current) {
    const web = await urlStatus(current.url);
    console.log(`${current.url} ${web.up ? chalk.green(`up (${web.detail})`) : chalk.red(`down (${web.detail})`)}`);
    console.log(`Release ${current.id}, deployed ${current.at}`);
    if (!web.up) process.exitCode = 1;
  } else {
    console.log("No release has finished yet.");
    process.exitCode = 1;
  }
  console.log(kubectl(host, ["get", "pods", "-n", name]).trim());
}

export function logs(host: Host, dir: string, service: string | undefined, tail: number): void {
  const { name } = deployed(host, dir);
  const pods = getJson<{ items: { metadata: { name: string; labels?: Record<string, string> } }[] }>(host, ["pods", "-n", name])?.items ?? [];
  const services = [...new Set(pods.map((p) => p.metadata.labels?.app))].join(", ");
  const wanted = pods.filter((p) => !service || p.metadata.labels?.app === service);
  if (wanted.length === 0) throw new Error(service ? `No containers for "${service}". Running services: ${services || "none"}` : `${name} has no containers.`);
  for (const pod of wanted) {
    // One at a time: a container that hasn't started must not hide the others.
    const r = remote(host, ["sudo", "-n", "k3s", "kubectl", "logs", "-n", name, pod.metadata.name, `--tail=${tail}`]);
    console.log(chalk.bold(`== ${pod.metadata.name}`));
    process.stdout.write(r.stdout);
    if (r.status !== 0) console.log(chalk.yellow(r.stderr.trim()));
  }
}

export async function rollback(host: Host, dir: string): Promise<void> {
  const { name, current } = deployed(host, dir);
  const previous = previousRelease(host, name);
  if (!previous || !current) throw new Error(`${name} has no earlier release to go back to.`);
  await replaceRelease(host, name, previous, current, (m) => console.log(chalk.dim(m)));
  recordRelease(host, name, previous, current);
  console.log(chalk.green(`Release ${previous.id} (from ${previous.at}) is live: ${previous.url}`));
  console.log(chalk.dim("Data in volumes and databases was not rolled back."));
}

export function down(host: Host, dir: string, deleteData: boolean): void {
  const { name } = deployed(host, dir);
  const volumes = getJson<{ items: { metadata: { name: string } }[] }>(host, ["pvc", "-n", name])?.items.map((v) => v.metadata.name) ?? [];
  if (deleteData || volumes.length === 0) {
    console.log(chalk.dim(`Removing ${name}. This can take a minute or two ...`));
    kubectl(host, ["delete", "namespace", name, "--ignore-not-found"]);
    console.log(`Removed ${name}${volumes.length ? ` and its data (${volumes.join(", ")})` : ""} from ${host.name}.`);
    return;
  }
  kubectl(host, ["delete", "deployment,service,ingress,secret,networkpolicy", "-n", name, "--all"]);
  console.log(`Stopped ${name}. Its data is kept (${volumes.join(", ")}). "dj deploy up" brings it back, "dj deploy down --delete-data" erases it.`);
}
