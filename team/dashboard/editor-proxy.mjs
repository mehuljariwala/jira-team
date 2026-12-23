import http from 'node:http';

export const EDITOR_PATH = '/editor';
export const isEditorPath = url => url === EDITOR_PATH || url.startsWith(`${EDITOR_PATH}/`) || url.startsWith(`${EDITOR_PATH}?`);

// Serves the editor from the dashboard's own address, so VS Code's "same origin only" framing rule holds unchanged.
// VS Code still checks its own token on every request; headers pass through untouched in both directions.
export function createEditorProxy({ port, hosts, origins }) {
  const options = req => ({ host: '127.0.0.1', port, method: req.method, path: req.url, headers: req.headers });

  function request(req, res) {
    if (!hosts.has(req.headers.host)) {
      res.writeHead(403).end('host not allowed');
      return;
    }
    const upstream = http.request(options(req), answer => {
      res.writeHead(answer.statusCode, answer.statusMessage, answer.headers);
      answer.pipe(res);
      answer.on('error', () => res.destroy());
    });
    upstream.on('error', () => (res.headersSent ? res.destroy() : res.writeHead(502, { 'Content-Type': 'text/plain' }).end('The editor is not running. Reload the dashboard page.')));
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  }

  function upgrade(req, socket, head) {
    socket.on('error', () => socket.destroy());
    if (!isEditorPath(req.url) || !hosts.has(req.headers.host) || !origins.has(req.headers.origin)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const upstream = http.request(options(req));
    const headLines = answer => {
      const lines = [];
      for (let i = 0; i < answer.rawHeaders.length; i += 2) lines.push(`${answer.rawHeaders[i]}: ${answer.rawHeaders[i + 1]}`);
      return `HTTP/1.1 ${answer.statusCode} ${answer.statusMessage}\r\n${lines.join('\r\n')}\r\n\r\n`;
    };
    upstream.on('upgrade', (answer, editor, editorHead) => {
      socket.write(headLines(answer));
      if (editorHead.length) socket.write(editorHead);
      if (head.length) editor.write(head);
      socket.setNoDelay(true);
      editor.setNoDelay(true);
      editor.on('error', () => socket.destroy());
      editor.on('close', () => socket.destroy());
      socket.on('close', () => editor.destroy());
      editor.pipe(socket).pipe(editor);
    });
    upstream.on('response', answer => { answer.resume(); socket.end(`HTTP/1.1 ${answer.statusCode} ${answer.statusMessage}\r\nConnection: close\r\n\r\n`); });
    upstream.on('error', () => socket.destroy());
    upstream.end();
  }

  return { request, upgrade };
}
