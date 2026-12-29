// Thin stateless Native Messaging Bridge (`xh-native-host` · ADR-009):
// - ZERO SQLite / Electron / business state dependencies!
// - Strictly validates Chrome extension origin `chrome-extension://<32-char-id>/` from `argv`
// - Bridges `stdin/stdout` (<= 1 MiB 32-bit LE length-prefixed JSON frames) <-> `core.sock` (0600)
// - Returns immediate `CORE_UNAVAILABLE` per request when Electron Core has quit (zero hang, zero split-brain).

import { readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';

import { MAX_CORE_FRAME_BYTES as NATIVE_HOST_MAX_FRAME_BYTES, writeNativeFrame } from '@xh/data-service/protocol';
export { writeNativeFrame };

export function isValidExtensionOriginArg(
  originArg: string | undefined,
  allowedExtensionIds?: readonly string[],
): boolean {
  if (!originArg) return false;
  const match = /^chrome-extension:\/\/([a-p]{32})\/$/i.exec(originArg.trim());
  if (!match) return false;
  const extId = match[1]!.toLowerCase();
  if (allowedExtensionIds && allowedExtensionIds.length > 0) {
    return allowedExtensionIds.some(id => id.toLowerCase() === extId);
  }
  return false;
}

function resolveSocketPathSync(userDataDir: string, explicitSocketPath?: string): string {
  if (explicitSocketPath) return explicitSocketPath;
  try {
    const raw = readFileSync(join(userDataDir, 'core-endpoint.json'), 'utf8');
    const parsed = JSON.parse(raw) as { socketPath?: string };
    if (typeof parsed.socketPath === 'string' && parsed.socketPath.length > 0) {
      return parsed.socketPath;
    }
  } catch {
    /* fall through */
  }
  return join(userDataDir, 'core.sock');
}

export interface BridgeSessionOptions {
  stdin: Readable;
  stdout: Writable;
  originArg: string | undefined;
  allowedExtensionIds?: readonly string[];
  userDataDir: string;
  explicitSocketPath?: string;
  onExit?: (code: number) => void;
}


export function startNativeHostBridge(options: BridgeSessionOptions): { close: () => void } {
  if (!isValidExtensionOriginArg(options.originArg, options.allowedExtensionIds)) {
    writeNativeFrame(options.stdout, {
      reqId: 'handshake',
      ok: false,
      code: 'FORBIDDEN_EXTENSION_ORIGIN',
      error: '未授权的浏览器扩展来源 ID，拒绝建立本机桥接',
    });
    options.onExit?.(1);
    return { close: () => {} };
  }

  let sock: Socket | null = null;
  let sockConnecting: Promise<Socket | null> | null = null;
  let sockBuffer = Buffer.alloc(0);
  let stdinBuffer = Buffer.alloc(0);
  let closed = false;

  function attachSocketReader(s: Socket) {
    sockBuffer = Buffer.alloc(0);
    s.on('data', chunk => {
      sockBuffer = Buffer.concat([sockBuffer, chunk]);
      while (sockBuffer.byteLength >= 4) {
        const len = sockBuffer.readUInt32LE(0);
        if (len === 0 || len > NATIVE_HOST_MAX_FRAME_BYTES) {
          s.destroy();
          sock = null;
          return;
        }
        if (sockBuffer.byteLength < 4 + len) break;
        const rawFrame = sockBuffer.subarray(0, 4 + len);
        sockBuffer = sockBuffer.subarray(4 + len);
        options.stdout.write(rawFrame);
      }
    });
    const reset = () => {
      if (sock === s) sock = null;
    };
    s.once('close', reset);
    s.once('error', reset);
  }

  function ensureCoreSocket(): Promise<Socket | null> {
    if (sock && !sock.destroyed) return Promise.resolve(sock);
    if (sockConnecting) return sockConnecting;

    const targetPath = resolveSocketPathSync(options.userDataDir, options.explicitSocketPath);
    sockConnecting = new Promise<Socket | null>(resolve => {
      const candidate = createConnection(targetPath);
      const timer = setTimeout(() => {
        candidate.destroy();
        resolve(null);
      }, 600);
      candidate.once('connect', () => {
        clearTimeout(timer);
        sock = candidate;
        attachSocketReader(candidate);
        resolve(candidate);
      });
      candidate.once('error', () => {
        clearTimeout(timer);
        resolve(null);
      });
    }).finally(() => {
      sockConnecting = null;
    });

    return sockConnecting;
  }

  async function forwardFrameToCore(framePayloadBuf: Buffer) {
    let reqId = 'unknown';
    try {
      const parsed = JSON.parse(framePayloadBuf.toString('utf8')) as { reqId?: string };
      if (typeof parsed.reqId === 'string' && parsed.reqId.length <= 160) reqId = parsed.reqId;
    } catch {
      writeNativeFrame(options.stdout, {
        reqId: 'unknown',
        ok: false,
        code: 'INVALID_JSON',
        error: 'Native Host 收到非法 JSON 请求',
      });
      return;
    }

    const activeSock = await ensureCoreSocket();
    if (!activeSock || activeSock.destroyed) {
      writeNativeFrame(options.stdout, {
        reqId,
        ok: false,
        code: 'CORE_UNAVAILABLE',
        error: '本地 X-Helper 桌面服务未运行（已暂停共享库读写）',
      });
      return;
    }

    const hdr = Buffer.allocUnsafe(4);
    hdr.writeUInt32LE(framePayloadBuf.byteLength, 0);
    activeSock.write(Buffer.concat([hdr, framePayloadBuf]));
  }

  // Drain oversized bodies without buffering them. A declared length still defines
  // the next frame boundary, so one rejection must not cancel unrelated requests.
  let discard = 0;
  let prefix = Buffer.alloc(0);
  options.stdin.on('data', (chunk: Buffer) => {
    if (closed) return;
    stdinBuffer = Buffer.concat([stdinBuffer, chunk]);
    while (true) {
      if (discard) {
        const take = Math.min(discard, stdinBuffer.length);
        if (prefix.length < 1024) prefix = Buffer.concat([prefix, stdinBuffer.subarray(0, Math.min(take, 1024 - prefix.length))]);
        stdinBuffer = stdinBuffer.subarray(take);
        discard -= take;
        if (discard) return;
        const reqId = /^\s*\{\s*"reqId"\s*:\s*"([\w-]{1,160})"/.exec(prefix.toString())?.[1] ?? 'unknown';
        prefix = Buffer.alloc(0);
        writeNativeFrame(options.stdout, { reqId, ok: false, code: 'FRAME_TOO_LARGE', error: '请求帧超过 1 MiB 限制' });
      }
      if (stdinBuffer.byteLength < 4) return;
      const len = stdinBuffer.readUInt32LE(0);
      if (len === 0 || len > NATIVE_HOST_MAX_FRAME_BYTES) {
        stdinBuffer = stdinBuffer.subarray(4);
        if (!len || len > NATIVE_HOST_MAX_FRAME_BYTES * 4) {
          writeNativeFrame(options.stdout, { reqId: 'unknown', ok: false, code: 'FRAME_TOO_LARGE' });
          close();
          options.onExit?.(2);
          return;
        }
        discard = len;
        continue;
      }
      if (stdinBuffer.byteLength < 4 + len) break;
      const body = Buffer.from(stdinBuffer.subarray(4, 4 + len));
      stdinBuffer = stdinBuffer.subarray(4 + len);
      void forwardFrameToCore(body);
    }
  });

  function close() {
    if (closed) return;
    closed = true;
    sock?.destroy();
    sock = null;
  }

  options.stdin.once('end', () => {
    close();
    options.onExit?.(0);
  });
  options.stdin.once('close', () => {
    close();
  });

  return { close };
}

