// "bob", a second user that lives on your computer, so a phone has someone to
// interact with through the relay.
//   npm run bot            (needs the relay running and .env from relay/tools/dev-setup.js)
// He: signs up (or back in) as @bob, posts a hello with a generated picture,
// follows and likes every new post in "The Wired", relays (reposts) posts that
// have photos or videos, and replies to direct messages and group messages.
// DMs: read receipts on; photos and videos you send him are downloaded and
// decrypted (proving the end-to-end path), and he answers a photo with an
// encrypted picture of his own. "delete" in a DM makes him delete his last
// message for everyone.
// State (keys, Signal sessions) persists in tools/.bot-state.json.

import path from 'node:path';
import zlib from 'node:zlib';
import { type Post } from '../src/db';
import { connect, log, revokeStaleDevices } from './bot-kit';

const USERNAME = process.env.BOT_USERNAME ?? 'bob';
const PASSWORD = process.env.BOT_PASSWORD ?? 'wired-bot-passphrase-01';
const STATE = path.join(__dirname, '.bot-state.json');

/** A 320×200 vaporwave gradient PNG, made without image libraries. */
function gradientPng(seed: number): Uint8Array {
  const width = 320; const height = 200;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const o = y * (width * 3 + 1) + 1 + x * 3;
      const grid = (x + seed) % 32 === 0 || y % 25 === 0 ? 60 : 0;
      raw[o] = Math.min(255, 40 + (x / width) * 215 + grid);
      raw[o + 1] = Math.min(255, 10 + (y / height) * 60 + grid);
      raw[o + 2] = Math.min(255, 120 + (1 - y / height) * 135);
    }
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf: Buffer) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  return new Uint8Array(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}

async function main() {
  const { db, peers } = await connect(STATE);
  log(`relay ${peers.join(', ')}`);

  if (!db.session) {
    if (await db.isUsernameAvailable(USERNAME)) {
      await db.signUp({ username: USERNAME, password: PASSWORD });
      await db.profiles.updateMine({ name: 'Bob (bot)', bio: 'I live on the developer’s computer. Say hi.' });
      log(`signed up as @${USERNAME}`);
    } else {
      await db.signIn({ username: USERNAME, password: PASSWORD });
      log(`signed in as @${USERNAME}`);
    }
  } else {
    log(`restored session @${db.session.username}`);
  }
  const me = db.session!.pub;
  log(`pub ${me.slice(0, 16)}… device ${db.session!.deviceId}`);

  await revokeStaleDevices(db);

  try {
    const picture = await db.media.upload(gradientPng(Date.now() % 32), { mime: 'image/png', width: 320, height: 200 });
    await db.social.createPost(`bob is online at ${new Date().toLocaleTimeString()} — post something and I’ll like it. Post a photo and I’ll relay it.`, { media: [picture] });
    log(`posted a picture (${picture.sha.slice(0, 12)}…${picture.cid ? `, ipfs ${picture.cid.slice(0, 16)}…` : ''})`);
  } catch (error) {
    log('picture upload failed:', (error as Error).message);
    await db.social.createPost(`bob is online at ${new Date().toLocaleTimeString()} — post something and I’ll like it.`);
  }

  const handled = new Set<string>();
  db.social.subscribeDiscovery((posts: Post[]) => {
    for (const post of posts) {
      if (post.author === me || handled.has(post.ref)) continue;
      handled.add(post.ref);
      void (async () => {
        const author = await db.profiles.get(post.author);
        await db.social.like(post.ref);
        await db.social.follow(post.author).catch(() => {});
        log(`liked @${author?.username ?? '?'}: "${post.body.slice(0, 60)}"${post.media ? ` [${post.media.length} file(s)]` : ''}${post.link ? ` [${post.link.provider} link]` : ''}`);
        if (post.media && !post.repostOf) { await db.social.repost(post.ref); log('  relayed it'); }
      })().catch((e) => log('like failed', e.message));
    }
  });

  const replied = new Set(db.ctx.platform.kv.list(`${me}:bot`).map((e) => e.key));
  const startedAt = Date.now();
  db.messages.subscribeConversations((conversations) => {
    for (const conv of conversations) {
      for (const msg of db.messages.listMessages(conv.id, { limit: 20 })) {
        if (msg.from === me || msg.deleted || replied.has(msg.id) || msg.receivedAt < startedAt - 60_000) continue;
        replied.add(msg.id);
        db.ctx.platform.kv.set(`${me}:bot`, msg.id, '1');
        void (async () => {
          const who = (await db.profiles.get(msg.from))?.username ?? '?';
          log(`${conv.kind} from @${who}: "${msg.text}"${msg.media ? ` + ${msg.media.length} attachment(s)` : ''}`);
          await new Promise((r) => setTimeout(r, 800));
          db.messages.markRead(conv.id);
          if (/^delete$/i.test(msg.text.trim())) {
            const mine = db.messages.listMessages(conv.id, { limit: 50 }).filter((m) => m.from === me && !m.deleted).pop();
            if (mine) { await db.messages.deleteForEveryone(conv.id, mine.id); log('deleted my last message for everyone'); }
            return;
          }
          if (msg.media?.length) {
            const sizes: string[] = [];
            for (const m of msg.media) {
              try { const bytes = await db.media.downloadPrivate(m); sizes.push(`${m.plainMime} ${(bytes.length / 1024).toFixed(0)} KB`); }
              catch (e) { sizes.push(`${m.plainMime} (couldn’t decrypt: ${(e as Error).message})`); }
            }
            const png = gradientPng((Date.now() / 1000) | 0);
            const ref = await db.media.uploadPrivate(png, 'image/png', { width: 320, height: 200 });
            const reply = await db.messages.send(conv.id, `bob here — decrypted ${sizes.join(', ')} on my side. The relay and IPFS only ever held ciphertext. Here’s one back:`, { media: [ref] });
            log(`replied with an encrypted picture (${reply.status})`);
            return;
          }
          const reply = await db.messages.send(conv.id, `bob here — got "${msg.text.slice(0, 80)}" (end-to-end encrypted, relay saw only ciphertext)`);
          log(`replied (${reply.status})`);
        })().catch((e) => log('reply failed', e.message));
      }
    }
  });

  if (!db.settings.get().readReceipts) await db.settings.update({ readReceipts: true }).catch(() => undefined);
  // Show delivery / read receipts as they come back for bob's own messages.
  log('listening… (Ctrl+C to stop)');
}

main().catch((error) => { console.error(error); process.exit(1); });
