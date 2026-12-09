#!/usr/bin/env node
import { promises as fs, existsSync } from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const CONFIG_PATH = path.join(ROOT, 'config.json');
const MEDIA_ROOT = path.join(ROOT, 'media');
const RECORDS_ROOT = path.join(MEDIA_ROOT, 'records');
const MAX_BYTES = 30 * 1024 * 1024;

function safeRecord(record) {
  if (!record || record.v !== 1) { return false; }
  if (typeof record.id !== 'string' || !/^[a-z0-9]{16,64}$/i.test(record.id)) { return false; }
  for (const key of ['photo', 'thumb']) {
    const item = record[key];
    if (!item || typeof item.url !== 'string' || typeof item.iv !== 'string') { return false; }
    try {
      const url = new URL(item.url);
      if (url.protocol !== 'https:') { return false; }
      if (url.hostname === 'litter.catbox.moe') { continue; }
      if (url.hostname === 'ntfy.sh' && url.pathname.startsWith('/file/')) { continue; }
      return false;
    } catch (error) { return false; }
  }
  return Boolean(record.meta && typeof record.meta.iv === 'string' && typeof record.meta.data === 'string');
}

async function atomicWrite(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temporary, data);
  await fs.rename(temporary, file);
}

async function download(url) {
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(120000) });
      if (!response.ok) { throw new Error(`下载失败 ${response.status}`); }
      const declared = Number(response.headers.get('content-length') || 0);
      if (declared > MAX_BYTES) { throw new Error('文件超过 30MB'); }
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length > MAX_BYTES) { throw new Error('文件超过 30MB'); }
      return buffer;
    } catch (error) {
      lastError = error;
      if (attempt < 2) { await new Promise((ready) => setTimeout(ready, 1200 * (attempt + 1))); }
    }
  }
  throw lastError;
}

async function rebuildManifest() {
  await fs.mkdir(RECORDS_ROOT, { recursive: true });
  const entries = await fs.readdir(RECORDS_ROOT, { withFileTypes: true });
  const records = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) { continue; }
    try {
      const record = JSON.parse(await fs.readFile(path.join(RECORDS_ROOT, entry.name), 'utf8'));
      if (record && record.v === 1 && record.id) { records.push(record); }
    } catch (error) {
      console.warn(`跳过损坏记录：${entry.name}`);
    }
  }
  records.sort((left, right) => new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime());
  const manifest = { version: 1, updatedAt: new Date().toISOString(), count: records.length, records };
  await atomicWrite(path.join(MEDIA_ROOT, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return records.length;
}

async function main() {
  const config = JSON.parse(await fs.readFile(CONFIG_PATH, 'utf8'));
  if (!config.topic) { throw new Error('config.json 缺少 topic'); }
  const manifestPath = path.join(MEDIA_ROOT, 'manifest.json');
  const hadManifest = existsSync(manifestPath);
  const endpoint = `${String(config.queueUrl || 'https://ntfy.sh').replace(/\/+$/, '')}/${encodeURIComponent(config.topic)}/json?poll=1&since=72h`;
  const response = await fetch(endpoint, { headers: { 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(90000) });
  if (!response.ok) { throw new Error(`队列读取失败 ${response.status}`); }
  const lines = (await response.text()).split(/\r?\n/).filter(Boolean);
  await fs.mkdir(RECORDS_ROOT, { recursive: true });
  let added = 0;
  let skipped = 0;
  for (const line of lines) {
    let message;
    try { message = JSON.parse(line); } catch (error) { continue; }
    if (message.event !== 'message' || !message.message) { continue; }
    let record;
    try { record = JSON.parse(message.message); } catch (error) { skipped += 1; continue; }
    if (!safeRecord(record)) { skipped += 1; continue; }
    const recordPath = path.join(RECORDS_ROOT, `${record.id}.json`);
    if (existsSync(recordPath)) { skipped += 1; continue; }
    try {
      const photo = await download(record.photo.url);
      const thumb = await download(record.thumb.url);
      await atomicWrite(path.join(RECORDS_ROOT, `${record.id}-photo.bin`), photo);
      await atomicWrite(path.join(RECORDS_ROOT, `${record.id}-thumb.bin`), thumb);
      const archived = {
        ...record,
        photo: { ...record.photo, url: `media/records/${record.id}-photo.bin` },
        thumb: { ...record.thumb, url: `media/records/${record.id}-thumb.bin` },
        archivedAt: new Date().toISOString(),
      };
      await atomicWrite(recordPath, JSON.stringify(archived, null, 2) + '\n');
      added += 1;
    } catch (error) {
      skipped += 1;
      console.warn(`归档失败，保留队列等待重试：${record.id} ${error.message}`);
    }
  }
  const total = added > 0 || !hadManifest
    ? await rebuildManifest()
    : (JSON.parse(await fs.readFile(manifestPath, 'utf8')).count || 0);
  console.log(`归档完成：新增 ${added}，跳过 ${skipped}，相册共 ${total} 条。`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});


