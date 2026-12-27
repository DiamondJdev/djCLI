import { describe, expect, it } from "vitest";
import { rolloutState } from "../src/commands/deploy/rollout.js";

const deployment = (name: string, spec: string, status: object, generation = 1) => ({
  kind: "Deployment",
  metadata: { name, generation },
  spec: { template: { metadata: { labels: { "dj.dev/spec": spec } } } },
  status,
});
const READY = { observedGeneration: 1, replicas: 1, updatedReplicas: 1, availableReplicas: 1 };
const pod = (app: string, spec: string, container: object) => ({
  kind: "Pod",
  metadata: { name: `${app}-x`, labels: { app, "dj.dev/spec": spec } },
  status: { containerStatuses: [container] },
});
const crashing = { ready: false, restartCount: 3, state: { waiting: { reason: "CrashLoopBackOff" } } };

describe("rolloutState", () => {
  it("is ready when the new pod replaced the old one", () => {
    expect(rolloutState([deployment("api", "new", READY)], ["api"])).toEqual({ state: "ready" });
  });

  it("waits while the old pod still serves or the status is stale", () => {
    expect(rolloutState([deployment("api", "new", { ...READY, replicas: 2 })], ["api"]).state).toBe("waiting");
    expect(rolloutState([deployment("api", "new", READY, 2)], ["api"]).state).toBe("waiting");
    expect(rolloutState([], ["api"]).state).toBe("waiting");
  });

  it("fails fast on a crash loop or an image that can't be pulled", () => {
    const d = deployment("api", "new", { ...READY, updatedReplicas: 0 });
    expect(rolloutState([d, pod("api", "new", crashing)], ["api"])).toEqual({ state: "failed", service: "api", reason: "keeps crashing" });
    const pull = { ready: false, restartCount: 0, state: { waiting: { reason: "ImagePullBackOff", message: "no such image" } } };
    expect(rolloutState([d, pod("api", "new", pull)], ["api"])).toMatchObject({ state: "failed", reason: expect.stringContaining("no such image") });
  });

  it("ignores a crashing pod left over from an earlier release", () => {
    const d = deployment("api", "new", { ...READY, availableReplicas: 0 });
    const started = { ready: false, restartCount: 0, state: { running: {} } };
    expect(rolloutState([d, pod("api", "old", crashing), pod("api", "new", started)], ["api"])).toEqual({ state: "waiting", running: ["api"] });
  });
});
