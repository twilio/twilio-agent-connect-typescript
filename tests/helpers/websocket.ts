import net from 'node:net';
import type WebSocket from 'ws';

/**
 * The HTTP status and JSON body a refused WebSocket handshake got. Fails if
 * the socket opens instead.
 */
export function handshakeStatus(ws: WebSocket): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    ws.on('open', () => {
      ws.close();
      reject(new Error('WebSocket opened; expected the handshake to be refused'));
    });
    ws.on('error', () => {});
    ws.on('unexpected-response', (_request, response) => {
      let raw = '';
      response.on('data', (chunk: Buffer) => (raw += chunk.toString()));
      response.on('end', () => {
        resolve({ status: response.statusCode ?? 0, body: raw ? JSON.parse(raw) : undefined });
      });
    });
  });
}

/**
 * Send an upgrade request byte for byte, which `ws` and `fetch` can't (they
 * normalize the URL and always send a Host); resolve with the response status.
 */
export function rawUpgrade(
  port: number,
  target: string,
  headers: Record<string, string>
): Promise<number> {
  const lines = [
    `GET ${target} HTTP/1.1`,
    ...('Host' in headers ? [] : [`Host: localhost:${port}`]),
    'Upgrade: websocket',
    'Connection: Upgrade',
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
    'Sec-WebSocket-Version: 13',
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
  ];
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let head = '';
    socket.on('data', chunk => {
      head += chunk.toString();
      const statusLine = head.split('\r\n', 1)[0]!;
      if (head.includes('\r\n')) {
        socket.destroy();
        resolve(Number(statusLine.split(' ')[1]));
      }
    });
    socket.on('error', reject);
    socket.write(lines.join('\r\n') + '\r\n\r\n');
  });
}
