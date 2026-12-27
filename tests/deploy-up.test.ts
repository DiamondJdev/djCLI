import { describe, expect, it } from "vitest";
import { contentTag } from "../src/commands/deploy/up.js";

const image = { Id: "sha256:1", Created: "2026-01-01", Config: { Cmd: ["node"] }, RootFS: { Layers: ["sha256:a"] } };

describe("contentTag", () => {
  it("stays the same when only the build time and id differ, so an unchanged app isn't restarted", () => {
    expect(contentTag({ ...image, Id: "sha256:2", Created: "2026-02-02" } as typeof image)).toBe(contentTag(image));
  });
  it("changes with the files or the command", () => {
    expect(contentTag({ ...image, RootFS: { Layers: ["sha256:b"] } })).not.toBe(contentTag(image));
    expect(contentTag({ ...image, Config: { Cmd: ["sh"] } })).not.toBe(contentTag(image));
  });
});
