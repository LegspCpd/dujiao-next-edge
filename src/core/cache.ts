// Cache and object storage abstractions.
// Cloudflare: Workers KV for cache + uploads (or R2/KV).
// EdgeOne: KV (Edge Functions) or Blob (strong consistency) for cache; Blob for uploads.

export interface Cache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds?: number): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface StoredObject {
  body: Uint8Array;
  contentType: string;
}

export interface Storage {
  put(key: string, body: Uint8Array, contentType: string): Promise<void>;
  get(key: string): Promise<StoredObject | null>;
  delete(key: string): Promise<void>;
}

export async function cacheGetJson<T>(cache: Cache, key: string): Promise<T | null> {
  const raw = await cache.get(key);
  if (raw === null || raw === undefined || raw === '') return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function cacheSetJson(cache: Cache, key: string, value: unknown, ttlSeconds?: number): Promise<void> {
  await cache.set(key, JSON.stringify(value), ttlSeconds);
}

// ---------- Workers KV ----------

export class WorkersKvCache implements Cache {
  constructor(private readonly kv: any) {}

  async get(key: string): Promise<string | null> {
    const v = await this.kv.get(key, 'text');
    return v === undefined ? null : v;
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    const opts: Record<string, unknown> = {};
    if (ttlSeconds && ttlSeconds > 0) opts.expirationTtl = Math.max(60, Math.floor(ttlSeconds));
    await this.kv.put(key, value, opts);
  }

  async delete(key: string): Promise<void> {
    await this.kv.delete(key);
  }
}

// ---------- EdgeOne KV (no native TTL: envelope with expiry) ----------

export class EdgeOneKvCache implements Cache {
  constructor(private readonly kv: any) {}

  async get(key: string): Promise<string | null> {
    const raw = await this.kv.get(key);
    if (raw === null || raw === undefined) return null;
    try {
      const env = JSON.parse(String(raw));
      if (env && typeof env === 'object' && 'v' in env) {
        if (env.exp && Date.now() > env.exp) return null;
        return typeof env.v === 'string' ? env.v : JSON.stringify(env.v);
      }
    } catch {
      /* plain value */
    }
    return String(raw);
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    const env = ttlSeconds && ttlSeconds > 0 ? { v: value, exp: Date.now() + ttlSeconds * 1000 } : { v: value };
    await this.kv.put(key, JSON.stringify(env));
  }

  async delete(key: string): Promise<void> {
    await this.kv.delete(key);
  }
}

// ---------- EdgeOne Blob (strong consistency) ----------

export class BlobCache implements Cache {
  constructor(private readonly store: any) {}

  async get(key: string): Promise<string | null> {
    const raw = await this.store.get(`cache/${key}`, { type: 'text', consistency: 'strong' });
    if (raw === null || raw === undefined) return null;
    try {
      const env = JSON.parse(String(raw));
      if (env && typeof env === 'object' && 'v' in env) {
        if (env.exp && Date.now() > env.exp) return null;
        return typeof env.v === 'string' ? env.v : JSON.stringify(env.v);
      }
    } catch {
      /* plain value */
    }
    return String(raw);
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    const env = ttlSeconds && ttlSeconds > 0 ? { v: value, exp: Date.now() + ttlSeconds * 1000 } : { v: value };
    await this.store.set(`cache/${key}`, JSON.stringify(env));
  }

  async delete(key: string): Promise<void> {
    await this.store.delete(`cache/${key}`);
  }
}

// ---------- Memory (tests / local dev fallback) ----------

export class MemoryCache implements Cache {
  private readonly map = new Map<string, { v: string; exp: number }>();

  async get(key: string): Promise<string | null> {
    const item = this.map.get(key);
    if (!item) return null;
    if (item.exp && Date.now() > item.exp) {
      this.map.delete(key);
      return null;
    }
    return item.v;
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    this.map.set(key, { v: value, exp: ttlSeconds && ttlSeconds > 0 ? Date.now() + ttlSeconds * 1000 : 0 });
  }

  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }
}

// ---------- Storage adapters ----------

export class WorkersKvStorage implements Storage {
  constructor(private readonly kv: any) {}

  async put(key: string, body: Uint8Array, contentType: string): Promise<void> {
    await this.kv.put(`upload/${key}`, body, { metadata: { contentType } });
  }

  async get(key: string): Promise<StoredObject | null> {
    const res = await this.kv.getWithMetadata(`upload/${key}`, 'arrayBuffer');
    if (!res || res.value === null || res.value === undefined) return null;
    const contentType = (res.metadata && res.metadata.contentType) || 'application/octet-stream';
    return { body: new Uint8Array(res.value), contentType };
  }

  async delete(key: string): Promise<void> {
    await this.kv.delete(`upload/${key}`);
  }
}

export class EdgeOneKvStorage implements Storage {
  constructor(private readonly kv: any) {}

  async put(key: string, body: Uint8Array, contentType: string): Promise<void> {
    let bin = '';
    for (const b of body) bin += String.fromCharCode(b);
    await this.kv.put(`upload_${key.replace(/[^A-Za-z0-9_]/g, '_')}`, JSON.stringify({ contentType, data: btoa(bin) }));
  }

  async get(key: string): Promise<StoredObject | null> {
    const raw = await this.kv.get(`upload_${key.replace(/[^A-Za-z0-9_]/g, '_')}`);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(String(raw));
      const bin = atob(parsed.data || '');
      const body = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) body[i] = bin.charCodeAt(i);
      return { body, contentType: parsed.contentType || 'application/octet-stream' };
    } catch {
      return null;
    }
  }

  async delete(key: string): Promise<void> {
    await this.kv.delete(`upload_${key.replace(/[^A-Za-z0-9_]/g, '_')}`);
  }
}

export class BlobStorage implements Storage {
  constructor(private readonly store: any) {}

  async put(key: string, body: Uint8Array, contentType: string): Promise<void> {
    await this.store.set(`uploads/${key}`, body);
    await this.store.setJSON(`uploads/${key}.meta`, { contentType });
  }

  async get(key: string): Promise<StoredObject | null> {
    const body = await this.store.get(`uploads/${key}`, { type: 'arrayBuffer', consistency: 'strong' });
    if (body === null || body === undefined) return null;
    const meta = await this.store.get(`uploads/${key}.meta`, { type: 'json', consistency: 'strong' });
    return {
      body: body instanceof ArrayBuffer ? new Uint8Array(body) : new Uint8Array(body as any),
      contentType: (meta && meta.contentType) || 'application/octet-stream',
    };
  }

  async delete(key: string): Promise<void> {
    await this.store.delete(`uploads/${key}`);
    await this.store.delete(`uploads/${key}.meta`);
  }
}

export class MemoryStorage implements Storage {
  private readonly map = new Map<string, StoredObject>();

  async put(key: string, body: Uint8Array, contentType: string): Promise<void> {
    this.map.set(key, { body: new Uint8Array(body), contentType });
  }

  async get(key: string): Promise<StoredObject | null> {
    return this.map.get(key) ?? null;
  }

  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }
}
