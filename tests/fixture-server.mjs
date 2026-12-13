import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function htmlPage(title, body) {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${title}</title></head>
<body>
${body}
</body>
</html>`;
}

export function startFixtureServer(port = 0) {
  const sockets = new Set();

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const path = reqUrl.pathname;

    if (path === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        htmlPage(
          'Fixture Home',
          `<h1>Fixture Home</h1>
           <nav>
             <a href="/slow">Slow API</a>
             <a href="/protected">Protected</a>
             <a href="/home">Home Alias</a>
             <a href="/tall">Tall 20000px</a>
             <a href="/ws-page">WebSocket</a>
             <a href="/logout">Logout</a>
           </nav>`
        )
      );
      return;
    }

    if (path === '/slow') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        htmlPage(
          'Slow API Page',
          `<h1>Slow API Page</h1>
           <div id="status">Loading…</div>
           <script>
             fetch('/api/slow?delay=600')
               .then(r => r.json())
               .then(d => { document.getElementById('status').textContent = d.message; });
           </script>`
        )
      );
      return;
    }

    if (path === '/api/slow') {
      const delay = Math.min(Math.max(Number(reqUrl.searchParams.get('delay')) || 600, 0), 5000);
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, message: 'Loaded slow data', delay }));
      }, delay);
      return;
    }

    if (path === '/protected') {
      res.writeHead(302, { Location: '/login' });
      res.end();
      return;
    }

    if (path === '/home') {
      res.writeHead(302, { Location: '/' });
      res.end();
      return;
    }

    if (path === '/login') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        htmlPage(
          'Sign In',
          `<h1>Sign In</h1>
           <form method="post" action="/login">
             <label>Email <input type="email" name="email"></label>
             <label>Password <input type="password" name="password"></label>
             <button type="submit">Sign In</button>
           </form>`
        )
      );
      return;
    }

    if (path === '/tall') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        htmlPage(
          'Tall Page',
          `<h1>20,000px Page</h1>
           <div style="height: 20000px; background: linear-gradient(#f5f5f5, #d4d4d4);">
             <p>Top of tall page</p>
           </div>`
        )
      );
      return;
    }

    if (path === '/ws-page') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        htmlPage(
          'WebSocket Page',
          `<h1>WebSocket Page</h1>
           <div id="ws-status">Connecting…</div>
           <script>
             const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
             ws.onopen = () => { document.getElementById('ws-status').textContent = 'Connected'; };
           </script>`
        )
      );
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  server.on('upgrade', (req, socket) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (reqUrl.pathname !== '/ws') {
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = crypto
      .createHash('sha1')
      .update(`${key}${WS_GUID}`)
      .digest('base64');

    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n',
      ].join('\r\n')
    );
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => sockets.delete(socket));
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      resolve({
        server,
        port: actualPort,
        origin: `http://127.0.0.1:${actualPort}`,
        close: () =>
          new Promise((resClose) => {
            for (const s of sockets) s.destroy();
            server.close(() => resClose());
          }),
      });
    });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2]) || 4173;
  const fixture = await startFixtureServer(port);
  console.log(`Fixture server listening at ${fixture.origin}`);
}
