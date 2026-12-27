---
name: dj-deploy
description: Use when the user wants a project hosted, put online, given a web address on their own server, or redeployed; asks whether a deploy is live or why it failed; or wants to roll back or take a site down. Runs `dj deploy` to ship a docker compose project to a k3s server such as Firefly.
---

# Host a project with dj deploy

`dj deploy` takes a project that runs locally with docker compose and gives it an HTTPS address at `https://<name>.<domain>`. Run it from the folder that has the compose file.

## Permission

- Being asked to host or deploy a project is permission to run `dj deploy up` for that project. The address is public, so say so if the app has no login and shows private data.
- Always ask before `dj deploy down --delete-data`. It erases databases for good, and there are no backups.
- Ask before `--adopt`. It takes over an app that was deployed from another folder or repo.

## Deploy

1. Run `dj deploy doctor`. It only reads. It checks this machine, the host and this project, and exits 1 if a deploy would be refused.
   `dj deploy up --dry-run` runs the same checks and lists what it would create.
2. Fix every `✖` line. The line under it says how. Lines marked `⚠` don't block a deploy.
3. Run `dj deploy up`. It builds, ships, waits for the app to start and prints `Live: https://...`. Let it finish. A first deploy can take several minutes.
4. Open the printed address and check that the app works.

If a new release doesn't start, `dj` prints its logs and puts the last good release back.

## compose.deploy.yaml

Compose files are usually written for development. Don't change the original. Put production differences in `compose.deploy.yaml` next to it. Only `dj deploy` reads that file.

```yaml
x-dj:
  name: my-app        # address becomes my-app.<domain>
  public: api         # only when dj can't tell which service is the website
  port: 5200          # only when that service has several ports
services:
  api:
    build:
      target: prod    # a target that runs the built app, not a dev server
    command: !reset null
    volumes: !reset []            # no source code mounts
    environment:
      NODE_ENV: production
```

- Values from `env_file` and `environment` are sent as they are on this machine. Replace development values, such as `localhost` addresses, here.
- Never write a secret in this file. Keep it in the git-ignored env file and refer to it as `${NAME}`.
- Named volumes keep their data across deploys. Everything else a container writes is lost.
- A new named volume starts empty, even if the image has files in that folder.
- Read-only single files, such as a database init script, are shipped. Folders and writable mounts are not.
- Each service gets 512 MB of memory. Raise it with `mem_limit: 1g`.
- One-shot services, such as migrations, aren't supported. Run them in the app's `command` before it starts.
- A service gets 2 minutes to become ready. Set `healthcheck.start_period` if it needs longer, such as for migrations.
- The build runs on Linux, where file names are case-sensitive. An import that works on a Mac can fail there.

## Other commands

- `dj deploy status` shows whether the address answers, the live release and its containers.
- `dj deploy logs` shows recent logs. Add a service name, or `--tail 500`.
- `dj deploy rollback` goes back one release. It doesn't undo database changes.
- `dj deploy down` stops the project and keeps its data.
- `dj deploy host` manages servers. `dj deploy host list` shows them. To add one, ask the user for the values, never guess them:

```bash
dj deploy host add <name> --ssh <ssh-host> --domain <domain> --registry <host:port>
```

`host add` checks the server and doesn't save it if a deploy would fail. With several servers, pass `--host <name>` to the other commands. `dj deploy doctor --no-project` checks only the machines.

## Never

- Edit `~/.dj/config.json` by hand.
- Run `ssh`, `kubectl` or `docker push` against the server. If `dj deploy` can't do something, tell the user what it printed.
