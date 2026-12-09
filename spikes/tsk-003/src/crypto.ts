import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export function base64UrlEncode(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

export function sha256Base64Url(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('base64url');
}

export function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

export function randomToken(byteLength = 32): string {
  if (!Number.isInteger(byteLength) || byteLength < 16) {
    throw new Error('randomToken requires at least 128 bits of entropy');
  }
  return randomBytes(byteLength).toString('base64url');
}

export function secureEqualHex(left: string, right: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(left) || !/^[0-9a-f]{64}$/i.test(right)) {
    return false;
  }
  const leftBytes = Buffer.from(left.toLowerCase(), 'hex');
  const rightBytes = Buffer.from(right.toLowerCase(), 'hex');
  return timingSafeEqual(leftBytes, rightBytes);
}

export function secureEqualText(left: string, right: string): boolean {
  const leftHash = createHash('sha256').update(left).digest();
  const rightHash = createHash('sha256').update(right).digest();
  return timingSafeEqual(leftHash, rightHash);
}
