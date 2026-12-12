'use strict';

const { app, BrowserWindow, dialog, ipcMain, powerMonitor, shell } = require('electron');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const disk = require('./disk.cjs');
const { createUsage, recommendationData } = require('./usage.cjs');

const indexPath = path.join(__dirname, 'index.html');
const indexUrl = pathToFileURL(indexPath).href;
const platform = process.platform;
let window;
let volumes = new Map();
let current = null;
let activeScan = null;
let mutating = false;
let usage;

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
  if (entry.kind === 'cache' || entry.kind === 'file') return null;
  if (platform === 'win32' && entry.kind === 'app') return 'uninstall';
  if (platform === 'win32' && !context.registryAvailable) return null;
  return disk.allowsTrash(context.volume, entry, context.winApps) ? 'trash' : null;
}

function registerEntry(entry, context) {
  const id = randomUUID();
  context.entries.set(id, entry);
  return {
    id,
    name: entry.name,
    kind: entry.kind,
    bytes: entry.bytes,
    hidden: entry.hidden,
    path: disk.displayPath(context.volume, entry.path),
    action: actionFor(entry, context)
  };
}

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
  const volume = volumes.get(args?.volumeId);
  const request = args?.request;
  if (!volume || !Number.isSafeInteger(request)) throw new Error('INVALID_VOLUME');

  const previous = current?.volume.id === volume.id ? current : null;
  let stack = previous ? previous.stack.slice() : [];
  if (args.navigation === 'root') stack = [];
  if (args.navigation === 'up') stack.pop();
  if (args.navigation === 'folder') {
    const entry = previous?.entries.get(args.entryId);
    if (!entry || entry.kind !== 'folder') throw new Error('INVALID_SCOPE');
    await disk.validateIdentity(entry, volume);
    if (current !== previous) return { canceled: true };
    stack.push(entry.path);
  }
  if (mutating) throw new Error('BUSY');

  activeScan?.controller.abort();
  const job = { controller: new AbortController(), window };
  activeScan = job;
  current = { volume, stack, request, entries: new Map(), winApps: new Map(), registryAvailable: false };
  const context = current;
  const startPath = stack.at(-1) || volume.scanRoot;

  try {
    const registry = await disk.windowsApplications();
    context.winApps = registry.byPath;
    context.registryAvailable = registry.available;
    const result = await disk.scanDisk({
      volume,
      startPath,
      winApps: context.winApps,
      signal: job.controller.signal,
      progress: payload => {
        if (job === activeScan && job.window && !job.window.isDestroyed()) {
          job.window.webContents.send('disk:progress', { request, ...payload });
        }
      }
    });
    if (job !== activeScan || job.controller.signal.aborted) return { canceled: true };
    const entries = result.entries.map(entry => registerEntry(entry, context));
    const indexedFiles = new Map(entries.map(entry => [context.entries.get(entry.id).path, entry]));
    const categories = Object.fromEntries(Object.entries(result.categories).map(([view, groups]) => [
      view, groups.map(category => ({
        ...category, files: category.files.map(file => {
          if (!indexedFiles.has(file.path)) indexedFiles.set(file.path, registerEntry(file, context));
          return { ...indexedFiles.get(file.path), bytes: file.bytes };
        })
      }))
    ]));
    const { caches, ...scanned } = result;
    context.caches = caches.map(cache => ({
      ...registerEntry(cache, context), browser: cache.browser, count: cache.count
    }));
    const installLocations = [...context.winApps.keys()];
    context.installs = entries.filter(entry => entry.kind === 'app' && entry.action
      && !installLocations.some(location => disk.relativeParts(entry.path, location)?.length));
    return {
      ...scanned, entries, categories, registryAvailable: context.registryAvailable,
      location: disk.displayPath(volume, startPath), depth: stack.length
    };
  } catch (error) {
    if (job.controller.signal.aborted || job !== activeScan) return { canceled: true };
    throw error;
  } finally {
    if (activeScan === job) activeScan = null;
  }
});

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
  if (!entry) throw new Error('ITEM_CHANGED');
  const fullPath = await disk.validateIdentity(entry, context.volume);
  shell.showItemInFolder(fullPath);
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
else app.whenReady().then(() => {
  if (platform === 'win32') app.setAppUserModelId('io.github.anabann.bytetrellis');
  usage = createUsage(app.getPath('userData'), powerMonitor);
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
