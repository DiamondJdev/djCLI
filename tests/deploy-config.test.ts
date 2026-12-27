import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { pickHost, readHosts, repoKey, validateHost, writeHost } from "../src/commands/deploy/config.js";

const firefly = { ssh: "firefly-pi", domain: "diamondjdev.me", registry: "firefly-pi.example.ts.net:5443" };
let home: string;
const file = () => path.join(home, ".dj", "config.json");
const seed = (text: string) => {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), text);
};

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "dj-config-"));
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe("repoKey", () => {
  it.each([
    "git@github.com:DiamondJdev/bt.git",
    "https://github.com/DiamondJdev/bt.git",
    "https://user:token@github.com/DiamondJdev/bt",
    "ssh://git@github.com/DiamondJdev/bt.git",
  ])("normalizes %s", (url) => expect(repoKey(url)).toBe("github.com/DiamondJdev/bt"));
});

describe("hosts", () => {
  it("round-trips a host, keeps other settings and drops the retired bt-deploy targets", () => {
    seed(JSON.stringify({ other: 1, deploy: { "github.com/x/y": { host: "nixos", command: "bt-deploy" } } }));
    writeHost(home, "firefly", firefly);
    expect(readHosts(home)).toEqual({ firefly });
    expect(JSON.parse(fs.readFileSync(file(), "utf-8"))).toEqual({ other: 1, deployHosts: { firefly } });
  });

  it("names a corrupt config file instead of overwriting it", () => {
    seed("{oops");
    expect(() => writeHost(home, "firefly", firefly)).toThrow(/config\.json.*Fix or delete it/);
    expect(fs.readFileSync(file(), "utf-8")).toBe("{oops");
  });

  it.each([
    { ...firefly, ssh: "-oProxyCommand=x" },
    { ...firefly, ssh: "a;b" },
    { ...firefly, domain: "not a domain" },
    { ...firefly, registry: "https://x/y" },
  ])("rejects unsafe values: %j", (h) => expect(() => validateHost("firefly", h)).toThrow(/Invalid/));

  it("picks the only host, and asks which when there are several", () => {
    expect(() => pickHost({})).toThrow(/dj deploy host add/);
    expect(pickHost({ firefly })).toEqual({ name: "firefly", ...firefly });
    expect(() => pickHost({ firefly, other: firefly })).toThrow(/--host.*firefly, other/);
    expect(pickHost({ firefly, other: firefly }, "other").name).toBe("other");
    expect(() => pickHost({ firefly }, "nope")).toThrow(/No host "nope".*firefly/);
  });
});
