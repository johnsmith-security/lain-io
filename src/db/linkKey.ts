// The phone ↔ desktop link key (src/lib/link.ts): ECDH of the account's encryption key with
// itself, so every device signed in to the account derives the same key and nobody else can.
import { linkKeyFromSecret } from '../lib/link';
import { SEA } from './graph';
import type { SEAPair } from './types';

export async function linkKeyFor(pair: SEAPair): Promise<string> {
  const secret = await SEA.secret(pair.epub, pair);
  if (typeof secret !== 'string' || !secret) throw new Error('Could not derive the link key.');
  return linkKeyFromSecret(secret);
}
