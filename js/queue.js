const MAX_FILE_BYTES = 25 * 1024 * 1024;
const PHOTO_MAX_EDGE = 1600;
const THUMB_MAX_EDGE = 480;

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) { resolve(blob); } else { reject(new Error('照片压缩失败')); }
    }, type, quality);
  });
}

function drawToCanvas(bitmap, maxEdge) {
  const ratio = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * ratio));
  const height = Math.max(1, Math.round(bitmap.height * ratio));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { alpha: false });
  context.fillStyle = '#f7f1e7';
  context.fillRect(0, 0, width, height);
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  context.drawImage(bitmap, 0, 0, width, height);
  return { canvas, width, height };
}

async function decodeImage(file) {
  if ('createImageBitmap' in window) {
    try {
      return await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch (error) {
      // Fall through to the <img> decoder for browsers with partial bitmap support.
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.decoding = 'async';
    image.src = url;
    await image.decode();
    return image;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function preparePhoto(file) {
  if (!file || !String(file.type || '').startsWith('image/')) {
    throw new Error('请选择一张图片');
  }
  if (file.size > MAX_FILE_BYTES) {
    throw new Error('这张照片超过 25MB，请先在手机相册里压缩');
  }
  const source = await decodeImage(file);
  const large = drawToCanvas(source, PHOTO_MAX_EDGE);
  const small = drawToCanvas(source, THUMB_MAX_EDGE);
  if (typeof source.close === 'function') { source.close(); }
  const photoBlob = await canvasToBlob(large.canvas, 'image/jpeg', 0.82);
  const thumbBlob = await canvasToBlob(small.canvas, 'image/jpeg', 0.78);
  return {
    photoBlob,
    thumbBlob,
    width: large.width,
    height: large.height,
    originalName: file.name || 'memory.jpg',
  };
}

export function uploadEncryptedBlob(blob, config, onProgress = () => {}, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const endpoint = config.uploadUrl || 'https://litterbox.catbox.moe/resources/internals/api.php';
    const form = new FormData();
    form.append('reqtype', 'fileupload');
    form.append('time', '72h');
    form.append('fileToUpload', blob, `${crypto.randomUUID()}.bin`);
    const request = new XMLHttpRequest();
    request.open('POST', endpoint, true);
    request.timeout = timeoutMs;
    request.upload.addEventListener('progress', (event) => {
      if (event.lengthComputable) {
        onProgress(Math.min(1, event.loaded / event.total));
      }
    });
    request.addEventListener('load', () => {
      const text = String(request.responseText || '').trim();
      if (request.status >= 200 && request.status < 300 && /^https:\/\/litter\.catbox\.moe\/[A-Za-z0-9._-]+$/.test(text)) {
        resolve(text);
        return;
      }
      reject(new Error(`猫箱通道返回 ${request.status}`));
    });
    request.addEventListener('error', () => reject(new Error('猫箱通道无法连接')));
    request.addEventListener('timeout', () => reject(new Error('猫箱通道超时')));
    request.send(form);
  });
}

export async function uploadEncryptedBlobToNtfy(blob, config) {
  const queueUrl = String(config.queueUrl || 'https://ntfy.sh').replace(/\/+$/, '');
  const topic = String(config.topic || '').trim();
  if (!topic) { throw new Error('相册队列未配置'); }
  const response = await fetch(`${queueUrl}/${encodeURIComponent(topic)}`, {
    method: 'PUT',
    headers: {
      'Filename': `${crypto.randomUUID()}.bin`,
      'Content-Type': 'application/octet-stream',
      'Cache-Control': 'no-cache',
    },
    body: blob,
  });
  if (!response.ok) { throw new Error(`备用通道返回 ${response.status}`); }
  const payload = await response.json();
  const url = payload && payload.attachment && payload.attachment.url;
  if (!/^https:\/\/ntfy\.sh\/file\/[A-Za-z0-9._-]+$/.test(String(url || ''))) {
    throw new Error('备用通道没有返回文件地址');
  }
  return url;
}

export async function uploadEncryptedBlobWithFallback(blob, config, onProgress = () => {}) {
  let primaryError = null;
  try {
    const url = await uploadEncryptedBlob(blob, config, onProgress, 25000);
    return { url, transport: 'litterbox' };
  } catch (error) {
    primaryError = error;
  }
  onProgress(1);
  try {
    const url = await uploadEncryptedBlobToNtfy(blob, config);
    return { url, transport: 'ntfy' };
  } catch (fallbackError) {
    throw new Error(`两条上传通道都失败：${primaryError.message}；${fallbackError.message}`);
  }
}

export async function publishQueue(record, config) {
  const queueUrl = String(config.queueUrl || 'https://ntfy.sh').replace(/\/+$/, '');
  const topic = String(config.topic || '').trim();
  if (!topic) { throw new Error('相册队列未配置'); }
  const response = await fetch(`${queueUrl}/${encodeURIComponent(topic)}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Title': 'youyou-memory',
      'Tags': 'framed_picture',
      'Cache-Control': 'no-cache',
    },
    body: JSON.stringify(record),
  });
  if (!response.ok) {
    throw new Error(`投递失败（${response.status}）`);
  }
  return response.json().catch(() => ({}));
}

export function makeRecord({ photo, thumb, meta }) {
  const id = `${Date.now().toString(36)}${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`;
  return {
    v: 1,
    id,
    createdAt: new Date().toISOString(),
    photo,
    thumb,
    meta,
  };
}

export function pendingRecordsKey() { return 'youyou_pending_records_v1'; }

export function readPendingRecords() {
  try {
    const raw = sessionStorage.getItem(pendingRecordsKey());
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch (error) {
    return [];
  }
}

export function writePendingRecords(records) {
  try {
    sessionStorage.setItem(pendingRecordsKey(), JSON.stringify(records.slice(0, 12)));
  } catch (error) {
    // A full session store must not block a successful upload.
  }
}

export function addPendingRecord(record) {
  const current = readPendingRecords().filter((item) => item.id !== record.id);
  writePendingRecords([record, ...current]);
}
