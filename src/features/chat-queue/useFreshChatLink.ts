import { useEffect, useState } from 'react';
import type { Conversation } from './db';
import { LINK_RENEW_BEFORE_MS, needsRenewal } from './policy';

const RETRY_MS = 30_000;

/**
 * Keep a conversation's signed chat link usable while it is on screen.
 *
 * Returns true while the stored link is too close to expiry to show (the panel hides the chat for that moment
 * rather than load a page that fails). Renews at once when needed, then again shortly before the fresh link's
 * renewal margin, so a tab left open for days keeps working. The new link lands in IndexedDB, and
 * useConversation re-renders the panel with it.
 */
export function useFreshChatLink(conversation: Conversation | undefined): boolean {
  const chat = conversation?.chat;
  const [now, setNow] = useState(() => Date.now());
  const stale = !!chat && needsRenewal(chat, now);

  useEffect(() => {
    if (!conversation || !chat) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const renew = async () => {
      try {
        const [{ getDb }, { httpChatApi }, { renewConversationChat }] = await Promise.all([
          import('./db'),
          import('./api'),
          import('./queue'),
        ]);
        const outcome = await renewConversationChat(getDb(), httpChatApi, conversation);
        // 'renewed' and 'expired' both update the stored conversation, which re-runs this effect.
        if (!cancelled && outcome === 'warming') timer = setTimeout(() => void renew(), RETRY_MS);
      } catch {
        if (!cancelled) timer = setTimeout(() => void renew(), RETRY_MS);
      }
    };

    if (needsRenewal(chat)) {
      void renew();
    } else {
      // Wake up when the link enters its renewal margin.
      const wait = Math.max(0, chat.expiresAt - LINK_RENEW_BEFORE_MS - Date.now());
      timer = setTimeout(() => {
        setNow(Date.now());
        void renew();
      }, Math.min(wait, 2 ** 31 - 1));
    }
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
    // Re-run only when the link itself changes, not on every unrelated conversation update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversation?.id, chat?.signature, chat?.expiresAt]);

  return stale;
}
