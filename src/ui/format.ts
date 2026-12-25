import type { TweakDef, TweakStatus } from '../types';

export function esc(v: unknown): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export const STATUS_LABELS: Record<TweakStatus, string> = {
  applied: 'Применено',
  default: 'По умолчанию',
  not_found: 'Не найдено',
  unknown: 'Неизвестно',
};

export const STATUS_ICONS: Record<TweakStatus, string> = {
  applied: 'checkCircle',
  default: 'circle',
  not_found: 'block',
  unknown: 'warning',
};

export const TRIGGER_LABELS: Record<string, string> = {
  apply_tweaks: 'Перед применением',
  revert_tweaks: 'Перед откатом',
  restore_backup: 'Перед восстановлением',
  manual: 'Вручную',
  apply: 'Перед применением',
  revert: 'Перед откатом',
};

export function triggerLabel(trigger: string): string {
  return TRIGGER_LABELS[trigger] ?? trigger;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 Б';
  if (bytes < 1024) return `${bytes} Б`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1).replace('.', ',')} КБ`;
  return `${(kb / 1024).toFixed(1).replace('.', ',')} МБ`;
}

export function formatTime(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function formatDateTime(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()}, ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function isNumeric(t: TweakDef): boolean {
  return t.min !== null && t.max !== null;
}

export function targetValue(t: TweakDef, overrides: Record<string, string>): string {
  if (isNumeric(t)) {
    const o = overrides[t.id];
    return o !== undefined && o !== '' ? o : t.value;
  }
  return t.value;
}

export function valueOrDash(v: string | null): string {
  if (v === null || v === '') return 'не задано';
  return v;
}

export function valueDisplay(v: string | null, t: TweakDef): string {
  if (v === null || v === '') return 'не задано';
  if (isNumeric(t)) return v;
  if (v.length > 24) return `${v.slice(0, 24)}…`;
  return v;
}
