import type { SessionMessage } from "./session-types";

/** Most extra pages a reconnect walks back before giving up on the overlap. */
export const GAP_FILL_MAX_PAGES = 5;

type Page = { items: SessionMessage[]; nextCursor: string | null };

function timeValue(iso: string): number {
  const value = Date.parse(iso);
  return Number.isFinite(value) ? value : 0;
}

/**
 * The newest message this timeline already holds *from the server* —
 * optimistic rows still in the outbox are ignored, since their timestamps say
 * nothing about what the server has been asked for.
 */
export function newestHeldServerMessage(
  messages: readonly SessionMessage[],
  isUnsent: (messageId: string) => boolean,
): SessionMessage | null {
  let newest: SessionMessage | null = null;
  for (const message of messages) {
    if (isUnsent(message.messageId)) continue;
    if (!newest || timeValue(message.createdAt) > timeValue(newest.createdAt)) newest = message;
  }
  return newest;
}

/**
 * After a reconnect (or a cold start over a cached transcript) the newest page
 * may not reach back to what is already held: more than a page arrived while
 * the socket was down, and the messages in between would never be fetched —
 * the live topic is not retained, and scrolling up only walks back from the
 * oldest row held. Walk older pages from the newest page's cursor until one
 * overlaps the held transcript, capped at `maxPages`.
 *
 * Returns the extra (older) rows to fold in and the cursor behind the last
 * page fetched. A failed page stops the walk with what was gathered.
 */
export async function fetchPagesUntilOverlap(args: {
  firstPage: Page;
  held: SessionMessage | null;
  fetchOlder: (cursor: string) => Promise<Page>;
  maxPages?: number;
}): Promise<{ items: SessionMessage[]; nextCursor: string | null; pagesFetched: number }> {
  const { firstPage, held } = args;
  const maxPages = args.maxPages ?? GAP_FILL_MAX_PAGES;
  if (!held) return { items: [], nextCursor: firstPage.nextCursor, pagesFetched: 0 };
  const heldAt = timeValue(held.createdAt);
  const overlaps = (page: Page) =>
    page.items.some((m) => m.messageId === held.messageId || timeValue(m.createdAt) <= heldAt);

  if (firstPage.items.length === 0 || overlaps(firstPage)) {
    return { items: [], nextCursor: firstPage.nextCursor, pagesFetched: 0 };
  }

  const items: SessionMessage[] = [];
  let cursor = firstPage.nextCursor;
  let pagesFetched = 0;
  while (cursor && pagesFetched < maxPages) {
    let page: Page;
    try {
      page = await args.fetchOlder(cursor);
    } catch {
      break;
    }
    pagesFetched += 1;
    items.push(...page.items);
    cursor = page.nextCursor;
    if (page.items.length === 0 || overlaps(page)) break;
  }
  return { items, nextCursor: cursor, pagesFetched };
}
