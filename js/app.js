import {
  base64ToBytes,
  bytesToBase64,
  decryptBytes,
  decryptJson,
  encryptBytes,
  encryptJson,
  importAesKey,
  loginWithPassword,
} from './crypto.js?v=a5998b33b5d8';
import {
  addPendingRecord,
  makeRecord,
  preparePhoto,
  publishQueue,
  readPendingRecords,
  uploadEncryptedBlobWithFallback,
} from './queue.js?v=a5998b33b5d8';

const SESSION_KEY = 'youyou_session_v1';
const MAX_STORY = 500;
const MAX_AUTHOR = 20;
const MAX_EVENT = 30;

const byId = (id) => document.getElementById(id);
const state = {
  config: null,
  albumKey: null,
  albumRaw: null,
  records: [],
  selectedFile: null,
  previewUrl: '',
  currentRecord: null,
  submitting: false,
  syncing: false,
  toastTimer: 0,
  objectUrls: new Set(),
  observer: null,
};

let syncTimer = 0;

const dom = {};

function cacheDom() {
  const ids = [
    'loginView', 'loginForm', 'passcode', 'loginError', 'loginBtn',
    'memoryApp', 'siteHeader', 'refreshBtn', 'openUploadBtn', 'heroUploadBtn',
    'featuredSection', 'featuredCard', 'featuredDate', 'wall', 'wallTitle',
    'searchInput', 'eventFilter', 'galleryGrid', 'emptyWall', 'noMatch',
    'clearFilterBtn', 'timelineList', 'statMemories', 'statFriends', 'statDays',
    'uploadDialog', 'uploadForm', 'uploadTitle', 'closeUploadBtn', 'photoDrop',
    'photoInput', 'dropPlaceholder', 'photoPreview', 'changePhoto', 'authorInput',
    'eventInput', 'storyInput', 'storyCount', 'uploadError', 'uploadProgress',
    'progressLabel', 'progressPercent', 'progressFill', 'uploadSubmitBtn',
    'detailDialog', 'detailLoading', 'detailImage', 'detailEvent', 'detailAuthor',
    'detailDate', 'detailStory', 'downloadPhotoBtn', 'closeDetailBtn', 'toast', 'lockBtn',
  ];
  for (const id of ids) { dom[id] = byId(id); }
}

function setText(element, value) {
  if (element) { element.textContent = value == null ? '' : String(value); }
}

function showToast(message, duration = 3200) {
  window.clearTimeout(state.toastTimer);
  setText(dom.toast, message);
  dom.toast.classList.add('show');
  state.toastTimer = window.setTimeout(() => dom.toast.classList.remove('show'), duration);
}

function setError(element, message) {
  if (!element) { return; }
  element.textContent = message || '';
}

function showDialog(dialog) {
  if (!dialog) { return; }
  if (typeof dialog.showModal === 'function') {
    if (!dialog.open) { dialog.showModal(); }
  } else {
    dialog.setAttribute('open', '');
  }
}

function hideDialog(dialog) {
  if (!dialog) { return; }
  if (typeof dialog.close === 'function') {
    if (dialog.open) { dialog.close(); }
  } else {
    dialog.removeAttribute('open');
  }
}

function formatDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) { return '日期未记'; }
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: 'long', day: 'numeric',
  }).format(date);
}

function formatShortDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) { return ''; }
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date).replaceAll('/', '.');
}

function monthKey(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) { return '日期未记'; }
  return `${date.getFullYear()}年${date.getMonth() + 1}月`;
}

function createEl(tag, className, text) {
  const element = document.createElement(tag);
  if (className) { element.className = className; }
  if (text != null) { element.textContent = String(text); }
  return element;
}

function rememberObjectUrl(url) {
  if (url) { state.objectUrls.add(url); }
  return url;
}

function revokeObjectUrls() {
  for (const url of state.objectUrls) {
    URL.revokeObjectURL(url);
  }
  state.objectUrls.clear();
}

function clearElement(element) {
  while (element && element.firstChild) { element.removeChild(element.firstChild); }
}

function isSafeMediaUrl(value) {
  if (typeof value !== 'string' || !value) { return false; }
  if (/^media\/records\/[a-z0-9-]+\.(bin|json)$/i.test(value)) { return true; }
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') { return false; }
    if (url.hostname === 'litter.catbox.moe') { return true; }
    return url.hostname === 'ntfy.sh' && url.pathname.startsWith('/file/');
  } catch (error) {
    return false;
  }
}

function validRecord(record) {
  return Boolean(
    record
    && record.v === 1
    && typeof record.id === 'string'
    && record.id.length >= 12
    && record.meta && record.meta.iv && record.meta.data
    && record.photo && record.photo.url && record.photo.iv
    && record.thumb && record.thumb.url && record.thumb.iv
    && isSafeMediaUrl(record.photo.url)
    && isSafeMediaUrl(record.thumb.url),
  );
}

async function fetchQueueRecords() {
  const queueUrl = String(state.config && state.config.queueUrl || '').replace(/\/+$/, '');
  const topic = String(state.config && state.config.topic || '').trim();
  if (!queueUrl || !topic) { return []; }
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 8000);
  let text = '';
  try {
    const response = await fetch(`${queueUrl}/${encodeURIComponent(topic)}/json?poll=1&since=24h`, {
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!response.ok) { throw new Error(`云端队列读取失败（${response.status}）`); }
    text = await response.text();
  } finally {
    window.clearTimeout(timer);
  }
  const records = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) { continue; }
    let message;
    try { message = JSON.parse(line); } catch (error) { continue; }
    if (message.event !== 'message' || !message.message) { continue; }
    let record;
    try { record = JSON.parse(message.message); } catch (error) { continue; }
    if (validRecord(record)) { records.push({ ...record, _live: true }); }
  }
  return records;
}

async function fetchJson(url) {
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok) { throw new Error(`读取失败（${response.status}）`); }
  return response.json();
}

async function loadConfig() {
  try {
    state.config = await fetchJson('config.json?t=' + Date.now());
    if (!state.config || !state.config.topic || !state.config.wrappedKey) {
      throw new Error('相册配置不完整');
    }
    const saved = sessionStorage.getItem(SESSION_KEY);
    if (saved) {
      try {
        const session = JSON.parse(saved);
        if (session.expires > Date.now() && session.key) {
          const raw = base64ToBytes(session.key);
          state.albumRaw = raw;
          state.albumKey = await importAesKey(raw);
          await enterApp();
          return;
        }
      } catch (error) {
        sessionStorage.removeItem(SESSION_KEY);
      }
    }
    dom.loginView.hidden = false;
    dom.memoryApp.hidden = true;
  } catch (error) {
    setError(dom.loginError, error.message || '相册配置读取失败，请刷新重试');
    dom.loginView.hidden = false;
    dom.memoryApp.hidden = true;
  }
}

async function handleLogin(event) {
  event.preventDefault();
  const password = String(dom.passcode.value || '').trim();
  setError(dom.loginError, '');
  if (!/^\d{6}$/.test(password)) {
    setError(dom.loginError, '请输入六位数字暗号');
    dom.passcode.focus();
    return;
  }
  dom.loginBtn.disabled = true;
  dom.loginBtn.setAttribute('aria-busy', 'true');
  try {
    const result = await loginWithPassword(password, state.config);
    state.albumKey = result.albumKey;
    state.albumRaw = result.albumRaw;
    sessionStorage.setItem(SESSION_KEY, JSON.stringify({
      key: bytesToBase64(result.albumRaw),
      expires: Date.now() + 8 * 60 * 60 * 1000,
    }));
    dom.passcode.value = '';
    await enterApp();
  } catch (error) {
    setError(dom.loginError, error.message || '暗号不对，再想想');
    dom.passcode.select();
  } finally {
    dom.loginBtn.disabled = false;
    dom.loginBtn.removeAttribute('aria-busy');
  }
}

async function enterApp() {
  dom.loginView.hidden = true;
  dom.memoryApp.hidden = false;
  window.scrollTo({ top: 0, behavior: 'auto' });
  await loadRecords();
}

function lockAlbum() {
  sessionStorage.removeItem(SESSION_KEY);
  state.albumKey = null;
  state.albumRaw = null;
  state.records = [];
  state.currentRecord = null;
  revokeObjectUrls();
  if (state.observer) { state.observer.disconnect(); }
  hideDialog(dom.uploadDialog);
  hideDialog(dom.detailDialog);
  dom.memoryApp.hidden = true;
  dom.loginView.hidden = false;
  setError(dom.loginError, '');
  dom.passcode.value = '';
  dom.passcode.focus();
}

async function decryptRecordMeta(record) {
  try {
    const meta = await decryptJson(record.meta, state.albumKey);
    return {
      ...record,
      _meta: {
        author: String(meta.author || '朋友').slice(0, MAX_AUTHOR),
        event: String(meta.event || '').slice(0, MAX_EVENT),
        story: String(meta.story || '').slice(0, MAX_STORY),
        createdAt: meta.createdAt || record.createdAt,
      },
    };
  } catch (error) {
    return {
      ...record,
      _broken: true,
      _meta: {
        author: '无法解密',
        event: '',
        story: '这一页暂时打不开，可能是相册暗号已经更换。',
        createdAt: record.createdAt,
      },
    };
  }
}

async function loadRecords({ silent = false } = {}) {
  try {
    const manifest = await fetchJson(`media/manifest.json?t=${Date.now()}`);
    const published = Array.isArray(manifest.records) ? manifest.records.filter(validRecord) : [];
    const pending = readPendingRecords().filter(validRecord).map((record) => ({ ...record, _pending: true }));
    const baseMap = new Map();
    for (const record of pending) { baseMap.set(record.id, record); }
    for (const record of published) { baseMap.set(record.id, record); }
    const baseRecords = [...baseMap.values()].sort((left, right) => (
      new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime()
    ));
    state.records = await Promise.all(baseRecords.map(decryptRecordMeta));
    renderAll();

    let live = [];
    try {
      live = await fetchQueueRecords();
    } catch (error) {
      if (!silent) { console.warn(error.message); }
    }
    if (!live.some((record) => !baseMap.has(record.id))) { return; }
    const merged = new Map(baseMap);
    for (const record of live) { merged.set(record.id, record); }
    for (const record of pending) { merged.set(record.id, record); }
    for (const record of published) { merged.set(record.id, record); }
    const mergedRecords = [...merged.values()].sort((left, right) => (
      new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime()
    ));
    state.records = await Promise.all(mergedRecords.map(decryptRecordMeta));
    renderAll();
  } catch (error) {
    state.records = [];
    renderAll();
    if (!silent) { showToast(`照片墙读取失败：${error.message}`, 5000); }
  }
}

async function syncLive() {
  if (!state.albumKey || state.syncing || document.hidden) { return; }
  state.syncing = true;
  try {
    await loadRecords({ silent: true });
  } finally {
    state.syncing = false;
  }
}

function startLiveSync() {
  if (syncTimer) { return; }
  syncTimer = window.setInterval(syncLive, 30000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) { syncLive(); }
  });
}

function renderAll() {
  renderStats();
  renderFeatured();
  renderGallery();
  renderTimeline();
  rebuildEventFilter();
  applyFilters();
}

function renderStats() {
  const authors = new Set();
  const days = new Set();
  for (const record of state.records) {
    const meta = record._meta || {};
    if (meta.author && meta.author !== '无法解密') { authors.add(meta.author); }
    const date = new Date(meta.createdAt || record.createdAt);
    if (!Number.isNaN(date.getTime())) {
      days.add(`${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`);
    }
  }
  setText(dom.statMemories, state.records.length);
  setText(dom.statFriends, authors.size);
  setText(dom.statDays, days.size);
}

function renderFeatured() {
  clearElement(dom.featuredCard);
  const record = state.records[0];
  if (!record) {
    dom.featuredSection.hidden = true;
    return;
  }
  dom.featuredSection.hidden = false;
  setText(dom.featuredDate, formatDate(record._meta.createdAt));
  const photoWrap = createEl('div', 'featured-photo');
  const image = document.createElement('img');
  image.alt = `${record._meta.author} 分享的照片`;
  image.dataset.recordId = record.id;
  image.dataset.kind = 'thumb';
  photoWrap.append(image);
  const copy = createEl('div', 'featured-copy');
  copy.append(createEl('p', 'section-kicker', record._pending ? 'JUST ADDED' : 'LATEST MEMORY'));
  copy.append(createEl('h3', null, record._meta.event || '今天，我们在一起'));
  copy.append(createEl('p', null, record._meta.story || '这一页只留下了一张照片。'));
  const meta = createEl('div', 'featured-meta');
  meta.append(createEl('span', null, `by ${record._meta.author}`));
  meta.append(createEl('span', null, formatShortDate(record._meta.createdAt)));
  copy.append(meta);
  dom.featuredCard.append(photoWrap, copy);
  dom.featuredCard.onclick = () => openDetail(record);
  dom.featuredCard.onkeydown = (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openDetail(record);
    }
  };
  dom.featuredCard.tabIndex = 0;
  observeImage(image, record, 'thumb');
}

function ratioFromRecord(record) {
  const width = Number(record.photo && record.photo.width);
  const height = Number(record.photo && record.photo.height);
  if (width > 0 && height > 0) { return `${width} / ${height}`; }
  return '1 / 1';
}

function renderGallery() {
  clearElement(dom.galleryGrid);
  if (!state.records.length) {
    dom.emptyWall.hidden = false;
    dom.noMatch.hidden = true;
    return;
  }
  dom.emptyWall.hidden = true;
  dom.noMatch.hidden = true;
  for (const record of state.records) {
    const card = createEl('article', 'memory-card');
    card.dataset.recordId = record.id;
    card.dataset.search = `${record._meta.author} ${record._meta.event} ${record._meta.story}`.toLowerCase();
    card.dataset.event = record._meta.event || '';
    card.style.setProperty('--ratio', ratioFromRecord(record));
    const photo = createEl('div', 'memory-photo');
    const loading = createEl('span', 'photo-loading', record._pending ? '刚刚放进相册…' : '正在翻开…');
    const image = document.createElement('img');
    image.alt = `${record._meta.author} 分享的照片`;
    image.loading = 'lazy';
    image.dataset.recordId = record.id;
    image.dataset.kind = 'thumb';
    photo.append(loading, image);
    const body = createEl('div', 'memory-body');
    const authorRow = createEl('div', 'memory-author-row');
    authorRow.append(createEl('strong', 'memory-author', record._meta.author));
    authorRow.append(createEl('time', 'memory-date', formatShortDate(record._meta.createdAt)));
    body.append(authorRow);
    body.append(createEl('p', 'memory-text', record._meta.story));
    if (record._meta.event) { body.append(createEl('span', 'memory-event', record._meta.event)); }
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'memory-open';
    open.setAttribute('aria-label', `打开 ${record._meta.author} 的照片`);
    open.addEventListener('click', () => openDetail(record));
    card.append(photo, body, open);
    dom.galleryGrid.append(card);
    observeImage(image, record, 'thumb');
  }
  setupObserver();
}

function renderTimeline() {
  clearElement(dom.timelineList);
  if (!state.records.length) {
    dom.timelineList.append(createEl('p', 'timeline-empty', '时间线还空着，等第一页记忆。'));
    return;
  }
  const grouped = new Map();
  for (const record of state.records) {
    const key = monthKey(record._meta.createdAt);
    if (!grouped.has(key)) { grouped.set(key, []); }
    grouped.get(key).push(record);
  }
  for (const [month, records] of grouped) {
    const section = createEl('section', 'timeline-month');
    section.append(createEl('h3', null, month));
    const items = createEl('div', 'timeline-items');
    for (const record of records) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'timeline-item';
      const image = document.createElement('img');
      image.className = 'timeline-thumb';
      image.alt = '';
      image.loading = 'lazy';
      image.dataset.recordId = record.id;
      image.dataset.kind = 'thumb';
      const copy = createEl('div');
      copy.append(createEl('strong', null, record._meta.event || record._meta.author));
      copy.append(createEl('span', null, record._meta.story));
      const time = createEl('time', null, formatShortDate(record._meta.createdAt));
      button.append(image, copy, time);
      button.addEventListener('click', () => openDetail(record));
      items.append(button);
      observeImage(image, record, 'thumb');
    }
    section.append(items);
    dom.timelineList.append(section);
  }
  setupObserver();
}

function rebuildEventFilter() {
  const selected = dom.eventFilter.value;
  clearElement(dom.eventFilter);
  dom.eventFilter.append(new Option('所有聚会', ''));
  const events = [...new Set(state.records.map((record) => record._meta.event).filter(Boolean))]
    .sort((left, right) => left.localeCompare(right, 'zh-CN'));
  for (const event of events) { dom.eventFilter.append(new Option(event, event)); }
  if (events.includes(selected)) { dom.eventFilter.value = selected; }
}

function applyFilters() {
  if (!state.records.length) { return; }
  const term = String(dom.searchInput.value || '').trim().toLowerCase();
  const event = String(dom.eventFilter.value || '');
  let visible = 0;
  for (const card of dom.galleryGrid.querySelectorAll('.memory-card')) {
    const matchesTerm = !term || String(card.dataset.search || '').includes(term);
    const matchesEvent = !event || card.dataset.event === event;
    const show = matchesTerm && matchesEvent;
    card.hidden = !show;
    if (show) { visible += 1; }
  }
  dom.noMatch.hidden = visible !== 0;
  dom.emptyWall.hidden = true;
}

function setupObserver() {
  if (!('IntersectionObserver' in window)) {
    for (const image of document.querySelectorAll('img[data-record-id]:not([src])')) {
      const record = state.records.find((item) => item.id === image.dataset.recordId);
      if (record) { loadCardImage(image, record, image.dataset.kind); }
    }
    return;
  }
  if (!state.observer) {
    state.observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) { continue; }
        const image = entry.target;
        state.observer.unobserve(image);
        const record = state.records.find((item) => item.id === image.dataset.recordId);
        if (record) { loadCardImage(image, record, image.dataset.kind); }
      }
    }, { rootMargin: '240px 0px' });
  }
  for (const image of document.querySelectorAll('img[data-record-id]:not([src])')) {
    state.observer.observe(image);
  }
}

function observeImage(image, record, kind) {
  image.dataset.recordId = record.id;
  image.dataset.kind = kind;
  setupObserver();
}

async function fetchEncryptedPayload(payload) {
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(payload.url, { cache: 'no-store' });
      if (!response.ok) { throw new Error(`照片读取失败（${response.status}）`); }
      const body = await response.text();
      let data = body;
      try {
        const parsed = JSON.parse(body);
        data = parsed.data;
      } catch (error) {
        // Keep compatibility with a raw base64 payload.
      }
      if (!data) { throw new Error('照片数据不完整'); }
      return await decryptBytes({ iv: payload.iv, data }, state.albumKey);
    } catch (error) {
      lastError = error;
      if (attempt < 2) {
        await new Promise((ready) => setTimeout(ready, 700 * (attempt + 1)));
      }
    }
  }
  throw lastError || new Error('照片读取失败');
}

async function loadCardImage(image, record, kind) {
  if (!image || image.dataset.loaded === '1') { return; }
  image.dataset.loaded = '1';
  const payload = kind === 'photo' ? record.photo : record.thumb;
  try {
    const bytes = await fetchEncryptedPayload(payload);
    const url = rememberObjectUrl(URL.createObjectURL(new Blob([bytes], { type: payload.type || 'image/jpeg' })));
    image.src = url;
    const card = image.closest('.memory-card');
    const loading = card && card.querySelector('.photo-loading');
    if (loading) { loading.remove(); }
    image.addEventListener('load', () => image.removeAttribute('data-failed'), { once: true });
  } catch (error) {
    image.dataset.loaded = '0';
    image.alt = '这张照片暂时打不开';
    const card = image.closest('.memory-card');
    const loading = card && card.querySelector('.photo-loading');
    if (loading) { loading.textContent = '这张照片暂时打不开'; }
  }
}

function openDetail(record) {
  if (!record) { return; }
  state.currentRecord = record;
  setText(dom.detailEvent, record._meta.event || 'OUR MEMORY');
  setText(dom.detailAuthor, record._meta.author);
  setText(dom.detailDate, formatDate(record._meta.createdAt));
  setText(dom.detailStory, record._meta.story);
  dom.detailLoading.hidden = false;
  setText(dom.detailLoading, '正在翻开这一页…');
  dom.detailImage.hidden = true;
  dom.detailImage.removeAttribute('src');
  showDialog(dom.detailDialog);
  loadDetailImage(record);
}

async function loadDetailImage(record) {
  try {
    const bytes = await fetchEncryptedPayload(record.photo);
    const url = rememberObjectUrl(URL.createObjectURL(new Blob([bytes], { type: record.photo.type || 'image/jpeg' })));
    dom.detailImage.src = url;
    dom.detailImage.alt = `${record._meta.author} 分享的照片`;
    dom.detailImage.hidden = false;
    dom.detailLoading.hidden = true;
  } catch (error) {
    dom.detailImage.hidden = true;
    dom.detailLoading.hidden = false;
    setText(dom.detailLoading, '这张照片暂时打不开，请稍后再试。');
  }
}

async function downloadCurrentPhoto() {
  const record = state.currentRecord;
  if (!record) { return; }
  dom.downloadPhotoBtn.disabled = true;
  try {
    const bytes = await fetchEncryptedPayload(record.photo);
    const url = rememberObjectUrl(URL.createObjectURL(new Blob([bytes], { type: record.photo.type || 'image/jpeg' })));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `友友圈圈-${formatShortDate(record._meta.createdAt) || '记忆'}.jpg`;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    showToast('照片已保存到你的下载目录');
  } catch (error) {
    showToast('保存失败，请稍后再试');
  } finally {
    dom.downloadPhotoBtn.disabled = false;
  }
}

function validateUpload(author, eventName, story) {
  if (!state.selectedFile) { return '先选一张今天的照片'; }
  if (!author) { return '写一下怎么称呼你'; }
  if (author.length > MAX_AUTHOR) { return `称呼最多 ${MAX_AUTHOR} 个字`; }
  if (eventName.length > MAX_EVENT) { return `聚会名称最多 ${MAX_EVENT} 个字`; }
  if (!story) { return '写一句那天想留下的话'; }
  if (story.length > MAX_STORY) { return `文字最多 ${MAX_STORY} 个字`; }
  return '';
}

function setProgress(label, percent) {
  dom.progressLabel.textContent = label;
  const value = Math.max(0, Math.min(100, Math.round(percent)));
  dom.progressPercent.textContent = `${value}%`;
  dom.progressFill.style.width = `${value}%`;
  dom.uploadProgress.hidden = false;
}

function resetUploadForm() {
  dom.uploadForm.reset();
  state.selectedFile = null;
  if (state.previewUrl) { URL.revokeObjectURL(state.previewUrl); }
  state.previewUrl = '';
  dom.photoPreview.removeAttribute('src');
  dom.photoPreview.hidden = true;
  dom.dropPlaceholder.hidden = false;
  dom.changePhoto.hidden = true;
  setProgress('正在整理照片', 0);
  dom.uploadProgress.hidden = true;
  dom.uploadSubmitBtn.disabled = false;
  setError(dom.uploadError, '');
  setText(dom.storyCount, '0/500');
}

function openUpload() {
  if (!state.albumKey) { return; }
  resetUploadForm();
  showDialog(dom.uploadDialog);
  window.setTimeout(() => dom.authorInput.focus(), 30);
}

function selectFile(file) {
  setError(dom.uploadError, '');
  if (!file) { return; }
  if (!String(file.type || '').startsWith('image/')) {
    setError(dom.uploadError, '请选择照片文件');
    return;
  }
  if (file.size > 25 * 1024 * 1024) {
    setError(dom.uploadError, '这张照片超过 25MB，请先在手机相册里压缩');
    return;
  }
  state.selectedFile = file;
  if (state.previewUrl) { URL.revokeObjectURL(state.previewUrl); }
  state.previewUrl = URL.createObjectURL(file);
  dom.photoPreview.src = state.previewUrl;
  dom.photoPreview.hidden = false;
  dom.dropPlaceholder.hidden = true;
  dom.changePhoto.hidden = false;
}

async function handleUpload(event) {
  event.preventDefault();
  if (state.submitting) { return; }
  const author = String(dom.authorInput.value || '').trim().replace(/\s+/g, ' ');
  const eventName = String(dom.eventInput.value || '').trim().replace(/\s+/g, ' ');
  const story = String(dom.storyInput.value || '').trim();
  const validation = validateUpload(author, eventName, story);
  if (validation) {
    setError(dom.uploadError, validation);
    return;
  }
  state.submitting = true;
  dom.uploadSubmitBtn.disabled = true;
  setError(dom.uploadError, '');
  try {
    setProgress('正在整理照片', 5);
    const prepared = await preparePhoto(state.selectedFile);
    setProgress('正在给照片上锁', 18);
    const encryptedPhoto = await encryptBytes(await prepared.photoBlob.arrayBuffer(), state.albumKey);
    const encryptedThumb = await encryptBytes(await prepared.thumbBlob.arrayBuffer(), state.albumKey);
    const meta = {
      author,
      event: eventName,
      story,
      createdAt: new Date().toISOString(),
    };
    const encryptedMeta = await encryptJson(meta, state.albumKey);
    setProgress('正在上传照片', 28);
    const photoFile = new Blob([JSON.stringify({ data: encryptedPhoto.data })], { type: 'application/json' });
    const thumbFile = new Blob([JSON.stringify({ data: encryptedThumb.data })], { type: 'application/json' });
    const photoUpload = await uploadEncryptedBlobWithFallback(photoFile, state.config, (fraction) => {
      setProgress('正在上传照片', 30 + fraction * 34);
    });
    let thumbUrl = photoUpload.url;
    let thumbIv = encryptedPhoto.iv;
    if (photoUpload.transport === 'litterbox') {
      try {
        const thumbUpload = await uploadEncryptedBlobWithFallback(thumbFile, state.config, (fraction) => {
          setProgress('正在上传缩略图', 64 + fraction * 12);
        });
        thumbUrl = thumbUpload.url;
        thumbIv = encryptedThumb.iv;
      } catch (error) {
        setProgress('缩略图改用原图代替', 76);
      }
    } else {
      setProgress('备用通道已接住照片', 76);
    }
    const rawRecord = makeRecord({
      photo: {
        url: photoUpload.url,
        iv: encryptedPhoto.iv,
        type: 'image/jpeg',
        width: prepared.width,
        height: prepared.height,
      },
      thumb: {
        url: thumbUrl,
        iv: thumbIv,
        type: 'image/jpeg',
      },
      meta: encryptedMeta,
    });
    setProgress('正在放进照片墙', 82);
    await publishQueue(rawRecord, state.config);
    addPendingRecord(rawRecord);
    setProgress('已经排进相册', 100);
    const uiRecord = { ...rawRecord, _meta: meta, _pending: true };
    state.records = [uiRecord, ...state.records.filter((item) => item.id !== rawRecord.id)];
    renderAll();
    hideDialog(dom.uploadDialog);
    resetUploadForm();
    showToast('已经放进相册，通常 1–3 分钟后所有设备都能看到', 4800);
  } catch (error) {
    setError(dom.uploadError, error.message || '上传失败，请稍后再试');
    setProgress('上传没有完成', 0);
    dom.uploadSubmitBtn.disabled = false;
  } finally {
    state.submitting = false;
    if (dom.uploadError.textContent) { dom.uploadSubmitBtn.disabled = false; }
  }
}

function bindEvents() {
  dom.loginForm.addEventListener('submit', handleLogin);
  dom.passcode.addEventListener('input', () => {
    dom.passcode.value = dom.passcode.value.replace(/\D/g, '').slice(0, 6);
    setError(dom.loginError, '');
  });
  dom.lockBtn.addEventListener('click', lockAlbum);
  dom.openUploadBtn.addEventListener('click', openUpload);
  dom.heroUploadBtn.addEventListener('click', openUpload);
  dom.refreshBtn.addEventListener('click', async () => {
    dom.refreshBtn.disabled = true;
    try {
      await loadRecords();
      showToast('照片墙已刷新');
    } finally {
      dom.refreshBtn.disabled = false;
    }
  });
  document.querySelectorAll('[data-open-upload]').forEach((button) => {
    button.addEventListener('click', openUpload);
  });
  dom.searchInput.addEventListener('input', applyFilters);
  dom.eventFilter.addEventListener('change', applyFilters);
  dom.clearFilterBtn.addEventListener('click', () => {
    dom.searchInput.value = '';
    dom.eventFilter.value = '';
    applyFilters();
  });
  dom.closeUploadBtn.addEventListener('click', () => hideDialog(dom.uploadDialog));
  dom.uploadDialog.addEventListener('cancel', (event) => {
    if (state.submitting) { event.preventDefault(); }
  });
  dom.uploadForm.addEventListener('submit', handleUpload);
  dom.storyInput.addEventListener('input', () => {
    setText(dom.storyCount, `${dom.storyInput.value.length}/500`);
  });
  dom.photoInput.addEventListener('change', () => selectFile(dom.photoInput.files && dom.photoInput.files[0]));
  dom.photoDrop.addEventListener('dragover', (event) => {
    event.preventDefault();
    dom.photoDrop.classList.add('dragging');
  });
  dom.photoDrop.addEventListener('dragleave', () => dom.photoDrop.classList.remove('dragging'));
  dom.photoDrop.addEventListener('drop', (event) => {
    event.preventDefault();
    dom.photoDrop.classList.remove('dragging');
    selectFile(event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0]);
  });
  dom.closeDetailBtn.addEventListener('click', () => hideDialog(dom.detailDialog));
  dom.downloadPhotoBtn.addEventListener('click', downloadCurrentPhoto);
  dom.detailDialog.addEventListener('cancel', () => {
    dom.detailImage.removeAttribute('src');
  });
  window.addEventListener('scroll', () => {
    dom.siteHeader.classList.toggle('is-scrolled', window.scrollY > 12);
  }, { passive: true });
  window.addEventListener('beforeunload', () => revokeObjectUrls());
}

async function boot() {
  cacheDom();
  bindEvents();
  startLiveSync();
  await loadConfig();
}

boot();





