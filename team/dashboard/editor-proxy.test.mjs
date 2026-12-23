import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createEditorProxy, isEditorPath } from './editor-proxy.mjs';

const listen = server => new Promise(resolve => { server.listen(0, '127.0.0.1', () => resolve(server.address().port)); });

test('the editor is passed through unchanged, only for this dashboard', async () => {
  const editor = http.createServer((req, res) => res.writeHead(200, { 'X-Frame-Options': 'SAMEORIGIN' }).end(req.url));
  editor.on('upgrade', (req, socket) => { socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'); socket.pipe(socket); });
  const hosts = new Set();
  const origins = new Set(['http://dash']);
  const proxy = createEditorProxy({ port: await listen(editor), hosts, origins });
  const dash = http.createServer(proxy.request).on('upgrade', proxy.upgrade);
  const port = await listen(dash);
  hosts.add(`127.0.0.1:${port}`);
  const get = headers => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/editor/?a=1', headers }, res => { let text = ''; res.on('data', d => { text += d; }).on('end', () => resolve({ status: res.statusCode, frame: res.headers['x-frame-options'], text })); }).on('error', reject);
  });
  const socket = (origin, path = '/editor/ws') => new Promise(resolve => {
    const req = http.request({ host: '127.0.0.1', port, path, headers: { Connection: 'Upgrade', Upgrade: 'websocket', Origin: origin } });
    req.on('upgrade', (res, s) => { s.once('data', d => { s.destroy(); resolve(String(d)); }); s.write('ping'); }).on('response', res => { res.resume(); resolve(res.statusCode); }).end();
  });
  assert.deepEqual(await get({}), { status: 200, frame: 'SAMEORIGIN', text: '/editor/?a=1' });
  assert.equal((await get({ Host: 'evil.example' })).status, 403);
  assert.equal(await socket('http://dash'), 'ping');
  assert.equal(await socket('http://evil.example'), 403);
  assert.equal(await socket('http://dash', '/other'), 403);
  dash.close(); editor.close();
});

test('only the editor address is passed on', () => {
  assert.ok(['/editor', '/editor/', '/editor?x=1', '/editor/static/a.js'].every(isEditorPath));
  assert.ok(!['/', '/editors', '/api/editor'].some(isEditorPath));
});
