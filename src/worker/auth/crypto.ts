/**
 * Криптопримитивы авторизации на Web Crypto (совместимо с Workers).
 * Только CSPRNG, SHA-256, HMAC и RS256-проверка подписи (ARCHITECTURE.md §3).
 */

const encoder = new TextEncoder();

const BASE64URL_ALPHABET = /^[A-Za-z0-9_-]*$/;

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function base64UrlDecode(value: string): Uint8Array {
  if (!BASE64URL_ALPHABET.test(value)) {
    throw new Error('invalid base64url');
  }
  const padded = value.replaceAll('-', '+').replaceAll('_', '/');
  const withPadding = padded.padEnd(Math.ceil(padded.length / 4) * 4, '=');
  const binary = atob(withPadding);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/** Случайный токен: не менее 128 бит энтропии, base64url без padding. */
export function randomToken(byteLength = 32): string {
  if (!Number.isInteger(byteLength) || byteLength < 16) {
    throw new Error('randomToken requires at least 128 bits of entropy');
  }
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export async function sha256Bytes(value: string | Uint8Array): Promise<Uint8Array> {
  const data = typeof value === 'string' ? encoder.encode(value) : value;
  const digest = await crypto.subtle.digest('SHA-256', data);
  return new Uint8Array(digest);
}

export async function sha256Hex(value: string | Uint8Array): Promise<string> {
  return toHex(await sha256Bytes(value));
}

export async function sha256Base64Url(value: string | Uint8Array): Promise<string> {
  return base64UrlEncode(await sha256Bytes(value));
}

export async function hmacSha256(key: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    key,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', cryptoKey, message);
  return new Uint8Array(signature);
}

export function toHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

export function fromHex(value: string): Uint8Array | undefined {
  if (!/^(?:[0-9a-fA-F]{2})*$/.test(value)) {
    return undefined;
  }
  const bytes = new Uint8Array(value.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

/** Сравнение без утечки длины содержимого через ранний выход. */
export function timingSafeEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) {
    return false;
  }
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return difference === 0;
}

export function timingSafeEqualHex(left: string, right: string): boolean {
  const leftBytes = fromHex(left);
  const rightBytes = fromHex(right);
  if (!leftBytes || !rightBytes) {
    return false;
  }
  return timingSafeEqual(leftBytes, rightBytes);
}

export function utf8(value: string): Uint8Array {
  return encoder.encode(value);
}

export function utf8Decode(value: Uint8Array): string {
  return new TextDecoder().decode(value);
}
