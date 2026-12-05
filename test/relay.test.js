'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { createRelay } = require('../relay/server');

const KEY = 'a'.repeat(32), CODE = '9123456';
const VIDEO = Buffer.alloc(3 * 1024 * 1024 + 10);
for (let i = 0; i < VIDEO.length; i++) VIDEO[i] = i % 251;

function call(port, method, path, opts) {
  opts = opts || {};
  return new Promise(function (resolve, reject) {
    const req = http.request({ port: port, method: method, path: path, headers: opts.headers || {} }, function (res) {
      const parts = [];
      res.on('data', function (c) { parts.push(c); });
      res.on('end', function () { resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }); });
    });
    req.on('error', reject);
    req.end(opts.body);
  });
}

// A stand-in for share.html: listens for questions and posts the answers back.
function fakeComputer(port, code, key, onAsk) {
  const req = http.get({ port: port, path: '/host/' + code + '/events?key=' + key });
  const ready = new Promise(function (resolve, reject) {
    req.on('error', reject);
    req.on('response', function (res) {
      if (res.statusCode !== 200) return resolve(res.statusCode);
      let text = '';
      res.on('data', function (c) {
        text += c;
        let at;
        while ((at = text.indexOf('\n\n')) !== -1) {
          const line = text.slice(0, at); text = text.slice(at + 2);
          if (line.indexOf('data: ') !== 0) continue;
          const q = JSON.parse(line.slice(6));
          if (q.t === 'ask') { onAsk && onAsk(q); continue; }
          let body = null;
          if (q.t === 'list') body = Buffer.from(JSON.stringify({ videos: [{ i: 1, t: 'Cake <b>', f: 'Birthday', s: VIDEO.length, m: 'video/mp4' }], photos: [{ i: 2, t: 'Beach', f: 'Italy', d: 5 }] }));
          else if (q.t === 'thumb' || q.t === 'photo') body = Buffer.from(q.t + q.f);
          else if (q.t === 'read') body = VIDEO.subarray(q.s, q.e + 1);
          call(port, 'POST', '/host/' + code + '/reply/' + q.id + '?key=' + key + (body ? '' : '&fail=1'), { body: body || undefined });
        }
      });
      resolve(200);
    });
  });
  return { ready: ready, stop: function () { req.destroy(); } };
}

test('relay: an old TV browses and plays through the sharing computer', async function (t) {
  const server = createRelay({ trustProxy: true });
  await new Promise(function (r) { server.listen(0, '127.0.0.1', r); });
  const port = server.address().port;
  t.after(function () { server.closeAllConnections(); server.close(); });
  const homeIp = { 'x-forwarded-for': '203.0.113.7' };

  // nobody sharing yet: a plain page that says what to do, no script
  let r = await call(port, 'GET', '/tv/' + CODE, { headers: homeIp });
  assert.equal(r.status, 404);
  assert.match(r.body.toString(), /Let older TVs watch too/);
  assert.doesNotMatch(r.body.toString(), /<script/);

  const asked = [];
  const pc = fakeComputer(port, CODE, KEY, function (q) { asked.push(q); });
  t.after(pc.stop);
  assert.equal(await pc.ready, 200);
  // the computer's address is taken from its own connection
  server.rooms.get(CODE).home = '203.0.113.7';

  // a second computer cannot take the same code
  assert.equal((await call(port, 'POST', '/host/' + CODE + '/changed?key=' + 'b'.repeat(32))).status, 409);
  assert.equal((await call(port, 'GET', '/host/' + CODE + '/events?key=nope')).status, 400);

  r = await call(port, 'GET', '/tv/' + CODE, { headers: homeIp });
  assert.equal(r.status, 200);
  const html = r.body.toString();
  assert.match(html, /Cake &lt;b&gt;/);
  assert.match(html, new RegExp('href="/tv/' + CODE + '/video/1"'));
  assert.doesNotMatch(html, /<script|Full version|href="\/basic/);

  r = await call(port, 'GET', '/tv/' + CODE + '/video/1', { headers: homeIp });
  assert.match(r.body.toString(), new RegExp('<video src="/tv/' + CODE + '/file/1"'));
  r = await call(port, 'GET', '/tv/' + CODE + '/photo/2', { headers: homeIp });
  assert.match(r.body.toString(), new RegExp('src="/tv/' + CODE + '/pic/2"'));

  r = await call(port, 'GET', '/tv/' + CODE + '/thumb/2?v=1', { headers: homeIp });
  assert.equal(r.headers['content-type'], 'image/jpeg');
  assert.equal(r.body.toString(), 'thumb2');
  assert.equal((await call(port, 'GET', '/tv/' + CODE + '/pic/2', { headers: homeIp })).body.toString(), 'photo2');
  assert.equal((await call(port, 'GET', '/tv/' + CODE + '/thumb/99', { headers: homeIp })).status, 404);

  // whole file, crossing several pieces
  r = await call(port, 'GET', '/tv/' + CODE + '/file/1', { headers: homeIp });
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-length'], String(VIDEO.length));
  assert.ok(r.body.equals(VIDEO));
  // a seek
  r = await call(port, 'GET', '/tv/' + CODE + '/file/1', { headers: Object.assign({ range: 'bytes=1048000-1049999' }, homeIp) });
  assert.equal(r.status, 206);
  assert.equal(r.headers['content-range'], 'bytes 1048000-1049999/' + VIDEO.length);
  assert.ok(r.body.equals(VIDEO.subarray(1048000, 1050000)));
  r = await call(port, 'GET', '/tv/' + CODE + '/file/1', { headers: Object.assign({ range: 'bytes=-10' }, homeIp) });
  assert.ok(r.body.equals(VIDEO.subarray(VIDEO.length - 10)));
  assert.equal((await call(port, 'GET', '/tv/' + CODE + '/file/1', { headers: Object.assign({ range: 'bytes=99999999-' }, homeIp) })).status, 416);
  assert.equal((await call(port, 'GET', '/tv/' + CODE + '/file/2', { headers: homeIp })).status, 404);

  // a screen from somewhere else is held until the computer allows it
  const stranger = { 'x-forwarded-for': '198.51.100.9' };
  r = await call(port, 'GET', '/tv/' + CODE, { headers: stranger });
  assert.equal(r.status, 403);
  assert.match(r.body.toString(), /Allow this TV on your computer/);
  assert.equal((await call(port, 'GET', '/tv/' + CODE + '/file/1', { headers: stranger })).status, 403);
  await new Promise(function (res) { setTimeout(res, 50); });
  assert.equal(asked.length, 1, 'asking twice does not ask the computer twice');
  assert.equal(asked[0].from, '198.51.100.9');
  // only the computer's key can allow
  await call(port, 'POST', '/host/' + CODE + '/allow?n=' + asked[0].n + '&ok=1&key=' + 'b'.repeat(32));
  assert.equal((await call(port, 'GET', '/tv/' + CODE, { headers: stranger })).status, 403);
  await call(port, 'POST', '/host/' + CODE + '/allow?n=' + asked[0].n + '&ok=1&key=' + KEY);
  assert.equal((await call(port, 'GET', '/tv/' + CODE, { headers: stranger })).status, 200);

  // the computer closes the page: the room is gone at once
  await call(port, 'POST', '/host/' + CODE + '/close?key=' + KEY);
  assert.equal((await call(port, 'GET', '/tv/' + CODE, { headers: homeIp })).status, 404);
  assert.equal(server.rooms.size, 0);
});

test('relay: the forwarded address is ignored unless the host says to trust it', async function (t) {
  const server = createRelay({});
  await new Promise(function (r) { server.listen(0, '127.0.0.1', r); });
  const port = server.address().port;
  t.after(function () { server.closeAllConnections(); server.close(); });
  const pc = fakeComputer(port, CODE, KEY);
  t.after(pc.stop);
  await pc.ready;
  // both really come from this machine, so the claimed address changes nothing
  assert.equal((await call(port, 'GET', '/tv/' + CODE, { headers: { 'x-forwarded-for': '198.51.100.9' } })).status, 200);
});
