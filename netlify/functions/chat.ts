/**
 * The only place that knows the chat API key. The browser's queue calls this; this calls the chat backend
 * (the multi-service platform's guest chat API, `/api/public/chat`).
 *
 *   POST { action: 'create', service, name, email, subject, message }
 *     200 { status: 'created', chat: ChatCredentials }
 *   POST { action: 'message', chat, text }              first message, sent as the guest
 *     200 { status: 'sent' }  |  401 { status: 'link_expired' }  (renew, then send again)
 *   POST { action: 'renew', chat }                      fresh link before (or after) the old one expires
 *     200 { status: 'renewed', chat: ChatCredentials }  |  410 { status: 'expired' }  (start a new chat)
 *
 *   503 { status: 'warming', retryAfterMs }   backend asleep or failing: nothing changed, try later
 *   400 { status: 'invalid', field }   403 foreign origin   405 not POST   500 { status: 'misconfigured' }
 *
 * ChatCredentials = { conversationId, signature, expiresAt, renewToken, guestUrl }
 *
 * Expiry, in two layers:
 *   - The signed link the browser holds is short-lived (LINK_TTL_MINUTES, 24 h), so a copied link or a leaked
 *     localStorage entry stops working soon.
 *   - The renew token lets this browser get a new link without the visitor doing anything. It is an HMAC this
 *     function signs over the conversation id and the time it was issued, and every renewal issues a new one,
 *     so the chat stays reachable as long as the visitor comes back within RENEW_WINDOW_DAYS (30). After that
 *     the browser forgets the chat and the visitor starts a new one. Nothing is stored server-side for this.
 *
 * Each chat is created with a random `externalId`, so the backend never matches a chat by email: typing
 * someone else's email into the form gives you a new, empty chat, not theirs.
 *
 * Netlify stops synchronous functions after 10 s, so every upstream call has a short timeout. A sleeping
 * backend (Render's free tier) is woken by the first check and answered with 503; the queue retries.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const WAKE_TIMEOUT_MS = 4_000;
const UPSTREAM_TIMEOUT_MS = 5_000;
const WARMING_RETRY_MS = 15_000;
const FAILING_RETRY_MS = 60_000;
export const LINK_TTL_MINUTES = 24 * 60;
export const RENEW_WINDOW_DAYS = 30;
const RENEW_WINDOW_MS = RENEW_WINDOW_DAYS * 24 * 60 * 60 * 1000;
const SERVICES = new Set(['hire_me', 'contact']);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OBJECT_ID = /^[a-f0-9]{24}$/;
const SIGNATURE = /^[a-f0-9]{64}$/;

type Config = { base: string; key: string; secret: string; frontend: string; renewSecret: string };

export type ChatCredentials = {
  conversationId: string;
  signature: string;
  expiresAt: number;
  renewToken: string;
  guestUrl: string;
};

function readConfig(): Config | null {
  // CHAT_API_BASE is the backend origin, e.g. https://movie-booking-7ykz.onrender.com
  const base = process.env.CHAT_API_BASE?.trim().replace(/\/+$/, '').replace(/\/api$/, '');
  const key = process.env.CHAT_API_KEY?.trim();
  const secret = process.env.CHAT_API_SECRET?.trim();
  const frontend = process.env.CHAT_FRONTEND_BASE?.trim().replace(/\/+$/, '');
  // Signs renew tokens. Falls back to a key derived from the API secret so one less variable is required;
  // set CHAT_RENEW_SECRET to rotate renew tokens without touching the API key.
  const renewSecret = process.env.CHAT_RENEW_SECRET?.trim() || (secret ? `renew:${secret}` : '');
  if (!base || !key || !secret || !frontend || !renewSecret) return null;
  return { base, key, secret, frontend, renewSecret };
}

function reply(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

const warming = (retryAfterMs: number) => reply(503, { status: 'warming', retryAfterMs });
const invalid = (field: string) => reply(400, { status: 'invalid', field });

/**
 * Accept only requests made by the site itself in a browser: its own origin, its Netlify deploy URLs, and
 * localhost during local development. A same-origin request without an Origin header must carry the browser's
 * Sec-Fetch-Site marker. This stops other websites and casual scripts; it is not a rate limit (anyone can forge
 * headers), so real rate limiting belongs on the chat backend or in Netlify's function settings.
 */
function isAllowedRequest(headers: Headers): boolean {
  const origin = headers.get('origin');
  if (!origin) return headers.get('sec-fetch-site') === 'same-origin';
  const allowed = new Set(
    ['https://sudhis.netlify.app', process.env.URL, process.env.DEPLOY_PRIME_URL, process.env.DEPLOY_URL].filter(
      (value): value is string => Boolean(value),
    ),
  );
  if (allowed.has(origin)) return true;
  try {
    const { protocol, hostname } = new URL(origin);
    if (hostname === 'localhost' || hostname === '127.0.0.1') return process.env.CONTEXT === 'dev';
    return protocol === 'https:' && hostname.endsWith('--sudhis.netlify.app');
  } catch {
    return false;
  }
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** Any HTTP answer at all means the server is up. Also wakes it if it was asleep. */
async function isAwake(base: string): Promise<boolean> {
  try {
    await fetchWithTimeout(`${base}/`, { method: 'GET' }, WAKE_TIMEOUT_MS);
    return true;
  } catch {
    return false;
  }
}

function text(value: unknown, min: number, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length >= min && trimmed.length <= max ? trimmed : null;
}

// ── Renew tokens: `<issuedAtMs>.<hmac>` over "renew:<conversationId>:<issuedAtMs>" ──────────────────────────

function sign(secret: string, conversationId: string, issuedAt: number): string {
  return createHmac('sha256', secret).update(`renew:${conversationId}:${issuedAt}`).digest('base64url');
}

export function issueRenewToken(secret: string, conversationId: string, now = Date.now()): string {
  return `${now}.${sign(secret, conversationId, now)}`;
}

/** True when the token was signed by us for this conversation and is still inside the renew window. */
export function verifyRenewToken(secret: string, conversationId: string, token: string, now = Date.now()): boolean {
  const [issued, mac] = token.split('.');
  const issuedAt = Number(issued);
  if (!mac || !Number.isSafeInteger(issuedAt) || issuedAt > now + 60_000 || now - issuedAt > RENEW_WINDOW_MS) return false;
  const expected = Buffer.from(sign(secret, conversationId, issuedAt));
  const given = Buffer.from(mac);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

// ── Backend calls ─────────────────────────────────────────────────────────────────────────────────────────

type SignedLink = { conversationId: string; signature: string; expiresAt: number };

/** Pull the id, signature and expiry out of the backend's `signedUrl` (`<frontend>/chat/<id>?signature=…&expiresAt=…`). */
export function parseSignedUrl(signedUrl: unknown): SignedLink | null {
  if (typeof signedUrl !== 'string') return null;
  try {
    const url = new URL(signedUrl);
    const conversationId = url.pathname.split('/').filter(Boolean).pop() ?? '';
    const signature = url.searchParams.get('signature') ?? '';
    const expiresAt = Number(url.searchParams.get('expiresAt'));
    if (!OBJECT_ID.test(conversationId) || !SIGNATURE.test(signature) || !Number.isSafeInteger(expiresAt)) return null;
    return { conversationId, signature, expiresAt };
  } catch {
    return null;
  }
}

function credentials(config: Config, link: SignedLink): ChatCredentials {
  const guestUrl = new URL(`${config.frontend}/chat/${link.conversationId}`);
  guestUrl.searchParams.set('signature', link.signature);
  guestUrl.searchParams.set('expiresAt', String(link.expiresAt));
  return { ...link, renewToken: issueRenewToken(config.renewSecret, link.conversationId), guestUrl: guestUrl.toString() };
}

function apiHeaders(config: Config): Record<string, string> {
  return { 'Content-Type': 'application/json', 'X-API-Key': config.key, 'X-API-Secret': config.secret };
}

type StoredChat = Pick<ChatCredentials, 'conversationId' | 'signature' | 'expiresAt' | 'renewToken'>;

/** The credentials object the browser sends back: shape-checked, never trusted beyond that. */
function readChat(value: unknown): StoredChat | null {
  if (!value || typeof value !== 'object') return null;
  const chat = value as Record<string, unknown>;
  const conversationId = typeof chat.conversationId === 'string' ? chat.conversationId : '';
  const signature = typeof chat.signature === 'string' ? chat.signature : '';
  const renewToken = typeof chat.renewToken === 'string' ? chat.renewToken.slice(0, 200) : '';
  const expiresAt = typeof chat.expiresAt === 'number' ? chat.expiresAt : NaN;
  if (!OBJECT_ID.test(conversationId) || !SIGNATURE.test(signature) || !Number.isSafeInteger(expiresAt) || !renewToken) return null;
  return { conversationId, signature, expiresAt, renewToken };
}

async function createChat(config: Config, body: Record<string, unknown>): Promise<Response> {
  const service = typeof body.service === 'string' && SERVICES.has(body.service) ? body.service : null;
  if (!service) return invalid('service');
  const name = text(body.name, 2, 80);
  if (!name) return invalid('name');
  const email = text(body.email, 3, 254);
  if (!email || !EMAIL.test(email)) return invalid('email');
  const subject = text(body.subject, 2, 200);
  if (!subject) return invalid('subject');
  const message = text(body.message, 2, 4000);
  if (!message) return invalid('message');

  if (!(await isAwake(config.base))) return warming(WARMING_RETRY_MS);

  let response: Response;
  try {
    response = await fetchWithTimeout(
      `${config.base}/api/public/chat/conversation`,
      {
        method: 'POST',
        headers: apiHeaders(config),
        body: JSON.stringify({
          name,
          email,
          // A new random id per chat: the backend never looks chats up by email.
          externalId: randomBytes(18).toString('base64url'),
          expiryMinutes: LINK_TTL_MINUTES,
        }),
      },
      UPSTREAM_TIMEOUT_MS,
    );
  } catch {
    return warming(WARMING_RETRY_MS);
  }
  // 400 means the backend refused the fields (it validates them too): don't retry forever.
  if (response.status === 400) return invalid('message');
  const payload = (await response.json().catch(() => ({}))) as { success?: boolean; data?: { signedUrl?: string } };
  const link = response.ok && payload.success ? parseSignedUrl(payload.data?.signedUrl) : null;
  if (!link) return warming(FAILING_RETRY_MS);
  return reply(200, { status: 'created', chat: credentials(config, link) });
}

async function sendMessage(config: Config, body: Record<string, unknown>): Promise<Response> {
  const chat = readChat(body.chat);
  if (!chat) return invalid('chat');
  const message = text(body.text, 1, 6000);
  if (!message) return invalid('text');
  const query = new URLSearchParams({ signature: chat.signature, expiresAt: String(chat.expiresAt) });
  try {
    const response = await fetchWithTimeout(
      `${config.base}/api/public/chat/conversation/${chat.conversationId}/messages?${query}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contentType: 'text', text: message }) },
      UPSTREAM_TIMEOUT_MS,
    );
    if (response.ok) return reply(200, { status: 'sent' });
    // An expired link: the queue renews and tries again.
    if (response.status === 401) return reply(401, { status: 'link_expired' });
    return warming(FAILING_RETRY_MS);
  } catch {
    return warming(WARMING_RETRY_MS);
  }
}

async function renewChat(config: Config, body: Record<string, unknown>): Promise<Response> {
  const chat = readChat(body.chat);
  if (!chat) return invalid('chat');
  // The renew token, not the (possibly expired) signature, proves this browser started the chat.
  if (!verifyRenewToken(config.renewSecret, chat.conversationId, chat.renewToken)) return reply(410, { status: 'expired' });

  if (!(await isAwake(config.base))) return warming(WARMING_RETRY_MS);
  let response: Response;
  try {
    response = await fetchWithTimeout(
      `${config.base}/api/public/chat/conversation/signed-url`,
      { method: 'POST', headers: apiHeaders(config), body: JSON.stringify({ conversationId: chat.conversationId, expiryMinutes: LINK_TTL_MINUTES }) },
      UPSTREAM_TIMEOUT_MS,
    );
  } catch {
    return warming(WARMING_RETRY_MS);
  }
  // The conversation is gone on the backend (deleted, or the database was reset): start over.
  if (response.status === 404 || response.status === 400) return reply(410, { status: 'expired' });
  const payload = (await response.json().catch(() => ({}))) as { success?: boolean; data?: { signedUrl?: string } };
  const link = response.ok && payload.success ? parseSignedUrl(payload.data?.signedUrl) : null;
  if (!link) return warming(FAILING_RETRY_MS);
  return reply(200, { status: 'renewed', chat: credentials(config, link) });
}

export default async function handler(request: Request): Promise<Response> {
  if (request.method !== 'POST') return reply(405, { status: 'method_not_allowed' });
  if (!isAllowedRequest(request.headers)) return reply(403, { status: 'forbidden' });

  const config = readConfig();
  if (!config) return reply(500, { status: 'misconfigured' });

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await request.json();
    if (!parsed || typeof parsed !== 'object') return invalid('body');
    body = parsed as Record<string, unknown>;
  } catch {
    return invalid('body');
  }

  if (body.action === 'create') return createChat(config, body);
  if (body.action === 'message') return sendMessage(config, body);
  if (body.action === 'renew') return renewChat(config, body);
  return invalid('action');
}
