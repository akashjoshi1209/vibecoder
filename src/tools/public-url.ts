import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

function privateIPv4(address: string): boolean {
  const p = address.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p;
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 0 || b === 168)) ||
    (a === 192 && b === 88 && p[2] === 99) ||
    (a === 198 && (b === 18 || b === 19 || b === 51 && p[2] === 100)) ||
    (a === 203 && b === 0 && p[2] === 113)
  );
}

function privateIPv6(address: string): boolean {
  const ip = address.toLowerCase().split("%")[0];
  const halves = ip.split("::");
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length > 1 && halves[1] ? halves[1].split(":") : [];
  const groups = halves.length > 1
    ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right]
    : left;
  if (groups.length !== 8) return true;
  const first = parseInt(groups[0], 16);
  // Public IPv6 unicast is currently allocated from 2000::/3. Reject all
  // special-use ranges outside it, including mapped IPv4 addresses.
  if (!Number.isFinite(first) || first < 0x2000 || first > 0x3fff) return true;
  if ((groups[0] === "2001" && (groups[1] === "0" || groups[1] === "db8")) || groups[0] === "2002") return true;
  return false;
}

/** Reject local/private destinations before a model-directed HTTP request. */
export async function assertPublicHttpUrl(raw: string, signal?: AbortSignal): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("invalid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("only HTTP and HTTPS URLs are supported");
  if (url.username || url.password) throw new Error("URLs containing credentials are not allowed");
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("local and internal hostnames are not allowed");
  }
  const kind = isIP(host);
  if (kind === 4 && privateIPv4(host)) throw new Error("private or reserved IP addresses are not allowed");
  if (kind === 6 && privateIPv6(host)) throw new Error("private or reserved IP addresses are not allowed");
  if (!kind) {
    if (signal?.aborted) throw new Error("URL validation aborted");
    let onAbort: (() => void) | undefined;
    const aborted = signal
      ? new Promise<never>((_, reject) => {
          onAbort = () => reject(new Error("URL validation aborted"));
          signal.addEventListener("abort", onAbort, { once: true });
        })
      : null;
    let addresses: Array<{ address: string; family: number }>;
    try {
      const result = lookup(host, { all: true, verbatim: true });
      addresses = aborted ? await Promise.race([result, aborted]) : await result;
    } finally {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
    if (!addresses.length) throw new Error("hostname did not resolve");
    for (const item of addresses) {
      if (item.family === 4 ? privateIPv4(item.address) : privateIPv6(item.address)) {
        throw new Error("hostname resolves to a private or reserved IP address");
      }
    }
  }
  return url;
}
