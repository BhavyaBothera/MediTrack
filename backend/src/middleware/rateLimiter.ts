import { Request, Response, NextFunction } from 'express';
import { supabaseAdmin } from '../config/supabase';

/**
 * =============================================================================
 * MEDITRACK RATE LIMITER ARCHITECTURE
 * =============================================================================
 * Default store (`MemoryRateLimitStore`):
 *   Zero-dependency in-process counters suitable for local execution and
 *   single-instance deployments.
 *
 * Multi-instance store (`PostgresRateLimitStore`):
 *   Set `RATE_LIMIT_STORE=postgres` after applying migration 010 to enforce
 *   atomic shared counters across multiple backend instances using the
 *   `service_role`-only `consume_rate_limit_atomic` RPC backed by
 *   `public.rate_limit_buckets` (RLS default-deny). Requires no external Redis
 *   credentials.
 * =============================================================================
 */

export interface RateLimitRecord {
  count: number;
  resetTime: number;
}

/**
 * Pluggable store interface supporting in-memory, Redis, or cloud KV stores.
 */
export interface IRateLimitStore {
  get(key: string): Promise<RateLimitRecord | undefined> | RateLimitRecord | undefined;
  increment(key: string, windowMs: number): Promise<RateLimitRecord> | RateLimitRecord;
  cleanup?(): Promise<void> | void;
}

/**
 * Robust in-memory rate limit store with TTL eviction and size limits.
 */
export class MemoryRateLimitStore implements IRateLimitStore {
  private store = new Map<string, RateLimitRecord>();
  private readonly maxEntries: number;

  constructor(maxEntries: number = 10000) {
    this.maxEntries = maxEntries;

    // Periodically sweep expired entries every 60 seconds
    setInterval(() => {
      this.cleanup();
    }, 60000).unref();
  }

  get(key: string): RateLimitRecord | undefined {
    const record = this.store.get(key);
    if (!record) return undefined;
    if (Date.now() > record.resetTime) {
      this.store.delete(key);
      return undefined;
    }
    return record;
  }

  increment(key: string, windowMs: number): RateLimitRecord {
    const now = Date.now();
    const existing = this.get(key);

    // If cache is unexpectedly large (e.g. distributed IP flood), prune expired entries immediately
    if (this.store.size >= this.maxEntries) {
      this.cleanup();
    }

    if (!existing || now > existing.resetTime) {
      const record: RateLimitRecord = { count: 1, resetTime: now + windowMs };
      this.store.set(key, record);
      return record;
    }

    existing.count += 1;
    return existing;
  }

  cleanup(): void {
    const now = Date.now();
    for (const [key, record] of this.store.entries()) {
      if (now > record.resetTime) {
        this.store.delete(key);
      }
    }
  }

  size(): number {
    return this.store.size;
  }
}

/**
 * Multi-instance PostgreSQL rate-limit store using migration 010's
 * `consume_rate_limit_atomic` RPC. Fails closed if the RPC is unavailable.
 */
export class PostgresRateLimitStore implements IRateLimitStore {
  private client: any;

  constructor(client?: any) {
    this.client = client || supabaseAdmin;
  }

  async get(_key: string): Promise<RateLimitRecord | undefined> {
    return undefined;
  }

  async increment(key: string, windowMs: number): Promise<RateLimitRecord> {
    const safeKey = String(key || 'unknown').slice(0, 512);
    const { data, error } = await this.client.rpc('consume_rate_limit_atomic', {
      p_bucket_key: safeKey,
      p_window_ms: Math.max(1000, Math.floor(windowMs)),
    });

    if (error || !data) {
      const msg = String(error?.message || 'Rate-limit RPC failed');
      const err: any = new Error(
        error?.code === 'PGRST202' || msg.includes('consume_rate_limit_atomic')
          ? 'PostgreSQL rate-limit RPC is unavailable until migration 010 is applied.'
          : `Rate-limit store error: ${msg}`
      );
      err.statusCode = 503;
      throw err;
    }

    const row = Array.isArray(data) ? data[0] : data;
    return {
      count: Number(row?.request_count ?? 1),
      resetTime: Number(row?.reset_at_ms ?? Date.now() + windowMs),
    };
  }

  async cleanup(maxRows = 1000): Promise<void> {
    const { error } = await this.client.rpc('cleanup_expired_rate_limit_buckets', {
      p_max_rows: maxRows,
    });
    if (error && error.code !== 'PGRST202') {
      console.warn('[PostgresRateLimitStore] Cleanup warning:', error.message);
    }
  }
}

function createConfiguredStore(): IRateLimitStore {
  const mode = String(process.env.RATE_LIMIT_STORE || 'memory').trim().toLowerCase();
  if (mode === 'postgres') {
    return new PostgresRateLimitStore();
  }
  return new MemoryRateLimitStore();
}

/**
 * Resolves client IP address safely without trusting unvalidated proxy headers.
 */
export function getClientIp(req: Request): string {
  // If trust proxy is explicitly enabled on Express app, req.ip resolves the verified client address
  if (req.app && req.app.get('trust proxy')) {
    return req.ip || req.socket.remoteAddress || 'unknown';
  }

  // Without trusted proxy configuration, NEVER trust arbitrary X-Forwarded-For headers
  return req.socket.remoteAddress || 'unknown';
}

export function createRateLimiter(options: {
  windowMs: number;
  maxRequests: number;
  message?: string;
  store?: IRateLimitStore;
  keyGenerator?: (req: Request) => string;
}) {
  const store = options.store || createConfiguredStore();

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const ip = getClientIp(req);
      const key = options.keyGenerator ? options.keyGenerator(req) : `${req.baseUrl || req.path}_${ip}`;
      const now = Date.now();

      const record = await store.increment(key, options.windowMs);

      res.setHeader('X-RateLimit-Limit', options.maxRequests);

      if (record.count > options.maxRequests) {
        const retryAfterSec = Math.max(1, Math.ceil((record.resetTime - now) / 1000));
        res.setHeader('Retry-After', retryAfterSec);
        res.setHeader('X-RateLimit-Remaining', 0);
        res.status(429).json({
          success: false,
          error: options.message || 'Too many requests. Please try again later.',
          retryAfter: retryAfterSec,
        });
        return;
      }

      res.setHeader('X-RateLimit-Remaining', Math.max(0, options.maxRequests - record.count));
      next();
    } catch (err: any) {
      console.error('[RateLimiter] Store error:', err?.message || err);
      res.status(err?.statusCode || 503).json({
        success: false,
        error: 'Rate limiting service is temporarily unavailable. Please retry shortly.',
      });
    }
  };
}

// 15 requests per 15 minutes for authentication endpoints (strict brute-force defense)
export const authRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 15,
  message: 'Too many authentication attempts. Please wait 15 minutes before trying again.',
});

// 180 requests per minute for general authenticated API
export const apiRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 180,
  message: 'API rate limit exceeded. Please slow down your requests.',
});
