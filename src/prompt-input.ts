import type { AmpPromptContent } from './amp-transport.js';

const MAX_INPUT_BYTES = 1024 * 1024;
type ImageBlock = Extract<AmpPromptContent, { type: 'image' }>;

function encode(content: AmpPromptContent[], steer: boolean): string {
  return JSON.stringify({ type: 'user', message: { role: 'user', content }, steer }) + '\n';
}

function tooLarge(): Error {
  return new Error('Amp CLI input exceeds 1048576 bytes including base64 images. Shorten the text or send fewer or smaller images.');
}

async function compress(block: ImageBlock, budget: number, signal: AbortSignal): Promise<ImageBlock> {
  if (typeof Bun === 'undefined' || typeof Bun.Image !== 'function') {
    throw new Error('Amp CLI input exceeds 1 MiB. Use the Bun 1.4.5 binary for automatic compression or send a smaller image.');
  }
  const bytes = Buffer.from(block.source.data, 'base64');
  if (block.source.media_type === 'image/gif' ||
      (bytes.toString('ascii', 12, 16) === 'VP8X' && (bytes[20] & 2) !== 0) ||
      (block.source.media_type === 'image/png' && bytes.includes('acTL') && bytes.indexOf('acTL') < bytes.indexOf('IDAT'))) {
    throw new Error('Amp CLI input exceeds 1 MiB. Send a smaller GIF or animated image separately.');
  }

  // Keep text legible on screenshots. Try lossless WebP before lowering quality or resolution.
  for (const [edge, quality] of [[2400, 0], [2400, 90], [1920, 82], [1440, 78], [1024, 72], [720, 68]]) {
    signal.throwIfAborted();
    const data = await new Bun.Image(bytes, { maxPixels: 24_000_000 })
      .resize(edge, edge, { fit: 'inside', withoutEnlargement: true })
      .webp(quality ? { quality } : { lossless: true })
      .toBase64();
    if (data.length <= budget) {
      return { type: 'image', source: { type: 'base64', media_type: 'image/webp', data } };
    }
  }
  throw tooLarge();
}

/** Limit the complete local JSONL line, including escaped text and base64 expansion. */
export async function prepareInput(
  prompt: string, steer: boolean, content: AmpPromptContent[] | undefined, signal: AbortSignal,
): Promise<string> {
  const blocks: AmpPromptContent[] = content?.slice() ?? [{ type: 'text', text: prompt }];
  const line = encode(blocks, steer);
  const size = Buffer.byteLength(line);
  if (size <= MAX_INPUT_BYTES) return line;

  const images = blocks.flatMap((block, index) => block.type === 'image' ? [{ block, index }] : []);
  if (!images.length) throw tooLarge();
  // Account for PNG -> WebP MIME growth. Small images keep their original bytes.
  let remaining = MAX_INPUT_BYTES - size + images.reduce((sum, { block }) => sum + block.source.data.length - 1, 0);
  images.sort((a, b) => a.block.source.data.length - b.block.source.data.length);
  for (const [i, { block, index }] of images.entries()) {
    const budget = Math.floor(remaining / (images.length - i));
    if (budget <= 0) throw tooLarge();
    const result = block.source.data.length <= budget ? block : await compress(block, budget, signal);
    blocks[index] = result;
    remaining -= result.source.data.length;
  }
  const fitted = encode(blocks, steer);
  if (Buffer.byteLength(fitted) > MAX_INPUT_BYTES) throw tooLarge();
  return fitted;
}
