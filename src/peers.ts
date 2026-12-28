/**
 * Tailscale peer discovery.
 *
 * Auto-detects online peers via `tailscale status --json` so the tool
 * never depends on hardcoded (and drifting) Tailscale IPs.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface Peer {
  /** Tailscale hostname (without .ts.net) */
  hostName: string;
  /** First IPv4 Tailscale address */
  ip: string;
  /** All Tailscale IPs (v4 + v6) */
  ips: string[];
  /** True if the peer is currently online/reachable */
  online: boolean;
  /** OS reported by Tailscale, e.g. "windows", "linux", "macos" */
  os: string;
  /** True when this peer is the local machine */
  self: boolean;
}

interface TailscaleStatusJson {
  Self?: {
    HostName?: string;
    TailscaleIPs?: string[];
    OS?: string;
  };
  Peer?: Record<
    string,
    {
      HostName?: string;
      TailscaleIPs?: string[];
      Online?: boolean;
      OS?: string;
    }
  >;
}

/** Returns true if the `tailscale` CLI is available on PATH. */
export async function tailscaleAvailable(): Promise<boolean> {
  try {
    await execFileAsync("tailscale", ["version"], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/** Returns this machine's primary Tailscale IPv4, or null if unavailable. */
export async function selfIp(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("tailscale", ["ip", "-4"], {
      timeout: 5000,
    });
    const ip = stdout.trim().split(/\s+/)[0];
    return ip || null;
  } catch {
    return null;
  }
}

/**
 * Lists all Tailscale peers (excluding self by default).
 * @param includeSelf include the local machine in the result
 * @param onlineOnly only return peers that Tailscale reports as online
 */
export async function listPeers(
  includeSelf = false,
  onlineOnly = false
): Promise<Peer[]> {
  let raw: string;
  try {
    const { stdout } = await execFileAsync(
      "tailscale",
      ["status", "--json"],
      { timeout: 8000, maxBuffer: 10 * 1024 * 1024 }
    );
    raw = stdout;
  } catch (err) {
    throw new Error(
      `Failed to run 'tailscale status --json': ${
        err instanceof Error ? err.message : String(err)
      }. Is Tailscale installed and logged in?`
    );
  }

  const data = JSON.parse(raw) as TailscaleStatusJson;
  const peers: Peer[] = [];

  const selfIps = new Set(data.Self?.TailscaleIPs ?? []);
  const selfHost = (data.Self?.HostName ?? "").toLowerCase();

  // Self entry
  if (includeSelf && data.Self) {
    peers.push({
      hostName: data.Self.HostName ?? "self",
      ip: data.Self.TailscaleIPs?.find((i) => i.includes(".")) ?? "",
      ips: data.Self.TailscaleIPs ?? [],
      online: true,
      os: data.Self.OS ?? "",
      self: true,
    });
  }

  // Peer entries
  for (const p of Object.values(data.Peer ?? {})) {
    const ips = p.TailscaleIPs ?? [];
    const ip = ips.find((i) => i.includes(".")) ?? ips[0] ?? "";
    const hostName = p.HostName ?? "unknown";
    const isSelf =
      selfIps.has(ip) || hostName.toLowerCase() === selfHost;

    if (isSelf && !includeSelf) continue;

    const online = p.Online ?? false;
    if (onlineOnly && !online) continue;

    peers.push({
      hostName,
      ip,
      ips,
      online,
      os: p.OS ?? "",
      self: isSelf,
    });
  }

  return peers;
}

/**
 * Resolves a peer by hostname or IP. Throws if not found or offline
 * (unless `allowOffline` is true).
 */
export async function resolvePeer(
  nameOrIp: string,
  allowOffline = false
): Promise<Peer> {
  const peers = await listPeers(false, false);
  const needle = nameOrIp.toLowerCase();
  const matches = peers.filter(
    (p) =>
      p.ip === nameOrIp ||
      p.hostName.toLowerCase() === needle ||
      p.hostName.toLowerCase().startsWith(needle)
  );
  if (matches.length === 0) {
    const available = peers
      .map((p) => `${p.hostName} (${p.ip})`)
      .join(", ");
    throw new Error(
      `No Tailscale peer matching "${nameOrIp}". Available: ${available || "(none)"}`
    );
  }
  // Prefer online peers when multiple share a hostname (common with Tailscale
  // when a device reconnects and gets a new IP — both entries may linger).
  const match = matches.find((p) => p.online) ?? matches[0];
  if (!match.online && !allowOffline) {
    throw new Error(
      `Peer ${match.hostName} (${match.ip}) is offline. Use --allow-offline to override.`
    );
  }
  return match;
}
