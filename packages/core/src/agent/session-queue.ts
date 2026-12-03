import type { ImagePart, QueuedImage, QueuedInput, ReturnedInput, SessionMeta } from '../types';
import type { SessionStore } from '../store/sessions';
import { imageSize, sniffImageMediaType } from '../tools/image';
import { debug } from '../util/log';

export interface PendingInputItem {
  id: string;
  text: string;
  images: ImagePart[];
  at: number;
  attachments?: QueuedImage[];
  carried?: boolean;
}

export function packQueuedImage(store: SessionStore, allocImageId: () => string, img: ImagePart): QueuedImage {
  if (!img.blob || !img.width || !img.height) {
    const bytes = Buffer.from(img.data, 'base64');
    Object.assign(img, imageSize(bytes));
    img.mediaType = sniffImageMediaType(bytes) ?? img.mediaType;
    img.blob ??= store.blobs.put(bytes, false);
  }
  const { mediaType, blob, name, width, height, sourcePath, sourceSha256 } = img;
  return {
    id: (img.id ??= allocImageId()),
    mediaType,
    blob,
    name,
    width,
    height,
    ...(sourcePath && { sourcePath }),
    ...(sourceSha256 && { sourceSha256 }),
  };
}

export function restoreUnreadQueue(
  sessionId: string,
  meta: SessionMeta,
  store: SessionStore,
  onImageId: (num: number) => void,
  allocImageId: () => string,
): PendingInputItem[] {
  return (meta.queued ?? []).map((q, i) => ({
    id: q.id ?? `${sessionId}:queued:${q.at}:${i}`,
    at: q.at,
    text: q.text,
    images: (q.images ?? []).flatMap((img) => {
      const data = store.blobs.get(img.blob);
      if (img.id && /^img-\d+$/.test(img.id)) onImageId(Number(img.id.slice(4)) + 1);
      return data
        ? [
            {
              type: 'image' as const,
              id: img.id ?? allocImageId(),
              mediaType: img.mediaType,
              data: data.toString('base64'),
              blob: img.blob,
              ...(img.name ? { name: img.name } : {}),
              ...(img.width && img.height ? { width: img.width, height: img.height } : {}),
              ...(img.sourcePath ? { sourcePath: img.sourcePath } : {}),
              ...(img.sourceSha256 ? { sourceSha256: img.sourceSha256 } : {}),
            },
          ]
        : [];
    }),
  }));
}

export function listQueuedInputs(pending: readonly PendingInputItem[]): QueuedInput[] {
  return pending.map((p) => ({
    id: p.id,
    text: p.text,
    images: p.images.length,
    at: p.at,
    ...(p.attachments && { attachments: p.attachments }),
  }));
}

export function withdrawQueuedInput(
  pending: PendingInputItem[],
  id: string,
  onChanged: () => void,
): { text: string; images: ImagePart[] } | undefined {
  const i = pending.findIndex((p) => p.id === id && !p.carried);
  if (i < 0) return undefined;
  const [p] = pending.splice(i, 1);
  onChanged();
  return { text: p.text, images: p.images };
}

export function promoteSteerQueued(
  running: unknown,
  pending: PendingInputItem[],
  id: string | undefined,
  onReordered: () => void,
  onInterrupt: () => void,
): boolean {
  if (!running || !pending.length) return false;
  if (id) {
    const i = pending.findIndex((p) => p.id === id && !p.carried);
    if (i < 0) return false;
    if (i > 0) {
      const [item] = pending.splice(i, 1);
      pending.unshift(item);
      onReordered();
    }
  }
  onInterrupt();
  return true;
}

export function editQueuedText(pending: PendingInputItem[], id: string, text: string, onChanged: () => void): boolean {
  const item = pending.find((p) => p.id === id && !p.carried);
  if (!item || (!text.trim() && !item.images.length)) return false;
  item.text = text;
  onChanged();
  return true;
}

export function saveSessionQueue(
  meta: SessionMeta,
  store: SessionStore,
  unread: readonly PendingInputItem[],
  pending: readonly PendingInputItem[],
  allocImageId: () => string,
): SessionMeta {
  const all = [...unread, ...pending];
  if (all.length === (meta.queued?.length ?? 0) && all.every((p, i) => p.id === meta.queued?.[i]?.id && p.text === meta.queued?.[i]?.text)) {
    return meta;
  }
  const queued = all.map((p) => ({
    id: p.id,
    text: p.text,
    at: p.at,
    ...(p.images.length && { images: (p.attachments ??= p.images.map((img) => packQueuedImage(store, allocImageId, img))) }),
  }));
  const next = { ...meta, queued: queued.length ? queued : undefined };
  store.saveMeta(next);
  return next;
}

export function listUnreadInputs(unread: readonly PendingInputItem[]): ReturnedInput[] {
  return unread.map(({ id, text, images }) => ({ id, text, images }));
}

export function takeSessionUnreadInputs(
  unread: readonly PendingInputItem[],
  acknowledge: (ids: readonly string[]) => void,
): ReturnedInput[] {
  const out = listUnreadInputs(unread);
  try {
    acknowledge(out.map((p) => p.id));
  } catch (e) {
    debug('store', 'input acknowledgement not written', String(e));
  }
  return out;
}
