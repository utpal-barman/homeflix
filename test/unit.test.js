'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { isPrivateAddress, listAddresses, tvCode } = require('../server/netinfo');
const { srtToVtt } = require('../server/subs');
const { parseRange, sanitiseName, uniquePath } = require('../server/util');
const { evaluateProgress } = require('../server/progress');
const { validatePatch } = require('../server/config');
const { qrMatrix, qrSvg } = require('../server/qr');
const { playability, kindOf } = require('../server/formats');
const { parseUrl, tvHostAllowed } = require('../server/app');
const { thumbSize, photoWidth } = require('../server/media');
const { titleFor, idFor } = require('../server/library');
const { findOrientation } = require('../server/exif');
const { tempDir } = require('./support/helpers');

test('private-address guard allows only loopback, private, link-local and ULA', () => {
  const yes = ['127.0.0.1', '127.8.9.10', '10.0.0.5', '10.255.255.255', '172.16.0.1', '172.31.255.254', '192.168.0.106', '169.254.10.20',
    '::1', '::ffff:192.168.1.20', '::ffff:127.0.0.1', 'fe80::1c2a:3bff:fe4d:5e6f', 'fe80::1%en0', 'febf::1', 'fc00::1', 'fd12:3456:789a::1', 'FD00::ABCD'];
  const no = ['8.8.8.8', '172.15.255.255', '172.32.0.1', '192.169.0.1', '192.167.1.1', '11.0.0.1', '100.64.0.1', '169.253.1.1', '1.2.3', '256.1.1.1',
    '::ffff:8.8.8.8', '2001:4860:4860::8888', 'fec0::1', 'fe00::1', '::', '::2', '', 'localhost', 'not an address', '192.168.0.1.evil.com'];
  for (const a of yes) assert.equal(isPrivateAddress(a), true, a + ' should be allowed');
  for (const a of no) assert.equal(isPrivateAddress(a), false, a + ' should be refused');
  assert.equal(isPrivateAddress(undefined), false);
  assert.equal(isPrivateAddress(null), false);
});

test('LAN address selection prefers en0, then en1, then other private addresses', () => {
  const list = listAddresses({
    lo0: [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
    utun3: [{ family: 'IPv4', address: '10.8.0.2', internal: false }],
    en1: [{ family: 'IPv4', address: '192.168.1.9', internal: false }],
    en0: [{ family: 'IPv6', address: 'fe80::1', internal: false }, { family: 'IPv4', address: '192.168.0.106', internal: false }],
    en5: [{ family: 4, address: '169.254.3.4', internal: false }]
  }).map((a) => a.address);
  assert.deepEqual(list, ['192.168.0.106', '192.168.1.9', '10.8.0.2', '169.254.3.4']);
  assert.deepEqual(listAddresses({ lo0: [{ family: 'IPv4', address: '127.0.0.1', internal: true }] }), []);
});

test('srt is converted to WebVTT', () => {
  const srt = '﻿1\r\n00:00:01,000 --> 00:00:03,500\r\nHello <i>there</i>\r\nsecond line\r\n\r\n2\r\n0:01:04,5 --> 0:01:06,25 X1:10 Y1:20\r\n{\\an8}<font color="#fff">Bye</font>\r\n\r\n3\r\n00:02:00,000 --> 00:02:01,000\r\n\r\n';
  const vtt = srtToVtt(srt);
  assert.equal(vtt, 'WEBVTT\n\n00:00:01.000 --> 00:00:03.500\nHello <i>there</i>\nsecond line\n\n00:01:04.500 --> 00:01:06.250\nBye\n');
  assert.equal(srtToVtt(''), 'WEBVTT\n');
  // Latin-1 bytes that are not valid UTF-8 still decode
  const latin = Buffer.concat([Buffer.from('1\n00:00:01,000 --> 00:00:02,000\ncaf'), Buffer.from([0xe9]), Buffer.from('\n')]);
  assert.match(srtToVtt(latin), /café/);
});

test('range header parsing', () => {
  assert.equal(parseRange(undefined, 1000), null);
  assert.deepEqual(parseRange('bytes=0-99', 1000), { start: 0, end: 99 });
  assert.deepEqual(parseRange('bytes=500-', 1000), { start: 500, end: 999 });
  assert.deepEqual(parseRange('bytes=-100', 1000), { start: 900, end: 999 });
  assert.deepEqual(parseRange('bytes=-5000', 1000), { start: 0, end: 999 });
  assert.deepEqual(parseRange('bytes=990-5000', 1000), { start: 990, end: 999 });
  assert.equal(parseRange('bytes=1000-', 1000), 'invalid');
  assert.equal(parseRange('bytes=5-2', 1000), null); // nonsense range: ignored, whole file is sent
  assert.equal(parseRange('bytes=2000-5', 1000), 'invalid');
  assert.equal(parseRange('bytes=-0', 1000), 'invalid');
  assert.equal(parseRange('bytes=-', 1000), 'invalid');
  assert.equal(parseRange('bytes=0-1,5-6', 1000), null);
  assert.equal(parseRange('items=0-1', 1000), null);
});

test('upload names are reduced to one safe file name', () => {
  assert.equal(sanitiseName('Holiday 2024.mp4'), 'Holiday 2024.mp4');
  assert.equal(sanitiseName('../../etc/passwd.mp4'), 'passwd.mp4');
  assert.equal(sanitiseName('..\\..\\evil.mp4'), 'evil.mp4');
  assert.equal(sanitiseName('/abs/path/x.jpg'), 'x.jpg');
  assert.equal(sanitiseName('.hidden.mp4'), 'hidden.mp4');
  assert.equal(sanitiseName('a\u0000b\nc.mp4'), 'abc.mp4');
  assert.equal(sanitiseName('12:30 show.mp4'), '12-30 show.mp4');
  for (const bad of ['', '   ', '.', '..', '../', 'a/..', '...', null, undefined, 42]) assert.equal(sanitiseName(bad), null, JSON.stringify(bad));
  const long = sanitiseName('x'.repeat(500) + '.mp4');
  assert.ok(Buffer.byteLength(long) <= 200 && long.endsWith('.mp4'));
});

test('name collisions get a numbered suffix', () => {
  const dir = tempDir();
  try {
    assert.equal(uniquePath(dir, 'a.mp4'), path.join(dir, 'a.mp4'));
    fs.writeFileSync(path.join(dir, 'a.mp4'), 'x');
    assert.equal(uniquePath(dir, 'a.mp4'), path.join(dir, 'a (2).mp4'));
    fs.writeFileSync(path.join(dir, 'a (2).mp4'), 'x');
    assert.equal(uniquePath(dir, 'a.mp4'), path.join(dir, 'a (3).mp4'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('progress rules: under 30s and the last 5% clear the entry', () => {
  assert.equal(evaluateProgress(0, 100), null);
  assert.equal(evaluateProgress(29.9, 1000), null);
  assert.deepEqual(evaluateProgress(30, 1000), { position: 30, duration: 1000 });
  assert.deepEqual(evaluateProgress(949, 1000), { position: 949, duration: 1000 });
  assert.equal(evaluateProgress(950, 1000), null);
  assert.equal(evaluateProgress(1000, 1000), null);
  assert.deepEqual(evaluateProgress(45, 0), { position: 45, duration: 0 });
  assert.equal(evaluateProgress(NaN, 100), null);
});

test('config validation', () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, 'file.txt');
    fs.writeFileSync(file, 'x');
    assert.deepEqual(validatePatch({}).value, {});
    assert.deepEqual(validatePatch({ name: '  Den  ', port: 9000, autoStart: true }).value, { name: 'Den', port: 9000, autoStart: true });
    assert.deepEqual(validatePatch({ libraryFolder: dir + '/', extraFolders: [dir, dir] }).value, { libraryFolder: dir, extraFolders: [dir] });
    assert.deepEqual(validatePatch({ unknown: 1 }).value, {});
    assert.equal(validatePatch({ name: '' }).code, 'bad_name');
    assert.equal(validatePatch({ name: 'x'.repeat(61) }).code, 'bad_name');
    assert.equal(validatePatch({ name: 5 }).code, 'bad_name');
    for (const port of [80, 0, 65536, 8080.5, '8080', null]) assert.equal(validatePatch({ port: port }).code, 'bad_port', String(port));
    assert.equal(validatePatch({ port: 7788 }, { controlPort: 7788 }).code, 'bad_port');
    assert.equal(validatePatch({ autoStart: 'yes' }).code, 'bad_request');
    assert.equal(validatePatch({ libraryFolder: path.join(dir, 'missing') }).code, 'folder_not_found');
    assert.equal(validatePatch({ libraryFolder: file }).code, 'folder_not_found');
    assert.equal(validatePatch({ libraryFolder: 'relative/path' }).code, 'bad_folder');
    assert.equal(validatePatch({ extraFolders: [path.join(dir, 'missing')] }).code, 'folder_not_found');
    assert.equal(validatePatch({ extraFolders: 'nope' }).code, 'bad_request');
    assert.equal(validatePatch([]).code, 'bad_request');
    assert.equal(typeof validatePatch({ port: 1 }).error, 'string');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('QR code has the right structure', () => {
  const m = qrMatrix('http://192.168.0.106:8080');
  assert.equal(m.length, 25); // version 2 at level M
  assert.ok(m.every((row) => row.length === 25));
  // finder patterns: 7x7 dark ring, light ring, 3x3 dark core in three corners
  const finder = ['1111111', '1000001', '1011101', '1011101', '1011101', '1000001', '1111111'];
  for (const [r0, c0] of [[0, 0], [0, 18], [18, 0]]) {
    for (let r = 0; r < 7; r++) {
      assert.equal(m[r0 + r].slice(c0, c0 + 7).map((d) => (d ? '1' : '0')).join(''), finder[r]);
    }
  }
  // timing pattern alternates
  for (let i = 8; i < 17; i++) assert.equal(m[6][i], i % 2 === 0);
  const svg = qrSvg('http://192.168.0.106:8080');
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 33 33"/);
  assert.ok(!/<script/i.test(svg));
  assert.ok(qrMatrix('http://some-very-long-host-name-for-a-mac.local:65535/with/a/path').length > 25);
});

test('formats and playability', () => {
  assert.equal(kindOf('mp4'), 'video');
  assert.equal(kindOf('heic'), 'photo');
  assert.equal(kindOf('txt'), null);
  assert.equal(kindOf('constructor'), null);
  assert.deepEqual(playability('mp4', null), { playable: 'yes', note: null });
  assert.deepEqual(playability('mp4', { vcodec: 'h264', acodec: 'aac' }), { playable: 'yes', note: null });
  assert.equal(playability('mp4', { vcodec: 'hevc', acodec: 'aac' }).playable, 'maybe');
  assert.match(playability('mp4', { vcodec: 'hevc' }).note, /HEVC/);
  assert.equal(playability('m4v', { vcodec: 'h264', acodec: 'ac3' }).playable, 'maybe');
  assert.equal(playability('webm', null).playable, 'maybe');
  assert.equal(playability('mov', { vcodec: 'h264' }).playable, 'maybe');
  for (const ext of ['mkv', 'avi', 'wmv', 'flv', 'mpg', 'mpeg', 'ts', '3gp']) {
    const p = playability(ext, null);
    assert.equal(p.playable, 'no');
    assert.equal(typeof p.note, 'string');
  }
});

test('request paths with traversal tricks are rejected', () => {
  for (const bad of ['/../x', '/a/../../b', '/%2e%2e/x', '/a/%2E%2E/b', '/a/..%2fb', '/a%5c..%5cb', '/a\\b', '/%00', '/a/./b', '/%252e%252e/x', '/a/%', 'relative', 'http://x/y', '']) {
    assert.equal(parseUrl(bad), null, bad);
  }
  assert.deepEqual(parseUrl('/media/abc?x=1').segments, ['media', 'abc']);
  assert.equal(parseUrl('/photo/abc?w=800').query.get('w'), '800');
  assert.deepEqual(parseUrl('/').segments, []);
  assert.deepEqual(parseUrl('/my%20file.js').segments, ['my file.js']);
});

test('titles and ids', () => {
  assert.equal(titleFor('Big_Buck.Bunny_2008.mp4'), 'Big Buck Bunny 2008');
  assert.equal(titleFor('photo.jpg'), 'photo');
  assert.match(idFor('/a/b.mp4'), /^[0-9a-f]{12}$/);
  assert.notEqual(idFor('/a/b.mp4'), idFor('/a/c.mp4'));
});

test('EXIF orientation is found in a JPEG header', () => {
  const tiff = Buffer.alloc(26);
  tiff.write('II', 0); tiff.writeUInt16LE(42, 2); tiff.writeUInt32LE(8, 4); tiff.writeUInt16LE(1, 8);
  tiff.writeUInt16LE(0x112, 10); tiff.writeUInt16LE(3, 12); tiff.writeUInt32LE(1, 14); tiff.writeUInt16LE(6, 18);
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const head = Buffer.alloc(4); head.writeUInt16BE(0xffe1, 0); head.writeUInt16BE(body.length + 2, 2);
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), head, body, Buffer.from([0xff, 0xda, 0, 2])]);
  assert.equal(findOrientation(jpeg).orientation, 6);
  assert.equal(findOrientation(Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 2])), null);
  assert.equal(findOrientation(Buffer.from('not a jpeg')), null);
});

test('thumbnail and photo sizes snap to the allowed steps', () => {
  for (const [input, want] of [[undefined, 480], [null, 480], ['', 480], ['abc', 480], ['0', 480], ['-5', 480], ['1', 480], ['480', 480],
    ['481', 960], ['960', 960], ['1000', 1280], ['1280', 1280], ['99999', 1280]]) {
    assert.equal(thumbSize(input), want, String(input));
  }
  for (const [input, want] of [[undefined, 1920], [null, 1920], ['x', 1920], ['1', 640], ['320', 640], ['640', 640], ['641', 1280], ['1366', 1920],
    ['1920', 1920], ['1921', 2560], ['3000', 3840], ['3840', 3840], ['999999', 3840]]) {
    assert.equal(photoWidth(input), want, String(input));
  }
});

test('TV server Host check: IP literals, localhost and .local names only', () => {
  for (const ok of ['192.168.0.106:8080', '192.168.0.106', '127.0.0.1:8080', 'localhost:8080', 'LOCALHOST', 'my-mac.local:8080', 'Utpal-Barman--BS23.local:8080',
    'Macbook.Local', '[::1]:8080', '[fe80::1]', '[fd00::5]:8080', '8.8.8.8:8080']) {
    assert.equal(tvHostAllowed(ok), true, ok);
  }
  for (const bad of [undefined, '', 'evil.example.com', 'evil.example.com:8080', '192.168.0.106.evil.com', 'localhost.evil.com', 'local', '.local',
    'evil.local.com', 'a.b.local', '[not-an-ip]', '[::1', '1.2.3', '192.168.0.106:8080@evil.com', 'my mac.local']) {
    assert.equal(tvHostAllowed(bad), false, String(bad));
  }
});

test('orphaned converter from a force-quit HomeFlix is stopped and its file removed', async () => {
  const { spawn, spawnSync } = require('child_process');
  const { Jobs } = require('../server/jobs');
  const dir = tempDir();
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return false; } };
  const fake = (name) => spawn(process.execPath, ['-e', 'setTimeout(function () {}, 30000)', 'ffmpeg', path.join(dir, name)], { stdio: 'ignore' });
  const deadOwner = spawnSync(process.execPath, ['-e', '0']).pid;
  const jobs = new Jobs({ cacheDir: dir, tools: {}, library: {}, getConfig: () => ({}) });
  const children = [];
  try {
    // 1. owner gone: converter killed, temp file and note removed
    const tmp = path.join(dir, '.homeflix-convert-abc123.mp4');
    fs.writeFileSync(tmp, 'half');
    const orphan = fake('.homeflix-convert-abc123.mp4'); children.push(orphan);
    await new Promise((resolve) => setTimeout(resolve, 150));
    fs.writeFileSync(path.join(dir, 'converting.json'), JSON.stringify({ owner: deadOwner, pid: orphan.pid, tmp: tmp }));
    const exited = new Promise((resolve) => orphan.once('exit', resolve));
    jobs.cleanupOrphans();
    await exited;
    assert.equal(alive(orphan.pid), false);
    assert.equal(fs.existsSync(tmp), false);
    assert.equal(fs.existsSync(path.join(dir, 'converting.json')), false);

    // 2. owner still alive (another HomeFlix): nothing is touched
    const tmp2 = path.join(dir, '.homeflix-convert-def456.mp4');
    fs.writeFileSync(tmp2, 'half');
    const busy = fake('.homeflix-convert-def456.mp4'); children.push(busy);
    const owner = spawn(process.execPath, ['-e', 'setTimeout(function () {}, 30000)'], { stdio: 'ignore' }); children.push(owner);
    await new Promise((resolve) => setTimeout(resolve, 150));
    fs.writeFileSync(path.join(dir, 'converting.json'), JSON.stringify({ owner: owner.pid, pid: busy.pid, tmp: tmp2 }));
    jobs.cleanupOrphans();
    assert.equal(alive(busy.pid), true);
    assert.equal(fs.existsSync(tmp2), true);

    // 3. the remembered process number now belongs to something else: it is left alone, and so is a file that is not ours
    const other = spawn(process.execPath, ['-e', 'setTimeout(function () {}, 30000)'], { stdio: 'ignore' }); children.push(other);
    const precious = path.join(dir, 'holiday.mp4');
    fs.writeFileSync(precious, 'keep');
    await new Promise((resolve) => setTimeout(resolve, 150));
    fs.writeFileSync(path.join(dir, 'converting.json'), JSON.stringify({ owner: deadOwner, pid: other.pid, tmp: precious }));
    jobs.cleanupOrphans();
    assert.equal(alive(other.pid), true);
    assert.equal(fs.existsSync(precious), true);
    assert.equal(fs.existsSync(path.join(dir, 'converting.json')), false);

    fs.writeFileSync(path.join(dir, 'converting.json'), 'garbage');
    jobs.cleanupOrphans();
  } finally {
    children.forEach((c) => { try { c.kill('SIGKILL'); } catch (e) { /* gone */ } });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tvCode: short number for a home address, read back by the front-door page', () => {
  assert.equal(tvCode('192.168.1.20', 8080), '100276');
  assert.equal(tvCode('192.168.0.1', 8080), '100001');
  assert.equal(tvCode('192.168.1.20', 8081), '10027608081');
  assert.equal(tvCode('172.16.0.5', 8080), '20000005');
  assert.equal(tvCode('10.0.0.7', 8080), '300000007');
  assert.equal(tvCode('169.254.3.4', 8080), null);
  assert.equal(tvCode('8.8.8.8', 8080), null);
  assert.equal(tvCode('192.168.1.20', 0), null);

  // The page on surge decodes with its own ES5 copy of the rule: run that exact script.
  const fs = require('fs'), path = require('path'), vm = require('vm');
  const html = fs.readFileSync(path.join(__dirname, '..', 'web', 'site', 'index.html'), 'utf8');
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)[1];
  assert.doesNotMatch(script, /=>|\blet\b|\bconst\b|`/, 'the site script must stay ES5');
  const el = function () { return { style: {}, appendChild() {}, focus() {} }; };
  const win = { location: { search: '' }, localStorage: { getItem() { return null; }, setItem() {} } };
  vm.runInNewContext(script, { window: win, document: { getElementById: el, createTextNode: el } });
  const decode = win.homeflixDecode;
  for (const [ip, port] of [['192.168.1.20', 8080], ['192.168.255.255', 8080], ['192.168.0.9', 9000], ['172.31.255.254', 8080], ['172.16.4.1', 1024], ['10.255.0.3', 8080], ['10.1.2.3', 65535]]) {
    assert.deepEqual({ ...decode(tvCode(ip, port)) }, { host: ip, port: port });
  }
  assert.deepEqual({ ...decode('100 276') }, { host: '192.168.1.20', port: 8080 });
  assert.deepEqual({ ...decode('http://192.168.1.20:8081/') }, { host: '192.168.1.20', port: 8081 });
  for (const bad of ['', '12345', '1002760', '400276', '199999', 'abc', '8.8.8.8', '100276; x', '192.168.1.999', '912345', '91234567']) assert.equal(decode(bad), null, bad);
  // 9 + 6 digits is a computer sharing from its browser, not an address
  assert.deepEqual({ ...decode('9 123 456') }, { room: '9123456' });
});

test('browser sharing pages: TV side stays ES5, both sides only accept home-network links', () => {
  const fs = require('fs'), path = require('path'), vm = require('vm');
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'web', 'site', f), 'utf8');
  const inline = (html) => /<script>([\s\S]*?)<\/script>/.exec(html)[1];
  const watch = inline(read('watch.html')), share = inline(read('share.html'));
  assert.doesNotMatch(watch, /=>|\blet\b|\bconst\b|`|\basync\b|\bawait\b/, 'watch.html must stay ES5 syntax');
  for (const src of [watch, share, read('sw.js')]) new vm.Script(src);   // each parses

  const cut = (src) => /\/\*safe-sdp\*\/([\s\S]*?)\/\*end-safe-sdp\*\//.exec(src)[1];
  assert.equal(cut(watch), cut(share), 'the two copies of safeSdp must match');
  const safeSdp = vm.runInNewContext('(function () {' + cut(watch) + '; return safeSdp; }())');
  const cand = (addr) => 'a=candidate:1 1 udp 2113937151 ' + addr + ' 54321 typ host generation 0';
  const out = safeSdp(['v=0', 'a=ice-ufrag:abcd', cand('192.168.1.20'), cand('10.0.0.7'), cand('172.20.1.1'),
    cand('3f2a8c1e-0b7d-4c55-9d2a-1f0e6b7a8c9d.local'), cand('8.8.8.8'), cand('172.32.0.1'), cand('2a01:4f8::1'), cand('evil.example.com'), ''].join('\r\n'));
  assert.equal(out.split('\r\n').filter((l) => l.startsWith('a=candidate')).length, 4);
  assert.match(out, /a=ice-ufrag:abcd/);
  assert.doesNotMatch(out, /8\.8\.8\.8|172\.32|2a01|evil/);
});
