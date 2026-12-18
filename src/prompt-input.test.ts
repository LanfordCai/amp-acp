import { describe, expect, it } from 'bun:test';
import type { AmpPromptContent } from './amp-transport.js';
import { prepareInput } from './prompt-input.js';

const signal = new AbortController().signal;
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const image = (size: number, type = 'image/png'): AmpPromptContent => ({
  type: 'image',
  source: { type: 'base64', media_type: type, data: Buffer.concat([pixel, Buffer.alloc(size)]).toString('base64') },
});

describe('local Amp CLI input budget', () => {
  it('uses UTF-8 JSON bytes including escaping and the newline', async () => {
    const prefix = '漢字"\n';
    const extra = 1_048_576 - Buffer.byteLength(await prepareInput(prefix, false, undefined, signal));
    const exact = prefix + 'a'.repeat(extra);
    expect(Buffer.byteLength(await prepareInput(exact, false, undefined, signal))).toBe(1_048_576);
    await expect(prepareInput(exact + 'x', false, undefined, signal)).rejects.toThrow('1048576');
  });

  it('shares one budget across images without reordering or modifying the original prompt', async () => {
    const text = { type: 'text', text: 'hello 世界' } as const;
    const small = image(0);
    const big = image(484_000);
    const content = [big, text, small, image(480_000)];
    const line = await prepareInput('', true, content, signal);
    const parsed = JSON.parse(line);
    expect(Buffer.byteLength(line)).toBeLessThanOrEqual(1_048_576);
    expect(parsed.steer).toBe(true);
    expect(parsed.message.content.slice(1, 3)).toEqual([text, small]);
    expect(parsed.message.content[0].source.media_type).toBe('image/webp');
    expect(parsed.message.content[3].source.media_type).toBe('image/png');
    expect(content[0]).toBe(big);
  });

  it('compresses the 911347-byte screenshot case and returns decodable WebP', async () => {
    const line = await prepareInput('', false, [image(911347 - pixel.length)], signal);
    const { source } = JSON.parse(line).message.content[0];
    expect(source.media_type).toBe('image/webp');
    expect((await new Bun.Image(Buffer.from(source.data, 'base64')).metadata()).format).toBe('webp');
    expect(Buffer.byteLength(line)).toBeLessThanOrEqual(1_048_576);
  });

  it('does not silently flatten an oversized GIF or discard uncompressible input', async () => {
    await expect(prepareInput('', false, [image(900000, 'image/gif')], signal)).rejects.toThrow('GIF');
    await expect(prepareInput('', false, [
      { type: 'text', text: '字'.repeat(350000) }, image(1),
    ], signal)).rejects.toThrow('1048576');
  });

  it('keeps a tall screenshot at full resolution when lossless WebP fits', async () => {
    const png = await new Bun.Image(pixel).resize(128, 2622).png().bytes();
    const data = Buffer.concat([png, Buffer.alloc(800_000)]).toString('base64');
    const line = await prepareInput('', false, [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data } },
    ], signal);
    const imageBytes = Buffer.from(JSON.parse(line).message.content[0].source.data, 'base64');
    expect(await new Bun.Image(imageBytes).metadata()).toMatchObject({ width: 128, height: 2622, format: 'webp' });
    expect(Buffer.byteLength(line)).toBeLessThanOrEqual(1_048_576);
  });

  it('keeps an animation larger than half the budget if a static image can shrink instead', async () => {
    const gif = image(444_000, 'image/gif');
    const text = { type: 'text', text: '比较这两张图片' } as const;
    const line = await prepareInput('', false, [gif, text, image(473_000)], signal);
    const parsed = JSON.parse(line);
    expect(parsed.message.content.slice(0, 2)).toEqual([gif, text]);
    expect(parsed.message.content[2].source.media_type).toBe('image/webp');
    expect(Buffer.byteLength(line)).toBeLessThanOrEqual(1_048_576);
  });

  it('leaves already fitting image bytes intact and honors pre-cancellation', async () => {
    const original = image(77);
    const line = await prepareInput('', false, [original], signal);
    expect(JSON.parse(line).message.content[0]).toEqual(original);
    const controller = new AbortController();
    controller.abort(new Error('cancelled by test'));
    await expect(prepareInput('', false, [image(900_000)], controller.signal)).rejects.toThrow('cancelled by test');
  });
});
