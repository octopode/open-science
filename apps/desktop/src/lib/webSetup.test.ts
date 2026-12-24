// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./webMode", () => ({
  isGatewayWeb: true,
  gatewayOrigin: () => "http://gw",
  gatewayToken: () => "tok",
}));

import { provisionScience, settleSetup, setupState } from "./webSetup";
import { elevate } from "./webSettings";

type Reply = { status: number; body: unknown };
const replies = new Map<string, Reply | Reply[]>();
const calls: Array<{ method: string; url: string; headers: Record<string, string> }> = [];

function reply(method: string, path: string, r: Reply | Reply[]) {
  replies.set(`${method} http://gw${path}`, r);
}

beforeEach(() => {
  replies.clear();
  calls.length = 0;
  sessionStorage.clear();
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const entry = replies.get(`${method} ${url}`);
    const r = Array.isArray(entry) ? (entry.length > 1 ? entry.shift()! : entry[0]) : entry;
    if (!r) throw new Error(`no reply for ${method} ${url}`);
    calls.push({ method, url, headers: (init?.headers ?? {}) as Record<string, string> });
    return { ok: r.status < 300, status: r.status, json: async () => r.body } as Response;
  });
});

const state = (running: boolean, line: string | null, error: string | null = null) => ({
  tasks: { science: { running, line, error } },
  sciencePython: running ? null : "/managed/python",
  jupyter: { installed: false, running: false },
});

describe("provisioning through the gateway", () => {
  it("reads the task snapshot with the token", async () => {
    reply("GET", "/v1/setup", { status: 200, body: state(true, "Downloading…") });
    const st = await setupState();
    expect(st.tasks.science?.line).toBe("Downloading…");
    expect(calls[0].headers.Authorization).toBe("Bearer tok");
  });

  it("settles on the finished run, relaying each line", async () => {
    reply("POST", "/v1/owner/elevate", { status: 200, body: { token: "lift", expires: Date.now() / 1000 + 900 } });
    await elevate("open sesame now");
    reply("POST", "/v1/setup/science", { status: 200, body: { ok: true } });
    reply("GET", "/v1/setup", [
      { status: 200, body: state(true, "Resolved 12 packages") },
      { status: 200, body: state(false, "Installed 12 packages") },
    ]);
    const lines: string[] = [];
    vi.useFakeTimers();
    try {
      const done = provisionScience("biomcp-python").then(() =>
        settleSetup("science", (l) => lines.push(l)),
      );
      await vi.advanceTimersByTimeAsync(3000);
      expect((await done).sciencePython).toBe("/managed/python");
    } finally {
      vi.useRealTimers();
    }
    expect(lines).toEqual(["Resolved 12 packages", "Installed 12 packages"]);
  });

  it("surfaces the run's own failure", async () => {
    reply("GET", "/v1/setup", {
      status: 200,
      body: { tasks: { science: { running: false, line: null, error: "uv pip install failed" } }, sciencePython: null, jupyter: { installed: false, running: false } },
    });
    vi.useFakeTimers();
    try {
      const settled = settleSetup("science", () => undefined).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1000);
      expect(String(await settled)).toContain("uv pip install failed");
    } finally {
      vi.useRealTimers();
    }
  });
});
