// Direct-message notifications, without a push service (modules/lain-ai/.../inbox/LainInbox.kt).
// Android wakes the app's JS about every 15 minutes; this syncs the mailboxes (the messenger
// starts with the session), waits until nothing new arrives, and posts one notification per
// conversation with unread messages newer than the last one it told you about.
// Settings: messageNotifications (on by default), messagePreviews (off: "New message" only),
// quietMode (no notifications).
import { AppState } from 'react-native';
import { LainAi } from '../../../modules/lain-ai/src';
import { shortFingerprint, type Conversation, type LainDb } from '../../db/native';

const ns = (db: LainDb) => `${db.session?.pub}:notified`;

/** Resolves once the conversation list has been quiet for `quietMs`, or after `maxMs`. */
function settle(db: LainDb, maxMs = 30_000, quietMs = 5_000): Promise<void> {
  return new Promise((resolve) => {
    let quiet: ReturnType<typeof setTimeout> | undefined;
    let stop: (() => void) | undefined;
    const finish = () => { clearTimeout(quiet); clearTimeout(cap); stop?.(); resolve(); };
    const cap = setTimeout(finish, maxMs);
    const bump = () => { clearTimeout(quiet); quiet = setTimeout(finish, quietMs); };
    stop = db.messages.subscribeConversations(bump);
  });
}

async function titleOf(db: LainDb, conv: Conversation): Promise<string> {
  if (conv.kind === 'group') return conv.name || 'Group';
  const peer = conv.members.find((pub) => pub !== db.session?.pub);
  if (!peer) return 'Lain IO';
  const profile = await Promise.race([db.profiles.get(peer).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 4000))]);
  return profile?.name || (profile?.username ? `@${profile.username}` : shortFingerprint(peer));
}

/** Notifications for messages that arrived since the last check. Returns how many it posted. */
export async function checkInbox(db: LainDb): Promise<number> {
  if (!db.session || !LainAi?.showMessageNotice) return 0;
  db.wake();
  await settle(db);
  const settings = db.settings.get();
  if (settings.messageNotifications === false || settings.quietMode) { console.info('[Lain inbox] off', { notifications: settings.messageNotifications, quiet: settings.quietMode }); return 0; }
  // The user is looking at the app: the tab badge says it already.
  if (AppState.currentState === 'active') { console.info('[Lain inbox] app is open; skipping'); return 0; }
  const kv = db.ctx.platform.kv;
  let posted = 0;
  for (const conv of db.messages.listConversations()) {
    const told = Number(kv.get(ns(db), conv.id) ?? 0);
    if (!conv.unread || conv.lastMessageAt <= told) continue;
    const title = await titleOf(db, conv);
    const body = settings.messagePreviews && conv.lastMessagePreview
      ? (conv.unread > 1 ? `${conv.lastMessagePreview}  (+${conv.unread - 1} more)` : conv.lastMessagePreview)
      : conv.unread > 1 ? `${conv.unread} new messages` : 'New message';
    LainAi.showMessageNotice(conv.id, title, body, conv.unread, conv.lastMessageAt);
    kv.set(ns(db), conv.id, String(conv.lastMessageAt));
    posted++;
  }
  return posted;
}

/** Opening a chat clears its notification, and marks it as told so it doesn't come back. */
export function clearMessageNotice(db: LainDb, conv: Conversation) {
  LainAi?.cancelMessageNotice?.(conv.id);
  try { db.ctx.platform.kv.set(ns(db), conv.id, String(conv.lastMessageAt)); } catch { /* signed out */ }
}
