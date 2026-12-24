// The setup store's gateway-web transports. What matters here is ORDER and
// WHAT crosses the wire: a browser reconfigure must close the daemon, remove
// the old entry (its env would otherwise deep-merge under the new one), and
// only then write the new entry built from host-resolved paths; a Jupyter
// enable must never see a kernel token on this side at all.
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];

vi.mock("./webMode", () => ({ isGatewayWeb: true }));

vi.mock("./webBrowser", () => ({
  browserState: vi.fn(async () => {
    calls.push("state");
    return {
      bins: { bin: "/sidecars/osd-agent-browser", proxyBin: "/app/workbench" },
      chrome: { path: "/Applications/Chrome.app", kind: "chrome" },
      profiles: [],
      proxy: "http://proxy:8080",
      current: null,
    };
  }),
  browserClose: vi.fn(async () => {
    calls.push("close");
  }),
}));

const putConnector = vi.fn(async (name: string, entry: unknown) => {
  calls.push(`put ${name}`);
  void entry;
});
vi.mock("./webConnectors", () => ({
  putConnector: (n: string, e: unknown) => putConnector(n, e),
  deleteConnector: vi.fn(async (name: string) => {
    calls.push(`delete ${name}`);
  }),
  awaitConnectorReady: vi.fn(async (name: string) => {
    calls.push(`await ${name}`);
  }),
}));

vi.mock("./webSetup", () => ({
  provisionScience: vi.fn(async () => calls.push("provision science")),
  provisionJupyter: vi.fn(async () => calls.push("provision jupyter")),
  settleSetup: vi.fn(async (task: string) => {
    calls.push(`settle ${task}`);
    return { tasks: {}, sciencePython: "/managed/python", jupyter: { installed: true, running: true } };
  }),
}));

vi.mock("./runtime", () => ({
  getClient: () => ({ addMcpServer: vi.fn(), listMcpServers: vi.fn(async () => []) }),
  useRuntimeStore: {
    getState: () => ({
      loadCatalog: vi.fn(async () => undefined),
      connectRetry: vi.fn(async () => {
        calls.push("reconnect");
        return true;
      }),
    }),
  },
}));

import { useSetupStore } from "./setup";

beforeEach(() => {
  calls.length = 0;
  putConnector.mockClear();
  useSetupStore.setState({ jupyterBusy: false, connectorId: null, browserBusy: false, line: null });
});

describe("the setup store on the web", () => {
  it("reconfigures the browser in the only safe order, entry built from host paths", async () => {
    await useSetupStore.getState().enableBrowser({
      profileDir: undefined,
      headed: false,
      tools: "core",
      useSystemChrome: true,
      allowedDomains: ["arxiv.org"],
    });
    expect(calls).toEqual(["state", "close", "delete open-science-browser", "reconnect", "put open-science-browser"]);
    const entry = putConnector.mock.calls[0][1] as {
      command: string[];
      environment: Record<string, string>;
    };
    expect(entry.command[0]).toBe("/app/workbench");
    expect(entry.command).toContain("/sidecars/osd-agent-browser");
    expect(entry.environment.AGENT_BROWSER_EXECUTABLE_PATH).toBe("/Applications/Chrome.app");
    expect(entry.environment.AGENT_BROWSER_PROXY).toBe("http://proxy:8080");
    expect(entry.environment.AGENT_BROWSER_ALLOWED_DOMAINS).toBe("arxiv.org");
  });

  it("enables Jupyter by relay alone — no token ever reaches this side", async () => {
    await useSetupStore.getState().enableJupyter();
    // The trailing await is the sidecar-reload wait, so the refresh that
    // follows sees the entry the HOST wrote.
    expect(calls).toEqual(["provision jupyter", "settle jupyter", "await jupyter"]);
    expect(putConnector).not.toHaveBeenCalled();
  });
});
