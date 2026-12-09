const encoder = new TextEncoder();
const decoder = new TextDecoder();
const LOGIN_CONTEXT = 'youyou-circle-login-v1';

export const DEFAULT_ITERATIONS = 310000;

export function bytesToBase64(value) {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

export function base64ToBytes(value) {
  const binary = atob(String(value || ''));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

export function randomBytes(length) {
  return crypto.getRandomValues(new Uint8Array(length));
}

async function importPasswordBits(password, salt, iterations) {
  const material = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  return new Uint8Array(await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: base64ToBytes(salt),
      iterations,
      hash: 'SHA-256',
    },
    material,
    256,
  ));
}

export async function importAesKey(raw) {
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export async function passwordVerifier(password, salt, iterations) {
  const bits = await importPasswordBits(password, salt, iterations);
  const hmacKey = await crypto.subtle.importKey(
    'raw',
    bits,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', hmacKey, encoder.encode(LOGIN_CONTEXT));
  return { bits, verifier: bytesToBase64(new Uint8Array(signature)) };
}

export async function createAlbumKey() {
  const raw = randomBytes(32);
  return { raw, key: await importAesKey(raw) };
}

export async function encryptBytes(bytes, key) {
  const iv = randomBytes(12);
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes);
  return { iv: bytesToBase64(iv), data: bytesToBase64(new Uint8Array(data)) };
}

export async function decryptBytes(payload, key) {
  if (!payload || !payload.iv || !payload.data) {
    throw new Error('加密数据不完整');
  }
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: base64ToBytes(payload.iv) },
    key,
    base64ToBytes(payload.data),
  );
  return new Uint8Array(plain);
}

export async function encryptJson(value, key) {
  return encryptBytes(encoder.encode(JSON.stringify(value)), key);
}

export async function decryptJson(payload, key) {
  const bytes = await decryptBytes(payload, key);
  return JSON.parse(decoder.decode(bytes));
}

export async function loginWithPassword(password, config) {
  if (!password || !config || !config.salt || !config.verifier || !config.wrappedKey) {
    throw new Error('相册配置不完整');
  }
  const iterations = Number(config.iterations) || DEFAULT_ITERATIONS;
  const { bits, verifier } = await passwordVerifier(password, config.salt, iterations);
  if (verifier !== config.verifier) {
    throw new Error('暗号不对');
  }
  const passwordKey = await importAesKey(bits);
  const raw = await decryptBytes(config.wrappedKey, passwordKey);
  return { albumKey: await importAesKey(raw), albumRaw: raw, iterations };
}

export function sameBytes(left, right) {
  if (!left || !right || left.length !== right.length) { return false; }
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left[index] ^ right[index];
  }
  return difference === 0;
}
