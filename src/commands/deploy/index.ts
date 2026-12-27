import * as os from "os";
import { Command, InvalidArgumentError } from "commander";
import chalk from "chalk";
import { pickHost, readHosts, validateHost, writeHost } from "./config.js";
import { checkHost, diagnose, hasFailure, printSections } from "./doctor.js";
import { down, logs, rollback, status } from "./manage.js";
import { up } from "./up.js";

type HostOption = { host?: string };

const guarded =
  <A extends unknown[]>(fn: (...args: A) => Promise<void> | void) =>
  async (...args: A): Promise<void> => {
    try {
      await fn(...args);
    } catch (err) {
      console.error(chalk.red(`Error: ${(err as Error).message}`));
      process.exitCode = 1;
    }
  };

const hostFor = (o: HostOption) => pickHost(readHosts(os.homedir()), o.host);

function lineCount(value: string): number {
  if (!/^[1-9]\d{0,4}$/.test(value)) throw new InvalidArgumentError("Use a whole number from 1 to 99999.");
  return Number(value);
}

const doctorAction = guarded(async (o: HostOption & { project: boolean }) => {
  const { sections } = await diagnose(hostFor(o), o.project ? process.cwd() : null);
  printSections(sections);
  const accepted = !hasFailure(sections);
  console.log(accepted ? chalk.green("Ready: dj deploy up will be accepted.") : chalk.red("Not ready. Fix the ✖ lines above."));
  if (!accepted) process.exitCode = 1;
});

const hostAddAction = guarded(async (name: string, o: { ssh: string; domain: string; registry: string }) => {
  // Checked before ssh sees any of it.
  const config = validateHost(name, { ssh: o.ssh, domain: o.domain, registry: o.registry });
  const { section } = await checkHost({ name, ...config });
  printSections([section]);
  if (hasFailure([section])) throw new Error(`${name} was not saved. Fix the ✖ lines above.`);
  writeHost(os.homedir(), name, config);
  console.log(chalk.green(`Saved ${name}.`));
});

const hostListAction = guarded(() => {
  const hosts = Object.entries(readHosts(os.homedir()));
  for (const [name, h] of hosts) console.log(`${name}  ssh=${h.ssh}  domain=${h.domain}  registry=${h.registry}`);
  if (hosts.length === 0) console.log("No hosts. Add one with: dj deploy host add");
});

const HOST_FLAG = ["--host <name>", "host to use, when you have more than one"] as const;

export const deployCommand = new Command("deploy")
  .description("Host this folder's docker compose project on your own server")
  .allowExcessArguments(false);

deployCommand
  .command("doctor")
  .description("Check that this machine, the host and this project are ready to deploy")
  .option(...HOST_FLAG)
  .option("--no-project", "check only the machines, not this folder")
  .action(doctorAction);
deployCommand
  .command("up")
  .description("Build, ship and start this project, then print its web address")
  .option(...HOST_FLAG)
  .option("--dry-run", "check everything and list what would be created")
  .option("--adopt", "take over a project of the same name deployed from another folder or repo")
  .action(guarded((o: HostOption & { dryRun?: boolean; adopt?: boolean }) => up(hostFor(o), process.cwd(), o)));
deployCommand
  .command("status")
  .description("Show the live release, its address and its containers")
  .option(...HOST_FLAG)
  .action(guarded((o: HostOption) => status(hostFor(o), process.cwd())));
deployCommand
  .command("logs [service]")
  .description("Show recent logs of one service, or all of them")
  .option(...HOST_FLAG)
  .option("--tail <lines>", "lines per service", lineCount, 100)
  .action(guarded((service: string | undefined, o: HostOption & { tail: number }) => logs(hostFor(o), process.cwd(), service, o.tail)));
deployCommand
  .command("rollback")
  .description("Go back to the release before this one")
  .option(...HOST_FLAG)
  .action(guarded((o: HostOption) => rollback(hostFor(o), process.cwd())));
deployCommand
  .command("down")
  .description("Stop this project and keep its data")
  .option(...HOST_FLAG)
  .option("--delete-data", "also erase its volumes and databases for good")
  .action(guarded((o: HostOption & { deleteData?: boolean }) => down(hostFor(o), process.cwd(), Boolean(o.deleteData))));

const hostCommand = deployCommand.command("host").description("Add or list the servers dj can deploy to");
hostCommand
  .command("add <name>")
  .description("Check a k3s server and save it")
  .requiredOption("--ssh <host>", "SSH host with passwordless sudo")
  .requiredOption("--domain <domain>", "domain whose subdomains reach the server")
  .requiredOption("--registry <host:port>", "image registry this machine pushes to and the server pulls from")
  .action(hostAddAction);
hostCommand.command("list").description("List saved servers").action(hostListAction);
