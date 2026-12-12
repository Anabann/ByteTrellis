'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const sax = require('sax');
const { categoryIndex } = require('./analytics.cjs');

const properties = new Set(['resourcetype', 'getcontentlength', 'getlastmodified',
  'quota-used-bytes', 'quota-available-bytes']);
const propfind = '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop>'
  + [...properties].map(name => '<d:' + name + '/>').join('') + '</d:prop></d:propfind>';

function parseListing(xml) {
  const parser = sax.parser(true, { xmlns: true });
  const stack = [];
  const rows = [];
  let multi = false;
  let row;
  let group;
  parser.ondoctype = () => { throw new Error('INVALID_DAV'); };
  parser.onopentag = tag => {
    stack.push({ name: tag.uri === 'DAV:' ? tag.local : '', text: '' });
    const names = stack.map(item => item.name).join('/');
    if (names === 'multistatus') multi = true;
    if (names === 'multistatus/response') row = { props: {} };
    if (names === 'multistatus/response/propstat') group = { props: {} };
    if (names === 'multistatus/response/propstat/prop/resourcetype/collection') group.props.directory = true;
  };
  parser.ontext = parser.oncdata = text => { if (stack.length) stack.at(-1).text += text; };
  parser.onclosetag = () => {
    const names = stack.map(item => item.name).join('/');
    const { name, text } = stack.pop();
    if (names === 'multistatus/response/href') row.href = text.trim();
    if (names === 'multistatus/response/propstat/status') group.ok = /^HTTP\/\S+ 2\d\d(?:\s|$)/.test(text.trim());
    if (names === 'multistatus/response/propstat/prop/' + name && properties.has(name)) group.props[name] = text.trim();
    if (names === 'multistatus/response/propstat' && group.ok) Object.assign(row.props, group.props);
    if (names === 'multistatus/response' && row.href) rows.push(row);
  };
  parser.write(xml).close();
  if (!multi) throw new Error('INVALID_DAV');
  return rows;
}

function endpoint(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('INVALID_DAV');
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  if (parts.some(part => part === '.' || part === '..' || /[\\/\u0000]/.test(part))) throw new Error('INVALID_DAV');
  url.pathname = '/' + parts.map(encodeURIComponent).join('/') + (parts.length ? '/' : '');
  return url;
}

function readNumber(value) {
  return /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
}

async function requestDirectory(account, location, depth, signal, request = fetch) {
  const headers = { Depth: String(depth), 'Content-Type': 'application/xml; charset=utf-8' };
  if (account.username || account.password) {
    headers.Authorization = 'Basic ' + Buffer.from(account.username + ':' + account.password).toString('base64');
  }
  const response = await request(location, {
    method: 'PROPFIND', headers, body: propfind, redirect: 'error', credentials: 'omit',
    signal: AbortSignal.any([signal, AbortSignal.timeout(20000)])
  });
  if (response.status !== 207 || !response.body) {
    await response.body?.cancel();
    throw new Error([401, 403].includes(response.status) ? 'DAV_AUTH' : 'DAV_HTTP');
  }
  const decoder = new TextDecoder();
  let xml = '';
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 16 * 1024 * 1024) throw new Error('DAV_RESPONSE_TOO_LARGE');
    xml += decoder.decode(chunk, { stream: true });
  }
  const parent = endpoint(location);
  let self;
  const entries = new Map();
  for (const { href, props } of parseListing(xml + decoder.decode())) {
    let url;
    try { url = endpoint(new URL(href, parent).href); } catch { continue; }
    if (url.origin !== parent.origin || !url.pathname.startsWith(parent.pathname)) continue;
    const rest = url.pathname.slice(parent.pathname.length).replace(/\/$/, '');
    if (!rest) {
      self = props;
      continue;
    }
    if (rest.includes('/') || !Object.hasOwn(props, 'resourcetype')) continue;
    const name = decodeURIComponent(rest);
    const date = Date.parse(props.getlastmodified);
    entries.set(rest, {
      path: props.directory ? url.href : url.href.slice(0, -1), name,
      kind: props.directory ? 'folder' : 'file', bytes: readNumber(props.getcontentlength),
      modified: Number.isFinite(date) ? date : null
    });
  }
  if (!self?.directory) throw new Error('DAV_NOT_FOLDER');
  const used = readNumber(self['quota-used-bytes']);
  const free = readNumber(self['quota-available-bytes']);
  const usage = used === null || free === null || !Number.isSafeInteger(used + free) ? null : { used, free, total: used + free };
  return { entries: [...entries.values()], usage };
}

async function scanCloud({ account, startPath = account.scanRoot, signal, progress = () => {}, request }) {
  const all = categoryIndex();
  const visible = categoryIndex();
  const entries = [];
  const pending = [{ path: startPath, depth: 0 }];
  const seen = new Set([startPath]);
  let usage;
  let measured = 0;
  let skipped = 0;
  let visited = 0;
  while (pending.length) {
    signal.throwIfAborted();
    const batch = pending.splice(-4);
    const results = await Promise.all(batch.map(task => requestDirectory(account, task.path, 1, signal, request)
      .catch(error => {
        signal.throwIfAborted();
        if (!task.record) throw error;
        skipped++;
        return null;
      })));
    signal.throwIfAborted();
    results.forEach((listing, index) => {
      if (!listing) return;
      const task = batch[index];
      if (!task.record) usage = listing.usage;
      for (const entry of listing.entries) {
        if (seen.has(entry.path)) continue;
        seen.add(entry.path);
        visited++;
        const hidden = Boolean(task.hidden || entry.name.startsWith('.'));
        if (entry.kind === 'folder') {
          if (task.depth >= 128) {
            skipped++;
            continue;
          }
          const record = task.record || { ...entry, bytes: 0, hidden };
          if (!task.record) entries.push(record);
          pending.push({ path: entry.path, record, hidden, depth: task.depth + 1 });
        } else if (entry.bytes === null) {
          skipped++;
        } else {
          measured += entry.bytes;
          if (task.record) task.record.bytes += entry.bytes;
          else entries.push({ ...entry, hidden });
          all.file(entry.path, entry.name, entry.bytes, entry);
          if (!hidden) visible.file(entry.path, entry.name, entry.bytes, entry);
        }
      }
    });
    progress({ visited, skipped });
  }
  return { usage, measured, skipped, visited, fullVolume: startPath === account.scanRoot && Boolean(usage),
    entries: entries.sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name)),
    categories: { all: all.list(), visible: visible.list() }, caches: [] };
}

function cloudDisplay(account) {
  const { id, name, mount, mode, sessionOnly } = account;
  return { id, name, mount, mode, sessionOnly };
}

async function cloudAccounts(directory, safeStorage, request) {
  const file = path.join(directory, 'cloud-connections.json');
  const accounts = new Map();
  let stored = [];
  try { stored = JSON.parse(await fs.readFile(file, 'utf8')); } catch {}
  for (const account of Array.isArray(stored) ? stored : []) {
    if (!account.id || !account.scanRoot || !['folder', 'dav'].includes(account.mode)) continue;
    accounts.set(account.id, account);
  }
  let writing = Promise.resolve();
  function save() {
    writing = writing.catch(() => {}).then(async () => {
      await fs.mkdir(directory, { recursive: true });
      const temporary = file + '.tmp';
      await fs.writeFile(temporary, JSON.stringify([...accounts.values()].filter(account => !account.sessionOnly)), { mode: 0o600 });
      await fs.rename(temporary, file);
    });
    return writing;
  }
  function get(id) {
    const account = accounts.get(id);
    if (!account || !account.secret) return account;
    return { ...account, ...JSON.parse(safeStorage.decryptString(Buffer.from(account.secret, 'base64'))) };
  }
  return {
    get,
    list: () => [...accounts.values()].map(cloudDisplay),
    async connect({ url, name, username = '', password = '' }) {
      if ([url, name, username, password].some(value => typeof value !== 'string' || value.length > 4096) || username.includes(':')) {
        throw new Error('INVALID_DAV');
      }
      const location = endpoint(url);
      const account = { id: randomUUID(), mode: 'dav', scanRoot: location.href,
        mount: location.href, name: name.trim() || location.hostname };
      await requestDirectory({ username, password }, location.href, 0, new AbortController().signal, request);
      if (username || password) {
        if (safeStorage.isEncryptionAvailable()) {
          account.secret = safeStorage.encryptString(JSON.stringify({ username, password })).toString('base64');
        } else {
          Object.assign(account, { username, password, sessionOnly: true });
        }
      }
      accounts.set(account.id, account);
      try { await save(); }
      catch (error) { accounts.delete(account.id); throw error; }
      return cloudDisplay(account);
    },
    async folder(folderPath) {
      const scanRoot = await fs.realpath(folderPath);
      const match = [...accounts.values()].find(account => account.mode === 'folder' && account.scanRoot === scanRoot);
      if (match) return cloudDisplay(match);
      const account = { id: randomUUID(), mode: 'folder', name: path.basename(scanRoot) || scanRoot, mount: scanRoot, scanRoot };
      accounts.set(account.id, account);
      try { await save(); }
      catch (error) { accounts.delete(account.id); throw error; }
      return cloudDisplay(account);
    },
    async disconnect(id) {
      const account = accounts.get(id);
      if (!account) return;
      accounts.delete(id);
      try { await save(); }
      catch (error) { accounts.set(id, account); throw error; }
    }
  };
}

module.exports = { cloudAccounts, endpoint, parseListing, requestDirectory, scanCloud };
