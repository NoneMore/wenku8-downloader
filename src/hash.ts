import { createHash } from 'node:crypto';

export function stableId(value: string, length = 16): string {
  return createHash('sha256').update(value).digest('hex').slice(0, length);
}

export function sha256(value: Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}
