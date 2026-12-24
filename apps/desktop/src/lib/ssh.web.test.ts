// @vitest-environment jsdom
//
// The ssh store in the gateway web client: no `ssh:state` events exist there,
// so the store polls the gateway's snapshot — but only while something is in
// motion. One flow drives the whole machine: connect → the host asks → the
// dialog opens → the user answers → connected → the dialog closes and the
// polling stops.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./webMode", () => ({
  isGatewayWeb: true,
  gatewayOrigin: () => "http://gw",
  gatewayToken: () => "tok",
}));

import { useSshStore } from "./ssh";
import type { SshSession } from "./tauri";

const session = (status: SshSession["status"], prompt: string | null = null): SshSession => ({
  host: "hpc",
  status,
  prompt,
  notice: null,
  error: null,
});

// GET /v1/compute/ssh answers from this queue (the last one repeats).
let snapshots: SshSession[][] = [];
const polled = { count: 0 };
/** When set, POST …/ssh/answer is refused with this error message. */
let refuseAnswer: string | null = null;

beforeEach(() => {
  snapshots = [];
  polled.count = 0;
  sessionStorage.clear();
  useSshStore.setState({ sessions: {}, sharingSupported: null, dialogHost: null, submitting: false });
  refuseAnswer = null;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    let body: unknown = { ok: true };
    if (method === "GET" && url === "http://gw/v1/compute/ssh") {
      polled.count += 1;
      const sessions = snapshots.length > 1 ? snapshots.shift()! : snapshots[0] ?? [];
      body = { sessions, sharing: true };
    }
    if (method === "POST" && url === "http://gw/v1/compute/ssh/answer" && refuseAnswer) {
      return { ok: false, status: 400, json: async () => ({ error: refuseAnswer }) } as Response;
    }
    return { ok: true, status: 200, json: async () => body } as Response;
  });
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the ssh store on the web", () => {
  it("polls only while connecting, opens the dialog on a prompt, stops when connected", async () => {
    snapshots = [
      [session("connecting")],
      [session("prompt", "Password:")],
      [session("connected")],
    ];
    const store = useSshStore.getState();
    await store.connect("hpc");
    expect(useSshStore.getState().dialogHost).toBe("hpc");

    // First poll: still authenticating — keep polling.
    await vi.advanceTimersByTimeAsync(0);
    expect(useSshStore.getState().sessions.hpc?.status).toBe("connecting");

    // The host's question arrives and the dialog stays up to show it.
    await vi.advanceTimersByTimeAsync(1000);
    expect(useSshStore.getState().sessions.hpc?.prompt).toBe("Password:");
    expect(useSshStore.getState().dialogHost).toBe("hpc");

    await useSshStore.getState().answer("hunter2");
    // Connected: the dialog closes and the poll winds down.
    await vi.advanceTimersByTimeAsync(1000);
    expect(useSshStore.getState().sessions.hpc?.status).toBe("connected");
    expect(useSshStore.getState().dialogHost).toBeNull();

    const settled = polled.count;
    await vi.advanceTimersByTimeAsync(5000);
    expect(polled.count).toBe(settled);
  });

  it("keeps a refused answer on screen while the host still shows the prompt", async () => {
    snapshots = [[session("prompt", "Password:")]];
    const store = useSshStore.getState();
    await store.connect("hpc");
    await vi.advanceTimersByTimeAsync(0);
    expect(useSshStore.getState().sessions.hpc?.status).toBe("prompt");

    refuseAnswer = "no sign-in is in progress";
    await useSshStore.getState().answer("hunter2");
    expect(useSshStore.getState().sessions.hpc?.status).toBe("failed");
    expect(useSshStore.getState().sessions.hpc?.error).toContain("no sign-in");

    // The next snapshots still show the standing prompt: the failure must not
    // be polled away under the user, and the dialog must not flip back.
    await vi.advanceTimersByTimeAsync(2500);
    expect(useSshStore.getState().sessions.hpc?.status).toBe("failed");

    // Real remote progress (the desktop side answered) wins over it.
    snapshots = [[session("connected")]];
    await vi.advanceTimersByTimeAsync(1500);
    expect(useSshStore.getState().sessions.hpc?.status).toBe("connected");
    expect(useSshStore.getState().dialogHost).toBeNull();
  });

  it("adopts a sign-in already in motion when the tab opens", async () => {
    snapshots = [[session("prompt", "Verification code:")]];
    await useSshStore.getState().init();
    await vi.advanceTimersByTimeAsync(0);
    // The first snapshot came through the pump: the standing question
    // surfaces, and the poll keeps following it.
    expect(useSshStore.getState().sharingSupported).toBe(true);
    expect(useSshStore.getState().dialogHost).toBe("hpc");
    const before = polled.count;
    await vi.advanceTimersByTimeAsync(2000);
    expect(polled.count).toBeGreaterThan(before);
  });
});
