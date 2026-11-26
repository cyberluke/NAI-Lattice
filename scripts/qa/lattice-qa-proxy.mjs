/**
 * Development-only same-origin proxy for extension acceptance.
 *
 * The isolated host derives the extension CSP origin from its bound loopback
 * port or an explicit NAI_LATTICE_PUBLIC_ORIGIN, never from the Host header.
 * A Vite dev page on a different port would otherwise block the package's own
 * scripts inside its opaque-origin iframe. This proxy serves the dashboard and
 * the host API under one loopback origin, and the runbook sets
 * NAI_LATTICE_PUBLIC_ORIGIN to that origin so the package CSP, iframe URL and
 * public page URL agree.
 *
 *   page:       http://localhost:8800/lattice/
 *   dashboard:  Vite on 127.0.0.1:5173
 *   host API:   isolated fabric host on 127.0.0.1:8799
 *
 * Not used by production. No product code imports this file.
 */
import http from 'node:http';

const listenPort = Number(process.env.NAI_QA_PROXY_PORT ?? '8800');
const vitePort = Number(process.env.NAI_QA_VITE_PORT ?? '5173');
const hostPort = Number(process.env.NAI_QA_HOST_PORT ?? '8799');
const publicHost = `localhost:${listenPort}`;

function isHostRoute(url) {
  return (
    url.startsWith('/lattice/api') ||
    url.startsWith('/lattice/events') ||
    url.startsWith('/lattice/icon') ||
    url.startsWith('/lattice/extensions/')
  );
}

function proxyRequest(request, response, targetPort) {
  const upstream = http.request(
    {
      host: targetPort === vitePort ? 'localhost' : '127.0.0.1',
      port: targetPort,
      method: request.method,
      path: request.url,
      headers: (() => {
        const headers = { ...request.headers };
        delete headers.host;
        // Send the public authority explicitly. The host now parses Host
        // case-insensitively and never derives the CSP origin from it; the
        // explicit Host keeps the Host/Origin authority check satisfied.
        headers.Host = publicHost;
        return headers;
      })(),
    },
    (upstreamResponse) => {
      response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
      upstreamResponse.pipe(response);
    },
  );
  upstream.on('error', (error) => {
    if (!response.headersSent) {
      response.writeHead(502, { 'content-type': 'application/json' });
    }
    response.end(JSON.stringify({ error: `QA proxy ${targetPort}: ${error.message}` }));
  });
  request.pipe(upstream);
}

const server = http.createServer((request, response) => {
  const url = request.url ?? '/';
  proxyRequest(request, response, isHostRoute(url) ? hostPort : vitePort);
});

server.listen(listenPort, '127.0.0.1', () => {
  console.log(
    `lattice-qa-proxy http://localhost:${listenPort}/lattice/ -> vite ${vitePort}, host ${hostPort}`,
  );
});
