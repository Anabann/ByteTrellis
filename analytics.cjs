'use strict';

const path = require('node:path');

const categories = {
  video: 'mp4 mkv mov avi webm m4v wmv mpeg mpg m2ts flv 3gp',
  audio: 'mp3 flac wav m4a aac ogg opus wma aiff',
  images: 'jpg jpeg png gif webp heic heif tiff tif bmp svg ico avif raw dng cr2 nef',
  documents: 'pdf doc docx odt xls xlsx ods ppt pptx odp txt rtf csv md epub',
  archives: 'zip rar 7z tar gz bz2 xz tgz zst',
  installers: 'exe msi msix appx dmg pkg iso',
  development: 'js mjs cjs jsx ts tsx css html json xml yaml yml py java cs c cpp h go rs swift sql ipynb map',
  diskImages: 'vhd vhdx vmdk vdi qcow2 img sparsebundle sparseimage',
};
const byExtension = new Map(Object.entries(categories).flatMap(([key, extensions]) =>
  extensions.split(' ').map(extension => ['.' + extension, key])));
const largestLimit = 25;

function categoryIndex() {
  const index = new Map();
  function add(key, bytes, record) {
    if (!bytes) return;
    const category = index.get(key) || { key, bytes: 0, count: 0, files: [] };
    index.set(key, category);
    category.bytes += bytes;
    category.count++;
    const files = category.files;
    if (files.length === largestLimit && bytes <= files.at(-1).bytes) return;
    const before = files.findIndex(file => file.bytes < bytes);
    files.splice(before === -1 ? files.length : before, 0, { ...record, bytes });
    if (files.length > largestLimit) files.pop();
  }
  return {
    file(filePath, name, bytes, stats) {
      const key = byExtension.get(path.extname(name).toLowerCase()) || 'miscFiles';
      add(key, bytes, { path: filePath, name, kind: 'file', device: stats.dev, inode: stats.ino, born: stats.birthtimeNs });
    },
    app: (entry, bytes) => add('appCategory', bytes, entry),
    list: () => [...index.values()].sort((a, b) => b.bytes - a.bytes)
  };
}

function browserCacheRoots(system, home, local = process.env.LOCALAPPDATA) {
  const p = system === 'win32' ? path.win32 : path.posix;
  const base = system === 'win32' ? local || p.join(home, 'AppData', 'Local') : p.join(home, 'Library', 'Caches');
  if (system === 'win32') {
    return [
      ['chrome', p.join(base, 'Google', 'Chrome', 'User Data')],
      ['edge', p.join(base, 'Microsoft', 'Edge', 'User Data')],
      ['brave', p.join(base, 'BraveSoftware', 'Brave-Browser', 'User Data')],
      ['firefox', p.join(base, 'Mozilla', 'Firefox', 'Profiles')]
    ];
  }
  return [
    ['chrome', p.join(base, 'Google', 'Chrome')],
    ['edge', p.join(base, 'Microsoft Edge')],
    ['brave', p.join(base, 'BraveSoftware', 'Brave-Browser')],
    ['firefox', p.join(base, 'Firefox', 'Profiles')]
  ];
}

function isProfileCache(browser, parts) {
  if (parts?.length !== 2) return false;
  if (browser === 'firefox') return parts[1] === 'cache2';
  return /^(default|profile \d+)$/i.test(parts[0]) && /^(cache|code cache|gpucache)$/i.test(parts[1]);
}

function browserFor(sample, system) {
  if (system === 'darwin') return new Map([
    ['com.google.Chrome', 'chrome'], ['com.microsoft.edgemac', 'edge'],
    ['com.brave.Browser', 'brave'], ['org.mozilla.firefox', 'firefox']
  ]).get(sample.bundleId);
  if (system !== 'win32') return undefined;
  const executable = sample.path.toLowerCase();
  if (/\\google\\chrome\\application\\chrome\.exe$/.test(executable)) return 'chrome';
  if (/\\microsoft\\edge\\application\\msedge\.exe$/.test(executable)) return 'edge';
  if (/\\bravesoftware\\brave-browser\\application\\brave\.exe$/.test(executable)) return 'brave';
  if (/\\mozilla firefox\\firefox\.exe$/.test(executable)) return 'firefox';
  return undefined;
}

module.exports = { browserCacheRoots, browserFor, categoryIndex, isProfileCache, largestLimit };
