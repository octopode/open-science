// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./webMode", () => ({
  isGatewayWeb: true,
  gatewayOrigin: () => "http://gw",
  gatewayToken: () => "tok",
}));

import {
  deleteConnector,
  listConnectors,
  oauthPaste,
  oauthSettle,
  oauthStart,
  putConnector,
} from "./webConnectors";
import { elevate, needsElevation } from "./webSettings";

type Reply = { status: number; body: unknown };
const replies = new Map<string, Reply | Reply[]>();
const calls: Array<{ method: string; url: string; headers: Record<string, string>; body: unknown }> = [];

function reply(method: string, path: string, r: Reply | Reply[]) {
  replies.set(`${method} http://gw${path}`, r);
}

beforeEach(() => {
  replies.clear();
  calls.length = 0;
  sessionStorage.clear();
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const key = `${method} ${url}`;
    const entry = replies.get(key);
    const r = Array.isArray(entry) ? entry.shift() : entry;
    if (!r) throw new Error(`no reply for ${key}`);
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

describe("connectors through the gateway", () => {
  it("lists with the token and returns the rows", async () => {
    reply("GET", "/v1/connectors", {
      status: 200,
      body: { connectors: [{ name: "paperpile", type: "remote", status: "needs_auth", envNames: [], enabled: true, canSignIn: true }] },
    });
    const rows = await listConnectors();
    expect(rows[0].name).toBe("paperpile");
    expect(calls[0].headers.Authorization).toBe("Bearer tok");
  });

  it("writes carry the elevation and surface the unlock refusal", async () => {
    reply("PUT", "/v1/connectors/pp", { status: 403, body: { error: "needs it", elevate: true } });
    const refusal = await putConnector("pp", { type: "remote", url: "https://x" }).catch((e: unknown) => e);
    expect(needsElevation(refusal)).toBe(true);

    reply("POST", "/v1/owner/elevate", { status: 200, body: { token: "lift", expires: Date.now() / 1000 + 900 } });
    await elevate("open sesame now");
    reply("PUT", "/v1/connectors/pp", { status: 200, body: { ok: true } });
    await putConnector("pp", { type: "remote", url: "https://x" });
    const put = calls[calls.length - 1];
    expect(put.headers["x-osd-elevation"]).toBe("lift");
    expect(put.body).toEqual({ type: "remote", url: "https://x" });

    reply("DELETE", "/v1/connectors/pp", { status: 200, body: { ok: true } });
    await deleteConnector("pp");
    expect(calls[calls.length - 1].method).toBe("DELETE");
  });

  it("a sign-in starts, and the pasted address settles to the attempt's verdict", async () => {
    reply("POST", "/v1/owner/elevate", { status: 200, body: { token: "lift", expires: Date.now() / 1000 + 900 } });
    await elevate("open sesame now");
    reply("POST", "/v1/connectors/pp/oauth", {
      status: 200,
      body: { url: "https://provider/authorize?x=1", expires: 1234 },
    });
    const start = await oauthStart("pp");
    expect(start.url).toContain("provider/authorize");

    // The paste answers "pending" while the sidecar exchanges the code; the
    // settle poll reports the final verdict.
    reply("POST", "/v1/connectors/pp/oauth/callback", { status: 200, body: { status: "pending" } });
    reply("GET", "/v1/connectors/pp/oauth", [
      { status: 200, body: { status: "pending" } },
      { status: 200, body: { status: "complete" } },
    ]);
    vi.useFakeTimers();
    try {
      const pasted = oauthPaste("pp", "http://127.0.0.1:62945/callback?code=c&state=s").then((first) =>
        oauthSettle("pp", first),
      );
      await vi.advanceTimersByTimeAsync(5000);
      expect((await pasted).status).toBe("complete");
    } finally {
      vi.useRealTimers();
    }
    const paste = calls.find((c) => c.url.endsWith("/oauth/callback"))!;
    expect(paste.body).toEqual({ url: "http://127.0.0.1:62945/callback?code=c&state=s" });
  });

  it("a second sign-in's 409 carries the holder's message", async () => {
    reply("POST", "/v1/owner/elevate", { status: 200, body: { token: "lift", expires: Date.now() / 1000 + 900 } });
    await elevate("open sesame now");
    reply("POST", "/v1/connectors/pp/oauth", {
      status: 409,
      body: { error: "a sign-in for onshape is already running; finish it or wait for it to expire" },
    });
    const refusal = await oauthStart("pp").catch((e: unknown) => e);
    expect(String(refusal)).toContain("already running");
  });
});
