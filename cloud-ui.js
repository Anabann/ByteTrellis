'use strict';

let cloudDrives = [];
let cloudBusy = false;
let cloudStatus = '';

function cloudErrorKey(error) {
  const message = String(error?.message || '');
  if (message.includes('DAV_AUTH')) return 'cloudAuth';
  if (message.includes('INVALID_DAV') || message.includes('Invalid URL')) return 'cloudInvalid';
  return 'cloudFailed';
}

function renderCloud() {
  $('cloud-status').hidden = !cloudStatus;
  $('cloud-status').textContent = cloudStatus ? translate(cloudStatus) : '';
  $('cloud-folder').disabled = cloudBusy || state.busy;
  $('cloud-submit').disabled = cloudBusy || state.busy;
  $('cloud-connections').hidden = !cloudDrives.length;
  $('cloud-list').replaceChildren(...cloudDrives.map(drive => {
    const row = element('div', 'cloud-row');
    const select = control(drive.name, () => {
      state.cloudId = drive.id;
      setVolume('cloud', drive.id);
    }, 'item-name cloud-choice');
    select.disabled = cloudBusy || state.busy;
    select.setAttribute('aria-pressed', String(state.cloudId === drive.id));
    const description = element('div', 'item-meta');
    const mount = element('span', 'item-type cache-path', drive.mount);
    mount.dir = 'auto';
    description.append(select, mount);
    if (drive.sessionOnly) description.append(element('p', 'muted analytics-copy', translate('cloudSession')));
    const disconnect = control(translate('cloudDisconnect'), () => void editConnections(async () => {
      await api.cloudDisconnect(drive.id);
      cloudDrives = cloudDrives.filter(item => item.id !== drive.id);
      if (state.cloudId === drive.id) {
        state.cloudId = cloudDrives[0]?.id || null;
        if (state.page === 'cloud') setVolume('cloud', state.cloudId);
      }
    }));
    disconnect.disabled = cloudBusy || state.busy;
    row.append(description, disconnect);
    return row;
  }));
}

async function editConnections(action) {
  if (cloudBusy || state.busy) return;
  cloudBusy = true;
  cloudStatus = 'cloudConnecting';
  renderCloud();
  try {
    const newDrive = await action();
    cloudStatus = '';
    if (newDrive) {
      cloudDrives = [...cloudDrives.filter(drive => drive.id !== newDrive.id), newDrive];
      state.cloudId = newDrive.id;
      if (state.page === 'cloud') setVolume('cloud', newDrive.id);
    }
  } catch (error) {
    cloudStatus = cloudErrorKey(error);
  } finally {
    cloudBusy = false;
    renderCloud();
  }
}

function bindCloud() {
  $('cloud-folder').addEventListener('click', () => void editConnections(() => api.cloudFolder()));
  $('cloud-form').addEventListener('submit', event => {
    event.preventDefault();
    const form = event.target;
    const data = Object.fromEntries(new FormData(form));
    form.elements.password.value = '';
    void editConnections(async () => {
      const drive = await api.cloudConnect(data);
      form.reset();
      $('cloud-connect').open = false;
      return drive;
    });
  });
  void api.cloudList().then(drives => {
    cloudDrives = drives;
    state.cloudId = drives[0]?.id || null;
    if (state.page === 'cloud') setVolume('cloud', state.cloudId);
    renderCloud();
  }).catch(() => {
    cloudStatus = 'cloudFailed';
    renderCloud();
  });
}
