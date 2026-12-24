// Interactive SSH sign-in state (#73).
//
// Clusters that ask for a password or a one-time code on every connection are
// unusable with key-only, non-interactive ssh. The app opens ONE authenticated
// connection per host and shares it with everything afterwards, so the user
// signs in once per working session — here we hold that flow's UI state.
//
// The dialog opens wherever the need arises: the user pressing Connect in
// Settings, or the agent hitting a host it cannot reach mid-run. A pending
// question always surfaces, because something is blocked until it is answered.
import { create } from "zustand";
import { isTauri, sshSessions, sshSharingSupported, type SshSession } from "./tauri";
import { sshAnswer, sshConnect, sshDisconnect, sshState } from "./compute";
import { isGatewayWeb } from "./webMode";
import { needsElevation } from "./webSettings";
import i18n from "@/i18n";

interface SshState {
  /** Live state per host, mirrored from the `ssh:state` event. */
  sessions: Record<string, SshSession>;
  /** Whether one authenticated connection can be shared at all (false on
   *  Windows). Null until probed. */
  sharingSupported: boolean | null;
  /** The host whose sign-in dialog is open, or null. */
  dialogHost: string | null;
  /** Set while an answer is in flight, so the dialog cannot double-submit. */
  submitting: boolean;
  init: () => Promise<void>;
  /** Open the dialog and start (or adopt) the shared connection. */
  connect: (host: string) => Promise<void>;
  answer: (secret: string) => Promise<void>;
  /** Give up on the sign-in: closes the connection attempt and the dialog. */
  cancel: () => Promise<void>;
  /** Leave the sign-in running but get the dialog out of the way. */
  dismiss: () => void;
  disconnect: (host: string) => Promise<void>;
}

let started = false;

/** The web client's substitute for the desktop's `ssh:state` events: poll the
 *  gateway's snapshot each second, but only while something is actually in
 *  motion — a connection authenticating, a prompt waiting, the dialog open. */
let webPoll: ReturnType<typeof setTimeout> | null = null;

/** Hosts whose LAST local action failed. The host's snapshot may still say
 *  "prompt" (a refused answer leaves the question standing), and applying it
 *  verbatim would erase the error under the user within a second. The failure
 *  stays until the user acts on that host again. */
const failedLocally = new Set<string>();

export const useSshStore = create<SshState>((set, get) => {
  // One snapshot in, from the desktop's `ssh:state` event or the web poll. A
  // question nobody can see blocks the work that triggered it — so a pending
  // prompt opens the dialog even if the user closed it, or if the connection
  // was started by the agent rather than by hand; a finished sign-in closes it
  // (the card takes over from there).
  const apply = (payload: SshSession[]) => {
    const sessions = Object.fromEntries(payload.map((s) => [s.host, s]));
    // A locally-recorded failure outranks a snapshot still showing the SAME
    // standing prompt (a refused answer does not advance it): keep the error
    // on screen and do not re-open the dialog. Any other remote status is
    // real progress — the desktop side may have answered — and wins.
    for (const host of [...failedLocally]) {
      const kept = get().sessions[host];
      const remote = sessions[host]?.status;
      // Absent from the snapshot (the refused action never started a host
      // session) keeps the local failure too.
      if (kept && (remote === undefined || remote === "prompt")) sessions[host] = kept;
      else failedLocally.delete(host);
    }
    const { dialogHost } = get();
    const asking = payload.find((s) => s.status === "prompt" && !failedLocally.has(s.host));
    set({ sessions, dialogHost: asking ? asking.host : dialogHost });
    if (dialogHost && sessions[dialogHost]?.status === "connected") {
      set({ dialogHost: null });
    }
  };

  const pump = () => {
    if (webPoll) clearTimeout(webPoll);
    webPoll = null;
    void sshState()
      .then(({ sessions }) => {
        apply(sessions);
        const busy =
          get().dialogHost !== null ||
          Object.values(get().sessions).some((s) => s.status === "connecting" || s.status === "prompt");
        if (busy) webPoll = setTimeout(pump, 1000);
      })
      .catch(() => undefined);
  };

  return {
  sessions: {},
  sharingSupported: null,
  dialogHost: null,
  submitting: false,

  init: async () => {
    if (started) return;
    started = true;
    if (isGatewayWeb) {
      // The shared connection lives on the desktop host; the gateway relays
      // its state to the owner. A named account (403) reads as unsupported.
      try {
        const { sharing } = await sshState();
        set({ sharingSupported: sharing });
        // The first snapshot through the pump: if something is already in
        // motion (the desktop window or another tab started it), keep
        // following it instead of freezing on the first read.
        pump();
      } catch {
        set({ sharingSupported: false });
      }
      return;
    }
    if (!isTauri) {
      // The web client has no ssh of its own: the shared connection lives on the
      // desktop host, and its sign-in happens there.
      set({ sharingSupported: false });
      return;
    }
    set({ sharingSupported: await sshSharingSupported() });
    const list = await sshSessions();
    set({ sessions: Object.fromEntries(list.map((s) => [s.host, s])) });
    const { listen } = await import("@tauri-apps/api/event");
    await listen<SshSession[]>("ssh:state", ({ payload }) => apply(payload));
  },

  connect: async (host) => {
    failedLocally.delete(host);
    set({ dialogHost: host });
    try {
      await sshConnect(host);
      if (isGatewayWeb) pump();
    } catch (e) {
      failedLocally.add(host);
      set((s) => ({
        sessions: {
          ...s.sessions,
          [host]: {
            host,
            status: "failed",
            prompt: null,
            notice: null,
            error: sshError(e),
          },
        },
      }));
    }
  },

  answer: async (secret) => {
    const host = get().dialogHost;
    if (!host) return;
    failedLocally.delete(host);
    set({ submitting: true });
    try {
      await sshAnswer(host, secret);
      set({ submitting: false });
      if (isGatewayWeb) pump();
    } catch (e) {
      failedLocally.add(host);
      set((s) => ({
        submitting: false,
        sessions: {
          ...s.sessions,
          [host]: {
            ...(s.sessions[host] ?? { host, prompt: null, notice: null }),
            host,
            status: "failed",
            prompt: null,
            error: sshError(e),
          },
        },
      }));
    }
  },

  cancel: async () => {
    const host = get().dialogHost;
    set({ dialogHost: null, submitting: false });
    if (host) await get().disconnect(host);
  },

  dismiss: () => set({ dialogHost: null }),

  disconnect: async (host) => {
    await sshDisconnect(host);
    set((s) => {
      const sessions = { ...s.sessions };
      delete sessions[host];
      return { sessions };
    });
  },
  };
});

/** The failure as the dialog should show it: the elevation refusal names the
 *  fix (the unlock lives in Settings, not in this dialog). */
function sshError(e: unknown): string {
  if (needsElevation(e)) return i18n.t("settings:web.needsUnlock");
  return e instanceof Error ? e.message : String(e);
}

/** Whether a host's shared connection is live right now. */
export function isSignedIn(sessions: Record<string, SshSession>, host: string): boolean {
  return sessions[host]?.status === "connected";
}
