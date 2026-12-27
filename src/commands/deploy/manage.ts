import chalk from "chalk";
import { getJson, kubectl } from "./cluster.js";
import { loadCompose, projectSource, toProject } from "./compose.js";
import type { Host } from "./config.js";
import { checkOwnership } from "./doctor.js";
import { activate, currentRelease, previousRelease, recordRelease, type StoredRelease } from "./rollout.js";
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
  const { name, current } = deployed(host, dir);
  const target = service ? [`deployment/${service}`] : ["-l", "app", "--prefix", "--max-log-requests=50"];
  if (service?.startsWith("-") || (service && current && !current.stages.flat().includes(service))) {
    throw new Error(`No service "${service}". Services: ${current?.stages.flat().join(", ") ?? "unknown"}`);
  }
  process.stdout.write(kubectl(host, ["logs", "-n", name, ...target, `--tail=${tail}`]));
}

export async function rollback(host: Host, dir: string): Promise<void> {
  const { name, current } = deployed(host, dir);
  const previous = previousRelease(host, name);
  if (!previous || !current) throw new Error(`${name} has no earlier release to go back to.`);
  const result = await activate(host, name, previous, (m) => console.log(chalk.dim(m)));
  if (result.state === "failed") throw new Error(`Release ${previous.id} didn't start: ${result.service} ${result.reason}. Run: dj deploy logs`);
  recordRelease(host, name, previous, current);
  console.log(chalk.green(`Release ${previous.id} (from ${previous.at}) is live: ${previous.url}`));
  console.log(chalk.dim("Data in volumes and databases was not rolled back."));
}

export function down(host: Host, dir: string, deleteData: boolean): void {
  const { name } = deployed(host, dir);
  const volumes = getJson<{ items: { metadata: { name: string } }[] }>(host, ["pvc", "-n", name])?.items.map((v) => v.metadata.name) ?? [];
  if (deleteData || volumes.length === 0) {
    kubectl(host, ["delete", "namespace", name]);
    console.log(`Removed ${name}${volumes.length ? ` and its data (${volumes.join(", ")})` : ""} from ${host.name}.`);
    return;
  }
  kubectl(host, ["delete", "deployment,service,ingress,configmap,secret,networkpolicy", "-n", name, "--all"]);
  console.log(`Stopped ${name}. Its data is kept (${volumes.join(", ")}). "dj deploy up" brings it back, "dj deploy down --delete-data" erases it.`);
}
