'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { foregroundReader } = require('./foreground.cjs');
const { browserFor } = require('./analytics.cjs');
const { pathKey, relativeParts } = require('./disk.cjs');

const sampleMs = 5000;
const retentionDays = 30;
const idleSeconds = 120;
const supported = ['win32', 'darwin'].includes(process.platform);

function daysEnding(now, count) {
  const date = new Date(now);
  date.setHours(12, 0, 0, 0);
  return Array.from({ length: count }, (_, index) => {
    const day = [date.getFullYear(), date.getMonth() + 1, date.getDate()]
      .map(value => String(value).padStart(2, '0')).join('-');
    date.setDate(date.getDate() - 1);
    return day;
  }).reverse();
}

function addInterval(days, app, start, end) {
  while (start < end) {
    const [day] = daysEnding(start, 1);
    const midnight = new Date(start);
    midnight.setHours(24, 0, 0, 0);
    const until = Math.min(end, midnight.getTime());
    const records = days[day] ||= {};
    const previous = records[app.id]?.ms || 0;
    records[app.id] = { ...app, ms: previous + until - start, last: until - 1 };
    start = until;
  }
}

function aggregate(days, dates) {
  const byApp = new Map();
  const timeline = dates.map(date => {
    let ms = 0;
    for (const app of Object.values(days[date] || {})) {
      const previous = byApp.get(app.id);
      const recent = previous?.last > app.last ? previous : app;
      byApp.set(app.id, { ...recent, ms: (previous?.ms || 0) + app.ms, days: (previous?.days || 0) + 1 });
      ms += app.ms;
    }
    return { date, ms };
  });
  return {
    apps: [...byApp.values()].sort((a, b) => b.ms - a.ms || a.name.localeCompare(b.name)),
    timeline,
    ms: timeline.reduce((sum, day) => sum + day.ms, 0),
    activeDays: timeline.filter(day => day.ms > 0).length
  };
}

function matchingInstall(executable, roots, system) {
  let match;
  for (const root of roots) {
    if (!relativeParts(root, executable, system)) continue;
    if (!match || root.length > match.length) match = root;
  }
  return match;
}

function recommendationData(history, caches, installs, system) {
  const browserUse = new Map();
  const knownInstalls = installs.map(entry => pathKey(entry.path, system));
  const installUse = new Map();
  for (const app of history.apps) {
    const browser = browserFor(app, system);
    if (browser) browserUse.set(browser, (browserUse.get(browser) || 0) + app.ms);
    const install = matchingInstall(app.path, knownInstalls, system);
    if (install) installUse.set(install, (installUse.get(install) || 0) + app.ms);
  }
  return {
    caches: [...new Set(caches.map(cache => cache.browser))].map(browser => {
      const entries = caches.filter(cache => cache.browser === browser).sort((a, b) => b.bytes - a.bytes);
      return {
        browser, entries, ms: browserUse.get(browser) ?? null,
        bytes: entries.reduce((sum, cache) => sum + cache.bytes, 0)
      };
    }).sort((a, b) => (a.ms ?? Infinity) - (b.ms ?? Infinity) || b.bytes - a.bytes),
    installs: history.activeDays >= 7 && history.ms >= 5 * 3600000
      ? installs.flatMap((entry, index) => {
        const ms = installUse.get(knownInstalls[index]);
        return ms && ms <= 15 * 60000 && entry.bytes >= 100 * 1024 ** 2 ? [{ ...entry, ms }] : [];
      }).sort((a, b) => b.bytes - a.bytes)
      : [],
    activeDays: history.activeDays,
    ms: history.ms
  };
}

function createUsage(directory, power) {
  const file = path.join(directory, 'application-usage.json');
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  if (data?.version !== 1 || !data.days || typeof data.days !== 'object') {
    data = { version: 1, enabled: false, days: {} };
  }
  const reader = supported ? foregroundReader(process.platform) : null;
  let previous;
  let timer;
  let generation = 0;
  let dirty = false;
  let captureError = false;
  let storageError = false;
  let lastSave = 0;

  function prune(now) {
    const retained = new Set(daysEnding(now, retentionDays));
    for (const day of Object.keys(data.days)) {
      if (retained.has(day)) continue;
      delete data.days[day];
      dirty = true;
    }
  }

  function save() {
    if (!dirty) return;
    try {
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(file + '.tmp', JSON.stringify(data), { mode: 0o600 });
      fs.renameSync(file + '.tmp', file);
      dirty = false;
      storageError = false;
    } catch {
      storageError = true;
    }
    lastSave = Date.now();
  }

  async function poll(epoch) {
    let sample;
    try {
      if (power.getSystemIdleState(idleSeconds) === 'active') sample = await reader.read();
      if (epoch !== generation) return;
      captureError = false;
    } catch {
      if (epoch !== generation) return;
      captureError = true;
    }
    const now = Date.now();
    const valid = sample?.name && typeof sample.name === 'string' && typeof sample.path === 'string'
      && path.isAbsolute(sample.path) && power.getSystemIdleState(idleSeconds) === 'active';
    const current = valid ? { ...sample, id: pathKey(sample.path), time: now } : null;
    if (previous && current && now > previous.time && now - previous.time <= sampleMs * 1.6) {
      const { time, ...app } = previous;
      addInterval(data.days, app, time, now);
      dirty = true;
    }
    previous = current;
    if (now - lastSave >= 30000) {
      prune(now);
      save();
    }
    timer = setTimeout(() => void poll(epoch), sampleMs);
  }

  function stop() {
    generation++;
    clearTimeout(timer);
    previous = null;
    captureError = false;
    reader?.close();
    save();
  }

  function resume() {
    stop();
    if (reader && data.enabled) void poll(generation);
  }

  for (const event of ['suspend', 'lock-screen', 'user-did-resign-active']) power.on(event, stop);
  for (const event of ['resume', 'unlock-screen', 'user-did-become-active']) power.on(event, resume);
  prune(Date.now());
  resume();
  return {
    summary() {
      const dates = daysEnding(Date.now(), retentionDays);
      const reports = Object.fromEntries([1, 7, 30].map(days => [days, aggregate(data.days, dates.slice(-days))]));
      return { supported, enabled: data.enabled, captureError, storageError, reports };
    },
    setEnabled(enabled) {
      data.enabled = supported && enabled;
      dirty = true;
      resume();
    },
    clear() {
      data.days = {};
      dirty = true;
      resume();
    },
    stop
  };
}

module.exports = { addInterval, aggregate, createUsage, daysEnding, recommendationData };
