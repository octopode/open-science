// Remote compute from either shell. The desktop invokes its own commands; the
// gateway web client (owner only) relays the same operations through the
// gateway's /v1/compute routes, which the desktop serves from the same code —
// one implementation, one set of host-side gates. Reads ride the token;
// anything that opens an SSH connection carries the owner elevation
// (webSettings adds the header when an unlock is live, and `refuse` turns the
// gateway's refusal into the "unlock first" error the cards already show).
import { isGatewayWeb } from "./webMode";
import { gateway, refuse } from "./webSettings";
import * as native from "./tauri";
import type { ComputeJob, ComputeProbe, Machine, ModalStatus, SshSession } from "./tauri";

export type { ComputeJob, ComputeProbe, GpuInfo, Machine, ModalStatus, SshSession } from "./tauri";

async function read<T>(path: string): Promise<T> {
  const res = await gateway("GET", path);
  if (!res.ok) throw await refuse(res);
  return (await res.json()) as T;
}

async function write<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await gateway(method, path, body);
  if (!res.ok) throw await refuse(res);
  return (await res.json()) as T;
}

export async function computeMachines(): Promise<Machine[]> {
  if (!isGatewayWeb) return native.computeMachines();
  return (await read<{ machines: Machine[] }>("/v1/compute")).machines ?? [];
}

export async function listSshHosts(): Promise<string[]> {
  if (!isGatewayWeb) return native.listSshHosts();
  return (await read<{ sshHosts: string[] }>("/v1/compute")).sshHosts ?? [];
}

export async function addComputeMachine(host: string, label?: string): Promise<void> {
  if (!isGatewayWeb) return native.addComputeMachine(host, label);
  await write("POST", "/v1/compute/machines", { host, label: label ?? null });
}

export async function removeComputeMachine(host: string): Promise<void> {
  if (!isGatewayWeb) return native.removeComputeMachine(host);
  // Hosts are path segments as saved: their charset (the host-side gate) is
  // URL-safe, and encoding would turn `user@host` into a different name.
  await write("DELETE", `/v1/compute/machines/${host}`);
}

export async function computeProbe(host: string): Promise<ComputeProbe> {
  if (!isGatewayWeb) return native.computeProbe(host);
  return write<ComputeProbe>("POST", "/v1/compute/probe", { host });
}

export async function computeJobs(host: string): Promise<ComputeJob[]> {
  if (!isGatewayWeb) return native.computeJobs(host);
  return (await write<{ jobs: ComputeJob[] }>("POST", "/v1/compute/jobs", { host })).jobs ?? [];
}

export async function computeCancel(host: string, jobId: string): Promise<void> {
  if (!isGatewayWeb) return native.computeCancel(host, jobId);
  await write("POST", "/v1/compute/cancel", { host, job: jobId });
}

export async function modalStatus(): Promise<ModalStatus | null> {
  if (!isGatewayWeb) return native.modalStatus();
  return read<ModalStatus>("/v1/compute/modal");
}

/** `{sessions, sharing}` in one read — the web's substitute for the desktop's
 *  `ssh_sessions` + `ssh_sharing_supported` pair and its `ssh:state` events. */
export async function sshState(): Promise<{ sessions: SshSession[]; sharing: boolean }> {
  const v = await read<{ sessions: SshSession[]; sharing: boolean }>("/v1/compute/ssh");
  return { sessions: v.sessions ?? [], sharing: v.sharing ?? false };
}

export async function sshConnect(host: string): Promise<void> {
  if (!isGatewayWeb) return native.sshConnect(host);
  await write("POST", "/v1/compute/ssh", { host });
}

export async function sshAnswer(host: string, secret: string): Promise<void> {
  if (!isGatewayWeb) return native.sshAnswer(host, secret);
  await write("POST", "/v1/compute/ssh/answer", { host, secret });
}

export async function sshDisconnect(host: string): Promise<void> {
  if (!isGatewayWeb) return native.sshDisconnect(host);
  await write("DELETE", `/v1/compute/ssh/${host}`);
}
