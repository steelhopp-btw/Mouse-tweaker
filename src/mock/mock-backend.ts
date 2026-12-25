import tweaksRaw from './tweaks.json';
import type {
  ApplyReport,
  BackupInfo,
  Catalog,
  CategoryDef,
  OpResult,
  TweakDef,
  TweakState,
  TweakStatus,
} from '../types';

interface RawData {
  categories: CategoryDef[];
  tweaks: Array<Omit<TweakDef, 'requiresAdmin'>>;
}

const raw = tweaksRaw as unknown as RawData;

const tweaks: TweakDef[] = raw.tweaks.map((t) => ({
  ...t,
  requiresAdmin: t.registryPath.toUpperCase().startsWith('HKLM'),
}));

const categories: CategoryDef[] = raw.categories;

const current = new Map<string, string | null>();
const initial = new Map<string, string | null>();

for (const t of tweaks) {
  current.set(t.id, t.defaultValue);
  initial.set(t.id, t.defaultValue);
}

const pad = (n: number) => String(n).padStart(2, '0');

function label(d: Date): string {
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}, ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function stamp(d: Date): string {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function makeBackup(trigger: string, ids: string[], createdAt: Date): BackupInfo {
  const file = `backup-${stamp(createdAt)}.reg`;
  return {
    file,
    regFile: file,
    createdAt: createdAt.toISOString(),
    createdLabel: label(createdAt),
    trigger,
    entryCount: ids.length,
    existingCount: ids.filter((id) => (current.get(id) ?? null) !== null).length,
    needsAdmin: ids.some((id) => tweaks.find((t) => t.id === id)?.requiresAdmin ?? false),
    sizeBytes: 512 + ids.length * 146,
  };
}

const now = new Date();
const backups: BackupInfo[] = [
  makeBackup('apply_tweaks', tweaks.slice(0, 23).map((t) => t.id), new Date(now.getTime() - 26 * 3600_000)),
  makeBackup('revert_tweaks', tweaks.slice(0, 8).map((t) => t.id), new Date(now.getTime() - 74 * 3600_000)),
];

const catalog: Catalog = {
  categories,
  tweaks,
  isAdmin: false,
  version: '1.0.0',
  backupDir: 'C:\\ProgramData\\MouseOptimizer\\backups',
  os: 'Windows 11 (mock)',
  tweakCount: tweaks.length,
  adminTweakCount: tweaks.filter((t) => t.requiresAdmin).length,
};

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function targetOf(t: TweakDef, overrides: Record<string, string>): string {
  const o = overrides[t.id];
  return o !== undefined && o !== '' ? o : t.value;
}

function statusOf(t: TweakDef, overrides: Record<string, string>): TweakState {
  const cur = current.get(t.id) ?? null;
  const target = targetOf(t, overrides);
  let state: TweakStatus;
  if (cur === null) state = 'not_found';
  else state = cur === target ? 'applied' : 'default';
  return {
    id: t.id,
    state,
    current: cur,
    exists: cur !== null,
    keyExists: true,
    error: null,
  };
}

function findTweak(id: string): TweakDef | undefined {
  return tweaks.find((t) => t.id === id);
}

export async function mockInvoke<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  switch (cmd) {
    case 'get_catalog': {
      await wait(220);
      return structuredClone(catalog) as T;
    }
    case 'get_statuses': {
      const overrides = (args.overrides as Record<string, string> | undefined) ?? {};
      await wait(140);
      return tweaks.map((t) => statusOf(t, overrides)) as T;
    }
    case 'apply_tweaks': {
      const ids = (args.ids as string[]) ?? [];
      const overrides = (args.overrides as Record<string, string> | undefined) ?? {};
      await wait(420);
      const backup = makeBackup('apply_tweaks', ids, new Date());
      backups.unshift(backup);
      const results: OpResult[] = [];
      let applied = 0;
      let failed = 0;
      let reboot = false;
      for (const id of ids) {
        const t = findTweak(id);
        if (!t) {
          failed += 1;
          results.push({ id, key: id, ok: false, message: 'Твик не найден в каталоге', state: 'unknown' });
          continue;
        }
        const target = targetOf(t, overrides);
        current.set(id, target);
        applied += 1;
        if (t.reboot) reboot = true;
        results.push({
          id,
          key: t.key,
          ok: true,
          message: `Установлено значение ${target}`,
          state: 'applied',
        });
      }
      const report: ApplyReport = {
        results,
        backup,
        applied,
        failed,
        message: failed > 0 ? `Применено твиков: ${applied}, ошибок: ${failed}` : `Применено твиков: ${applied}`,
        rebootRecommended: reboot,
      };
      return report as T;
    }
    case 'revert_tweaks': {
      const ids = (args.ids as string[]) ?? [];
      await wait(360);
      const backup = makeBackup('revert_tweaks', ids, new Date());
      backups.unshift(backup);
      const results: OpResult[] = [];
      let applied = 0;
      let failed = 0;
      let reboot = false;
      for (const id of ids) {
        const t = findTweak(id);
        if (!t) {
          failed += 1;
          results.push({ id, key: id, ok: false, message: 'Твик не найден в каталоге', state: 'unknown' });
          continue;
        }
        current.set(id, t.defaultValue);
        applied += 1;
        if (t.reboot) reboot = true;
        results.push({
          id,
          key: t.key,
          ok: true,
          message: t.defaultValue === null ? 'Значение удалено' : `Восстановлено значение по умолчанию: ${t.defaultValue}`,
          state: t.defaultValue === null ? 'not_found' : t.defaultValue === t.value ? 'applied' : 'default',
        });
      }
      const report: ApplyReport = {
        results,
        backup,
        applied,
        failed,
        message: failed > 0 ? `Откатано твиков: ${applied}, ошибок: ${failed}` : `Откатано твиков: ${applied}`,
        rebootRecommended: reboot,
      };
      return report as T;
    }
    case 'list_backups': {
      await wait(160);
      return structuredClone(backups) as T;
    }
    case 'restore_backup': {
      const file = String(args.file ?? '');
      await wait(420);
      const found = backups.find((b) => b.file === file);
      if (!found) {
        const report: ApplyReport = {
          results: [],
          backup: null,
          applied: 0,
          failed: 1,
          message: `Файл резервной копии не найден: ${file}`,
          rebootRecommended: false,
        };
        return report as T;
      }
      for (const t of tweaks) {
        current.set(t.id, initial.get(t.id) ?? null);
      }
      const backup = makeBackup('restore_backup', [], new Date());
      backups.unshift(backup);
      const report: ApplyReport = {
        results: [],
        backup,
        applied: tweaks.length,
        failed: 0,
        message: `Восстановлена копия ${found.file} (mock): значения реестра возвращены к исходным`,
        rebootRecommended: true,
      };
      return report as T;
    }
    case 'relaunch_as_admin': {
      await wait(260);
      throw 'Перезапуск с правами администратора недоступен в браузерном mock-режиме';
    }
    case 'open_registry_key': {
      await wait(60);
      return undefined as T;
    }
    default:
      throw `Неизвестная команда: ${cmd}`;
  }
}
