// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./webMode", () => ({
  isGatewayWeb: true,
  gatewayOrigin: () => "http://gw",
  gatewayToken: () => "tok",
}));

import {
  addComputeMachine,
  computeCancel,
  computeJobs,
  computeMachines,
  computeProbe,
  listSshHosts,
  removeComputeMachine,
  sshAnswer,
  sshState,
} from "./compute";
import { elevate, needsElevation } from "./webSettings";

type Reply = { status: number; body: unknown };
const replies = new Map<string, Reply>();
const calls: Array<{ method: string; url: string; headers: Record<string, string>; body: unknown }> = [];

function reply(method: string, path: string, r: Reply) {
  replies.set(`${method} http://gw${path}`, r);
}

beforeEach(() => {
  replies.clear();
  calls.length = 0;
  sessionStorage.clear();
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const r = replies.get(`${method} ${url}`);
    if (!r) throw new Error(`no reply for ${method} ${url}`);
    calls.push({
      method,
      url,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(init.body as string) : undefined,
    });
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      json: async () => r.body,
    } as Response;
  });
});

describe("compute through the gateway", () => {
  it("reads machines and picker hosts from the combined route", async () => {
    reply("GET", "/v1/compute", {
      status: 200,
      body: { machines: [{ host: "hpc", label: "cluster", caps: null }], sshHosts: ["login.x.edu"] },
    });
    expect((await computeMachines())[0].host).toBe("hpc");
    expect(await listSshHosts()).toEqual(["login.x.edu"]);
    expect(calls[0].headers.Authorization).toBe("Bearer tok");
  });

  it("a probe without the unlock surfaces the unlock refusal", async () => {
    reply("POST", "/v1/compute/probe", { status: 403, body: { error: "needs it", elevate: true } });
    const refusal = await computeProbe("hpc").catch((e: unknown) => e);
    expect(needsElevation(refusal)).toBe(true);
  });

  it("unlocked writes carry the elevation and the right shapes", async () => {
    reply("POST", "/v1/owner/elevate", { status: 200, body: { token: "lift", expires: Date.now() / 1000 + 900 } });
    await elevate("open sesame now");

    reply("POST", "/v1/compute/probe", { status: 200, body: { reachable: true, cores: 64 } });
    expect((await computeProbe("hpc")).cores).toBe(64);
    expect(calls[calls.length - 1].headers["x-osd-elevation"]).toBe("lift");

    reply("POST", "/v1/compute/jobs", { status: 200, body: { jobs: [{ id: "12_3", state: "RUNNING" }] } });
    expect((await computeJobs("hpc"))[0].id).toBe("12_3");

    reply("POST", "/v1/compute/cancel", { status: 200, body: { ok: true } });
    await computeCancel("hpc", "12_3");
    expect(calls[calls.length - 1].body).toEqual({ host: "hpc", job: "12_3" });

    reply("POST", "/v1/compute/machines", { status: 200, body: { ok: true } });
    await addComputeMachine("user@box", "lab");
    expect(calls[calls.length - 1].body).toEqual({ host: "user@box", label: "lab" });

    // The host rides the path AS SAVED: encoding would rename `user@box`.
    reply("DELETE", "/v1/compute/machines/user@box", { status: 200, body: { ok: true } });
    await removeComputeMachine("user@box");
    expect(calls[calls.length - 1].url).toBe("http://gw/v1/compute/machines/user@box");

    reply("POST", "/v1/compute/ssh/answer", { status: 200, body: { ok: true } });
    await sshAnswer("hpc", "hunter2-otp");
    expect(calls[calls.length - 1].body).toEqual({ host: "hpc", secret: "hunter2-otp" });
  });

  it("the ssh snapshot folds sessions and sharing into one read", async () => {
    reply("GET", "/v1/compute/ssh", {
      status: 200,
      body: { sessions: [{ host: "hpc", status: "prompt", prompt: "Password:", notice: null, error: null }], sharing: true },
    });
    const st = await sshState();
    expect(st.sharing).toBe(true);
    expect(st.sessions[0].prompt).toBe("Password:");
  });
});
