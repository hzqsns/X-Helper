import type { Writable } from 'node:stream';

export const MAX_CORE_FRAME_BYTES = 1024 * 1024 - 4;

export function writeNativeFrame(stream: Writable, payload: unknown) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  if (body.length > MAX_CORE_FRAME_BYTES) throw new RangeError('FRAME_TOO_LARGE');
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(body.length);
  stream.write(Buffer.concat([header, body]));
}
