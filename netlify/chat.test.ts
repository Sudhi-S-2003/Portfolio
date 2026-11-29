// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import handler, { issueRenewToken, parseSignedUrl, RENEW_WINDOW_DAYS, verifyRenewToken } from './functions/chat';

const CONV = 'a'.repeat(24);
const SIG = 'b'.repeat(64);
const SIG2 = 'c'.repeat(64);
const signed = (id: string, sig: string, exp: number) => `https://backend-frontend.example/chat/${id}?signature=${sig}&expiresAt=${exp}`;

const ENV = {
  CHAT_API_BASE: 'https://chat-api.example',
  CHAT_API_KEY: 'test-key',
  CHAT_API_SECRET: 'test-secret-value',
  CHAT_FRONTEND_BASE: 'https://chat-ui.example',
  // Unset on purpose (a local .env.local may define it): the tests use the fallback derived from the API secret.
  CHAT_RENEW_SECRET: '',
};

const validCreate = {
  action: 'create',
  service: 'hire_me',
  name: 'Asha Menon',
  email: 'asha@example.com',
  subject: 'Job opportunity: Asha Menon',
  message: 'We have a backend role open.',
};

function request(body: unknown, init: { method?: string; origin?: string } = {}) {
  return new Request('https://sudhis.netlify.app/.netlify/functions/chat', {
    method: init.method ?? 'POST',
    headers: { 'Content-Type': 'application/json', Origin: init.origin ?? 'https://sudhis.netlify.app' },
    ...(init.method === 'GET' ? {} : { body: JSON.stringify(body) }),
  });
}

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  for (const [key, value] of Object.entries(ENV)) vi.stubEnv(key, value);
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('chat function', () => {
  it('only accepts POST', async () => {
    const response = await handler(request(null, { method: 'GET' }));
    expect(response.status).toBe(405);
  });

  it('refuses scripted calls that send no Origin and no same-origin fetch marker', async () => {
    const bare = new Request('https://sudhis.netlify.app/.netlify/functions/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(validCreate),
    });
    expect((await handler(bare)).status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('accepts a same-origin browser request that omits Origin', async () => {
    fetchMock.mockRejectedValueOnce(new DOMException('aborted', 'AbortError'));
    const sameOrigin = new Request('https://sudhis.netlify.app/.netlify/functions/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify(validCreate),
    });
    expect((await handler(sameOrigin)).status).toBe(503);
  });

  it('refuses localhost in production but allows it in local development', async () => {
    vi.stubEnv('CONTEXT', 'production');
    expect((await handler(request(validCreate, { origin: 'http://localhost:5173' }))).status).toBe(403);
    vi.stubEnv('CONTEXT', 'dev');
    fetchMock.mockRejectedValueOnce(new DOMException('aborted', 'AbortError'));
    expect((await handler(request(validCreate, { origin: 'http://localhost:5173' }))).status).toBe(503);
  });

  it('refuses calls from other websites', async () => {
    const response = await handler(request(validCreate, { origin: 'https://evil.example' }));
    expect(response.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports missing configuration without leaking any value', async () => {
    vi.stubEnv('CHAT_API_BASE', '');
    const response = await handler(request(validCreate));
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ status: 'misconfigured' });
    expect(text).not.toContain('test-secret-value');
  });

  it('rejects an invalid email with the field name', async () => {
    const response = await handler(request({ ...validCreate, email: 'not-an-email' }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ status: 'invalid', field: 'email' });
  });

  it('answers "warming" and creates nothing while the backend sleeps', async () => {
    fetchMock.mockRejectedValueOnce(new DOMException('The operation was aborted.', 'AbortError'));
    const response = await handler(request(validCreate));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: 'warming', retryAfterMs: 15000 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('creates the chat with a random externalId and a 24 h link, and returns renewable credentials', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('not found', { status: 404 }))
      .mockResolvedValueOnce(jsonResponse(201, { success: true, data: { signedUrl: signed(CONV, SIG, 9_999_999) } }));
    const response = await handler(request(validCreate));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      status: 'created',
      chat: {
        conversationId: CONV,
        signature: SIG,
        expiresAt: 9_999_999,
        guestUrl: `https://chat-ui.example/chat/${CONV}?signature=${SIG}&expiresAt=9999999`,
      },
    });
    expect(body.chat.renewToken).toMatch(/^\d+\.[\w-]+$/);
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe('https://chat-api.example/api/public/chat/conversation');
    expect(init.headers).toMatchObject({ 'X-API-Key': 'test-key', 'X-API-Secret': 'test-secret-value' });
    const sent = JSON.parse(init.body as string);
    expect(sent).toMatchObject({ name: 'Asha Menon', email: 'asha@example.com', expiryMinutes: 24 * 60 });
    expect(sent.externalId).toMatch(/^[\w-]{16,64}$/);
  });

  it('uses a different externalId for every chat, so an email never finds an old one', async () => {
    const ok = () => jsonResponse(201, { success: true, data: { signedUrl: signed(CONV, SIG, 1) } });
    fetchMock.mockResolvedValueOnce(new Response('')).mockResolvedValueOnce(ok()).mockResolvedValueOnce(new Response('')).mockResolvedValueOnce(ok());
    await handler(request(validCreate));
    await handler(request(validCreate));
    const ids = [1, 3].map((i) => JSON.parse((fetchMock.mock.calls[i] as [string, RequestInit])[1].body as string).externalId);
    expect(ids[0]).not.toBe(ids[1]);
  });

  it('treats an upstream failure as "warming" so the queue tries again later', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('ok'))
      .mockResolvedValueOnce(jsonResponse(502, { success: false }));
    const response = await handler(request(validCreate));
    expect(response.status).toBe(503);
    expect((await response.json()).status).toBe('warming');
  });

  it('sends the first message as the guest with the signed link', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(201, { success: true }));
    const chat = { conversationId: CONV, signature: SIG, expiresAt: 123, renewToken: 'x.y' };
    const response = await handler(request({ action: 'message', chat, text: 'Hire Me Request' }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'sent' });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`https://chat-api.example/api/public/chat/conversation/${CONV}/messages?signature=${SIG}&expiresAt=123`);
    expect(JSON.parse(init.body as string)).toEqual({ contentType: 'text', text: 'Hire Me Request' });
  });

  it('tells the queue to renew when the link has expired', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(401, { success: false, code: 'INVALID_SIGNATURE' }));
    const chat = { conversationId: CONV, signature: SIG, expiresAt: 123, renewToken: 'x.y' };
    const response = await handler(request({ action: 'message', chat, text: 'Hi' }));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ status: 'link_expired' });
  });

  describe('renew', () => {
    const renewSecret = `renew:${ENV.CHAT_API_SECRET}`;
    const chatWith = (renewToken: string) => ({ conversationId: CONV, signature: SIG, expiresAt: 1, renewToken });

    it('issues a fresh link and a fresh renew token for a valid token', async () => {
      fetchMock
        .mockResolvedValueOnce(new Response(''))
        .mockResolvedValueOnce(jsonResponse(200, { success: true, data: { signedUrl: signed(CONV, SIG2, 5_000) } }));
      const response = await handler(request({ action: 'renew', chat: chatWith(issueRenewToken(renewSecret, CONV, Date.now() - 1000)) }));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ status: 'renewed', chat: { conversationId: CONV, signature: SIG2, expiresAt: 5_000 } });
      const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
      expect(url).toBe('https://chat-api.example/api/public/chat/conversation/signed-url');
      expect(JSON.parse(init.body as string)).toEqual({ conversationId: CONV, expiryMinutes: 24 * 60 });
    });

    it('refuses a forged token without calling the backend', async () => {
      const response = await handler(request({ action: 'renew', chat: chatWith(`${Date.now()}.forged`) }));
      expect(response.status).toBe(410);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('refuses a token signed for another conversation', async () => {
      const response = await handler(request({ action: 'renew', chat: chatWith(issueRenewToken(renewSecret, 'f'.repeat(24))) }));
      expect(response.status).toBe(410);
    });

    it('refuses a token older than the 30-day renew window', async () => {
      const old = Date.now() - (RENEW_WINDOW_DAYS + 1) * 24 * 60 * 60 * 1000;
      const response = await handler(request({ action: 'renew', chat: chatWith(issueRenewToken(renewSecret, CONV, old)) }));
      expect(response.status).toBe(410);
    });

    it('answers "expired" when the conversation is gone on the backend', async () => {
      fetchMock.mockResolvedValueOnce(new Response('')).mockResolvedValueOnce(jsonResponse(404, { success: false }));
      const response = await handler(request({ action: 'renew', chat: chatWith(issueRenewToken(renewSecret, CONV)) }));
      expect(response.status).toBe(410);
    });
  });

  it('verifyRenewToken accepts its own token and rejects tampering', () => {
    const token = issueRenewToken('s', CONV, 1_000);
    expect(verifyRenewToken('s', CONV, token, 2_000)).toBe(true);
    expect(verifyRenewToken('other-secret', CONV, token, 2_000)).toBe(false);
    expect(verifyRenewToken('s', CONV, token.replace(/^1000/, '1001'), 2_000)).toBe(false);
  });

  it('parseSignedUrl reads the backend link and rejects anything else', () => {
    expect(parseSignedUrl(signed(CONV, SIG, 42))).toEqual({ conversationId: CONV, signature: SIG, expiresAt: 42 });
    expect(parseSignedUrl('https://x.example/chat/not-an-id?signature=abc&expiresAt=1')).toBeNull();
    expect(parseSignedUrl(42)).toBeNull();
  });
});
