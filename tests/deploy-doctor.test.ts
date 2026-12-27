import { describe, expect, it } from "vitest";
import { composeVersionOk, hostChecks, ownershipProblem, parseProbe } from "../src/commands/deploy/doctor.js";

const host = { name: "firefly", ssh: "firefly-pi", domain: "diamondjdev.me", registry: "reg:5443" };
const healthy = [
  "node=firefly-pi", "sudo=yes", "k3s=yes", "api=ok", "ready=True", "disk_pressure=False", "arch=arm64",
  "traefik=yes", "storage=local-path", "registry=yes", "disk_kb=9000000", "mem_kb=4000000",
].join("\n");
const without = (key: string, value: string) => healthy.replace(new RegExp(`^${key}=.*$`, "m"), `${key}=${value}`);
const check = (out: string) => hostChecks(host, parseProbe(out));
const failed = (out: string) => check(out).filter((c) => c.status === "fail");

describe("hostChecks", () => {
  it("accepts a healthy host", () => expect(check(healthy).every((c) => c.status === "ok")).toBe(true));

  it.each([
    ["sudo", "no", /sudo/],
    ["k3s", "no", /k3s/],
    ["api", "no", /k3s/],
    ["ready", "False", /node/i],
    ["ready", "", /node/i],
    ["disk_pressure", "True", /disk/i],
    ["traefik", "no", /traefik/i],
    ["storage", "", /storage/i],
    ["registry", "no", /registry/i],
    ["disk_kb", "1000000", /disk/i],
  ])("refuses when %s is %s, and says how to fix it", (key, value, name) => {
    const problems = failed(without(key, value));
    expect(problems).toHaveLength(1);
    expect(problems[0].name).toMatch(name);
    expect(problems[0].fix).toBeTruthy();
  });

  it("warns, not refuses, when disk space is getting low", () => {
    const out = without("disk_kb", "4000000");
    expect(failed(out)).toEqual([]);
    expect(check(out).find((c) => /disk/i.test(c.name))!.status).toBe("warn");
  });

  it("stops at the first thing that makes the later answers meaningless", () => {
    expect(check("node=x\nsudo=no").map((c) => c.name)).toEqual(["sudo"]);
  });
});

describe("composeVersionOk", () => {
  it.each([["2.39.1-desktop.1", true], ["v2.24.4", true], ["2.24.3", false], ["2.9.0", false], ["5.0.1", true], ["", false]])(
    "%s -> %s", (v, ok) => expect(composeVersionOk(v as string)).toBe(ok));
});

describe("ownershipProblem", () => {
  const p = { name: "demo", host: "demo.diamondjdev.me", source: "github.com/x/demo" };
  const ns = (labels: object, source?: string) => ({ metadata: { name: "demo", labels, annotations: { "dj.dev/source": source } } });
  const mine = { "dj.dev/project": "demo" };
  const ingress = (namespace: string) => ({ metadata: { namespace, name: "old" }, spec: { rules: [{ host: p.host }] } });

  it("accepts a new project and a redeploy of the same one", () => {
    expect(ownershipProblem(p, null, [])).toBeNull();
    expect(ownershipProblem(p, ns(mine, p.source), [ingress("demo")])).toBeNull();
  });
  it("never takes over a namespace dj didn't make, even with --adopt", () => {
    expect(ownershipProblem(p, ns({}), [], true)).toMatch(/wasn't created by dj/);
  });
  it("refuses another project with the same name unless adopted", () => {
    expect(ownershipProblem(p, ns(mine, "github.com/y/demo"), [])).toMatch(/github.com\/y\/demo.*x-dj.name/);
    expect(ownershipProblem(p, ns(mine, "github.com/y/demo"), [], true)).toBeNull();
  });
  it("refuses a hostname another app already serves", () => {
    expect(ownershipProblem(p, null, [ingress("default")], true)).toMatch(/default\/old/);
  });
  it("refuses a hostname served by a Traefik IngressRoute", () => {
    const route = { metadata: { namespace: "prod", name: "blog" }, spec: { routes: [{ match: "Host(`demo.diamondjdev.me`) && PathPrefix(`/`)" }] } };
    expect(ownershipProblem(p, null, [route])).toMatch(/prod\/blog/);
    expect(ownershipProblem(p, null, [{ ...route, spec: { routes: [{ match: "Host(`x-demo.diamondjdev.me`)" }] } }])).toBeNull();
  });
});
