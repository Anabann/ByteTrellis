'use strict';

const api = window.byteTrellis;
const $ = id => document.getElementById(id);
const palette = ['#a291ff', '#54d8be', '#60aaff', '#ff9f76', '#f477ab', '#f5d069', '#75cec9', '#a4c56c', '#f29086', '#92a1e7', '#c6a4e9', '#78bfd7'];
const storageKey = 'bytetrellis.preferences';
const settingsSchema = [
  { key: 'language', options: [['en', 'English'], ['ru', 'Русский']], translated: false },
  { key: 'theme', options: [['system', 'system'], ['light', 'light'], ['dark', 'dark']] },
  { key: 'limit', options: [['5', '5'], ['8', '8'], ['12', '12']], translated: false },
  { key: 'units', options: [['decimal', 'decimal'], ['binary', 'binary']] },
  { key: 'hidden' },
  { key: 'autoScan' }
];
const defaults = { language: null, theme: 'system', limit: '8', units: 'decimal', hidden: false, autoScan: true, chart: 'ring' };

function getPreferences() {
  let stored;
  try { stored = JSON.parse(localStorage.getItem(storageKey)); } catch {}
  const cleaned = { ...defaults };
  for (const { key, options } of settingsSchema) {
    const value = stored?.[key];
    if (options ? options.some(([id]) => id === value) : typeof value === 'boolean') cleaned[key] = value;
  }
  if (stored?.chart === 'bars') cleaned.chart = 'bars';
  return cleaned;
}

const preferences = getPreferences();
const darkSystem = window.matchMedia('(prefers-color-scheme: dark)');
const state = {
  platform: '', language: 'en', drives: [], volumeId: null, result: null, scanning: false, refreshing: false,
  request: 0, status: 'loading', statusKind: '', progress: { visited: 0, skipped: 0 }, query: '', visibleRows: 20, busy: false,
  page: 'dashboard'
};

function language() { return preferences.language || state.language; }
function translate(key) { return translations[language()][key]; }

function element(tag, className = '', text = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function control(text, action, className = 'text-button') {
  const button = element('button', className, text);
  button.type = 'button';
  button.addEventListener('click', action);
  return button;
}

function formatNumber(value, digits = 0) {
  return new Intl.NumberFormat(language(), { maximumFractionDigits: digits }).format(value);
}

function bytes(value) {
  const binary = preferences.units === 'binary';
  const base = binary ? 1024 : 1000;
  const units = language() === 'ru'
    ? binary ? ['Б', 'КиБ', 'МиБ', 'ГиБ', 'ТиБ', 'ПиБ'] : ['Б', 'кБ', 'МБ', 'ГБ', 'ТБ', 'ПБ']
    : binary ? ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'] : ['B', 'kB', 'MB', 'GB', 'TB', 'PB'];
  const power = value > 0 ? Math.min(units.length - 1, Math.floor(Math.log(value) / Math.log(base))) : 0;
  return formatNumber(value / (base ** power), power ? 1 : 0) + '\u00a0' + units[power];
}

function percent(value, total) {
  return total ? Math.min(100, Math.max(0, 100 * value / total)) : 0;
}

function setTheme() {
  document.documentElement.dataset.theme = preferences.theme === 'system' ? darkSystem.matches ? 'dark' : 'light' : preferences.theme;
}
darkSystem.addEventListener('change', setTheme);

function savePreferences() {
  try { localStorage.setItem(storageKey, JSON.stringify(preferences)); } catch {}
}

function localize() {
  document.documentElement.lang = language();
  for (const node of document.querySelectorAll('[data-text]')) node.textContent = translate(node.dataset.text);
  for (const node of document.querySelectorAll('[data-label]')) {
    node.setAttribute('aria-label', translate(node.dataset.label));
    if (node.tagName === 'BUTTON') node.title = translate(node.dataset.label);
  }
  for (const node of document.querySelectorAll('[data-placeholder]')) node.placeholder = translate(node.dataset.placeholder);
  $('view-switch').setAttribute('aria-label', translate('chartViews'));
}

function renderPreferences(focusKey) {
  const wrapper = $('preferences');
  wrapper.replaceChildren(...settingsSchema.map(({ key, options, translated }) => {
    const setting = element('div', 'setting');
    const name = element('label', '', translate(key));
    const help = element('p', '', translate(key + 'Help'));
    const info = element('div');
    const input = element(options ? 'select' : 'input');
    input.id = 'pref-' + key;
    help.id = input.id + '-description';
    name.htmlFor = input.id;
    input.setAttribute('aria-describedby', help.id);
    if (options) {
      for (const [value, label] of options) input.add(new Option(translated === false ? label : translate(label), value));
      input.value = key === 'language' ? language() : preferences[key];
    } else {
      input.type = 'checkbox';
      input.checked = preferences[key];
    }
    input.addEventListener('change', () => {
      preferences[key] = options ? input.value : input.checked;
      savePreferences();
      setTheme();
      if (key === 'language') {
        localize();
        renderPreferences(key);
      }
      render();
    });
    info.append(name, help);
    setting.append(info, input);
    return setting;
  }));
  if (focusKey) $('pref-' + focusKey)?.focus();
}

function showPage(page, moveFocus = true) {
  state.page = page;
  for (const id of ['dashboard', 'optimization', 'activity', 'settings']) {
    $(id).hidden = id !== page;
    if (id === page) $('show-' + id).setAttribute('aria-current', 'page');
    else $('show-' + id).removeAttribute('aria-current');
  }
  if (moveFocus) $(page).querySelector('h1').focus();
  renderInsights();
  if (page === 'activity' || page === 'optimization') void refreshUsage();
}

function selectedDrive() {
  return state.drives.find(drive => drive.id === state.volumeId);
}

function renderDrives() {
  $('drive-list').replaceChildren(...state.drives.map(drive => {
    const button = control('', () => {
      if (drive.id === state.volumeId) {
        showPage('dashboard');
        return;
      }
      selectDrive(drive.id);
    }, 'drive-button');
    button.disabled = state.busy || state.refreshing;
    button.setAttribute('aria-pressed', String(drive.id === state.volumeId));
    const title = element('span', 'drive-title', drive.name);
    if (drive.name !== drive.mount && drive.name !== drive.mount.replace(/\\$/, '')) {
      title.append(element('span', 'drive-mount', drive.mount));
    }
    const track = element('div', 'drive-progress');
    track.setAttribute('aria-hidden', 'true');
    const fill = element('span');
    fill.style.setProperty('--percent', percent(drive.used, drive.total) + '%');
    track.append(fill);
    const info = element('div', 'drive-info', bytes(drive.free) + ' ' + translate('free').toLocaleLowerCase(language()));
    button.append(title, track, info);
    return button;
  }));
  $('sidebar-actions').hidden = state.platform !== 'win32';
  $('refresh-drives').disabled = state.busy || state.refreshing;
}

function note(status, kind = '') {
  state.status = status;
  state.statusKind = kind;
}

function renderNotice() {
  const notice = $('notice');
  notice.hidden = !state.status;
  notice.dataset.kind = state.statusKind;
  let message = state.status ? translate(state.status) : '';
  if (state.status === 'scanning') {
    message += ' · ' + formatNumber(state.progress.visited) + ' ' + translate('scanned');
    if (state.progress.skipped) message += ' · ' + formatNumber(state.progress.skipped) + ' ' + translate('skipped');
  }
  notice.textContent = message;
  $('optimization-status').textContent = message;
  $('optimization-status').dataset.kind = state.statusKind;
  $('optimization-status').hidden = !message;
}

function groupsFor(result, visible) {
  const top = visible.slice(0, Number(preferences.limit));
  const groups = top.map((entry, i) => ({ ...entry, color: palette[i] }));
  const attributed = top.reduce((sum, entry) => sum + entry.bytes, 0);
  const other = Math.max(0, result.measured - attributed);
  if (other) groups.push({ name: translate('other'), bytes: other, color: '#6e78ac' });
  if (result.fullVolume) {
    const unmeasured = Math.max(0, result.usage.used - result.measured);
    if (unmeasured) groups.push({ name: translate('unmeasured'), bytes: unmeasured, color: '#9295ae' });
    if (result.usage.free) groups.push({ name: translate('free'), bytes: result.usage.free, color: '#505978' });
  }
  return groups;
}

function dot(color) {
  const swatch = element('span', 'dot');
  swatch.style.setProperty('--swatch', color);
  swatch.setAttribute('aria-hidden', 'true');
  return swatch;
}

function keyLabel(entry, tag = 'li', className = 'key-item') {
  const row = element(tag, className);
  const name = element('span', 'key-name', entry.name);
  name.title = entry.path || entry.name;
  name.dir = 'auto';
  row.append(dot(entry.color), name, element('span', 'byte-label', bytes(entry.bytes)));
  return row;
}

function renderChart(result, entries) {
  const groups = groupsFor(result, entries);
  const full = groups.reduce((sum, group) => sum + group.bytes, 0);
  let start = 0;
  const stops = groups.map((group, index) => {
    const end = index === groups.length - 1 ? 100 : start + percent(group.bytes, full);
    const stop = group.color + ' ' + start + '% ' + end + '%';
    start = end;
    return stop;
  });
  if (stops.length) $('ring').style.setProperty('--ring', 'conic-gradient(' + stops.join(',') + ')');
  else $('ring').style.removeProperty('--ring');
  $('ring-value').textContent = result.fullVolume
    ? formatNumber(percent(result.usage.used, result.usage.total), 1) + '%'
    : bytes(result.measured);
  $('ring-caption').textContent = translate(result.fullVolume ? 'usedCaption' : 'measured');
  const emptyRing = element('li', 'muted', translate('noData'));
  $('ring-key').replaceChildren(...(groups.length ? groups.map(group => keyLabel(group)) : [emptyRing]));
  const largest = Math.max(1, ...groups.map(group => group.bytes));
  $('bars-view').replaceChildren(...(groups.length ? groups.map(group => {
    const row = element('div', 'bar');
    const track = element('div', 'bar-track');
    const fill = element('div');
    track.setAttribute('aria-hidden', 'true');
    fill.style.setProperty('--swatch', group.color);
    fill.style.setProperty('--percent', percent(group.bytes, largest) + '%');
    track.append(fill);
    row.append(keyLabel(group, 'div', 'bar-label'), track);
    return row;
  }) : [element('p', 'muted', translate('noData'))]));
  $('ring-view').hidden = preferences.chart !== 'ring';
  $('bars-view').hidden = preferences.chart !== 'bars';
  for (const button of $('view-switch').querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(button.dataset.chart === preferences.chart));
  }
  const remainder = result.fullVolume
    ? translate(result.measured > result.usage.used ? 'mismatchNote' : 'volumeNote')
    : '';
  const coverage = result.skipped ? formatNumber(result.skipped) + ' ' + translate('skipped') + '.' : '';
  $('chart-note').textContent = [translate('scopeNote'), remainder, coverage].filter(Boolean).join(' ');
  $('chart-note').hidden = false;
  return new Map(groups.filter(group => group.id).map(group => [group.id, group.color]));
}

async function reveal(entry) {
  try { await api.reveal(entry.id); }
  catch {
    note('revealFailed', 'error');
    renderNotice();
  }
}

async function remove(entry) {
  if (state.busy) return;
  state.busy = true;
  render();
  let trashed = false;
  try {
    const result = await api.remove({ id: entry.id, language: language() });
    trashed = result.trashed;
  } catch {
    note('removeFailed', 'error');
  } finally {
    state.busy = false;
    render();
  }
  if (trashed) void doScan('same', null, 'removed');
}

function renderItems(entries, swatches) {
  const all = entries.filter(entry => !state.query || [entry.name, entry.path].some(
    value => value.toLocaleLowerCase(language()).includes(state.query)));
  const shown = all.slice(0, state.visibleRows);
  $('item-list').replaceChildren(...(shown.length ? shown.map(entry => {
    const row = element('div', 'item-row');
    const heading = element('div', 'item-heading');
    const meta = element('div', 'item-meta');
    const name = entry.kind === 'folder'
      ? control(entry.name, () => doScan('folder', entry.id), 'item-name')
      : element('span', 'item-name', entry.name);
    name.title = entry.name;
    name.dir = 'auto';
    name.disabled = state.busy;
    const path = element('span', 'item-type', translate(entry.kind) + ' · ' + entry.path);
    path.title = entry.path;
    path.dir = 'auto';
    meta.append(name, path);
    heading.append(dot(swatches.get(entry.id) || '#6e78ac'), meta);
    const actions = element('div', 'row-actions');
    const revealButton = control(translate('reveal'), () => reveal(entry));
    revealButton.setAttribute('aria-label', translate('reveal') + ' · ' + entry.name);
    revealButton.disabled = state.busy;
    actions.append(revealButton);
    if (entry.action) {
      const button = control(translate(entry.action), () => remove(entry));
      button.setAttribute('aria-label', translate(entry.action) + ' · ' + entry.name);
      button.dataset.action = entry.action;
      button.disabled = state.busy;
      actions.append(button);
    }
    row.append(heading, element('span', 'byte-label', bytes(entry.bytes)), actions);
    return row;
  }) : [element('p', 'visual-content muted', translate('noResults'))]));
  $('item-count').textContent = all.length ? translate('count')(formatNumber(shown.length), formatNumber(all.length)) : '';
  $('show-more').hidden = shown.length >= all.length;
}

function render() {
  renderDrives();
  const drive = selectedDrive();
  const result = state.result;
  $('scope').textContent = result?.location || drive?.mount || '';
  $('scan-button').textContent = translate(state.scanning ? 'cancel' : result ? 'rescan' : 'scan');
  $('scan-button').disabled = state.busy || !drive;
  $('go-up').hidden = !result?.depth;
  $('go-up').disabled = state.busy;
  $('usage').hidden = !drive;
  $('overview').hidden = !result;
  $('items').hidden = !result;
  if (drive) {
    const usage = result?.usage || drive;
    for (const [id, field] of [['capacity', 'total'], ['used', 'used'], ['free', 'free']]) $(id).textContent = bytes(usage[field]);
  }
  if (result) {
    const visible = result.entries.filter(entry => preferences.hidden || !entry.hidden);
    renderItems(visible, renderChart(result, visible));
  }
  renderCategories(result);
  renderNotice();
  renderInsights();
}

function resetItems() {
  state.result = null;
  state.query = '';
  state.visibleRows = 20;
  $('item-search').value = '';
}

async function doScan(navigation, entryId, after) {
  if (!state.volumeId || state.busy || state.scanning && navigation !== 'root') return;
  const request = ++state.request;
  state.scanning = true;
  state.progress = { visited: 0, skipped: 0 };
  resetItems();
  note('scanning');
  render();
  try {
    const result = await api.scan({ volumeId: state.volumeId, navigation, entryId, request });
    if (request !== state.request) return;
    if (result.canceled) {
      note('canceled');
      return;
    }
    state.result = result;
    Object.assign(selectedDrive(), result.usage);
    note(after || (result.registryAvailable ? null : 'windowsLimited'));
  } catch {
    if (request === state.request) note('failed', 'error');
  } finally {
    if (request === state.request) {
      state.scanning = false;
      render();
      if (state.page === 'optimization') void refreshUsage();
    }
  }
}

function selectDrive(id, focus = true) {
  state.volumeId = id;
  showPage('dashboard', focus);
  if (preferences.autoScan && id) {
    void doScan('root');
    return;
  }
  ++state.request;
  if (state.scanning) void api.cancel().catch(() => {});
  state.scanning = false;
  resetItems();
  note(id ? 'ready' : 'unavailable');
  render();
}

async function refreshDrives(initial = false) {
  if (state.busy || state.refreshing) return;
  state.refreshing = true;
  render();
  try {
    const result = await api.volumes();
    state.platform = result.platform;
    state.language = result.language;
    state.drives = result.volumes;
    if (initial) {
      localize();
      renderPreferences();
    }
    if (!selectedDrive()) selectDrive(state.drives[0]?.id || null, !initial);
  } catch {
    if (!selectedDrive()) note('unavailable', 'error');
  } finally {
    state.refreshing = false;
    render();
  }
}

$('show-dashboard').addEventListener('click', () => showPage('dashboard'));
$('show-optimization').addEventListener('click', () => showPage('optimization'));
$('show-activity').addEventListener('click', () => showPage('activity'));
$('show-settings').addEventListener('click', () => showPage('settings'));
$('refresh-drives').addEventListener('click', () => refreshDrives());
$('scan-button').addEventListener('click', () => {
  if (state.scanning) void api.cancel().catch(() => {});
  else void doScan(state.result ? 'same' : 'root');
});
$('go-up').addEventListener('click', () => doScan('up'));
$('installed-apps').addEventListener('click', async () => {
  try { await api.installed(); }
  catch {
    note('removeFailed', 'error');
    showPage('dashboard');
    renderNotice();
  }
});
$('view-switch').addEventListener('click', event => {
  const chart = event.target.closest('button')?.dataset.chart;
  if (!chart) return;
  preferences.chart = chart;
  savePreferences();
  render();
});
$('item-search').addEventListener('input', event => {
  state.query = event.target.value.trim().toLocaleLowerCase(language());
  state.visibleRows = 20;
  render();
});
$('show-more').addEventListener('click', () => {
  state.visibleRows += 20;
  render();
});
api?.onProgress(progress => {
  if (progress.request !== state.request || !state.scanning) return;
  state.progress = progress;
  renderNotice();
});

setTheme();
bindInsights();
localize();
renderPreferences();
void refreshDrives(true);
