function parseIpv4(ip: string): bigint | null {
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  let value = 0n;
  for (let i = 1; i <= 4; i++) {
    if (m[i].length > 1 && m[i].startsWith('0')) return null;
    const n = Number(m[i]);
    if (n > 255) return null;
    value = (value << 8n) | BigInt(n);
  }
  return value;
}

function parseIpv6(ip: string): bigint | null {
  if (!ip.includes(':')) return null;
  let addr = ip.toLowerCase();
  if (addr.includes('%')) return null;
  let tail: bigint | null = null;
  const lastColon = addr.lastIndexOf(':');
  const tailPart = addr.slice(lastColon + 1);
  if (tailPart.includes('.')) {
    const v4 = parseIpv4(tailPart);
    if (v4 === null) return null;
    tail = v4;
    addr = addr.slice(0, lastColon + 1) + '0:0';
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && missing < 1) return null;
  const groups = [...left, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...right];
  if (groups.length !== 8) return null;
  let value = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    value = (value << 16n) | BigInt(parseInt(g, 16));
  }
  if (tail !== null) value = (value & ~0xffffffffn) | tail;
  return value;
}

function isPublicIpv4(v: bigint): boolean {
  const a = Number((v >> 24n) & 0xffn);
  const b = Number((v >> 16n) & 0xffn);
  const c = Number((v >> 8n) & 0xffn);
  if (a === 0) return false;
  if (a === 10) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && c === 0) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a >= 224) return false;
  return true;
}

export function isPublicIp(raw: string): boolean {
  const ip = raw.trim().replace(/^\[|\]$/g, '');
  if (!ip) return false;
  const v4 = parseIpv4(ip);
  if (v4 !== null) return isPublicIpv4(v4);
  const v6 = parseIpv6(ip);
  if (v6 === null) return false;
  if (v6 === 0n || v6 === 1n) return false;
  if (v6 >> 32n === 0xffffn) return isPublicIpv4(v6 & 0xffffffffn);
  if (v6 >> 32n === 0n) return isPublicIpv4(v6 & 0xffffffffn);
  if ((v6 >> 121n) >= 0x7en) return false; // fc00::/7 unique local
  if ((v6 >> 118n) === 0x3fan) return false; // fe80::/10 link local
  if ((v6 >> 120n) === 0xffn) return false; // ff00::/8 multicast
  if ((v6 >> 112n) === 0x2002n) return isPublicIpv4((v6 >> 80n) & 0xffffffffn); // 6to4
  return true;
}

export function isForbiddenHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa')) return true;
  return false;
}

function isIpLiteral(host: string): boolean {
  return parseIpv4(host) !== null || parseIpv6(host) !== null;
}

async function resolveHostIps(hostname: string): Promise<{ ips: string[]; failed: boolean }> {
  const ips: string[] = [];
  let failed = false;
  for (const type of ['A', 'AAAA']) {
    try {
      const res = await fetch(
        `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=${type}`,
        { headers: { Accept: 'application/dns-json' }, signal: AbortSignal.timeout(3000) },
      );
      if (!res.ok) {
        failed = true;
        continue;
      }
      const data = (await res.json()) as { Answer?: Array<{ type?: number; data?: string }> };
      for (const ans of data.Answer ?? []) {
        if (typeof ans.data !== 'string') continue;
        if (type === 'A' && ans.type === 1) ips.push(ans.data);
        if (type === 'AAAA' && ans.type === 28) ips.push(ans.data);
      }
    } catch {
      failed = true;
    }
  }
  if (!ips.length) {
    failed = true;
    if (!(typeof __EDGE_TARGET__ !== 'undefined' && __EDGE_TARGET__ === 'cloudflare')) {
      try {
        const dns = await import('node:dns/promises');
        const results = await dns.lookup(hostname, { all: true, verbatim: true });
        for (const r of results) {
          if (r && typeof r.address === 'string') ips.push(r.address);
        }
        if (ips.length) failed = false;
      } catch {
        /* ignore */
      }
    }
  }
  return { ips, failed };
}

function allowPrivateOutbound(): boolean {
  try {
    const g = globalThis as unknown as { process?: { env?: Record<string, string | undefined> } };
    if (g.process?.env?.ALLOW_PRIVATE_OUTBOUND === '1') return true;
  } catch {
    /* ignore */
  }
  return false;
}

export async function validateOutboundUrl(rawUrl: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('invalid url');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('unsupported protocol');
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) throw new Error('missing host');
  if (allowPrivateOutbound()) return url;
  if (isForbiddenHostname(host)) throw new Error('forbidden host');
  if (isIpLiteral(host)) {
    if (!isPublicIp(host)) throw new Error('forbidden address');
    return url;
  }
  const resolved = await resolveHostIps(host);
  if (resolved.failed && !resolved.ips.length) throw new Error('dns resolution failed');
  for (const ip of resolved.ips) {
    if (!isPublicIp(ip)) throw new Error('forbidden address');
  }
  return url;
}

export async function readResponseBytesLimited(res: Response, maxBytes: number): Promise<Uint8Array> {
  const contentLength = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(`response exceeds ${maxBytes} bytes`);
  }
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new Error(`response exceeds ${maxBytes} bytes`);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.length;
    if (total > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
      throw new Error(`response exceeds ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
