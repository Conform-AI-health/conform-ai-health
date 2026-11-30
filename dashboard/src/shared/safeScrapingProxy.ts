import dns from 'dns';
import http from 'http';
import net from 'net';
import { Duplex } from 'stream';
import { validateSafeUrl, isPrivateIp, isTrustedSplitHorizonResolution } from './security.js';

type ResolvedTarget = {
  address: string;
  family: number;
};

function getHostname(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

async function resolvePublicTarget(url: URL): Promise<ResolvedTarget> {
  const staticCheck = validateSafeUrl(url.toString());
  if (!staticCheck.safe || url.username || url.password) {
    throw new Error(staticCheck.reason || 'Credenciais na URL não são permitidas.');
  }

  const hostname = getHostname(url.hostname);
  const ipFamily = net.isIP(hostname);
  const addresses = ipFamily
    ? [{ address: hostname, family: ipFamily }]
    : await dns.promises.lookup(hostname, { all: true, verbatim: true });

  if (
    addresses.length === 0 ||
    addresses.some(
      ({ address }) =>
        isPrivateIp(address) && (Boolean(ipFamily) || !isTrustedSplitHorizonResolution(hostname, address))
    )
  ) {
    throw new Error(`Destino privado ou não resolvido bloqueado: ${hostname}`);
  }

  return addresses[0];
}

function rejectRequest(response: http.ServerResponse, status: number, message: string): void {
  response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
  response.end(message);
}

async function proxyHttpRequest(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  activeSockets: Set<Duplex>
): Promise<void> {
  if (!['GET', 'HEAD', 'POST', 'OPTIONS'].includes(request.method || '')) {
    rejectRequest(response, 405, 'Method not allowed');
    return;
  }

  let targetUrl: URL;
  try {
    targetUrl = new URL(request.url || '');
  } catch {
    rejectRequest(response, 400, 'Absolute URL required');
    return;
  }

  if (targetUrl.protocol !== 'http:') {
    rejectRequest(response, 400, 'Only HTTP proxy requests are supported');
    return;
  }

  let target: ResolvedTarget;
  try {
    target = await resolvePublicTarget(targetUrl);
  } catch (error) {
    rejectRequest(response, 403, error instanceof Error ? error.message : 'Destination blocked');
    return;
  }

  const headers: http.OutgoingHttpHeaders = { ...request.headers, host: targetUrl.host, connection: 'close' };
  delete headers['proxy-authorization'];
  delete headers['proxy-connection'];

  const upstream = http.request(
    {
      hostname: target.address,
      family: target.family,
      port: Number(targetUrl.port) || 80,
      path: `${targetUrl.pathname}${targetUrl.search}`,
      method: request.method,
      headers,
      agent: false,
    },
    (upstreamResponse) => {
      response.writeHead(upstreamResponse.statusCode || 502, upstreamResponse.headers);
      upstreamResponse.pipe(response);
    }
  );

  activeSockets.add(upstream as unknown as Duplex);
  upstream.once('close', () => activeSockets.delete(upstream as unknown as Duplex));

  upstream.setTimeout(15000, () => upstream.destroy(new Error('Upstream request timed out')));
  upstream.on('error', (error) => {
    if (!response.headersSent) {
      rejectRequest(response, 502, error.message);
    } else {
      response.destroy(error);
    }
  });
  response.once('close', () => {
    if (!upstream.destroyed) {
      upstream.destroy();
    }
  });
  request.pipe(upstream);
}

async function proxyHttpsConnect(
  request: http.IncomingMessage,
  clientSocket: Duplex,
  head: Buffer,
  activeSockets: Set<Duplex>
): Promise<void> {
  activeSockets.add(clientSocket);
  clientSocket.once('close', () => activeSockets.delete(clientSocket));

  const terminateClient = (banner?: string) => {
    if (clientSocket.destroyed) return;
    if (banner && clientSocket.writable && !(clientSocket as any).writableEnded) {
      try {
        clientSocket.end(banner, () => clientSocket.destroy());
        const t = setTimeout(() => clientSocket.destroy(), 200);
        t.unref?.();
        return;
      } catch {
        // fallback para destroy imediato
      }
    }
    clientSocket.destroy();
  };

  let targetUrl: URL;
  try {
    targetUrl = new URL(`https://${request.url || ''}`);
  } catch {
    terminateClient('HTTP/1.1 400 Bad Request\r\n\r\n');
    return;
  }

  // T28: Restringe portas do túnel CONNECT estritamente para portas HTTPS seguras (443, 8443)
  const targetPort = Number(targetUrl.port) || 443;
  const ALLOWED_CONNECT_PORTS = [443, 8443];
  if (!ALLOWED_CONNECT_PORTS.includes(targetPort)) {
    terminateClient('HTTP/1.1 403 Forbidden: Port not allowed for CONNECT\r\n\r\n');
    return;
  }

  let target: ResolvedTarget;
  try {
    target = await resolvePublicTarget(targetUrl);
  } catch {
    terminateClient('HTTP/1.1 403 Forbidden\r\n\r\n');
    return;
  }

  const upstream = net.connect({
    host: target.address,
    family: target.family,
    port: targetPort,
  });

  activeSockets.add(upstream);
  upstream.once('close', () => activeSockets.delete(upstream));

  let tunnelEstablished = false;
  const connectTimer = setTimeout(() => {
    upstream.destroy(new Error('Upstream connection timed out'));
  }, 15000);
  connectTimer.unref?.();

  upstream.once('connect', () => {
    tunnelEstablished = true;
    clearTimeout(connectTimer);
    // Timeout de ociosidade pós-conexão: destrói ambos os lados evitando sockets half-open pausados
    upstream.setTimeout(30000, () => {
      upstream.destroy();
      clientSocket.destroy();
    });
    if (clientSocket.destroyed) {
      upstream.destroy();
      return;
    }
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length > 0) upstream.write(head);
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });

  upstream.on('error', () => {
    clearTimeout(connectTimer);
    if (!tunnelEstablished) {
      terminateClient('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    } else {
      clientSocket.destroy();
    }
  });
  upstream.on('close', () => {
    clearTimeout(connectTimer);
    if (tunnelEstablished && !clientSocket.destroyed) {
      clientSocket.destroy();
    }
  });
  clientSocket.on('error', () => {
    clearTimeout(connectTimer);
    upstream.destroy();
  });
  clientSocket.on('end', () => {
    upstream.destroy();
  });
  clientSocket.on('close', () => {
    clearTimeout(connectTimer);
    upstream.destroy();
  });
}

export async function startSafeScrapingProxy(): Promise<{ port: number; close: () => Promise<void> }> {
  const activeSockets = new Set<Duplex>();

  const server = http.createServer((request, response) => {
    void proxyHttpRequest(request, response, activeSockets).catch((error: unknown) => {
      if (!response.headersSent) {
        rejectRequest(response, 502, error instanceof Error ? error.message : 'Upstream request failed');
      } else {
        response.destroy(error instanceof Error ? error : undefined);
      }
    });
  });

  server.on('connection', (socket: net.Socket) => {
    activeSockets.add(socket);
    socket.once('close', () => activeSockets.delete(socket));
  });

  server.on('connect', (request, socket, head) => {
    void proxyHttpsConnect(request, socket, head, activeSockets).catch(() => {
      socket.destroy();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error('Unable to bind safe scraping proxy to a local port.');
  }

  let closed = false;
  return {
    port: address.port,
    close: () => {
      if (closed) return Promise.resolve();
      closed = true;

      return new Promise<void>((resolve) => {
        const destroyAll = () => {
          if (typeof (server as any).closeIdleConnections === 'function') {
            (server as any).closeIdleConnections();
          }
          if (typeof (server as any).closeAllConnections === 'function') {
            (server as any).closeAllConnections();
          }
          for (const sock of activeSockets) {
            try {
              sock.destroy();
            } catch {
              // Ignora erros ao destruir sockets residuais
            }
          }
          activeSockets.clear();
        };

        const safetyTimer = setTimeout(() => {
          destroyAll();
          resolve();
        }, 1500);
        safetyTimer.unref?.();

        destroyAll();
        server.close(() => {
          clearTimeout(safetyTimer);
          resolve();
        });
      });
    },
  };
}
