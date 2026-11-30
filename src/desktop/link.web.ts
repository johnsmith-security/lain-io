// Desktop: lets your phones use this computer's model (docs/PLAN-desktop.md §6). While you're
// signed in, lain-server gets the account's link key, and this computer's address on the home
// network is written to your account (encrypted, ~pub/private/desktops/<id>) so your phones find
// it. Signing out takes the key away, which disconnects them.
import { getDb } from '../db/native';
import { encryptFor, meNode, putAck } from '../db/graph';
import { linkKeyFor } from '../db/linkKey';
import type { DesktopRecord } from '../lib/link';
import { inDesktop, server } from './bridge';

type LinkInfo = { id: string; name: string; port: number; enabled: boolean; addresses: string[] };

/** Re-announced when the address changes, and every few hours so phones see it's still here. */
const CHECK_MS = 5 * 60_000;
const REFRESH_MS = 6 * 60 * 60_000;

export function startDesktopLink(signedIn: boolean): () => void {
  if (!inDesktop) return () => undefined;
  if (!signedIn) {
    void server('/lain/link/key', { key: null }).catch(() => undefined);
    return () => undefined;
  }
  let stopped = false;
  let last = '';
  let lastAt = 0;
  const announce = async () => {
    try {
      const { pair } = getDb().ctx;
      if (!pair || stopped) return;
      await server('/lain/link/key', { key: await linkKeyFor(pair) });
      const info = await server<LinkInfo>('/lain/link');
      // Self-assigned 169.254.x addresses (no DHCP) aren't reachable from phones.
      info.addresses = info.addresses.filter((a) => !a.startsWith('169.254.'));
      // With no home address (or none a phone can use) phones still come through the relay.
      if (!info.enabled) return;
      const record: DesktopRecord = { id: info.id, name: info.name, addresses: info.addresses, port: info.port, at: Date.now() };
      const same = JSON.stringify([record.name, record.addresses, record.port]);
      if (same === last && Date.now() - lastAt < REFRESH_MS) return;
      await putAck(meNode(getDb().ctx).get('private').get('desktops').get(info.id), await encryptFor(record, pair));
      last = same;
      lastAt = Date.now();
      console.info('[link] announced', record.name, record.addresses.join(', '));
    } catch (e) {
      console.warn('[link] could not announce this computer', e);
    }
  };
  // lain-server may still be starting: try soon, then keep checking.
  const first = setTimeout(() => void announce(), 1500);
  const timer = setInterval(() => void announce(), CHECK_MS);
  return () => { stopped = true; clearTimeout(first); clearInterval(timer); };
}

