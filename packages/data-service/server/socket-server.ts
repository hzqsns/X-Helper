import type { Socket } from 'node:net';
import { MAX_CORE_FRAME_BYTES, writeNativeFrame } from '../protocol';
import type { SocketRpcRequest, SocketRpcResponse } from './service';

export function handlePeerConnection(
  socket: Socket,
  peers: Set<Socket>,
  dispatch: (req: SocketRpcRequest, peerSocket: Socket) => Promise<SocketRpcResponse>,
  onDisconnect?: (peerSocket: Socket) => void,
) {
  peers.add(socket);
  let buffer = Buffer.alloc(0);
  const sendFrame = (obj: SocketRpcResponse) => {
    if (socket.destroyed) return;
    try { writeNativeFrame(socket, obj); }
    catch { writeNativeFrame(socket, { reqId: obj.reqId, ok: false, code: 'FRAME_TOO_LARGE' }); }
  };
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.byteLength >= 4) {
        const len = buffer.readUInt32LE(0);
        if (len === 0 || len > MAX_CORE_FRAME_BYTES) {
          sendFrame({
            reqId: 'unknown',
            ok: false,
            code: 'INVALID_FRAME_LENGTH',
            error: `非法消息帧长 ${len}`,
          });
          socket.destroy();
          return;
        }
        if (buffer.byteLength < 4 + len) break;
        const jsonBuf = buffer.subarray(4, 4 + len);
        buffer = buffer.subarray(4 + len);

        let parsed: SocketRpcRequest;
        try {
          parsed = JSON.parse(jsonBuf.toString('utf8')) as SocketRpcRequest;
        } catch {
          sendFrame({ reqId: 'unknown', ok: false, code: 'INVALID_JSON', error: '消息 JSON 解析失败' });
          continue;
        }
        void dispatch(parsed, socket).then(sendFrame);
      }
    });

    const cleanup = () => {
      peers.delete(socket);
      onDisconnect?.(socket);
    };
    socket.once('close', cleanup);
    socket.once('error', cleanup);
  }
