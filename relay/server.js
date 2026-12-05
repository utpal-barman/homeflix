'use strict';
// Relay for TVs whose browsers cannot link directly to another browser.
//
// The computer keeps share.html open and holds the files. An old TV opens plain pages here;
// each thing it asks for (the list, a picture, part of a video) is passed to the computer's
// browser, and the answer is passed back as it arrives. Nothing is written to disk and nothing
// is kept after the answer is sent.
//
// Runs on a public host (Render), so unlike the Mac server it cannot rely on being inside the
// home network. A screen is served only if it comes from the same internet address as the
// sharing computer, or after the person at the computer allows it.

const http = require('http');
const { URL } = require('url');
const basic = require('../server/basic');

const PIECE = 1024 * 1024;            // how much of a video is asked for at a time
const MAX_REPLY = 5 * 1024 * 1024;    // largest single answer accepted from a computer
const ASK_WAIT = 30000;               // how long a computer has to answer
const ROOM_GRACE = 45000;             // how long a room survives after its computer disconnects
const LIST_FRESH = 20000;
const MAX_ROOMS = 300;
const MAX_WAITING = 64;               // unanswered questions per room
const MAX_KNOCKS = 5;                 // screens waiting to be allowed, per room

const esc = basic.esc;

function createRelay(opts) {
  opts = opts || {};
  const trustProxy = !!opts.trustProxy;
  const rooms = new Map();   // code -> room

  function addressOf(req) {
    let a = '';
    if (trustProxy) a = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (!a) a = req.socket.remoteAddress || '';
    return a.replace(/^::ffff:/, '').toLowerCase();
  }
  // Devices in one home reach the internet from one IPv4 address, or one IPv6 /64.
  function home(a) {
    if (a.indexOf(':') === -1) return a;
    return a.split(':').slice(0, 4).join(':') + '::/64';
  }

  function send(res, status, type, body, extra) {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
    res.writeHead(status, Object.assign({ 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }, extra || {}));
    res.end(res.req.method === 'HEAD' ? undefined : buf);
  }
  function page(res, status, title, text, link) {
    send(res, status, 'text/html; charset=utf-8', '<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width, initial-scale=1">' + (link && link.refresh ? '<meta http-equiv="refresh" content="4">' : '') +
      '<title>HomeFlix</title><style>body{margin:0;padding:8% 6%;background:#0f1c26;color:#f5f7f8;font-family:Arial,Helvetica,sans-serif;font-size:30px;line-height:1.35}' +
      'h1{margin:0 0 14px;font-size:48px;line-height:1.1}p{margin:0 0 26px;max-width:30em;color:#c3d1dc}' +
      'a{display:inline-block;padding:16px 34px;background:#22394a;color:#f5f7f8;font-weight:bold;text-decoration:none}a:focus,a:hover{background:#ffd21f;color:#0f1c26;outline:0}</style></head>' +
      '<body><h1>' + esc(title) + '</h1><p>' + esc(text) + '</p>' + (link ? '<a href="' + esc(link.href) + '">' + esc(link.text) + '</a>' : '') + '</body></html>');
  }
  const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' };
  function json(res, status, obj) { send(res, status, 'application/json', JSON.stringify(obj), CORS); }

  // ---- rooms ----
  function close(room) {
    clearTimeout(room.timer);
    clearInterval(room.beat);
    if (room.stream) { try { room.stream.end(); } catch (e) { /* already gone */ } }
    room.waiting.forEach(function (w) { clearTimeout(w.timer); w.reject(new Error('closed')); });
    room.waiting.clear();
    if (rooms.get(room.code) === room) rooms.delete(room.code);
  }
  function tell(room, obj) {
    if (!room.stream) return false;
    room.stream.write('data: ' + JSON.stringify(obj) + '\n\n');
    return true;
  }
  // Ask the computer for something; resolves with the bytes it sends back.
  function ask(room, what) {
    return new Promise(function (resolve, reject) {
      if (!room.stream || room.waiting.size >= MAX_WAITING) return reject(new Error('busy'));
      const id = room.next++;
      const timer = setTimeout(function () { room.waiting.delete(id); reject(new Error('slow')); }, ASK_WAIT);
      room.waiting.set(id, { resolve: resolve, reject: reject, timer: timer });
      tell(room, Object.assign({ id: id }, what));
    });
  }

  function readBody(req, limit) {
    return new Promise(function (resolve, reject) {
      const parts = []; let size = 0;
      req.on('data', function (c) { size += c.length; if (size > limit) { reject(new Error('large')); req.destroy(); } else parts.push(c); });
      req.on('end', function () { resolve(Buffer.concat(parts)); });
      req.on('error', reject);
    });
  }

  // ---- the computer's side: /host/<code>/... ----
  async function host(req, res, code, action, extra, u) {
    const key = u.searchParams.get('key') || '';
    if (!/^9\d{6}$/.test(code) || !/^[a-f0-9]{32}$/.test(key)) return json(res, 400, { error: 'bad' });
    let room = rooms.get(code);
    if (room && room.key !== key) return json(res, 409, { error: 'taken' });

    if (action === 'events' && req.method === 'GET') {
      if (!room) {
        if (rooms.size >= MAX_ROOMS) return json(res, 503, { error: 'full' });
        room = { code: code, key: key, home: home(addressOf(req)), stream: null, waiting: new Map(), next: 1, allowed: new Set(), knocks: new Map(), list: null, listAt: 0, timer: null, beat: null };
        rooms.set(code, room);
      }
      clearTimeout(room.timer);
      if (room.stream) { try { room.stream.end(); } catch (e) { /* replaced */ } }
      room.home = home(addressOf(req));
      res.writeHead(200, Object.assign({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' }, CORS));
      res.write(': ready\n\n');
      room.stream = res;
      clearInterval(room.beat);
      room.beat = setInterval(function () { res.write(': beat\n\n'); }, 20000);
      room.knocks.forEach(function (k, n) { tell(room, { t: 'ask', n: n, from: k.label }); });
      req.on('close', function () {
        if (room.stream !== res) return;
        room.stream = null;
        clearInterval(room.beat);
        room.waiting.forEach(function (w) { clearTimeout(w.timer); w.reject(new Error('gone')); });
        room.waiting.clear();
        room.timer = setTimeout(function () { close(room); }, ROOM_GRACE);
      });
      return undefined;
    }
    if (!room || req.method !== 'POST') return json(res, 404, { error: 'none' });

    if (action === 'reply') {
      const w = room.waiting.get(+extra);
      let body;
      try { body = await readBody(req, MAX_REPLY); } catch (e) { body = null; }
      if (w) {
        room.waiting.delete(+extra); clearTimeout(w.timer);
        if (!body || u.searchParams.get('fail')) w.reject(new Error('failed')); else w.resolve(body);
      }
      return json(res, 200, { ok: true });
    }
    if (action === 'allow') {
      const n = u.searchParams.get('n'), k = room.knocks.get(n);
      if (k) { room.knocks.delete(n); if (u.searchParams.get('ok') === '1') room.allowed.add(k.home); }
      return json(res, 200, { ok: true });
    }
    if (action === 'changed') { room.list = null; return json(res, 200, { ok: true }); }
    if (action === 'close') { close(room); return json(res, 200, { ok: true }); }
    return json(res, 404, { error: 'none' });
  }

  // ---- the TV's side: /tv/<code>/... ----
  async function library(room) {
    if (room.list && Date.now() - room.listAt < LIST_FRESH) return room.list;
    const raw = JSON.parse((await ask(room, { t: 'list' })).toString('utf8'));
    const base = '/tv/' + room.code;
    const id = function (x) { return String(x.i >>> 0); };
    const lib = {
      name: 'HomeFlix', simpleOnly: true, continueWatching: [],
      videos: (raw.videos || []).slice(0, 5000).map(function (v) {
        return { id: id(v), title: String(v.t || ''), collection: String(v.f || ''), size: +v.s || 0, type: /^video\/[a-z0-9.+-]+$/.test(v.m) ? v.m : 'video/mp4',
          playable: 'yes', thumb: base + '/thumb/' + id(v) + '?v=1', src: base + '/file/' + id(v) };
      }),
      photos: (raw.photos || []).slice(0, 20000).map(function (p) {
        return { id: id(p), title: String(p.t || ''), thumb: base + '/thumb/' + id(p) + '?v=1', full: base + '/pic/' + id(p) };
      })
    };
    room.list = lib; room.listAt = Date.now();
    return lib;
  }

  async function file(req, res, room, v) {
    const size = v.size;
    const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    let start = 0, end = size - 1, partial = false;
    if (m && (m[1] || m[2])) {
      partial = true;
      if (m[1]) { start = +m[1]; if (m[2]) end = Math.min(end, +m[2]); } else start = Math.max(0, size - +m[2]);
    }
    if (!(size > 0) || start > end) return send(res, 416, 'text/plain', '', { 'Content-Range': 'bytes */' + size });
    const headers = { 'Content-Type': v.type, 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
    if (partial) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
    res.writeHead(partial ? 206 : 200, headers);
    if (req.method === 'HEAD') return res.end();
    let gone = false;
    res.on('close', function () { gone = true; });
    try {
      for (let pos = start; pos <= end && !gone;) {
        const buf = await ask(room, { t: 'read', f: +v.id, s: pos, e: Math.min(end, pos + PIECE - 1) });
        if (!buf.length) throw new Error('empty');
        pos += buf.length;
        if (!res.write(buf) && !gone) {
          await new Promise(function (r) {
            const go = function () { res.removeListener('drain', go); res.removeListener('close', go); r(); };
            res.on('drain', go); res.on('close', go);
          });
        }
      }
      res.end();
    } catch (e) { res.destroy(); }
    return undefined;
  }

  async function tv(req, res, code, seg, u) {
    const base = '/tv/' + code;
    const room = /^9\d{6}$/.test(code) ? rooms.get(code) : null;
    if (!room || !room.stream) {
      return page(res, 404, 'One more step on your computer',
        'This TV has an older browser. On your computer, on the HomeFlix page, turn on "Let older TVs watch too". Then press Try again here.', { href: base, text: 'Try again' });
    }
    const from = home(addressOf(req));
    if (from !== room.home && !room.allowed.has(from)) {
      let n = null;
      room.knocks.forEach(function (k, key) { if (k.home === from) n = key; });
      if (!n && room.knocks.size < MAX_KNOCKS) {
        n = String(room.next++);
        room.knocks.set(n, { home: from, label: addressOf(req) });
        tell(room, { t: 'ask', n: n, from: addressOf(req) });
      }
      return page(res, 403, 'Allow this TV on your computer', 'Your computer is asking whether this screen may watch. Press Allow there. This page continues by itself.', { href: base, text: 'Try again', refresh: true });
    }

    let lib;
    try { lib = await library(room); } catch (e) {
      return page(res, 503, 'Your computer did not answer', 'Check the HomeFlix page is still open on your computer and it is online, then try again.', { href: base, text: 'Try again' });
    }
    const find = function (list, id) { return list.find(function (x) { return x.id === id; }); };
    const kind = seg[0], it = seg.length === 2 ? (find(lib.videos, seg[1]) || find(lib.photos, seg[1])) : null;

    if (kind === 'thumb' || kind === 'pic') {
      if (!it) return send(res, 404, 'text/plain', '');
      try {
        return send(res, 200, 'image/jpeg', await ask(room, { t: kind === 'thumb' ? 'thumb' : 'photo', f: +it.id }), { 'Cache-Control': 'private, max-age=600' });
      } catch (e) { return send(res, 404, 'text/plain', ''); }
    }
    if (kind === 'file') {
      const v = seg.length === 2 ? find(lib.videos, seg[1]) : null;
      if (!v) return send(res, 404, 'text/plain', '');
      return file(req, res, room, v);
    }
    const html = basic.render(lib, seg, u.searchParams, base);
    return send(res, html ? 200 : 404, 'text/html; charset=utf-8', html || basic.render(lib, [], u.searchParams, base));
  }

  const server = http.createServer(function (req, res) {
    let u;
    try { u = new URL(req.url, 'http://x'); } catch (e) { return send(res, 400, 'text/plain', ''); }
    let seg;
    try { seg = u.pathname.split('/').filter(Boolean).map(decodeURIComponent); } catch (e) { return send(res, 400, 'text/plain', ''); }
    const done = function (p) { if (p && p.catch) p.catch(function () { if (!res.headersSent) send(res, 500, 'text/plain', ''); else res.destroy(); }); };

    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
    if (seg[0] === 'health') return send(res, 200, 'text/plain', 'ok');
    if (seg[0] === 'host' && seg.length >= 3) return done(host(req, res, seg[1], seg[2], seg[3], u));
    if (seg[0] === 'tv' && seg.length >= 2 && (req.method === 'GET' || req.method === 'HEAD')) return done(tv(req, res, seg[1], seg.slice(2), u));
    if (!seg.length) return page(res, 200, 'HomeFlix relay', 'This address helps older TVs watch what a computer is sharing. Start at homeflix.surge.sh.', { href: 'http://homeflix.surge.sh', text: 'Open HomeFlix' });
    return send(res, 404, 'text/plain', '');
  });
  server.on('close', function () { Array.from(rooms.values()).forEach(close); });
  server.rooms = rooms;
  return server;
}

module.exports = { createRelay };

if (require.main === module) {
  const port = +process.env.PORT || 8792;
  // Behind a hosting proxy the visitor's address is in a header; only believe it when told to.
  createRelay({ trustProxy: process.env.TRUST_PROXY === '1' }).listen(port, function () {
    console.log('HomeFlix relay listening on ' + port);
  });
}
