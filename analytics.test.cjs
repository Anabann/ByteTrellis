'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { scanDisk } = require('./disk.cjs');
const { categoryIndex, isProfileCache, largestLimit } = require('./analytics.cjs');
const { addInterval, aggregate, daysEnding, recommendationData } = require('./usage.cjs');

test('category totals count every file while retaining only the largest entries', () => {
  const index = categoryIndex();
  for (let size = 1; size <= 30; size++) index.file(size + '.MP4', size + '.MP4', size, {});
  const [video] = index.list();
  assert.equal(video.key, 'video');
  assert.equal(video.count, 30);
  assert.equal(video.bytes, 465);
  assert.equal(video.files.length, largestLimit);
  assert.deepEqual(video.files.map(file => file.bytes), Array.from({ length: largestLimit }, (_, i) => 30 - i));
});

test('scan categories preserve hidden-file filtering and application allocation', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bytetrellis-analytics-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  await fs.mkdir(path.join(root, 'Example.app'));
  await fs.mkdir(path.join(root, '.hidden'));
  await fs.writeFile(path.join(root, 'Example.app', 'pack.mp4'), Buffer.alloc(8000));
  await fs.writeFile(path.join(root, 'clip.mp4'), Buffer.alloc(3000));
  await fs.writeFile(path.join(root, '.hidden', 'secret.mp4'), Buffer.alloc(5000));
  const result = await scanDisk({ volume: { id: root, mount: root, scanRoot: root }, system: 'darwin' });
  const [allVideo, visibleVideo] = [result.categories.all, result.categories.visible]
    .map(groups => groups.find(group => group.key === 'video'));
  assert.equal(allVideo.count, 2);
  assert.equal(allVideo.files[0].name, 'secret.mp4');
  assert.equal(visibleVideo.count, 1);
  assert.equal(visibleVideo.files[0].name, 'clip.mp4');
  assert.equal(result.categories.all.find(group => group.key === 'appCategory').files[0].name, 'Example');
  assert.equal(result.categories.all.reduce((sum, group) => sum + group.bytes, 0), result.measured);
});

test('cache detection matches named profile folders and excludes browser data', () => {
  assert.equal(isProfileCache('chrome', ['Profile 2', 'Code Cache']), true);
  assert.equal(isProfileCache('chrome', ['Default', 'Cookies']), false);
  assert.equal(isProfileCache('edge', ['Default', 'Service Worker', 'CacheStorage']), false);
  assert.equal(isProfileCache('firefox', ['example.default-release', 'cache2']), true);
  assert.equal(isProfileCache('firefox', ['example.default-release', 'storage']), false);
});

test('usage splits samples at local midnight and aggregates active days', () => {
  const days = {};
  const midnight = new Date(2026, 11, 12).getTime();
  addInterval(days, { id: 'editor', name: 'Editor' }, midnight - 2000, midnight + 3000);
  const dates = daysEnding(midnight, 2);
  const report = aggregate(days, dates);
  assert.deepEqual(dates, ['2026-12-11', '2026-12-12']);
  assert.deepEqual(report.timeline.map(day => day.ms), [2000, 3000]);
  assert.equal(report.ms, 5000);
  assert.equal(report.activeDays, 2);
  assert.equal(report.apps[0].days, 2);
  assert.equal(report.apps[0].last, midnight + 2999);
});

test('cleanup prefers less-used browser caches and requires observed use for an uninstall', () => {
  const chrome = { path: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', ms: 300000 };
  const edge = { path: 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe', ms: 600000 };
  const editor = { path: 'C:\\Apps\\Editor\\editor.exe', ms: 60000 };
  const unrelated = { path: 'C:\\Apps\\Unused-copy\\editor.exe', ms: 15000 };
  const caches = [{ browser: 'edge', bytes: 200 }, { browser: 'chrome', bytes: 300 }, { browser: 'brave', bytes: 600 }];
  const bytes = 100 * 1024 ** 2;
  const installs = [{ path: 'C:\\Apps\\Editor', bytes }, { path: 'C:\\Apps\\Unused', bytes }];
  const history = { activeDays: 7, ms: 5 * 3600000, apps: [chrome, edge, editor, unrelated] };
  const result = recommendationData(history, caches, installs, 'win32');
  assert.deepEqual(result.caches.map(cache => [cache.browser, cache.ms]), [
    ['chrome', chrome.ms], ['edge', edge.ms], ['brave', null]
  ]);
  assert.deepEqual(result.installs, [{ ...installs[0], ms: editor.ms }]);
  assert.deepEqual(recommendationData({ ...history, activeDays: 6 }, caches, installs, 'win32').installs, []);
});
