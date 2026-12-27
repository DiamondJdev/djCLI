import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("child_process", () => ({ spawnSync: vi.fn() }));
import { spawnSync } from "child_process";
import { kubectl, shellQuote, UnreachableError } from "../src/commands/deploy/cluster.js";

const host = { name: "h", ssh: "pi", domain: "x.me", registry: "r:1" };
const reply = (status: number, stdout = "", stderr = "") => ({ status, stdout, stderr }) as ReturnType<typeof spawnSync>;
const dropped = reply(255, "", "Timeout, server pi not responding.");
const ssh = vi.mocked(spawnSync);
beforeEach(() => void ssh.mockReset());

describe("kubectl", () => {
  it("survives a dropped connection", () => {
    ssh.mockReturnValueOnce(dropped).mockReturnValueOnce(reply(0, "ok"));
    expect(kubectl(host, ["get", "pods"])).toBe("ok");
  });
  it("gives up when the host stays away", () => {
    ssh.mockReturnValue(dropped);
    expect(() => kubectl(host, ["get", "pods"])).toThrow(UnreachableError);
    expect(ssh).toHaveBeenCalledTimes(3);
  });
  it("doesn't repeat a command the server refused", () => {
    ssh.mockReturnValue(reply(1, "", "Forbidden"));
    expect(() => kubectl(host, ["apply"])).toThrow(/Forbidden/);
    expect(ssh).toHaveBeenCalledTimes(1);
  });
  it("quotes every argument for the remote shell", () => {
    ssh.mockReturnValue(reply(0));
    kubectl(host, ["get", "a; rm -rf ~", "it's"]);
    expect((ssh.mock.calls[0][1] as string[]).at(-1)).toBe(`'sudo' '-n' 'k3s' 'kubectl' 'get' 'a; rm -rf ~' 'it'\\''s'`);
    expect(shellQuote("$(x)")).toBe("'$(x)'");
  });
});
