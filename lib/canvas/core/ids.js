import { randomUUID } from 'node:crypto';

export function newInvocationId() {
  return randomUUID();
}

export function newSubmitId() {
  return randomUUID();
}

export function newElementId(prefix = 'el') {
  const p = String(prefix || 'el').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'el';
  return `${p}_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
}
