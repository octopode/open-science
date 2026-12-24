// Browser control from the gateway web client (owner only). The MCP entry
// itself is written through /v1/connectors like any other connector; what
// cannot come from the browser is everything host-resolved — the sidecar
// paths the entry is built from, the detected Chrome and its profiles, the
// effective proxy — and the live entry's settings, which the web client
// cannot read for itself because its config reads are structurally masked.
// `GET /v1/browser` serves all of that in one read.
import { gateway, refuse } from "./webSettings";
import type { BrowserProfile, ChromeInfo } from "./tauri";

export interface WebBrowserCurrent {
  /** False ⇒ no executable pinned ⇒ the private (downloaded) browser. */
  hasExecutablePath: boolean;
  profile: string;
  headed: boolean;
  /** Comma-joined, as the entry's environment stores it. */
  domains: string;
  tools: string;
}

export interface WebBrowserState {
  bins: { bin: string; proxyBin: string };
  chrome: ChromeInfo | null;
  profiles: BrowserProfile[];
  proxy: string | null;
  current: WebBrowserCurrent | null;
}

export async function browserState(): Promise<WebBrowserState> {
  const res = await gateway("GET", "/v1/browser");
  if (!res.ok) throw await refuse(res);
  return (await res.json()) as WebBrowserState;
}

/** Close every browser session the app owns (reconfigure/disable first step). */
export async function browserClose(): Promise<void> {
  const res = await gateway("POST", "/v1/browser/close");
  if (!res.ok) throw await refuse(res);
}

/** Pre-download the private browser; progress lands in `GET /v1/setup`'s
 *  "browser" task (settleSetup reads it). */
export async function provisionBrowser(): Promise<void> {
  const res = await gateway("POST", "/v1/setup/browser");
  if (!res.ok) throw await refuse(res);
}
