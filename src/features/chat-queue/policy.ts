import type { Conversation } from './db';

/**
 * Retry and retention rules for contact messages. Kept apart from the Dexie code so pages can use them
 * without loading the database library.
 */
const RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 30_000, 60_000] as const;
/** After the quick retries, try every five minutes until the conversation expires. */
const SLOW_RETRY_DELAY_MS = 300_000;
/** While the visitor is offline nothing is counted as a failure; just look again shortly. */
export const OFFLINE_RETRY_MS = 30_000;
/**
 * After this many real failures (about two minutes) the visitor is told plainly what got through and how else to
 * reach Sudhi. The chat keeps retrying slowly; the email copy stops (Netlify Forms failing that long is not transient).
 */
export const MAX_ATTEMPTS_BEFORE_STALLED = RETRY_DELAYS_MS.length;
/**
 * A conversation is kept for 30 days from the last time it was used (sent, delivered, or its chat link renewed).
 * It matches the Netlify function's renew window: after 30 idle days the chat link can no longer be renewed.
 */
export const CONVERSATION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Renew the signed chat link when it has less than this left (links last 24 h). */
export const LINK_RENEW_BEFORE_MS = 60 * 60 * 1000;

/** True when the chat link is inside its renewal margin and should be refreshed before use. */
export function needsRenewal(chat: { expiresAt: number }, now = Date.now()): boolean {
  return chat.expiresAt - now < LINK_RENEW_BEFORE_MS;
}

/** Wait before retry number `attempts` (1-based): 5 s, 10 s, 20 s, 30 s, 60 s, then every five minutes. */
export function nextDelay(attempts: number): number {
  return RETRY_DELAYS_MS[attempts - 1] ?? SLOW_RETRY_DELAY_MS;
}

/** True once the chat has failed often enough that the visitor should be told about other ways through. */
export function isStalled(conversation: Pick<Conversation, 'status' | 'attempts'>): boolean {
  return conversation.status === 'waking' && conversation.attempts >= MAX_ATTEMPTS_BEFORE_STALLED;
}
