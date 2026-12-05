'use strict';
// Used only by watch.html. A <video> asks the browser for parts of a file; this worker
// turns each of those requests into a question for the page, and the page fetches the
// bytes from the sharing computer over the direct link. Nothing here talks to a server.

var PIECE = 262144;
var WAIT = 30000;

self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });
// The page sends a small message now and then so the browser keeps this worker running
// during a long film.
self.addEventListener('message', function () {});

self.addEventListener('fetch', function (e) {
  var url = new URL(e.request.url);
  var at = url.pathname.indexOf('/hf-stream/');
  if (at === -1 || url.origin !== self.location.origin) { return; }
  e.respondWith(stream(e, url, url.pathname.slice(at + 11)));
});

function pageFor(e) {
  return (e.clientId ? self.clients.get(e.clientId) : Promise.resolve(null)).then(function (c) {
    if (c) { return c; }
    return self.clients.matchAll({ type: 'window' }).then(function (all) {
      for (var i = 0; i < all.length; i++) { if (all[i].url.indexOf('watch') !== -1) { return all[i]; } }
      return all[0] || null;
    });
  });
}

function ask(client, what) {
  return new Promise(function (resolve, reject) {
    var ch = new MessageChannel();
    var t = setTimeout(function () { reject(new Error('timeout')); }, WAIT);
    ch.port1.onmessage = function (ev) {
      clearTimeout(t);
      if (ev.data && ev.data.buf && ev.data.buf.byteLength) { resolve(ev.data.buf); } else { reject(new Error('unavailable')); }
    };
    client.postMessage({ hf: 'read', id: what.id, start: what.start, end: what.end }, [ch.port2]);
  });
}

function stream(e, url, id) {
  var size = +url.searchParams.get('size');
  var type = url.searchParams.get('type') || 'application/octet-stream';
  var range = /bytes=(\d*)-(\d*)/.exec(e.request.headers.get('range') || '');
  var start = 0, end = size - 1, partial = false;
  if (range && (range[1] || range[2])) {
    partial = true;
    if (range[1]) { start = +range[1]; if (range[2]) { end = Math.min(end, +range[2]); } }
    else { start = Math.max(0, size - +range[2]); }
  }
  if (!(size > 0) || start > end) {
    return Promise.resolve(new Response('', { status: 416, headers: { 'Content-Range': 'bytes */' + (size || 0) } }));
  }
  return pageFor(e).then(function (client) {
    if (!client) { return new Response('', { status: 503 }); }
    var pos = start;
    var body = new ReadableStream({
      pull: function (ctl) {
        if (pos > end) { ctl.close(); return undefined; }
        return ask(client, { id: id, start: pos, end: Math.min(end, pos + PIECE - 1) }).then(function (buf) {
          pos += buf.byteLength;
          ctl.enqueue(new Uint8Array(buf));
          if (pos > end) { ctl.close(); }
        });
      }
    });
    var headers = { 'Content-Type': type, 'Content-Length': String(end - start + 1), 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
    if (partial) { headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size; }
    return new Response(body, { status: partial ? 206 : 200, headers: headers });
  });
}
