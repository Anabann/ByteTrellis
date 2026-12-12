'use strict';

let selectedCategory;
let activityDays = 7;
let activitySnapshot;
let activityError = false;
let activityPending = false;
let activityRequest = 0;

function bar(value, total) {
  const track = element('div', 'bar-track');
  const fill = element('div');
  track.setAttribute('aria-hidden', 'true');
  fill.style.setProperty('--swatch', 'var(--accent-strong)');
  fill.style.setProperty('--percent', percent(value, total) + '%');
  track.append(fill);
  return track;
}

function pathRow(entry, subtitle = entry.path) {
  const row = element('li', 'analytics-row');
  const meta = element('div', 'item-meta');
  const name = element('strong', '', entry.name);
  const sub = element('span', entry.kind === 'cache' ? 'item-type cache-path' : 'item-type', subtitle);
  name.dir = sub.dir = 'auto';
  sub.title = subtitle;
  meta.append(name, sub);
  const button = control(translate('reveal'), () => reveal(entry));
  button.setAttribute('aria-label', translate('reveal') + ' · ' + entry.name);
  button.disabled = state.busy;
  const actions = element('div', 'row-actions');
  if (entry.reveal !== false) actions.append(button);
  if (entry.kind === 'cache') {
    const clean = control(translate('cleanCache'), () => remove(entry, api.cleanCache), 'quiet-button');
    clean.disabled = state.busy;
    actions.append(clean);
  }
  row.append(meta, element('span', 'byte-label', bytes(entry.bytes)), actions);
  return row;
}

function renderCategories(result, focusKey) {
  $('categories').hidden = !result;
  if (!result) {
    selectedCategory = null;
    return;
  }
  renderCategoryGrid(result, { list: $('category-list'), title: $('category-title'),
    summary: $('category-summary'), files: $('category-files') }, selectedCategory, key => {
    selectedCategory = key;
    renderCategories(result, key);
  }, focusKey);
  $('category-note').textContent = translate(preferences.hidden ? 'categoryNoteAll' : 'categoryNote');
}

function renderCategoryGrid(result, nodes, selected, onSelect, focusKey) {
  const groups = result.categories[preferences.hidden ? 'all' : 'visible'];
  const total = groups.reduce((sum, group) => sum + group.bytes, 0);
  const category = groups.find(group => group.key === selected) || groups[0];
  const buttons = groups.map(group => {
    const button = control('', () => onSelect(group.key), 'category-button');
    const summary = element('span', 'category-label');
    summary.append(element('strong', '', translate(group.key)), element('span', 'byte-label', bytes(group.bytes)));
    button.append(summary, bar(group.bytes, total));
    button.dataset.key = group.key;
    button.setAttribute('aria-pressed', String(group === category));
    return button;
  });
  nodes.list.replaceChildren(...buttons);
  if (focusKey) buttons.find(button => button.dataset.key === focusKey)?.focus();
  nodes.title.textContent = translate(category?.key || 'noData');
  nodes.summary.textContent = category ? translate(category.key === 'appCategory' ? 'appCategorySummary' : 'categorySummary')(
    bytes(category.bytes), formatNumber(percent(category.bytes, total), 1), formatNumber(category.count),
    formatNumber(category.files.length)
  ) : '';
  nodes.files.replaceChildren(...(category?.files.map(file => pathRow(file)) || []));
}

async function toggleDetails(entry) {
  if (state.detail?.id === entry.id) {
    state.detail = null;
    void api.cancelDetails().catch(() => {});
    render(entry.id);
    return;
  }
  const detail = { id: entry.id };
  state.detail = detail;
  render(entry.id);
  try { detail.result = await api.details(entry.id); }
  catch { detail.error = true; }
  if (state.detail === detail) render();
}

function itemDetails(entry, detail) {
  const region = element('section', 'item-details');
  region.id = 'item-details';
  region.setAttribute('aria-label', entry.name);
  region.setAttribute('aria-live', 'polite');
  const stats = element('p', 'analytics-copy');
  stats.textContent = translate('detailSummary')(bytes(entry.bytes), formatNumber(percent(entry.bytes, state.result.measured), 1));
  region.append(stats, element('p', 'muted analytics-copy wrap-path', entry.path));
  const { result } = detail;
  if (!result) {
    region.append(element('p', 'muted', translate(detail.error ? 'failed' : 'detailLoading')));
    return region;
  }
  if (result.modified) {
    region.append(element('p', 'muted analytics-copy', translate('detailModified')(
      dateLabel(new Date(result.modified), { dateStyle: 'medium', timeStyle: 'short' })
    )));
  }
  if (entry.kind === 'file') {
    const extension = entry.name.match(/[^.]\.[^.]+$/)?.[0].slice(1) || '';
    if (extension) region.append(element('p', 'muted analytics-copy', translate('detailExtension')(extension)));
    region.append(bar(entry.bytes, state.result.measured));
    return region;
  }
  if (entry.kind === 'folder') {
    region.append(control(translate('detailOpen'), () => doScan('folder', entry.id)));
  }
  const grid = element('div', 'category-grid detail-grid');
  const nodes = { list: element('div', 'category-options'), title: element('h3'),
    summary: element('p', 'muted analytics-copy'), files: element('ol', 'analytics-list') };
  const contents = element('div');
  contents.append(nodes.title, nodes.summary, nodes.files);
  grid.append(nodes.list, contents);
  function pick(key) {
    detail.category = key;
    renderCategoryGrid(result, nodes, key, pick, key);
  }
  renderCategoryGrid(result, nodes, detail.category, pick);
  region.append(element('h3', '', translate('categories')), grid);
  const children = result.entries.filter(child => preferences.hidden || !child.hidden);
  if (children.length) {
    const list = element('ol', 'analytics-list');
    list.append(...children.map(child => pathRow(child)));
    region.append(element('h3', '', translate('detailChildren')), list);
  }
  if (result.skipped) region.append(element('p', 'muted analytics-copy',
    formatNumber(result.skipped) + ' ' + translate('skipped')));
  return region;
}

function drawRing(groups, result) {
  const ring = $('ring-art');
  const svg = (name, attributes) => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', name);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
    return node;
  };
  const circle = (radius, attributes) => svg('circle', {
    cx: 120, cy: 120, r: radius, fill: 'none', pathLength: 100, ...attributes
  });
  const total = groups.reduce((sum, group) => sum + group.bytes, 0);
  const rails = [
    circle(114, { class: 'ring-ticks' }),
    circle(98, { class: 'ring-track', 'stroke-width': 22 }),
    circle(79, { class: 'ring-track', 'stroke-width': 3 }),
    circle(72, { class: 'ring-fine' })
  ];
  let start = 0;
  let innerStart = 0;
  for (const group of groups) {
    const share = percent(group.bytes, total);
    const gap = groups.length === 1 ? 0 : Math.min(0.9, share / 4);
    const attributes = {
      transform: 'rotate(-90 120 120)', 'stroke-dasharray': (share - gap) + ' 100',
      'stroke-dashoffset': -start - gap / 2
    };
    rails.push(circle(98, { ...attributes, stroke: group.color, 'stroke-width': 22 }),
      circle(106, { ...attributes, class: 'ring-glint' }));
    start += share;
    if (group.measured) {
      const innerShare = percent(group.bytes, result.measured);
      const innerGap = Math.min(.9, innerShare / 4);
      rails.push(circle(79, { ...attributes, stroke: group.color, 'stroke-width': 5,
        'stroke-dasharray': (innerShare - innerGap) + ' 100', 'stroke-dashoffset': -innerStart - innerGap / 2 }));
      innerStart += innerShare;
    }
  }
  const scope = result.fullVolume ? result.usage.total : result.measured;
  rails.push(circle(72, { stroke: 'var(--accent)', 'stroke-width': 1, opacity: .7,
    transform: 'rotate(-90 120 120)', 'stroke-dasharray': percent(result.measured, scope) + ' 100' }));
  ring.replaceChildren(...rails);
}

function duration(ms) {
  const minutes = Math.floor(ms / 60000);
  return minutes < 1 && ms > 0
    ? translate('underMinute')
    : translate('duration')(formatNumber(Math.floor(minutes / 60)), formatNumber(minutes % 60));
}

function dateLabel(date, options) {
  return new Intl.DateTimeFormat(language(), options).format(date);
}

function renderActivity() {
  const content = $('activity-content');
  const snapshot = activitySnapshot;
  const report = snapshot?.reports[activityDays];
  $('tracking-toggle').textContent = translate(snapshot?.enabled ? 'trackingPause' : 'trackingEnable');
  $('tracking-toggle').disabled = !snapshot?.supported || activityPending;
  $('clear-usage').disabled = !snapshot?.reports[30].ms || activityPending;
  const status = [
    activityError && 'activityError',
    snapshot && !snapshot.supported && 'trackingUnavailable',
    snapshot?.captureError && 'captureError',
    snapshot?.storageError && 'activityStorageError',
    snapshot?.supported && !snapshot.enabled && 'trackingPaused'
  ].filter(Boolean);
  const nodes = status.map(key => element('p', 'notice', translate(key)));
  if (!report?.ms) {
    nodes.push(element('p', 'muted', translate(!snapshot && !activityError ? 'activityLoading' : 'activityEmpty')));
    content.replaceChildren(...nodes);
    return;
  }
  const top = report.apps[0];
  const cards = element('div', 'summary-cards');
  for (const [label, value] of [
    ['activityTotal', duration(report.ms)],
    ['activeDays', formatNumber(report.activeDays)],
    ['averageActiveDay', duration(report.ms / report.activeDays)]
  ]) {
    const card = element('div', 'summary-card');
    card.append(element('span', '', translate(label)), element('strong', '', value));
    cards.append(card);
  }
  nodes.push(cards, element('p', 'muted analytics-copy', translate('activityTop')(
    top.name, formatNumber(percent(top.ms, report.ms), 1), formatNumber(report.apps.length)
  )));
  if (activityDays > 1) {
    const chart = element('div', 'daily-chart');
    chart.setAttribute('role', 'group');
    chart.setAttribute('aria-label', translate('dailyChart'));
    const max = Math.max(...report.timeline.map(day => day.ms));
    for (const day of report.timeline) {
      const date = new Date(day.date + 'T12:00:00');
      const column = element('div', 'daily-column');
      const fill = element('span');
      fill.style.setProperty('--percent', Math.max(3, percent(day.ms, max)) + '%');
      if (!day.ms) fill.classList.add('zero-day');
      const label = dateLabel(date, { month: 'short', day: 'numeric' }) + ' · ' + duration(day.ms);
      column.title = label;
      column.setAttribute('role', 'img');
      column.setAttribute('aria-label', label);
      column.append(fill);
      chart.append(column);
    }
    const chartLabels = element('div', 'chart-labels muted');
    const getDate = day => dateLabel(new Date(day.date + 'T12:00:00'), { month: 'short', day: 'numeric' });
    chartLabels.append(element('span', '', getDate(report.timeline[0])), element('span', '', getDate(report.timeline.at(-1))));
    nodes.push(chart, chartLabels);
  }
  const list = element('ol', 'analytics-list');
  for (const app of report.apps) {
    const row = element('li', 'activity-row');
    const header = element('div', 'category-label');
    const name = element('strong', '', app.name);
    name.dir = 'auto';
    name.title = app.path;
    header.append(name, element('span', 'byte-label', duration(app.ms) + ' · '
      + formatNumber(percent(app.ms, report.ms), 1) + '%'));
    row.append(header, bar(app.ms, report.ms), element('p', 'muted analytics-copy',
      translate('appActivity')(formatNumber(app.days), dateLabel(new Date(app.last), { dateStyle: 'medium', timeStyle: 'short' }))));
    list.append(row);
  }
  nodes.push(list);
  content.replaceChildren(...nodes);
}

const browserNames = { chrome: 'Google Chrome', edge: 'Microsoft Edge', brave: 'Brave', firefox: 'Firefox' };

function recommendationPanel(title, description) {
  const card = element('section', 'panel');
  const header = element('header', 'panel-header');
  const body = element('div', 'visual-content recommendation-body');
  header.append(element('h2', '', title));
  body.append(element('p', 'muted analytics-copy', description));
  card.append(header, body);
  return { card, body };
}

function renderOptimization() {
  const drive = selectedDrive();
  $('optimization-scope').textContent = drive ? (state.result?.location || drive.mount) : '';
  $('optimization-scan').textContent = translate(state.scanning ? 'cancel' : state.result?.depth ? 'scanWhole' : state.result ? 'rescan' : 'scan');
  $('optimization-scan').disabled = !drive || state.busy;
  const target = $('recommendations');
  if (!state.result) {
    target.replaceChildren();
    return;
  }
  const snapshot = activitySnapshot;
  const report = snapshot?.scanRequest === state.request ? snapshot.recommendations : null;
  if (!report) {
    target.replaceChildren(element('p', 'muted', translate(activityError ? 'activityError' : 'activityLoading')));
    return;
  }
  const intro = recommendationPanel(translate('optimizationPlan'), translate('optimizationLead'));
  intro.body.append(element('p', 'muted analytics-copy', translate('optimizationCoverage')(
    duration(report.ms), formatNumber(report.activeDays)
  )));
  if (!snapshot.enabled) intro.body.append(control(translate('openActivity'), () => showPage('activity')));
  const panels = [intro.card];
  for (const cache of report.caches) {
    const browser = browserNames[cache.browser];
    const title = translate('cacheTitle')(browser, bytes(cache.bytes));
    const { card, body } = recommendationPanel(title, cache.ms === null
      ? translate('cacheNoHistory') : translate('cacheHistory')(duration(cache.ms)));
    const shortcut = state.platform === 'darwin' ? '⌘ + ⇧ + Delete' : 'Ctrl + Shift + Delete';
    body.append(element('p', '', translate('cacheInstructions')(browser, shortcut)));
    body.append(element('p', 'muted analytics-copy', translate('cacheEffect')));
    const list = element('ul', 'analytics-list');
    for (const entry of cache.entries) {
      list.append(pathRow(entry, entry.path + ' · ' + translate('fileCount')(formatNumber(entry.count))));
    }
    body.append(list);
    panels.push(card);
  }
  if (report.installs.length) {
    const { card, body } = recommendationPanel(translate('rareApps'), translate('rareAppsLead'));
    for (const entry of report.installs) {
      const section = element('div', 'app-candidate');
      const title = element('h3', '', entry.name + ' · ' + bytes(entry.bytes));
      title.dir = 'auto';
      const directory = element('p', 'muted analytics-copy wrap-path', entry.path);
      directory.dir = 'auto';
      const action = control(translate(entry.action), () => remove(entry), 'quiet-button');
      action.disabled = state.busy;
      section.append(title, directory, element('p', '', translate('rareAppDetail')(duration(entry.ms))),
        element('p', 'muted analytics-copy', translate(entry.action === 'uninstall' ? 'rareWindows' : 'rareMac')), action);
      body.append(section);
    }
    panels.push(card);
  }
  if (!report.caches.length && !report.installs.length) {
    panels.push(recommendationPanel(translate('noCandidates'), translate('noCandidatesDetail')).card);
  }
  if (report.activeDays < 7 || report.ms < 5 * 3600000) {
    intro.body.append(element('p', 'muted analytics-copy', translate('optimizationThreshold')));
  }
  target.replaceChildren(...panels);
}

function renderInsights() {
  if (state.page === 'optimization') renderOptimization();
  if (state.page === 'activity') renderActivity();
}

async function refreshUsage(read = api.usage, action = false) {
  if (activityPending) return;
  const request = ++activityRequest;
  if (action) {
    activityPending = true;
    renderInsights();
  }
  try {
    const snapshot = await read();
    if (request !== activityRequest) return;
    activitySnapshot = snapshot;
    activityError = false;
  } catch {
    if (request === activityRequest) activityError = true;
  } finally {
    if (request === activityRequest) {
      activityPending = false;
      if (!$('recommendations').contains(document.activeElement) || action) renderInsights();
    }
  }
}

function bindInsights() {
  $('optimization-scan').addEventListener('click', () => {
    if (state.scanning) void api.cancel().catch(() => {});
    else void doScan('root');
  });
  $('activity-period').addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    activityDays = Number(button.dataset.days);
    for (const option of $('activity-period').querySelectorAll('button')) {
      option.setAttribute('aria-pressed', String(option === button));
    }
    renderActivity();
  });
  $('tracking-toggle').addEventListener('click', () => void refreshUsage(() => api.tracking(!activitySnapshot.enabled), true));
  $('clear-usage').addEventListener('click', () => void refreshUsage(() => api.clearUsage(language()), true));
  setInterval(() => {
    if (state.page === 'activity' || state.page === 'optimization') void refreshUsage();
  }, 10000);
}
