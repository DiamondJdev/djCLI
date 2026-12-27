import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/commands/deploy/cluster.js", async (original) => ({
  ...(await original<object>()),
  kubectl: vi.fn(),
  getJson: vi.fn(),
}));
import { getJson, kubectl } from "../src/commands/deploy/cluster.js";
import { render } from "../src/commands/deploy/render.js";
import { toProject } from "../src/commands/deploy/compose.js";
import { replaceRelease } from "../src/commands/deploy/rollout.js";

const host = { name: "h", ssh: "h", domain: "x.me", registry: "r:1" };
const release = (image: string) =>
  render(toProject({ name: "demo", services: { web: { build: { context: "/x" }, ports: [{ target: 1 }] } } }), {
    domain: "x.me", node: "n", images: { web: image },
  });
const good = release("good");
const bad = release("bad");
let applied: string[];
let reject: (input: string) => boolean;

beforeEach(() => {
  applied = [];
  reject = () => false;
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(kubectl).mockImplementation((_h, args, input) => {
    if (args[0] !== "apply" || !input?.includes('"Deployment"')) return "";
    if (reject(input)) throw new Error("kubectl apply failed on h: Forbidden");
    applied.push(input.includes('"image":"good"') ? "good" : "bad");
    return "";
  });
  vi.mocked(getJson).mockImplementation(() => ({
    items: [{ kind: "Deployment", metadata: { name: "web", generation: 1 }, status: { observedGeneration: 1, replicas: 1, updatedReplicas: 1, availableReplicas: 1 } }],
  }));
});

describe("replaceRelease", () => {
  it("puts the live release back when the server rejects the new one", async () => {
    reject = (input) => input.includes('"image":"bad"');
    await expect(replaceRelease(host, "demo", bad, good, () => {})).rejects.toThrow(/Forbidden.*is live again/s);
    expect(applied).toEqual(["good"]);
  });

  it("says so when nothing was live before", async () => {
    reject = () => true;
    await expect(replaceRelease(host, "demo", bad, null, () => {})).rejects.toThrow(/nothing is live/);
  });

  it("says so when the live release doesn't come back", async () => {
    reject = () => true;
    await expect(replaceRelease(host, "demo", bad, good, () => {})).rejects.toThrow(/didn't come back/);
  });

  it("moves the web address only once the new release runs", async () => {
    const order: string[] = [];
    vi.mocked(kubectl).mockImplementation((_h, args, input) => {
      if (args[0] === "apply") order.push(...JSON.parse(input!).items.map((i: { kind: string; metadata: { name: string } }) => `${i.kind} ${i.metadata.name}`));
      return "";
    });
    await replaceRelease(host, "demo", bad, good, () => {});
    expect(order.slice(-3)).toEqual(["Deployment web", "Service dj-web", "Ingress demo"]);
  });

  it("finishes quietly when the new release starts", async () => {
    await replaceRelease(host, "demo", bad, good, () => {});
    expect(applied).toEqual(["bad"]);
  });
});
