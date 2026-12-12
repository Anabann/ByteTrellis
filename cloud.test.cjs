'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { cloudAccounts, endpoint, parseListing, scanCloud } = require('./cloud.cjs');

const xml = rows => '<d:multistatus xmlns:d="DAV:">' + rows.join('') + '</d:multistatus>';
const row = (href, properties) => '<d:response><d:href>' + href + '</d:href><d:propstat><d:prop>'
  + properties + '</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>';
const directory = '<d:resourcetype><d:collection/></d:resourcetype>';
const file = size => '<d:resourcetype/><d:getcontentlength>' + size + '</d:getcontentlength>';

test('WebDAV listings respect namespaces, successful props and XML restrictions', () => {
  const [parsed] = parseListing(xml([row('/files/', directory)
    .replace('</d:response>', '<d:propstat><d:prop><d:quota-used-bytes>900</d:quota-used-bytes></d:prop>'
      + '<d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response>')]));
  assert.equal(parsed.props.directory, true);
  assert.equal(parsed.props['quota-used-bytes'], undefined);
  assert.throws(() => parseListing('<!DOCTYPE root SYSTEM "https://example.test/x">' + xml([])), /INVALID_DAV/);
  assert.throws(() => endpoint('http://example.test/files/'), /INVALID_DAV/);
  assert.throws(() => endpoint('https://user:pass@example.test/files/'), /INVALID_DAV/);
});

test('remote scans use metadata, summarize nested files and skip out-of-scope paths', async () => {
  const listings = new Map([
    ['https://example.test/files/', xml([
      row('/files/', directory + '<d:quota-used-bytes>1000</d:quota-used-bytes><d:quota-available-bytes>2000</d:quota-available-bytes>'),
      row('/files/videos/', directory), row('/files/report.pdf', file(50)),
      row('https://outside.test/files/ignore.txt', file(999)), row('/files/%2Foutside', file(999)),
      row('/files/videos/nonchild.txt', file(999))
    ])],
    ['https://example.test/files/videos/', xml([row('/files/videos/', directory), row('/files/videos/caf%C3%A9.mp4', file(400))])]
  ]);
  const called = [];
  const result = await scanCloud({
    account: { scanRoot: 'https://example.test/files/', username: 'test', password: 'pass' },
    signal: new AbortController().signal,
    request: async (url, options) => {
      called.push(url);
      assert.equal(options.method, 'PROPFIND');
      assert.equal(options.headers.Depth, '1');
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.Authorization, 'Basic dGVzdDpwYXNz');
      return new Response(listings.get(url), { status: 207 });
    }
  });
  assert.deepEqual(called, [...listings.keys()]);
  assert.deepEqual(result.usage, { used: 1000, free: 2000, total: 3000 });
  assert.equal(result.measured, 450);
  assert.deepEqual(result.entries.map(item => [item.name, item.bytes]), [['videos', 400], ['report.pdf', 50]]);
  assert.equal(result.categories.visible[0].files[0].name, 'café.mp4');
});

test('mounted connections persist by folder and can be disconnected without touching files', async t => {
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'bytetrellis-mount-'));
  t.after(() => fs.rm(fixture, { recursive: true, force: true }));
  const folder = path.join(fixture, 'drive');
  const profile = path.join(fixture, 'profile');
  await fs.mkdir(folder);
  await fs.writeFile(path.join(folder, 'data.txt'), 'cloud');
  const accounts = await cloudAccounts(profile, {});
  const added = await accounts.folder(folder);
  assert.equal((await accounts.folder(folder)).id, added.id);
  const restored = await cloudAccounts(profile, {});
  assert.deepEqual(restored.list(), [added]);
  await restored.disconnect(added.id);
  assert.deepEqual((await cloudAccounts(profile, {})).list(), []);
  assert.equal(await fs.readFile(path.join(folder, 'data.txt'), 'utf8'), 'cloud');
});
