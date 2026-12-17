import { createHash } from 'crypto';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value: string | undefined | null): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/**
 * Returns `workflowId` when it is already a valid PostgreSQL UUID; otherwise derives a
 * deterministic RFC-4122 UUIDv5-shaped identifier from `fallbackSeed` for standalone
 * compensation calls invoked outside an active durable workflow execution.
 */
export function resolveCompensationWorkflowUuid(
  workflowId: string | undefined | null,
  fallbackSeed: string,
): string {
  if (isValidUuid(workflowId)) {
    return workflowId;
  }
  const hex = createHash('sha256').update(fallbackSeed).digest('hex');
  const versionByte = ((parseInt(hex.slice(12, 14), 16) & 0x0f) | 0x50).toString(16).padStart(2, '0');
  const variantByte = ((parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${versionByte}${hex.slice(14, 16)}-${variantByte}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
}
