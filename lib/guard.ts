import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";

const TOKEN_TTL_MS = 9 * 60 * 1000;

function secret() {
  const s = process.env.DEMO_SECRET;
  if (!s) throw new Error("DEMO_SECRET is missing");
  if (s.length < 16) throw new Error(`DEMO_SECRET is too short (${s.length} chars)`);
  return s;
}

// Call before any sandbox is created, so a misconfigured deployment fails
// without starting (or leaking) a VM.
export function assertGuardConfigured() {
  secret();
}

type TokenPayload = { id: string; exp: number; vip?: boolean };

// A token proves this sandbox was created by this server, recently.
export function signSandbox(sandboxId: string, vip = false) {
  const payload = Buffer.from(
    JSON.stringify({ id: sandboxId, exp: Date.now() + TOKEN_TTL_MS, vip }),
  ).toString("base64url");
  const sig = createHmac("sha256", secret()).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export function readSandboxToken(
  token: string | undefined,
  sandboxId: string | undefined,
): TokenPayload | null {
  if (!token || !sandboxId) return null;
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return null;
  try {
    const expected = createHmac("sha256", secret()).update(payload).digest("base64url");
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    const data = JSON.parse(Buffer.from(payload, "base64url").toString()) as TokenPayload;
    return data.id === sandboxId && typeof data.exp === "number" && data.exp > Date.now()
      ? data
      : null;
  } catch (e) {
    // A misconfigured secret or a malformed token must reject the request, not crash the route.
    console.error("[guard] token check failed:", e instanceof Error ? e.message : e);
    return null;
  }
}

export const verifySandbox = (token: string | undefined, sandboxId: string | undefined) =>
  readSandboxToken(token, sandboxId) !== null;

// Private invite links: DEMO_ACCESS_CODES="code-one,code-two"
export function isVipCode(code?: string) {
  if (!code || code.length > 200) return false;
  const codes = (process.env.DEMO_ACCESS_CODES ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const given = Buffer.from(code);
  return codes.some((c) => {
    const known = Buffer.from(c);
    return known.length === given.length && timingSafeEqual(known, given);
  });
}

const num = (v: string | undefined, d: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : d;
};

const redisUrl = process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL;
const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN;
const redis = redisUrl && redisToken ? new Redis({ url: redisUrl, token: redisToken }) : null;

const SANDBOX_PER_HOUR = num(process.env.LIMIT_SANDBOX_PER_HOUR, 10);

const limiters = redis
  ? {
      runs: new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(num(process.env.LIMIT_RUNS_PER_DAY, 15), "1 d"),
        prefix: "vessel:runs",
      }),
      global: new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(num(process.env.LIMIT_GLOBAL_PER_DAY, 150), "1 d"),
        prefix: "vessel:global",
      }),
    }
  : null;

export function ipFrom(h: Headers) {
  return h.get("x-real-ip") ?? h.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
}

// Store a hash, never the raw IP address.
const who = (ip: string) => createHash("sha256").update(ip).digest("hex").slice(0, 24);

type Gate = { ok: true } | { ok: false; error: string };

const unavailable = {
  ok: false as const,
  error: "The demo is temporarily unavailable.",
};

// Takes a desktop slot. Call refund() if the desktop fails to start,
// so failed attempts never count against a visitor.
export async function takeSandboxSlot(
  ip: string,
  vip: boolean,
): Promise<{ ok: true; refund: () => Promise<void> } | { ok: false; error: string }> {
  const noop = async () => {};
  if (vip) return { ok: true, refund: noop };
  if (!redis) {
    console.error("[guard] Redis env vars are missing");
    return process.env.NODE_ENV === "production" ? unavailable : { ok: true, refund: noop };
  }
  const key = `vessel:sbx:${who(ip)}`;
  try {
    const n = await redis.incr(key);
    if (n === 1 || (await redis.ttl(key)) < 0) await redis.expire(key, 3600);
    const refund = async () => {
      await redis.decr(key).catch(() => {});
    };
    if (n > SANDBOX_PER_HOUR) {
      await refund();
      return {
        ok: false,
        error:
          "Too many desktops started from your network this hour. You can watch the recorded demo instead.",
      };
    }
    return { ok: true, refund };
  } catch (e) {
    console.error("[guard] sandbox limiter error:", e instanceof Error ? e.message : e);
    return unavailable;
  }
}

// VIP sessions skip the personal daily limit but still count toward the global cap.
export async function checkRunLimit(ip: string, vip: boolean): Promise<Gate> {
  if (!limiters) {
    console.error("[guard] Redis env vars are missing");
    return process.env.NODE_ENV === "production" ? unavailable : { ok: true };
  }
  try {
    if (!vip) {
      const personal = await limiters.runs.limit(who(ip));
      if (!personal.success) {
        return {
          ok: false,
          error:
            "Daily demo limit reached. You can watch the recorded demo, or run it yourself from the repo.",
        };
      }
    }
    const g = await limiters.global.limit("all");
    if (!g.success) {
      return {
        ok: false,
        error: "The demo has reached its daily capacity. Please try again tomorrow.",
      };
    }
    return { ok: true };
  } catch (e) {
    console.error("[guard] run limiter error:", e instanceof Error ? e.message : e);
    return unavailable;
  }
}