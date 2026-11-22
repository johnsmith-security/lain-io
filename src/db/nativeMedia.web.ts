// Desktop (web build) side of media: the same API as nativeMedia.ts, with a file dialog and a
// canvas instead of the phone's picker and image manipulator. Photos are re-encoded as JPEG
// (longest edge ≤ 2048 px), which drops EXIF (location, camera); GIFs and videos are sent as picked.
import type { LainDb } from './index';
import { MEDIA_LIMITS, MediaError } from './media';
import type { MediaRef, PrivateMediaRef } from './types';

export type PreparedMedia = {
  kind: 'image' | 'video';
  /** Object URL to preview in the composer. */
  uri: string;
  mime: string;
  width?: number;
  height?: number;
  duration?: number;
  thumb?: string;
  size: number;
  sensitive?: boolean;
};

/** Picked or prepared bytes, kept by their preview URL until upload. */
const blobs = new Map<string, Blob>();

function pickFiles(accept: string, multiple: boolean): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = multiple;
    input.onchange = () => resolve(Array.from(input.files ?? []));
    // A closed dialog sends no event in every engine; focus coming back means it was closed.
    window.addEventListener('focus', () => setTimeout(() => { if (!input.files?.length) resolve([]); }, 500), { once: true });
    input.click();
  });
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new MediaError('This image could not be read.'));
    img.src = url;
  });
}

function canvasBlob(source: CanvasImageSource, w: number, h: number, quality: number, sx = 0, sy = 0, sw = w, sh = h): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  canvas.getContext('2d')!.drawImage(source, sx, sy, sw, sh, 0, 0, w, h);
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new MediaError('Could not encode the image.'))), 'image/jpeg', quality));
}

async function tinyThumb(source: CanvasImageSource, w: number, h: number): Promise<string | undefined> {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 24; canvas.height = Math.max(1, Math.round((24 * h) / w));
    canvas.getContext('2d')!.drawImage(source, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.5);
  } catch { return undefined; }
}

function keep(blob: Blob): string {
  const url = URL.createObjectURL(blob);
  blobs.set(url, blob);
  return url;
}

async function prepareImage(file: File): Promise<PreparedMedia> {
  const url = URL.createObjectURL(file);
  const img = await loadImage(url);
  const thumb = await tinyThumb(img, img.naturalWidth, img.naturalHeight);
  if (file.type === 'image/gif') {
    if (file.size > MEDIA_LIMITS.imageBytes) throw new MediaError('This GIF is too large (max 6 MB).');
    blobs.set(url, file);
    return { kind: 'image', uri: url, mime: 'image/gif', width: img.naturalWidth, height: img.naturalHeight, thumb, size: file.size };
  }
  URL.revokeObjectURL(url);
  const scale = Math.min(1, MEDIA_LIMITS.imageMaxEdge / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.round(img.naturalWidth * scale); const h = Math.round(img.naturalHeight * scale);
  let blob = await canvasBlob(img, w, h, 0.82, 0, 0, img.naturalWidth, img.naturalHeight);
  if (blob.size > MEDIA_LIMITS.imageBytes) blob = await canvasBlob(img, w, h, 0.6, 0, 0, img.naturalWidth, img.naturalHeight);
  return { kind: 'image', uri: keep(blob), mime: 'image/jpeg', width: w, height: h, thumb, size: blob.size };
}

async function prepareVideo(file: File): Promise<PreparedMedia> {
  if (file.size > MEDIA_LIMITS.videoBytes) throw new MediaError('This video is too large (max 25 MB). Trim it, or share it as a YouTube or PeerTube link.');
  const url = URL.createObjectURL(file);
  blobs.set(url, file);
  const video = document.createElement('video');
  video.muted = true; video.preload = 'auto'; video.src = url;
  await new Promise<void>((resolve) => { video.onloadeddata = () => resolve(); video.onerror = () => resolve(); });
  const seconds = Number.isFinite(video.duration) ? video.duration : undefined;
  if (seconds && seconds > MEDIA_LIMITS.videoSeconds + 1) throw new MediaError(`Videos can be up to ${MEDIA_LIMITS.videoSeconds} seconds. Share longer ones as a YouTube or PeerTube link.`);
  const thumb = video.videoWidth ? await tinyThumb(video, video.videoWidth, video.videoHeight) : undefined;
  const mime = file.type === 'video/quicktime' ? 'video/quicktime' : file.type === 'video/webm' ? 'video/webm' : 'video/mp4';
  return { kind: 'video', uri: url, mime, width: video.videoWidth || undefined, height: video.videoHeight || undefined, duration: seconds ? Math.round(seconds) : undefined, thumb, size: file.size };
}

/** Pick up to 4 photos, or 1 video, and prepare them for upload. Returns [] when cancelled. */
export async function pickPostMedia(options: { already?: number } = {}): Promise<PreparedMedia[]> {
  const room = MEDIA_LIMITS.imagesPerPost - (options.already ?? 0);
  if (room <= 0) throw new MediaError(`Attach up to ${MEDIA_LIMITS.imagesPerPost} photos, or 1 video.`);
  const files = await pickFiles('image/*,video/*', room > 1);
  if (!files.length) return [];
  const videos = files.filter((f) => f.type.startsWith('video/'));
  if (videos.length && (files.length > 1 || (options.already ?? 0) > 0)) throw new MediaError('A post can have up to 4 photos, or 1 video on its own.');
  if (files.length > room) throw new MediaError(`Attach up to ${room} more photo${room === 1 ? '' : 's'}.`);
  const out: PreparedMedia[] = [];
  for (const f of files) out.push(f.type.startsWith('video/') ? await prepareVideo(f) : await prepareImage(f));
  return out;
}

async function bytesOf(uri: string): Promise<Uint8Array> {
  const blob = blobs.get(uri) ?? await (await fetch(uri)).blob();
  return new Uint8Array(await blob.arrayBuffer());
}

export async function uploadPrepared(db: LainDb, items: PreparedMedia[]): Promise<MediaRef[]> {
  const refs: MediaRef[] = [];
  for (const item of items) {
    refs.push(await db.media.upload(await bytesOf(item.uri), {
      mime: item.mime, width: item.width, height: item.height, duration: item.duration, thumb: item.thumb, sensitive: item.sensitive,
    }));
  }
  return refs;
}

export async function uploadPrivatePrepared(db: LainDb, items: PreparedMedia[]): Promise<PrivateMediaRef[]> {
  const refs: PrivateMediaRef[] = [];
  for (const item of items) {
    refs.push(await db.media.uploadPrivate(await bytesOf(item.uri), item.mime, { width: item.width, height: item.height, duration: item.duration, thumb: item.thumb }));
  }
  return refs;
}

/** Pick an image, crop it square in the middle, shrink to 512 px, upload, set as profile picture. */
export async function pickAvatar(db: LainDb): Promise<boolean> {
  const [file] = await pickFiles('image/*', false);
  if (!file) return false;
  const url = URL.createObjectURL(file);
  const img = await loadImage(url);
  URL.revokeObjectURL(url);
  const side = Math.min(img.naturalWidth, img.naturalHeight);
  const sx = (img.naturalWidth - side) / 2; const sy = (img.naturalHeight - side) / 2;
  let blob = await canvasBlob(img, 512, 512, 0.8, sx, sy, side, side);
  if (blob.size > MEDIA_LIMITS.avatarBytes) blob = await canvasBlob(img, 512, 512, 0.5, sx, sy, side, side);
  const session = db.session;
  if (!session) throw new MediaError('Sign in first.');
  const previous = (await db.profiles.get(session.pub))?.avatar;
  await db.media.setAvatar(new Uint8Array(await blob.arrayBuffer()), 'image/jpeg', (avatar) => db.profiles.updateMine({ avatar }), previous);
  return true;
}

/** Decrypt a DM attachment and return an object URL to show it (kept for this session). */
const opened = new Map<string, string>();
export async function openPrivateMedia(db: LainDb, ref: PrivateMediaRef): Promise<string> {
  const hit = opened.get(ref.sha);
  if (hit) return hit;
  const bytes = await db.media.downloadPrivate(ref);
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: ref.plainMime }));
  opened.set(ref.sha, url);
  return url;
}
