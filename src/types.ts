export interface CategoryDef {
  id: string;
  title: string;
  short: string;
  subtitle: string;
}

export interface TweakDef {
  id: string;
  categoryId: string;
  key: string;
  valueName: string;
  registryPath: string;
  valueType: 'dword' | 'sz';
  value: string;
  defaultValue: string | null;
  min: number | null;
  max: number | null;
  recommended: number | null;
  description: string;
  effect: string;
  reboot: boolean;
  requiresAdmin: boolean;
}

export interface Catalog {
  categories: CategoryDef[];
  tweaks: TweakDef[];
  isAdmin: boolean;
  version: string;
  backupDir: string;
  os: string;
  tweakCount: number;
  adminTweakCount: number;
}

export type TweakStatus = 'applied' | 'default' | 'not_found' | 'unknown';

export interface TweakState {
  id: string;
  state: TweakStatus;
  current: string | null;
  exists: boolean;
  keyExists: boolean;
  error: string | null;
}

export interface OpResult {
  id: string;
  key: string;
  ok: boolean;
  message: string;
  state: string;
}

export interface BackupInfo {
  file: string;
  regFile: string | null;
  createdAt: string;
  createdLabel: string;
  trigger: string;
  entryCount: number;
  existingCount: number;
  needsAdmin: boolean;
  sizeBytes: number;
}

export interface ApplyReport {
  results: OpResult[];
  backup: BackupInfo | null;
  applied: number;
  failed: number;
  message: string;
  rebootRecommended: boolean;
}

export type ViewKind = 'category' | 'backups' | 'journal';

export type JournalAction = 'apply' | 'revert' | 'restore' | 'relaunch' | 'admin';

export interface JournalEntry {
  id: string;
  time: Date;
  action: JournalAction;
  label: string;
  target: string;
  applied: number;
  failed: number;
  results: OpResult[];
  backup: BackupInfo | null;
  message: string;
  rebootRecommended: boolean;
}

export interface ConfirmDialog {
  title: string;
  body: string[];
  warnings: { kind: 'admin' | 'reboot' | 'error' | 'info'; text: string }[];
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void;
}
