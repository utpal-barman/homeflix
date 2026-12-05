'use strict';
// Simple view: plain pages built on the Mac for TV browsers too old for the full app.
// No script, no separate stylesheet, no layout tricks: big links the TV's own cursor or
// arrow keys can reach, and the browser's built-in video controls.

const PAGE_SIZE = 60;
let BASE = '/basic';   // set per call by render(); rendering is synchronous

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

function clock(s) {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return (h ? h + ':' + (m < 10 ? '0' : '') + m : m) + ':' + (sec < 10 ? '0' : '') + sec;
}

const STYLE =
  'body{margin:0;padding:28px 4%;background:#0f1c26;color:#f5f7f8;font-family:Arial,Helvetica,sans-serif;font-size:30px;line-height:1.35}' +
  'h1{margin:0 0 6px;font-size:48px;line-height:1.1}' +
  'h2{margin:38px 0 10px;font-size:34px}' +
  'p{margin:0 0 18px;color:#9fb3c2}' +
  'a{color:#f5f7f8;text-decoration:none}' +
  'a:focus,a:hover{background:#ffd21f;color:#0f1c26;outline:0}' +
  '.top{margin-bottom:22px;font-size:26px}' +
  '.top a{display:inline-block;padding:10px 20px;margin-right:12px;background:#22394a}' +
  '.it{display:block;padding:16px 20px;margin-bottom:6px;background:#182a37;overflow:hidden}' +
  '.it img{float:left;width:192px;height:108px;margin-right:22px;background:#22394a}' +
  '.it b{display:block;padding-top:14px;font-size:32px}' +
  '.it span{display:block;font-size:26px;color:#9fb3c2}' +
  '.it:focus span,.it:hover span{color:#0f1c26}' +
  '.ph{display:inline-block;margin:0 8px 8px 0;padding:6px;background:#182a37}' +
  '.ph img{display:block;width:288px;height:216px;background:#22394a}' +
  '.big{display:inline-block;padding:16px 34px;margin:0 12px 12px 0;background:#22394a;font-weight:bold}' +
  'video{display:block;width:100%;max-height:78%;background:#000}' +
  '.full{display:block;max-width:100%;margin:0 auto}';

function page(title, body) {
  return '<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>' + esc(title) + '</title><style>' + STYLE + '</style></head><body>' + body + '</body></html>';
}

function pager(base, pageNo, total) {
  const pages = Math.ceil(total / PAGE_SIZE);
  if (pages < 2) return '';
  let out = '<p>';
  if (pageNo > 1) out += '<a class="big" href="' + base + (pageNo - 1) + '">Previous page</a>';
  if (pageNo < pages) out += '<a class="big" href="' + base + (pageNo + 1) + '">Next page</a>';
  return out + ' Page ' + pageNo + ' of ' + pages + '</p>';
}

function pageOf(items, n) {
  const pages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  const p = Math.min(pages, Math.max(1, parseInt(n, 10) || 1));
  return { no: p, items: items.slice((p - 1) * PAGE_SIZE, p * PAGE_SIZE) };
}

function top(links) {
  return '<div class="top">' + links.map(function (l) { return '<a href="' + l[0] + '">' + esc(l[1]) + '</a>'; }).join('') + '</div>';
}

function videoRow(it) {
  const sub = [it.collection];
  if (it.duration) sub.push(clock(it.duration));
  if (it.playable === 'no') sub.push('May not play on this TV');
  return '<a class="it" href="' + BASE + '/video/' + it.id + '"><img src="' + esc(it.thumb) + '" alt="" width="192" height="108">' +
    '<b>' + esc(it.title) + '</b><span>' + esc(sub.join(', ')) + '</span></a>';
}

function home(lib) {
  let body = '<h1>' + esc(lib.name) + '</h1>';
  if (!lib.videos.length && !lib.photos.length) {
    return page(lib.name, body + '<p>Nothing to watch yet. On your computer, open HomeFlix and add videos or photos, then open this page again.</p>' +
      '<a class="big" href="' + BASE + '">Check again</a>');
  }
  body += '<p>Simple view for older TVs.</p>' + top([[BASE + '/videos', 'All videos (' + lib.videos.length + ')'], [BASE + '/photos', 'All photos (' + lib.photos.length + ')']].concat(lib.simpleOnly ? [] : [['/', 'Full version']]));
  if (lib.continueWatching.length) body += '<h2>Continue watching</h2>' + lib.continueWatching.slice(0, 6).map(videoRow).join('');
  if (lib.videos.length) {
    body += '<h2>Newest videos</h2>' + lib.videos.slice(0, 12).map(videoRow).join('');
    if (lib.videos.length > 12) body += '<a class="big" href="' + BASE + '/videos">See all ' + lib.videos.length + ' videos</a>';
  }
  if (lib.photos.length) {
    body += '<h2>Newest photos</h2>' + lib.photos.slice(0, 8).map(photoTile).join('');
    if (lib.photos.length > 8) body += '<p><a class="big" href="' + BASE + '/photos">See all ' + lib.photos.length + ' photos</a></p>';
  }
  return page(lib.name, body);
}

function photoTile(it) {
  return '<a class="ph" href="' + BASE + '/photo/' + it.id + '"><img src="' + esc(it.thumb) + '" alt="' + esc(it.title) + '" width="288" height="216"></a>';
}

function videos(lib, n) {
  const p = pageOf(lib.videos, n);
  return page('Videos', top([[BASE, 'Back']]) + '<h1>Videos</h1>' +
    (p.items.length ? p.items.map(videoRow).join('') : '<p>No videos yet.</p>') + pager(BASE + '/videos?page=', p.no, lib.videos.length));
}

function photos(lib, n) {
  const p = pageOf(lib.photos, n);
  return page('Photos', top([[BASE, 'Back']]) + '<h1>Photos</h1>' +
    (p.items.length ? p.items.map(photoTile).join('') : '<p>No photos yet.</p>') + pager(BASE + '/photos?page=', p.no, lib.photos.length));
}

function video(lib, it) {
  let body = top([[BASE, 'Back']]) + '<h1>' + esc(it.title) + '</h1>';
  if (it.playable !== 'yes' && it.note) body += '<p>' + esc(it.note) + '</p>';
  body += '<video src="' + esc(it.src) + '" poster="' + esc(it.thumb) + '&amp;w=1280" controls autoplay>' +
    'This TV browser cannot play videos in a web page.</video>' +
    '<p>If the video does not start, move to it and press OK.</p>';
  return page(it.title, body);
}

function photo(lib, it) {
  const i = lib.photos.findIndex(function (p) { return p.id === it.id; });
  const prev = lib.photos[i - 1], next = lib.photos[i + 1];
  const links = [];
  if (next) links.push([BASE + '/photo/' + next.id, 'Next']);
  if (prev) links.push([BASE + '/photo/' + prev.id, 'Previous']);
  links.push([BASE + '/photos?page=' + (Math.floor(i / PAGE_SIZE) + 1), 'All photos']);
  return page(it.title, top(links) + '<img class="full" src="' + esc(it.full || '/photo/' + it.id + '?w=1280') + '" alt="' + esc(it.title) + '">' +
    '<p>' + esc(it.title) + ', ' + (i + 1) + ' of ' + lib.photos.length + '</p>');
}

// HTML for a /basic path, or null when there is no such page. `segments` excludes "basic".
// `base` is where these pages live ("/basic" on the Mac; the relay passes its own).
function render(lib, segments, query, base) {
  BASE = base || '/basic';
  const find = function (list, id) { return list.find(function (x) { return x.id === id; }) || null; };
  if (!segments.length) return home(lib);
  if (segments.length === 1 && segments[0] === 'videos') return videos(lib, query.get('page'));
  if (segments.length === 1 && segments[0] === 'photos') return photos(lib, query.get('page'));
  if (segments.length === 2 && segments[0] === 'video') { const v = find(lib.videos, segments[1]); return v ? video(lib, v) : null; }
  if (segments.length === 2 && segments[0] === 'photo') { const p = find(lib.photos, segments[1]); return p ? photo(lib, p) : null; }
  return null;
}

module.exports = { render, esc };
