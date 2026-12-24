// Provisioning from the gateway web client (owner only). The desktop watches
// `setup-progress` events; a browser cannot, so the host runs the install in
// the background and this module polls `GET /v1/setup` — the same lines, one
// per read. Starting a run needs the owner elevation (installing dependencies
// is an approval-gated act); progress reads with the token.
import { gateway, refuse } from "./webSettings";

export interface SetupTask {
  running: boolean;
  line: string | null;
  error: string | null;
}

export interface WebSetupState {
  tasks: Record<string, SetupTask | undefined>;
  sciencePython: string | null;
  jupyter: { installed: boolean; running: boolean };
}

export async function setupState(): Promise<WebSetupState> {
  const res = await gateway("GET", "/v1/setup");
  if (!res.ok) throw await refuse(res);
  return (await res.json()) as WebSetupState;
}

export async function provisionScience(pkg: string): Promise<void> {
  const res = await gateway("POST", "/v1/setup/science", { package: pkg });
  if (!res.ok) throw await refuse(res);
}

export async function provisionJupyter(): Promise<void> {
  const res = await gateway("POST", "/v1/setup/jupyter");
  if (!res.ok) throw await refuse(res);
}

/** Poll until `task` stops running, feeding each fresh output line to
 *  `onLine`. Throws the run's error when it failed; returns the final state
 *  (its `sciencePython` is how a finished science install names the managed
 *  interpreter). The host kills a stalled download on its own (uv's stall
 *  guard), so the cap here is only a backstop against polling forever. */
export async function settleSetup(
  task: string,
  onLine: (line: string) => void,
): Promise<WebSetupState> {
  const deadline = Date.now() + 30 * 60 * 1000;
  for (;;) {
    await new Promise((r) => setTimeout(r, 1000));
    const state = await setupState();
    const t = state.tasks[task];
    if (t?.line) onLine(t.line);
    if (!t) {
      // The task registry is process-static: a missing entry here means the
      // desktop app restarted mid-run, and the run's fate is unknown. Saying
      // "done" could write a connector entry over a half-made install.
      throw new Error("the desktop app restarted during setup — try again");
    }
    if (!t.running) {
      if (t.error) throw new Error(t.error);
      return state;
    }
    if (Date.now() >= deadline) throw new Error("setup is taking too long — see the desktop app");
  }
}
