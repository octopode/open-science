// Settings › Connectors through the gateway, for the owner in a browser.
//
// Reads ride the token; writes carry the phase-2 elevation and throw
// `needsElevation` errors the unlock bar understands. A remote server's OAuth
// sign-in completes by PASTE: the provider leaves the user's browser on a dead
// `127.0.0.1:<port>/callback` page (the real listener is on the desktop), the
// user pastes that address here, and the gateway forwards its query — once —
// to the attempt's own loopback port. See osd-core's `connectors.rs`.

import { gateway, refuse } from "./webSettings";

/** One configured connector as `GET /v1/connectors` lists it: env NAMES only,
 *  never a value. */
export interface ConnectorRow {
  name: string;
  type?: string;
  url?: string | null;
  program?: string | null;
  envNames: string[];
  enabled: boolean;
  status: string;
  error?: string | null;
  canSignIn: boolean;
}

export async function listConnectors(): Promise<ConnectorRow[]> {
  const res = await gateway("GET", "/v1/connectors");
  if (!res.ok) throw await refuse(res);
  const body = (await res.json()) as { connectors?: ConnectorRow[] };
  return body.connectors ?? [];
}

/** Write one `mcp.<name>` entry, as the desktop window would. */
export async function putConnector(name: string, entry: unknown): Promise<void> {
  const res = await gateway("PUT", `/v1/connectors/${encodeURIComponent(name)}`, entry);
  if (!res.ok) throw await refuse(res);
}

export async function deleteConnector(name: string): Promise<void> {
  const res = await gateway("DELETE", `/v1/connectors/${encodeURIComponent(name)}`);
  if (!res.ok) throw await refuse(res);
}

/** A fresh write reaches the sidecar within about a second (it watches the
 *  config file); until then its row list does not carry the entry, so a
 *  sign-in start answers 400 and the settings list looks stale. Wait —
 *  bounded, silently — for the row; the caller's next step speaks for itself
 *  if the runtime still is not ready. */
export async function awaitConnectorReady(name: string, signIn = false): Promise<void> {
  for (let i = 0; i < 8; i++) {
    const rows = await listConnectors().catch(() => null);
    const row = rows?.find((r) => r.name === name);
    if (row && (signIn ? row.canSignIn : row.status !== "unknown")) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

export interface OauthStart {
  /** The provider page to open in this browser. */
  url: string;
  /** Unix seconds when the attempt dies on its own. */
  expires: number;
}

/** Start a remote connector's sign-in. 409 means one is already running —
 *  the error carries its expiry. */
export async function oauthStart(name: string): Promise<OauthStart> {
  const res = await gateway("POST", `/v1/connectors/${encodeURIComponent(name)}/oauth`, {});
  if (!res.ok) throw await refuse(res);
  return (await res.json()) as OauthStart;
}

export interface OauthState {
  status: string;
  message?: string | null;
}

export async function oauthStatus(name: string): Promise<OauthState> {
  const res = await gateway("GET", `/v1/connectors/${encodeURIComponent(name)}/oauth`);
  if (!res.ok) throw await refuse(res);
  return (await res.json()) as OauthState;
}

/** Complete the sign-in with the pasted callback address. */
export async function oauthPaste(name: string, url: string): Promise<OauthState> {
  const res = await gateway("POST", `/v1/connectors/${encodeURIComponent(name)}/oauth/callback`, { url });
  if (!res.ok) throw await refuse(res);
  return (await res.json()) as OauthState;
}

/** Forget an abandoned sign-in so another can start. */
export async function oauthForget(name: string): Promise<void> {
  const res = await gateway("DELETE", `/v1/connectors/${encodeURIComponent(name)}/oauth`);
  if (!res.ok) throw await refuse(res);
}

/** After the paste, the sidecar still exchanges the code with the provider;
 *  "pending" can outlive the paste response by a moment. Poll briefly for the
 *  verdict instead of reporting a false limbo. */
export async function oauthSettle(name: string, first: OauthState): Promise<OauthState> {
  let state = first;
  for (let i = 0; i < 15 && state.status === "pending"; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    state = await oauthStatus(name);
  }
  return state;
}
