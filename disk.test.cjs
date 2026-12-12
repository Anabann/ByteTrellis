'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { allowsTrash, relativeParts, scanDisk, validateIdentity, listVolumes } = require('./disk.cjs');

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'bytetrellis-'));
  t.after(() => fs.rm(directory, { force: true, recursive: true }));
  return { id: directory, scanRoot: directory, mount: directory };
}

test('names from a neighboring path or drive are outside the volume', () => {
  assert.deepEqual(relativeParts('D:\\', 'd:\\Music\\Album', 'win32'), ['music', 'album']);
  assert.equal(relativeParts('D:\\', 'C:\\Windows', 'win32'), null);
  assert.equal(relativeParts('/Volumes/Desk', '/Volumes/Desktop', 'darwin'), null);
  assert.deepEqual(relativeParts('/Volumes/Desk', '/Volumes/Desk', 'darwin'), []);
});

test('removal permissions distinguish user data, system folders and installed apps', () => {
  const windows = { scanRoot: 'C:\\', mount: 'C:\\' };
  const winOptions = { platform: 'win32', home: 'C:\\Users\\Ada' };
  const install = new Map([['c:\\tools\\paint', new Set(['Paint'])]]);
  const winTrash = filePath => allowsTrash(windows, { path: filePath, kind: 'folder' }, install, winOptions);
  assert.equal(winTrash('C:\\Users\\Ada\\Downloads\\Old'), true);
  assert.equal(winTrash('C:\\Users\\Ada\\AppData\\Local'), false);
  assert.equal(winTrash('C:\\Users\\Other\\Downloads'), false);
  assert.equal(winTrash('C:\\Windows\\Temp'), false);
  assert.equal(winTrash('C:\\tools'), false);
  assert.equal(winTrash('C:\\tools\\paint\\data'), false);
  assert.equal(winTrash('C:\\tools\\pictures'), true);
  assert.equal(allowsTrash({ ...windows, removable: true }, { path: 'C:\\pictures', kind: 'folder' }, install, winOptions), false);
  const mac = { scanRoot: '/System/Volumes/Data', mount: '/' };
  const macOptions = { platform: 'darwin', home: '/Users/ada' };
  const macTrash = (relative, kind = 'folder') => allowsTrash(mac, { path: mac.scanRoot + relative, kind }, new Map(), macOptions);
  assert.equal(macTrash('/Applications/Local.app', 'app'), true);
  assert.equal(macTrash('/Applications/Local'), false);
  assert.equal(macTrash('/System/Applications/Finder.app', 'app'), false);
  assert.equal(macTrash('/Users/ada/Downloads/Old'), true);
  assert.equal(macTrash('/Users/ada/Library/Caches'), false);
  assert.equal(macTrash('/Users/ada/.config/old'), false);
  assert.equal(macTrash('/Users/ada'), false);
});

test('a scan counts file bytes once and skips links and trash', async t => {
  const volume = await fixture(t);
  const base = volume.scanRoot;
  await fs.mkdir(path.join(base, 'Docs'));
  await fs.mkdir(path.join(base, 'Docs', 'Nested'));
  await fs.mkdir(path.join(base, '.Trashes'));
  await fs.writeFile(path.join(base, 'Docs', 'Nested', 'file'), Buffer.alloc(24));
  await fs.link(path.join(base, 'Docs', 'Nested', 'file'), path.join(base, 'Docs', 'hardlink'));
  await fs.symlink(base, path.join(base, 'Docs', 'loop'), 'junction');
  await fs.writeFile(path.join(base, '.Trashes', 'ignored'), Buffer.alloc(50));
  await fs.writeFile(path.join(base, 'root.txt'), Buffer.alloc(64));
  let last;
  const result = await scanDisk({ volume, system: 'linux', progress: payload => { last = payload; } });
  const sizeOnDisk = stat => process.platform === 'darwin' ? stat.blocks * 512 : stat.size;
  const nestedBytes = sizeOnDisk(await fs.stat(path.join(base, 'Docs', 'Nested', 'file')));
  const rootBytes = sizeOnDisk(await fs.stat(path.join(base, 'root.txt')));
  assert.equal(result.measured, nestedBytes + rootBytes);
  assert.deepEqual(Object.fromEntries(result.entries.map(entry => [entry.name, entry.bytes])), { Docs: nestedBytes, 'root.txt': rootBytes });
  assert.equal(result.skipped, 2);
  assert.equal(result.visited, last.visited);
  assert.ok(result.usage.total > 0);
  const docs = result.entries.find(entry => entry.name === 'Docs');
  assert.equal(await validateIdentity(docs, volume), path.join(base, 'Docs'));
  await fs.rename(path.join(base, 'Docs'), path.join(base, 'Old-Docs'));
  await fs.mkdir(path.join(base, 'Docs'));
  await assert.rejects(validateIdentity(docs, volume), /ITEM_CHANGED/);
});

test('app bundles get their own category with no double counting', async t => {
  const volume = await fixture(t);
  const directory = path.join(volume.scanRoot, 'Applications');
  const bundle = path.join(directory, 'Art.app');
  await fs.mkdir(path.join(bundle, 'Contents'), { recursive: true });
  await fs.writeFile(path.join(bundle, 'Contents', 'Info.plist'), 'example');
  await fs.writeFile(path.join(directory, 'Notes.txt'), 'example');
  const result = await scanDisk({ volume, system: 'darwin' });
  assert.equal(result.entries.length, 2);
  assert.equal(result.entries.find(entry => entry.kind === 'app').name, 'Art');
  assert.equal(result.entries.find(entry => entry.kind === 'folder').name, 'Applications');
  assert.equal(result.entries.reduce((sum, entry) => sum + entry.bytes, 0), result.measured);
  assert.ok(result.measured > 0);
  const child = await scanDisk({ volume, startPath: directory, system: 'darwin' });
  assert.equal(child.fullVolume, false);
  assert.equal(child.measured, result.measured);
});

test('a user can cancel a scan', async t => {
  const volume = await fixture(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(scanDisk({ volume, signal: controller.signal }), { name: 'AbortError' });
});

test('the operating system exposes a readable system volume', async () => {
  const volumes = await listVolumes();
  assert.ok(volumes.length > 0);
  assert.ok(volumes[0].total >= volumes[0].free);
});
