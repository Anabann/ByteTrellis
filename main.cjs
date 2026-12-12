'use strict';

const { app, BrowserWindow, dialog, ipcMain, powerMonitor, safeStorage, session, shell } = require('electron');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const disk = require('./disk.cjs');
const { cloudAccounts, scanCloud } = require('./cloud.cjs');
const { createUsage, recommendationData } = require('./usage.cjs');

const indexPath = path.join(__dirname, 'index.html');
const indexUrl = pathToFileURL(indexPath).href;
const platform = process.platform;
let window;
let volumes = new Map();
let current = null;
let activeScan = null;
let activeDetails;
let mutating = false;
let usage;
let clouds;
let cloudFetch;

function makeWindow() {
  window = new BrowserWindow({
    width: 1190,
    height: 855,
    minWidth: 700,
    minHeight: 600,
    icon: path.join(__dirname, 'icon.png'),
    backgroundColor: '#111321',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false
    }
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.on('closed', () => {
    activeScan?.controller.abort();
    activeDetails?.abort();
    current = null;
    window = null;
  });
  return window.loadFile(indexPath);
}

function handle(name, action) {
  ipcMain.handle('disk:' + name, (event, args) => {
    if (!window || event.sender !== window.webContents || event.senderFrame !== event.sender.mainFrame
        || event.senderFrame.url !== indexUrl) throw new Error('INVALID_SENDER');
    return action(args);
  });
}

function actionFor(entry, context) {
  if (context.volume.mode) return null;
  if (entry.kind === 'cache' || entry.kind === 'file') return null;
  if (platform === 'win32' && entry.kind === 'app') return 'uninstall';
  if (platform === 'win32' && !context.registryAvailable) return null;
  return disk.allowsTrash(context.volume, entry, context.winApps) ? 'trash' : null;
}

function registerEntry(entry, context, detailIds) {
  const id = randomUUID();
  context.entries.set(id, entry);
  detailIds?.push(id);
  return {
    id,
    name: entry.name,
    kind: entry.kind,
    bytes: entry.bytes,
    hidden: entry.hidden,
    path: shownPath(context.volume, entry.path),
    reveal: context.volume.mode !== 'dav',
    action: actionFor(entry, context)
  };
}

function shownPath(volume, location) {
  return volume.mode === 'dav' ? decodeURI(location) : disk.displayPath(volume, location);
}

function packEntries(scanned, context, detailIds) {
  const entries = scanned.entries.map(entry => registerEntry(entry, context, detailIds));
  const byPath = new Map(entries.map(entry => [context.entries.get(entry.id).path, entry]));
  const categories = Object.fromEntries(Object.entries(scanned.categories).map(([view, groups]) => [
    view, groups.map(category => ({
      ...category, files: category.files.map(file => {
        if (!byPath.has(file.path)) byPath.set(file.path, registerEntry(file, context, detailIds));
        return { ...byPath.get(file.path), bytes: file.bytes };
      })
    }))
  ]));
  return { entries, categories };
}

function scanScope(context, startPath, signal, progress, separateApps = true) {
  const volume = context.volume;
  return volume.mode === 'dav'
    ? scanCloud({ account: volume, startPath, signal, progress, request: cloudFetch })
    : disk.scanDisk({ volume, startPath, winApps: context.winApps, signal, progress, separateApps });
}

handle('zoom', value => {
  if (![75, 85, 100, 110, 125, 150].includes(value)) throw new Error('INVALID_ZOOM');
  window.webContents.setZoomFactor(value / 100);
});

handle('cloud-list', () => clouds.list());
handle('cloud-connect', args => clouds.connect(args || {}));
handle('cloud-folder', async () => {
  const result = await dialog.showOpenDialog(window, { properties: ['openDirectory'] });
  return result.canceled ? null : clouds.folder(result.filePaths[0]);
});
handle('cloud-disconnect', async id => {
  await clouds.disconnect(id);
  if (current?.volume.id === id) {
    activeScan?.controller.abort();
    activeDetails?.abort();
    current = null;
  }
});

handle('volumes', async () => {
  const available = await disk.listVolumes();
  volumes = new Map(available.map(volume => [volume.id, volume]));
  return {
    platform,
    language: app.getLocale().toLowerCase().startsWith('ru') ? 'ru' : 'en',
    volumes: available.map(({ scanRoot, ...volume }) => volume)
  };
});

handle('scan', async args => {
  if (mutating) throw new Error('BUSY');
  const volume = volumes.get(args?.volumeId) || clouds.get(args?.volumeId);
  const request = args?.request;
  if (!volume || !Number.isSafeInteger(request)) throw new Error('INVALID_VOLUME');

  const previous = current?.volume.id === volume.id ? current : null;
  let stack = previous ? previous.stack.slice() : [];
  if (args.navigation === 'root') stack = [];
  if (args.navigation === 'up') stack.pop();
  if (args.navigation === 'folder') {
    const entry = previous?.entries.get(args.entryId);
    if (!entry || entry.kind !== 'folder') throw new Error('INVALID_SCOPE');
    if (volume.mode !== 'dav') await disk.validateIdentity(entry, volume);
    if (current !== previous) return { canceled: true };
    stack.push(entry.path);
  }
  if (mutating) throw new Error('BUSY');

  activeScan?.controller.abort();
  activeDetails?.abort();
  const job = { controller: new AbortController(), window };
  activeScan = job;
  current = { volume, stack, request, entries: new Map(), winApps: new Map(), registryAvailable: false };
  const context = current;
  const startPath = stack.at(-1) || volume.scanRoot;

  try {
    const registry = volume.mode ? { byPath: new Map(), available: true } : await disk.windowsApplications();
    context.winApps = registry.byPath;
    context.registryAvailable = registry.available;
    const result = await scanScope(context, startPath, job.controller.signal, payload => {
      if (job === activeScan && job.window && !job.window.isDestroyed()) {
        job.window.webContents.send('disk:progress', { request, ...payload });
      }
    });
    if (job !== activeScan || job.controller.signal.aborted) return { canceled: true };
    const { entries, categories } = packEntries(result, context);
    const { caches, ...scanned } = result;
    context.caches = (volume.mode ? [] : caches).map(cache => ({
      ...registerEntry(cache, context), browser: cache.browser, count: cache.count
    }));
    const installLocations = [...context.winApps.keys()];
    context.installs = entries.filter(entry => entry.kind === 'app' && entry.action
      && !installLocations.some(location => disk.relativeParts(entry.path, location)?.length));
    return {
      ...scanned, entries, categories, registryAvailable: context.registryAvailable,
      mode: volume.mode || null,
      location: shownPath(volume, startPath), depth: stack.length
    };
  } catch (error) {
    if (job.controller.signal.aborted || job !== activeScan) return { canceled: true };
    throw error;
  } finally {
    if (activeScan === job) activeScan = null;
  }
});

handle('details', async id => {
  const context = current;
  const entry = context?.entries.get(id);
  if (!entry || entry.kind === 'cache' || activeScan || mutating) throw new Error('ITEM_CHANGED');
  cancelDetails();
  const controller = new AbortController();
  activeDetails = controller;
  const signal = controller.signal;
  try {
    let modified = entry.modified || null;
    if (context.volume.mode !== 'dav') {
      await disk.validateIdentity(entry, context.volume);
      modified = (await fs.lstat(entry.path)).mtimeMs;
    }
    if (entry.kind === 'file') return { modified };
    const result = await scanScope(context, entry.path, signal, undefined, entry.kind !== 'app');
    signal.throwIfAborted();
    context.detailIds = [];
    return {
      modified, measured: result.measured, skipped: result.skipped,
      ...packEntries({ ...result, entries: result.entries.slice(0, 25) }, context, context.detailIds)
    };
  } finally {
    if (activeDetails === controller) activeDetails = null;
  }
});

function cancelDetails() {
  activeDetails?.abort();
  for (const id of current?.detailIds || []) current.entries.delete(id);
  if (current) current.detailIds = [];
}

handle('cancel-details', cancelDetails);

function usageSnapshot() {
  const summary = usage.summary();
  return {
    ...summary,
    scanRequest: current?.request,
    recommendations: recommendationData(summary.reports[30],
      current?.caches || [], current?.installs || [], platform)
  };
}

handle('usage', usageSnapshot);

handle('tracking', enabled => {
  if (typeof enabled !== 'boolean') throw new Error('INVALID_TRACKING_SETTING');
  usage.setEnabled(enabled);
  return usageSnapshot();
});

handle('clear-usage', async language => {
  const ru = language === 'ru';
  const { response } = await dialog.showMessageBox(window, {
    type: 'warning',
    title: 'ByteTrellis',
    message: ru ? 'Удалить историю использования приложений?' : 'Clear application usage history?',
    buttons: ru ? ['Отмена', 'Удалить историю'] : ['Cancel', 'Clear history'],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  });
  if (response === 1) usage.clear();
  return usageSnapshot();
});

handle('cancel', () => {
  activeScan?.controller.abort();
});

handle('reveal', async id => {
  const context = current;
  const entry = context?.entries.get(id);
  if (!entry || context.volume.mode === 'dav') throw new Error('ITEM_CHANGED');
  const fullPath = await disk.validateIdentity(entry, context.volume);
  shell.showItemInFolder(fullPath);
});

handle('clean-cache', async args => {
  const context = current;
  const entry = context?.entries.get(args?.id);
  if (!entry || entry.kind !== 'cache' || context.volume.mode || activeScan || mutating
      || !context.caches.some(cache => cache.id === args.id)) throw new Error('ITEM_CHANGED');
  mutating = true;
  activeDetails?.abort();
  try {
    const fullPath = await disk.validateIdentity(entry, context.volume);
    const ru = args.language === 'ru';
    const { response } = await dialog.showMessageBox(window, {
      type: 'warning',
      title: 'ByteTrellis',
      message: ru ? 'Переместить папку кэша в корзину?' : 'Move this cache folder to the Trash?',
      detail: fullPath + '\n\n' + (ru
        ? 'Сначала закройте браузер. Папка кэша будет создана заново при использовании. Освободить место можно после очистки корзины.'
        : 'Close the browser first. It will recreate the cache as needed. Empty the Trash to reclaim space.'),
      buttons: ru ? ['Отмена', 'Очистить кэш'] : ['Cancel', 'Clear cache'],
      defaultId: 0, cancelId: 0, noLink: true
    });
    if (!response) return { canceled: true };
    await disk.validateIdentity(entry, context.volume);
    await shell.trashItem(fullPath);
    context.entries.delete(args.id);
    context.caches = context.caches.filter(cache => cache.id !== args.id);
    return { trashed: true };
  } finally {
    mutating = false;
  }
});

handle('installed', () => {
  if (platform !== 'win32') throw new Error('UNSUPPORTED');
  return shell.openExternal('ms-settings:appsfeatures');
});

handle('remove', async args => {
  if (mutating) throw new Error('BUSY');
  const context = current;
  const entry = context?.entries.get(args?.id);
  const action = entry && actionFor(entry, context);
  if (!action || activeScan) throw new Error('ITEM_CHANGED');
  mutating = true;
  activeDetails?.abort();
  try {
    const fullPath = await disk.validateIdentity(entry, context.volume);
    const ru = args.language === 'ru';
    if (action === 'uninstall') {
      const { response } = await dialog.showMessageBox(window, {
        type: 'info',
        title: 'ByteTrellis',
        message: ru ? 'Открыть список установленных приложений?' : 'Open the installed apps list?',
        detail: ru ? 'Найдите приложение «' + entry.name + '» и выберите «Удалить».'
          : 'Find “' + entry.name + '” and choose Uninstall.',
        buttons: ru ? ['Отмена', 'Открыть параметры'] : ['Cancel', 'Open Settings'],
        defaultId: 0,
        cancelId: 0,
        noLink: true
      });
      if (!response) return { canceled: true };
      await shell.openExternal('ms-settings:appsfeatures');
      return { opened: true };
    }

    const { response } = await dialog.showMessageBox(window, {
      type: 'warning',
      title: 'ByteTrellis',
      message: ru ? 'Переместить в корзину?' : 'Move to the Trash?',
      detail: entry.name + '\n' + disk.displayPath(context.volume, fullPath) + '\n\n'
        + (ru ? 'Элемент и всё его содержимое будут перемещены в корзину. Для освобождения места очистите корзину.'
          : 'The item and everything inside it will move to the Trash. Empty the Trash to reclaim space.'),
      buttons: ru ? ['Отмена', 'В корзину'] : ['Cancel', 'Move to Trash'],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    });
    if (!response) return { canceled: true };
    await disk.validateIdentity(entry, context.volume);
    if (entry.kind === 'app') {
      const insideApp = path.join(fullPath, 'Contents', 'Info.plist');
      const info = await fs.lstat(insideApp);
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('INVALID_BUNDLE');
    }
    await shell.trashItem(fullPath);
    context.entries.delete(args.id);
    if (context.installs) context.installs = context.installs.filter(item => item.id !== args.id);
    return { trashed: true };
  } finally {
    mutating = false;
  }
});

if (!app.requestSingleInstanceLock()) app.quit();
else app.whenReady().then(async () => {
  if (platform === 'win32') app.setAppUserModelId('io.github.anabann.bytetrellis');
  usage = createUsage(app.getPath('userData'), powerMonitor);
  const cloudSession = session.fromPartition('bytetrellis-webdav', { cache: false });
  cloudFetch = cloudSession.fetch.bind(cloudSession);
  clouds = await cloudAccounts(app.getPath('userData'), safeStorage, cloudFetch);
  app.on('activate', () => {
    if (!window) void makeWindow();
  });
  app.on('second-instance', () => {
    if (!window) return void makeWindow();
    if (window.isMinimized()) window.restore();
    window.focus();
  });
  return makeWindow();
}).catch(error => {
  console.error(error);
  app.quit();
});

app.on('before-quit', () => usage?.stop());

app.on('window-all-closed', () => {
  if (platform !== 'darwin') app.quit();
});
