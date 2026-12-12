'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { browserCacheRoots, categoryIndex, isProfileCache } = require('./analytics.cjs');

const run = promisify(execFile);
const platform = process.platform;
const appLocations = String.raw`
$keys = @(
  'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
  'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*',
  'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
  'HKCU:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
)
Get-ItemProperty -Path $keys -ErrorAction SilentlyContinue |
  Where-Object { $_.DisplayName -and $_.InstallLocation } |
  Select-Object DisplayName, InstallLocation |
  ConvertTo-Json -Compress
`;
const driveLocations = `Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=2 OR DriveType=3' |
  Select-Object DeviceID, VolumeName, DriveType | ConvertTo-Json -Compress`;
const winProtected = new Set([
  '$recycle.bin', '$windows.~bt', '$windows.~ws', 'boot', 'config.msi', 'documents and settings',
  'efi', 'perflogs', 'program files', 'program files (x86)', 'programdata', 'recovery', 'system volume information',
  'windows', 'windows.old', 'windowsapps', 'wpsystem'
]);
const macProtected = new Set(['.spotlight-v100', '.trashes', 'system', 'library', 'private', 'usr', 'bin', 'sbin', 'etc', 'var', 'opt', 'cores', 'dev', 'volumes']);

function pathKey(value, system = platform) {
  if (system === 'win32') return path.win32.normalize(value).toLowerCase();
  return path.posix.normalize(value);
}

function relativeParts(parent, child, system = platform) {
  const rules = system === 'win32' ? path.win32 : path.posix;
  const relative = rules.relative(pathKey(parent, system), pathKey(child, system));
  if (relative === '..' || relative.startsWith('..' + rules.sep) || rules.isAbsolute(relative)) return null;
  return relative ? relative.split(rules.sep) : [];
}

function physicalPath(volume, value) {
  if (volume.scanRoot === volume.mount) return value;
  const parts = relativeParts(volume.mount, value);
  return parts ? path.join(volume.scanRoot, ...parts) : value;
}

function displayPath(volume, value) {
  if (volume.scanRoot === volume.mount) return value;
  const parts = relativeParts(volume.scanRoot, value);
  return parts ? path.join(volume.mount, ...parts) : value;
}

async function powershell(command) {
  const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const utf8 = '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); ';
  const { stdout } = await run(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', utf8 + command], {
    windowsHide: true, timeout: 12000, maxBuffer: 8 * 1024 * 1024
  });
  const parsed = stdout.trim() ? JSON.parse(stdout.trim()) : [];
  return Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
}

async function capacity(mount) {
  const info = await fs.statfs(mount);
  const total = info.bsize * info.blocks;
  const free = Math.min(total, Math.max(0, info.bsize * info.bavail));
  return { total, used: total - free, free };
}

async function listVolumes() {
  const volumes = [];
  if (platform === 'win32') {
    const drives = await powershell(driveLocations).catch(() => []);
    for (const drive of drives) {
      if (!/^[a-z]:$/i.test(drive.DeviceID)) continue;
      const mount = drive.DeviceID.toUpperCase() + '\\';
      volumes.push({ mount, scanRoot: mount, name: drive.VolumeName || drive.DeviceID, removable: drive.DriveType === 2 });
    }
    const systemDrive = path.parse(os.homedir()).root;
    if (!volumes.some(volume => pathKey(volume.mount) === pathKey(systemDrive))) {
      volumes.unshift({ mount: systemDrive, scanRoot: systemDrive, name: systemDrive.slice(0, 2) });
    }
  } else {
    const data = '/System/Volumes/Data';
    const dataStat = platform === 'darwin' ? await fs.stat(data).catch(() => null) : null;
    volumes.push({ mount: '/', scanRoot: dataStat ? data : '/', name: platform === 'darwin' ? 'Macintosh HD' : '/' });
    if (platform === 'darwin') {
      const rootStat = await fs.stat('/');
      const entries = await fs.readdir('/Volumes', { withFileTypes: true }).catch(() => []);
      const checked = await Promise.all(entries.filter(entry => entry.isDirectory()).map(async entry => {
        const mount = path.join('/Volumes', entry.name);
        const stat = await fs.lstat(mount).catch(() => null);
        return stat && stat.dev !== rootStat.dev && stat.dev !== dataStat?.dev
          ? { mount, scanRoot: mount, name: entry.name, removable: true }
          : null;
      }));
      volumes.push(...checked.filter(Boolean));
    }
  }
  const available = await Promise.all(volumes.map(async volume => {
    const usage = await capacity(volume.scanRoot).catch(() => null);
    return usage?.total > 0 ? { ...volume, ...usage, id: volume.mount } : null;
  }));
  return available.filter(Boolean);
}

async function windowsApplications() {
  if (platform !== 'win32') return { byPath: new Map(), available: true };
  const apps = await powershell(appLocations).catch(() => null);
  const byPath = new Map();
  for (const entry of apps || []) {
    const location = typeof entry.InstallLocation === 'string' ? entry.InstallLocation.trim().replace(/^"|"$/g, '') : '';
    if (!/^[a-z]:[\\/][^%]*$/i.test(location) || !entry.DisplayName?.trim()) continue;
    const normalized = path.resolve(location);
    const root = path.parse(normalized).root;
    const parts = relativeParts(root, normalized);
    if (!parts.length || (parts.length === 1 && winProtected.has(parts[0]))) continue;
    const key = pathKey(normalized);
    const names = byPath.get(key) || new Set();
    names.add(entry.DisplayName.trim());
    byPath.set(key, names);
  }
  return { byPath, available: Boolean(apps) };
}

function occupiedSize(stats) {
  return platform === 'darwin' && stats.blocks !== undefined ? Number(stats.blocks) * 512 : Number(stats.size);
}

function allowsTrash(volume, entry, winApps = new Map(), options = {}) {
  const system = options.platform || platform;
  const home = options.home || os.homedir();
  const parts = relativeParts(volume.scanRoot, entry.path, system);
  if (!parts?.length || entry.kind === 'file' || parts.some(part => part.startsWith('.'))) return false;
  const top = parts[0].toLowerCase();
  if (system === 'win32') {
    if (entry.kind === 'app' || winProtected.has(top) || volume.removable) return false;
    if (top === 'users') {
      const userParts = relativeParts(home, entry.path, system);
      if (!userParts?.length || userParts[0] === 'appdata') return false;
    }
    if (parts.some(part => winProtected.has(part))) return false;
    return !Array.from(winApps.keys()).some(location =>
      relativeParts(location, entry.path, system) || relativeParts(entry.path, location, system));
  }
  if (system !== 'darwin' || macProtected.has(top)) return false;
  const rules = path.posix;
  const homeOnDisk = volume.scanRoot === volume.mount ? home : rules.join(volume.scanRoot, home);
  const withinHome = relativeParts(homeOnDisk, entry.path, system);
  if (top === 'users' && !withinHome?.length) return false;
  if (withinHome?.[0]?.toLowerCase() === 'library') return false;
  if (top === 'applications' || withinHome?.[0]?.toLowerCase() === 'applications') {
    return entry.kind === 'app' && /\.app$/i.test(entry.path);
  }
  return volume.mount !== '/' || Boolean(withinHome?.length);
}

const ignoredDirectories = new Set(['$recycle.bin', 'system volume information', '.trashes', '.trash']);

async function scanDisk({ volume, startPath = volume.scanRoot, winApps = new Map(), signal, progress = () => {}, system = platform, separateApps = true }) {
  signal?.throwIfAborted();
  const root = await fs.lstat(startPath, { bigint: true });
  if (!root.isDirectory() || root.isSymbolicLink()) throw new Error('INVALID_SCOPE');
  const fullVolume = startPath === volume.scanRoot;
  const usage = volume.mode ? null : await capacity(volume.scanRoot);
  const entries = [];
  const seenLinks = new Set();
  const allCategories = categoryIndex();
  const visibleCategories = categoryIndex();
  const cacheRoots = !volume.mode && ['win32', 'darwin'].includes(system)
    ? browserCacheRoots(system, os.homedir()).map(([browser, location]) =>
      [browser, physicalPath(volume, location)]).filter(([, location]) =>
      relativeParts(startPath, location, system) || relativeParts(location, startPath, system))
    : [];
  const caches = new Map();
  let visited = 0;
  let skipped = 0;
  let measured = 0;
  let lastProgress = 0;

  function report(force = false) {
    const now = Date.now();
    if (!force && now - lastProgress < 200) return;
    lastProgress = now;
    progress({ visited, skipped });
  }

  function applicationName(filePath, name) {
    if (system === 'darwin' && /\.app$/i.test(name)) return name.slice(0, -4);
    if (system === 'win32') {
      const names = winApps.get(pathKey(filePath, system));
      if (names?.size === 1) return names.values().next().value;
    }
    return null;
  }

  function row(filePath, name, kind, stats, hidden) {
    const record = { path: filePath, name, kind, bytes: 0, hidden, device: stats.dev, inode: stats.ino, born: stats.birthtimeNs };
    entries.push(record);
    return record;
  }

  function profileCache(filePath, name, stats) {
    for (const [browser, location] of cacheRoots) {
      if (!isProfileCache(browser, relativeParts(location, filePath, system))) continue;
      const key = pathKey(filePath, system);
      if (!caches.has(key)) caches.set(key, {
        browser, path: filePath, name, kind: 'cache', bytes: 0, count: 0,
        device: stats.dev, inode: stats.ino, born: stats.birthtimeNs
      });
      return caches.get(key);
    }
    return null;
  }

  function account(filePath, name, stats, task, enqueue) {
    visited++;
    if (!stats || stats.isSymbolicLink() || stats.dev !== root.dev) {
      skipped++;
      return;
    }
    const hidden = task.hidden || name.startsWith('.');
    if (stats.isDirectory()) {
      if (ignoredDirectories.has(name.toLowerCase())) {
        skipped++;
        return;
      }
      const app = separateApps && task.record?.kind !== 'app' && applicationName(filePath, name);
      const record = app ? row(filePath, app, 'app', stats, hidden) : task.record || row(filePath, name, 'folder', stats, hidden);
      enqueue({ filePath, record, hidden, cache: task.cache || profileCache(filePath, name, stats) });
      return;
    }
    if (!stats.isFile()) return;
    if (stats.nlink > 1n && stats.ino > 0n) {
      if (seenLinks.has(stats.ino)) return;
      seenLinks.add(stats.ino);
    }
    const size = volume.mode === 'folder' ? Number(stats.size) : occupiedSize(stats);
    if (!size) return;
    measured += size;
    if (task.record?.kind === 'app') {
      if (!hidden) task.record.visibleBytes = (task.record.visibleBytes || 0) + size;
    } else {
      allCategories.file(filePath, name, size, stats);
      if (!hidden) visibleCategories.file(filePath, name, size, stats);
    }
    if (task.cache) {
      task.cache.bytes += size;
      task.cache.count++;
    }
    const record = task.record || row(filePath, name, 'file', stats, hidden);
    record.bytes += size;
  }

  async function walk(task, enqueue) {
    signal?.throwIfAborted();
    let directory;
    try {
      directory = await fs.opendir(task.filePath);
    } catch (error) {
      if (!task.record) throw error;
      skipped++;
      return;
    }
    let batch = [];
    async function flush() {
      signal?.throwIfAborted();
      const current = batch;
      batch = [];
      const details = await Promise.all(current.map(item => fs.lstat(item.filePath, { bigint: true }).catch(() => null)));
      signal?.throwIfAborted();
      current.forEach((item, index) => account(item.filePath, item.name, details[index], task, enqueue));
      report();
    }
    try {
      for await (const item of directory) {
        batch.push({ filePath: path.join(task.filePath, item.name), name: item.name });
        if (batch.length === 24) await flush();
      }
      if (batch.length) await flush();
    } catch (error) {
      signal?.throwIfAborted();
      if (!task.record) throw error;
      skipped++;
    }
  }

  const pending = [{ filePath: startPath, record: null, hidden: false, cache: profileCache(startPath, path.basename(startPath), root) }];
  const active = new Set();
  const enqueue = task => pending.push(task);
  try {
    while (pending.length || active.size) {
      signal?.throwIfAborted();
      while (pending.length && active.size < 12) {
        const promise = walk(pending.pop(), enqueue).then(() => null, error => error);
        active.add(promise);
        promise.then(() => active.delete(promise));
      }
      const error = await Promise.race(active);
      if (error) throw error;
    }
  } finally {
    await Promise.allSettled(active);
  }

  signal?.throwIfAborted();
  for (const entry of entries) {
    if (entry.kind !== 'app') continue;
    allCategories.app(entry, entry.bytes);
    visibleCategories.app(entry, entry.visibleBytes || 0);
  }
  report(true);
  return {
    usage: volume.mode ? null : usage, fullVolume: !volume.mode && fullVolume, measured, skipped, visited,
    categories: { all: allCategories.list(), visible: visibleCategories.list() },
    caches: [...caches.values()].filter(cache => cache.bytes > 0),
    entries: entries.filter(entry => entry.bytes > 0).sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name))
  };
}

async function validateIdentity(entry, volume) {
  const fullPath = await fs.realpath(entry.path);
  const observed = await fs.lstat(entry.path, { bigint: true });
  if (pathKey(fullPath) !== pathKey(entry.path) || observed.isSymbolicLink()
      || observed.dev !== entry.device || observed.ino !== entry.inode || observed.birthtimeNs !== entry.born
      || !relativeParts(volume.scanRoot, fullPath)?.length) throw new Error('ITEM_CHANGED');
  return fullPath;
}

module.exports = { allowsTrash, capacity, displayPath, listVolumes, pathKey, physicalPath, relativeParts, scanDisk, validateIdentity, windowsApplications };
