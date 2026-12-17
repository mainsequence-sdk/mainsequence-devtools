const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { download } = require('../program/build.cjs');

const STALL_MS = 200;

async function serve(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

function target(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms download '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'node.tar.gz');
}

test('a download that stops sending part way is dropped and tried again', async t => {
  const body = 'node'.repeat(4096), file = target(t);
  let requests = 0;
  const url = await serve(t, (req, res) => {
    requests++;
    res.writeHead(200, { 'content-length': body.length });
    // The first answer sends a little, then keeps the connection open and sends nothing more.
    if (requests === 1) res.write(body.slice(0, 100)); else res.end(body);
  });
  await download(`${url}/node.tar.gz`, file, { get: http.get, stallMs: STALL_MS });
  assert.equal(requests, 2);
  assert.equal(fs.readFileSync(file, 'utf8'), body, 'the second attempt replaces the partial file');
});

test('a download that never finishes fails with the address and the silence, after three attempts', async t => {
  const file = target(t);
  let stalled = 0;
  const url = await serve(t, (req, res) => {
    if (req.url === '/latest') { res.writeHead(302, { location: '/node.tar.gz' }); res.end(); return; }
    stalled++; res.writeHead(200, { 'content-length': 10 }); res.write('n');
  });
  const started = Date.now();
  await assert.rejects(download(`${url}/latest`, file, { get: http.get, stallMs: STALL_MS }),
    { message: `${url}/node.tar.gz sent nothing for 0.2 s; tried 3 times.` });
  assert.equal(stalled, 3, 'each attempt follows the redirect again');
  assert.ok(Date.now() - started < 3_000, 'and gives up instead of waiting');
});

test('a download the server refuses fails with its status', async t => {
  const file = target(t);
  const url = await serve(t, (req, res) => { res.writeHead(404); res.end(); });
  await assert.rejects(download(`${url}/node.tar.gz`, file, { get: http.get, stallMs: STALL_MS }),
    { message: `${url}/node.tar.gz: HTTP 404; tried 3 times.` });
});
