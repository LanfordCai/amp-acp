import type { AmpPromptContent } from './amp-transport.js';

const MAX_INPUT_BYTES = 1024 * 1024;
const MAX_PIXELS = 24_000_000;
const ATTEMPTS = [
  // [longest edge, WebP quality]. Zero selects lossless encoding.
  [Infinity, 0], [2400, 0], [Infinity, 90], [2400, 90],
  [1920, 82], [1440, 78], [1024, 72], [720, 68],
] as const;
type ImageBlock = Extract<AmpPromptContent, { type: 'image' }>;

function encode(content: AmpPromptContent[], steer: boolean): string {
  return JSON.stringify({ type: 'user', message: { role: 'user', content }, steer }) + '\n';
}

function tooLarge(): Error {
  return new Error('Amp CLI input exceeds 1048576 bytes including base64 images. Shorten the text or send fewer or smaller images.');
}

function preserveFrames(bytes: Buffer, mime: string): boolean {
  if (mime === 'image/gif') return true;
  if (mime === 'image/webp') return bytes.toString('ascii', 12, 16) === 'VP8X' && (bytes[20] & 2) !== 0;
  if (mime === 'image/png') {
    // APNG has an acTL chunk before the first IDAT. Ignore matching bytes inside other chunks.
    for (let i = 8; i + 12 <= bytes.length; i += 12 + bytes.readUInt32BE(i)) {
      const type = bytes.toString('ascii', i + 4, i + 8);
      if (type === 'acTL') return true;
      if (type === 'IDAT') break;
    }
  }
  return false;
}

interface Candidate {
  index: number;
  original: ImageBlock;
  best: ImageBlock;
  edge?: number;
}

// Bound the cost of full-size WebP encoding on very large photos and long panoramas.
async function initialEdge(bytes: Buffer): Promise<number> {
  const { width, height } = await new Bun.Image(bytes, { maxPixels: MAX_PIXELS }).metadata();
  const edge = Math.max(width, height);
  return width * height <= 8_000_000 && edge <= 16_383 ? edge : 2400;
}

// Charge only the fields that vary on conversion. Both are ASCII after ACP validation.
function cost(block: ImageBlock): number {
  return block.source.data.length + block.source.media_type.length;
}

/** Limit the complete local JSONL line, including escaped text and base64 expansion. */
export async function prepareInput(
  prompt: string, steer: boolean, content: AmpPromptContent[] | undefined, signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const blocks: AmpPromptContent[] = content?.slice() ?? [{ type: 'text', text: prompt }];
  // Count the envelope without making a second copy of every oversized base64 payload.
  const envelope = blocks.map(b => b.type === 'image' ? { ...b, source: { ...b.source, data: '' } } : b);
  const candidates: Candidate[] = blocks.flatMap((block, index) =>
    block.type === 'image' ? [{ index, original: block, best: block }] : [],
  );
  const header = encode(envelope, steer);
  const overhead = Buffer.byteLength(header);
  if (overhead > MAX_INPUT_BYTES) throw tooLarge();
  if (!candidates.length) return header;
  let excess = overhead + candidates.reduce((n, { original }) => n + original.source.data.length, 0) - MAX_INPUT_BYTES;
  if (excess <= 0) return encode(blocks, steer);
  if (typeof Bun === 'undefined' || typeof Bun.Image !== 'function') {
    throw new Error('Amp CLI input exceeds 1 MiB. Use the Bun 1.4.5 binary for automatic compression or send a smaller image.');
  }

  // Use one shared budget. Try the largest attachments first, retaining original order on the wire.
  let hasAnimation = false;
  for (const [edge, quality] of ATTEMPTS) {
    candidates.sort((a, b) => cost(b.best) - cost(a.best));
    for (const item of candidates) {
      if (item.edge === 0 || (edge === 2400 && item.edge !== undefined && item.edge <= edge)) continue;
      signal.throwIfAborted();
      // Decode one payload at a time. Later passes always start from the original.
      const bytes = Buffer.from(item.original.source.data, 'base64');
      if (item.edge === undefined) {
        if (preserveFrames(bytes, item.original.source.media_type)) {
          hasAnimation = true;
          item.edge = 0;
          continue;
        }
        item.edge = await initialEdge(bytes);
      }
      const limit = Math.min(edge, item.edge);
      const data = await new Bun.Image(bytes, { maxPixels: MAX_PIXELS })
        .resize(limit, limit, { fit: 'inside', withoutEnlargement: true })
        .webp(quality ? { quality } : { lossless: true })
        .toBase64();
      signal.throwIfAborted();
      const next: ImageBlock = { type: 'image', source: { type: 'base64', media_type: 'image/webp', data } };
      const saved = cost(item.best) - cost(next);
      if (saved <= 0) continue;
      item.best = next;
      blocks[item.index] = next;
      excess -= saved;
      if (excess <= 0) {
        const line = encode(blocks, steer);
        if (Buffer.byteLength(line) > MAX_INPUT_BYTES) throw tooLarge();
        return line;
      }
    }
  }
  if (hasAnimation) throw new Error('Amp CLI input exceeds 1 MiB. Send a smaller GIF or animated image separately.');
  throw tooLarge();
}
