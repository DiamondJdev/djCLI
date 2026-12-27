import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { checkProject, toProject, type ComposeConfig, type Service } from "../src/commands/deploy/compose.js";
import { namespaceFor, render } from "../src/commands/deploy/render.js";

const DOMAIN = "diamondjdev.me";
const api: Service = { build: { context: "/x" }, ports: [{ target: 5200 }], environment: { SECRET: 'a$b"c' } };
const db: Service = {
  image: "postgres:16",
  environment: { POSTGRES_PASSWORD: "pw" },
  volumes: [{ type: "volume", source: "pg_data", target: "/var/lib/postgresql/data" }],
  healthcheck: { test: ["CMD-SHELL", "pg_isready"], interval: "5s", timeout: "5s", retries: 10 },
};
const config = (services: Record<string, Service>, extra: Partial<ComposeConfig> = {}): ComposeConfig => ({
  name: "demo",
  services,
  volumes: { pg_data: {} },
  ...extra,
});
const problems = (services: Record<string, Service>, extra: Partial<ComposeConfig> = {}) =>
  checkProject(toProject(config(services, extra)), "arm64").join("\n");
const rendered = (services: Record<string, Service>, extra: Partial<ComposeConfig> = {}) =>
  render(toProject(config(services, extra)), {
    domain: DOMAIN,
    node: "firefly-pi",
    images: { api: "reg/dj/demo-api:1" },
  });
const find = (r: ReturnType<typeof render>, kind: string, name?: RegExp | string) =>
  r.items.find((i) => i.kind === kind && (!name || i.metadata.name.match(name)))!;

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "dj-render-"));
  fs.writeFileSync(path.join(dir, "init.sh"), "echo hi");
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("checkProject", () => {
  it("accepts an app with a database", () => expect(problems({ api, db })).toBe(""));

  it.each<[string, Record<string, Service>, RegExp]>([
    ["dev target", { api: { ...api, build: { context: "/x", target: "dev" } } }, /"dev" target/],
    ["source bind mount", { api: { ...api, volumes: [{ type: "bind", source: "/x", target: "/app" }] } }, /bind mount \/app/],
    ["anonymous volume", { api: { ...api, volumes: [{ type: "volume", target: "/n" }] } }, /anonymous volume \/n/],
    ["privileged", { api: { ...api, privileged: true } as Service }, /"privileged" is not supported/],
    ["other platform", { api, db: { ...db, platform: "linux/amd64" } }, /linux\/amd64/],
    ["bad service name", { api, my_db: db }, /my_db.*letters, digits and hyphens/],
    ["service name starting with a digit", { "2fa": api }, /2fa.*start with a letter/],
    ["no services", {}, /no services/i],
    ["one-shot job", { api: { ...api, depends_on: { db: { condition: "service_completed_successfully" } } }, db }, /db: one-shot/],
    ["several candidates", { api, web: api }, /which service is public.*api, web.*x-dj/],
    ["several ports", { api: { ...api, ports: [{ target: 1 }, { target: 2 }] } }, /which port.*x-dj/],
    ["a job that ends", { api, job: { image: "x", restart: "no" } }, /job: restart/],
    ["volume subpath", { api: { ...api, volumes: [{ type: "volume", source: "a", target: "/d", volume: { subpath: "x" } }] } }, /subpath/],
    ["unusable volume name", { api: { ...api, volumes: [{ type: "volume", source: "z_", target: "/d" }] } }, /volume name "z_"/],
    ["container_name others may use", { api: { ...api, container_name: "my-web" } }, /container_name/],
    ["network alias", { api: { ...api, networks: { default: { aliases: ["api.local"] } } } }, /alias/],
    ["traefik label", { api: { ...api, labels: { "traefik.http.middlewares.a": "x" } } }, /traefik/],
  ])("refuses %s", (_name, services, message) => expect(problems(services)).toMatch(message));

  it.each<[string, Record<string, unknown>, RegExp]>([
    ["external", { pg_data: { external: true } }, /pg_data.*external/],
    ["host-backed", { pg_data: { driver_opts: { device: "/srv" } } }, /pg_data.*driver/],
    ["colliding", { "pg_data": {}, "pg-data": {} }, /pg_data.*pg-data/],
  ])("refuses %s volumes", (_name, volumes, message) => expect(problems({ api, db }, { volumes })).toMatch(message));

  it("accepts harmless defaults compose adds", () =>
    expect(problems({ api: { ...api, container_name: "api", networks: { default: null }, restart: "unless-stopped" } })).toBe(""));

  it.each(["default", "kube-system", "My_App", "a.b"])("refuses the project name %s", (name) =>
    expect(problems({ api }, { "x-dj": { name } })).toMatch(/name/));

  it("refuses more shipped files than a release record can hold", () => {
    const volumes = Array.from({ length: 5 }, (_, n) => {
      const source = path.join(dir, `big${n}`);
      fs.writeFileSync(source, Buffer.alloc(90_000));
      return { type: "bind" as const, source, target: `/f${n}`, read_only: true };
    });
    expect(problems({ api: { ...api, volumes } })).toMatch(/400 KB in total/);
  });

  it("lets x-dj settle the public service and port", () =>
    expect(problems({ api, web: { ...api, ports: [{ target: 1 }, { target: 2 }] } }, { "x-dj": { public: "web", port: 2 } })).toBe(""));

  it("refuses an x-dj port or service that does not exist", () => {
    expect(problems({ api }, { "x-dj": { public: "nope" } })).toMatch(/nope/);
    expect(problems({ api }, { "x-dj": { port: 9 } })).toMatch(/9/);
  });
});

describe("render", () => {
  it("puts every object in the project's own namespace, never default", () => {
    const r = rendered({ api, db });
    expect(namespaceFor("demo", "github.com/x/y").metadata.name).toBe("demo");
    for (const i of r.items) expect(i.metadata.namespace).toBe("demo");
  });

  it("routes only the public service to one hostname", () => {
    const r = rendered({ api, db });
    expect(r.items.filter((i) => i.kind === "Ingress")).toHaveLength(1);
    const rule = (find(r, "Ingress").spec as any).rules[0];
    expect(rule.host).toBe("demo.diamondjdev.me");
    expect(rule.http.paths[0].backend.service).toEqual({ name: "dj-web", port: { number: 5200 } });
    expect(find(r, "Service", "dj-web").spec).toEqual({ selector: { app: "api" }, ports: [{ port: 5200 }] });
    expect(r.url).toBe("https://demo.diamondjdev.me");
  });

  it("blocks traffic from other projects", () => {
    const from = (find(rendered({ api, db }), "NetworkPolicy").spec as any).ingress[0].from;
    expect(from).toEqual([
      { podSelector: {} },
      { namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } } },
    ]);
  });

  it("keeps env values only in Secrets, and renames the Secret when a value changes", () => {
    const one = rendered({ api });
    const two = rendered({ api: { ...api, environment: { SECRET: "new" } } });
    expect(find(one, "Secret").stringData).toEqual({ SECRET: 'a$b"c' });
    expect(JSON.stringify(find(one, "Deployment"))).not.toContain("a$b");
    expect(find(one, "Secret").metadata.name).not.toBe(find(two, "Secret").metadata.name);
  });

  it("leaves the database pod untouched when only the app changes", () => {
    const pod = (e: string) => (find(rendered({ api: { ...api, environment: { E: e } }, db }), "Deployment", "db").spec as any).template;
    expect(pod("1")).toEqual(pod("2"));
  });

  it("stops the old pod before starting the new one when there is a volume", () => {
    const r = rendered({ api, db });
    expect((find(r, "Deployment", "db").spec as any).strategy).toEqual({ type: "Recreate" });
    expect((find(r, "Deployment", "api").spec as any).strategy.rollingUpdate).toEqual({ maxSurge: 1, maxUnavailable: 0 });
    expect(find(r, "PersistentVolumeClaim").metadata.name).toBe("pg-data");
  });

  it("ships a small read-only file as a Secret, byte for byte", () => {
    const bytes = Buffer.from([0xff, 0xfe, 0x00, 0x01]);
    fs.writeFileSync(path.join(dir, "key.p12"), bytes);
    const mount = { type: "bind" as const, source: path.join(dir, "key.p12"), target: "/run/key.p12", read_only: true };
    expect(problems({ api, db: { ...db, volumes: [mount] } })).toBe("");
    const r = rendered({ api, db: { ...db, volumes: [mount] } });
    expect(r.items.filter((i) => i.kind === "ConfigMap")).toEqual([]);
    const file = r.items.find((i) => i.data?.["key.p12"])!;
    expect(file.kind).toBe("Secret");
    expect(Buffer.from(file.data!["key.p12"], "base64")).toEqual(bytes);
  });

  const container = (r: ReturnType<typeof render>, name: string) => (find(r, "Deployment", name).spec as any).template.spec.containers[0];

  it("keeps a read-only volume read-only", () => {
    const r = rendered({ api: { ...api, volumes: [{ type: "volume", source: "pg_data", target: "/d", read_only: true }] } });
    expect(container(r, "api").volumeMounts[0].readOnly).toBe(true);
  });

  it("never requests more memory than the limit", () => {
    expect(container(rendered({ api: { ...api, mem_limit: "67108864" } }), "api").resources).toMatchObject({
      requests: { memory: "67108864" },
      limits: { memory: "67108864" },
    });
  });

  it("makes a service without a healthcheck stay up before it counts as started", () => {
    const r = rendered({ api, db });
    expect((find(r, "Deployment", "api").spec as any).minReadySeconds).toBe(10);
    expect((find(r, "Deployment", "db").spec as any).minReadySeconds).toBeUndefined();
  });

  it("stops Kubernetes from expanding $(...) in a command", () => {
    const r = rendered({ api: { ...api, command: ["sh", "-c", "echo $(date)"] } });
    expect((find(r, "Deployment").spec as any).template.spec.containers[0].args[2]).toBe("echo $$(date)");
  });

  it("restarts what depends on a changed service, since it may have cached the old address", () => {
    const stack = (e: string) => rendered({ api: { ...api, environment: { E: e }, depends_on: { db: {} } }, db, proxy: { ...db, depends_on: { api: {} } } });
    const pod = (e: string, name: string) => (find(stack(e), "Deployment", name).spec as any).template.metadata.labels;
    expect(pod("1", "proxy")).not.toEqual(pod("2", "proxy"));
    expect(pod("1", "db")).toEqual(pod("2", "db"));
  });

  it("clears the image's entrypoint when compose does", () => {
    const c = container(rendered({ api: { ...api, entrypoint: [], command: ["node", "x.js"] } }), "api");
    expect(c.command).toEqual(["node", "x.js"]);
    expect(c.args).toBeUndefined();
  });

  it("carries the healthcheck's start period", () => {
    expect(rendered({ api, db: { ...db, healthcheck: { ...db.healthcheck, start_period: "5m0s" } } }).startSeconds).toEqual({ api: 0, db: 300 });
  });

  it("passes a double dollar through to the command", () => {
    expect(container(rendered({ api: { ...api, command: ["echo", "a$$b"] } }), "api").args[1]).toBe("a$$$$b");
  });

  it("gives the same release id for the same input", () => {
    expect(rendered({ api, db }).id).toBe(rendered({ api, db }).id);
    expect(rendered({ api, db }).id).not.toBe(rendered({ api }).id);
  });
});

describe("start order", () => {
  it("starts dependencies first and leaves the rest together", () => {
    const needs = (...names: string[]) => Object.fromEntries(names.map((n) => [n, { condition: "service_healthy" }]));
    const r = rendered({ api: { ...api, depends_on: needs("db", "cache") }, db, cache: db, worker: { ...db, depends_on: needs("api") } });
    expect(r.stages).toEqual([["db", "cache"], ["api"], ["worker"]]);
  });
});
