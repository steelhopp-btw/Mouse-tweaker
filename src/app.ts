import { call, errorText, isTauri } from './backend';
import type {
  ApplyReport,
  BackupInfo,
  Catalog,
  CategoryDef,
  ConfirmDialog,
  JournalEntry,
  TweakDef,
  TweakState,
  TweakStatus,
  ViewKind,
} from './types';
import { CATEGORY_ICONS, icon } from './ui/icons';
import {
  STATUS_ICONS,
  STATUS_LABELS,
  esc,
  formatBytes,
  formatTime,
  isNumeric,
  targetValue,
  triggerLabel,
  valueDisplay,
} from './ui/format';

const THEME_KEY = 'mouse-optimizer-theme';

interface State {
  catalog: Catalog | null;
  loadingCatalog: boolean;
  catalogError: string | null;
  statuses: Record<string, TweakState>;
  statusesReady: boolean;
  statusesLoading: boolean;
  backups: BackupInfo[];
  backupsLoaded: boolean;
  backupsLoading: boolean;
  backupsError: string | null;
  view: ViewKind;
  categoryId: string;
  selected: Record<string, boolean>;
  overrides: Record<string, string>;
  overrideErrors: Record<string, string>;
  journal: JournalEntry[];
  busy: boolean;
  theme: 'light' | 'dark';
  dialog: ConfirmDialog | null;
  snackbar: { text: string; kind: 'ok' | 'error' | 'info' } | null;
}

const state: State = {
  catalog: null,
  loadingCatalog: true,
  catalogError: null,
  statuses: {},
  statusesReady: false,
  statusesLoading: false,
  backups: [],
  backupsLoaded: false,
  backupsLoading: false,
  backupsError: null,
  view: 'category',
  categoryId: '',
  selected: {},
  overrides: {},
  overrideErrors: {},
  journal: [],
  busy: false,
  theme: 'light',
  dialog: null,
  snackbar: null,
};

let shellEl: HTMLElement | null = null;
let sidebarEl: HTMLElement | null = null;
let topbarEl: HTMLElement | null = null;
let loadingBarEl: HTMLElement | null = null;
let contentEl: HTMLElement | null = null;
let actionBarEl: HTMLElement | null = null;
let snackbarEl: HTMLElement | null = null;

let activeDialog: { el: HTMLElement & { open: boolean }; key: string } | null = null;
let snackTimer: number | undefined;
let snackHideTimer: number | undefined;
let statusTimer: number | undefined;
let statusSeq = 0;
let journalSeq = 0;

const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
const motionOK = (): boolean => !reducedMotionQuery.matches;

let lastViewKey: string | null = null;
let viewEnterAllowed = false;
let lastNavActiveKey: string | null = null;
let pillAnimKey: string | null = null;
let pillAnimStart = 0;
let countAnim: Record<string, { start: number; done: boolean }> = {};
let lastThemeIcon: 'light' | 'dark' | null = null;
let prevNavCounts: Record<string, string> = {};
let pendingStatusChanges = new Set<string>();
let pendingJournalNewId: string | null = null;
let journalNewAllowed = false;
let lastProgress: { key: string; ratio: number } | null = null;
let progressAnimPlan: { start: number; target: number } | null = null;

const slotIcon = (name: string, size = 18): string => icon(name, size).replace('<svg ', '<svg slot="icon" ');
const innerClass = (): string => `content-inner${viewEnterAllowed ? ' enter-pending' : ''}`;

function restoreFocusKey(container: HTMLElement, focusKey: string | null): void {
  if (!focusKey) return;
  const selector = `[data-focus-key="${CSS.escape(focusKey)}"]`;
  const el = container.querySelector<HTMLElement>(selector);
  if (el) el.focus({ preventScroll: true });
  window.setTimeout(() => {
    if (!container.isConnected) return;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    container.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
  }, 0);
}

function scheduleEnterAnimation(inner: HTMLElement): void {
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      if (!inner.isConnected) return;
      inner.classList.remove('enter-pending');
      inner.classList.add('enter-root');
      const items = inner.querySelectorAll<HTMLElement>('[data-stagger]');
      items.forEach((el, idx) => {
        el.style.setProperty('--stagger-delay', `${Math.min(idx * 22, 280)}ms`);
        el.classList.add('enter-item');
      });
    });
  });
}

function categoryOf(id: string): CategoryDef | undefined {
  return state.catalog?.categories.find((c) => c.id === id);
}

function currentCategory(): CategoryDef | undefined {
  return categoryOf(state.categoryId);
}

function categoryTweaks(catId: string): TweakDef[] {
  return state.catalog?.tweaks.filter((t) => t.categoryId === catId) ?? [];
}

function tweakById(id: string): TweakDef | undefined {
  return state.catalog?.tweaks.find((t) => t.id === id);
}

function emptyStatus(id: string): TweakState {
  return { id, state: 'unknown', current: null, exists: false, keyExists: false, error: null };
}

function statusOf(id: string): TweakState {
  return state.statuses[id] ?? emptyStatus(id);
}

function parseStrict(raw: string): number | null {
  const s = raw.trim();
  if (!/^-?\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : null;
}

function validateOverride(t: TweakDef, raw: string): string | null {
  const min = t.min ?? 0;
  const max = t.max ?? 0;
  if (raw.trim() === '') return 'Введите целое число';
  const n = parseStrict(raw);
  if (n === null) return 'Допустимы только целые числа';
  if (n < min || n > max) return `Допустимо от ${min} до ${max}`;
  return null;
}

function buildOverrides(): Record<string, string> {
  const out: Record<string, string> = {};
  if (!state.catalog) return out;
  for (const t of state.catalog.tweaks) {
    if (!isNumeric(t)) continue;
    if (state.overrideErrors[t.id]) continue;
    const raw = state.overrides[t.id];
    if (raw === undefined) continue;
    const n = parseStrict(raw);
    if (n !== null) out[t.id] = String(n);
  }
  return out;
}

function effectiveTarget(t: TweakDef): string {
  if (!isNumeric(t)) return t.value;
  if (state.overrideErrors[t.id]) return t.value;
  return targetValue(t, buildOverrides());
}

function initOverrides(catalog: Catalog): void {
  state.overrides = {};
  state.overrideErrors = {};
  for (const t of catalog.tweaks) {
    if (isNumeric(t)) state.overrides[t.id] = t.value;
  }
}

function selectedIds(catId: string): string[] {
  return categoryTweaks(catId).filter((t) => state.selected[t.id]).map((t) => t.id);
}

function statusCounts(tweaks: TweakDef[]): Record<TweakStatus, number> {
  const counts: Record<TweakStatus, number> = { applied: 0, default: 0, not_found: 0, unknown: 0 };
  for (const t of tweaks) counts[statusOf(t.id).state] += 1;
  return counts;
}

function showSnackbar(text: string, kind: 'ok' | 'error' | 'info' = 'info'): void {
  state.snackbar = { text, kind };
  renderSnackbar();
  if (snackTimer !== undefined) window.clearTimeout(snackTimer);
  snackTimer = window.setTimeout(() => {
    state.snackbar = null;
    renderSnackbar();
  }, 5000);
}

function renderSnackbar(): void {
  if (!snackbarEl) return;
  const s = state.snackbar;
  if (!s) {
    snackbarEl.classList.remove('is-visible');
    if (snackHideTimer !== undefined) window.clearTimeout(snackHideTimer);
    snackHideTimer = window.setTimeout(
      () => {
        snackHideTimer = undefined;
        if (!state.snackbar && snackbarEl) {
          snackbarEl.className = 'snackbar';
          snackbarEl.innerHTML = '';
        }
      },
      motionOK() ? 220 : 0,
    );
    return;
  }
  if (snackHideTimer !== undefined) {
    window.clearTimeout(snackHideTimer);
    snackHideTimer = undefined;
  }
  const ico = s.kind === 'ok' ? 'checkCircle' : s.kind === 'error' ? 'error' : 'info';
  snackbarEl.className = `snackbar is-visible kind-${s.kind}`;
  snackbarEl.innerHTML = `<span class="snackbar-icon">${icon(ico, 20)}</span><span class="snackbar-text">${esc(s.text)}</span>`;
}

function applyTheme(theme: 'light' | 'dark'): void {
  state.theme = theme;
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
}

function initTheme(): void {
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  const stored = localStorage.getItem(THEME_KEY);
  const resolve = (): 'light' | 'dark' => {
    const cur = localStorage.getItem(THEME_KEY);
    if (cur === 'light' || cur === 'dark') return cur;
    return media.matches ? 'dark' : 'light';
  };
  applyTheme(stored === 'light' || stored === 'dark' ? stored : resolve());
  media.addEventListener('change', () => {
    const cur = localStorage.getItem(THEME_KEY);
    if (cur !== 'light' && cur !== 'dark') {
      applyTheme(media.matches ? 'dark' : 'light');
      renderAll();
    }
  });
}

function toggleTheme(): void {
  const next = state.theme === 'dark' ? 'light' : 'dark';
  localStorage.setItem(THEME_KEY, next);
  applyTheme(next);
  renderTopbar();
  topbarEl?.querySelector<HTMLElement>('[data-focus-key="theme"]')?.focus({ preventScroll: true });
}

function pushJournal(entry: Omit<JournalEntry, 'id' | 'time'>): void {
  journalSeq += 1;
  const id = `j-${journalSeq}`;
  state.journal.unshift({ ...entry, id, time: new Date() });
  if (state.journal.length > 100) state.journal.length = 100;
  pendingJournalNewId = id;
}

function renderSidebar(): void {
  if (!sidebarEl) return;
  const ae = document.activeElement as HTMLElement | null;
  const focusKey = ae?.getAttribute?.('data-focus-key') ?? null;
  const cat = state.catalog;
  if (!cat) {
    sidebarEl.innerHTML = `
      <div class="brand">
        <div class="brand-mark">${icon('mouse', 22)}</div>
        <div class="brand-text">
          <div class="brand-name">Mouse Optimizer</div>
          <div class="brand-version mono">оптимизация ввода мыши</div>
        </div>
      </div>
      <div class="nav">
        <div class="nav-section">Категории</div>
        ${[0, 1, 2, 3, 4, 5]
          .map(
            () => `<div class="nav-skeleton"><span class="sk-block sk-round"></span><span class="sk-line w70"></span></div>`,
          )
          .join('')}
      </div>`;
    return;
  }

  const now = performance.now();
  const activeNavKey = state.view === 'category' ? `cat:${state.categoryId}` : state.view;
  const animateCounts = motionOK();
  if (!animateCounts) countAnim = {};
  if (lastNavActiveKey !== null && lastNavActiveKey !== activeNavKey) {
    pillAnimKey = activeNavKey;
    pillAnimStart = now;
  }
  const pillElapsed = pillAnimKey === activeNavKey ? now - pillAnimStart : Infinity;
  const pillAnimating = animateCounts && pillElapsed >= 0 && pillElapsed < 240;
  const pillStyle = pillAnimating && pillElapsed > 1 ? ` style="--anim-delay: -${Math.round(pillElapsed)}ms"` : '';
  const pillMarkup = `<span class="nav-pill${pillAnimating ? ' nav-pill-enter' : ''}"${pillStyle} aria-hidden="true"></span>`;

  const nextCounts: Record<string, string> = {};

  const countMarkup = (key: string, value: string, done: boolean, ariaLabel?: string): string => {
    const prev = prevNavCounts[key];
    nextCounts[key] = value;
    const dur = done ? 300 : 200;
    if (animateCounts && prev !== undefined && !prev.startsWith('—') && prev !== value) {
      countAnim[key] = { start: now, done };
    }
    const rec = countAnim[key];
    let animating = false;
    let elapsed = 0;
    if (animateCounts && rec) {
      elapsed = now - rec.start;
      if (rec.done === done && elapsed >= 0 && elapsed < dur) animating = true;
      else delete countAnim[key];
    }
    const classes = ['nav-count', 'mono'];
    if (animating) classes.push(done ? 'count-done' : 'count-pop');
    const style = animating && elapsed > 1 ? ` style="--anim-delay: -${Math.round(elapsed)}ms"` : '';
    const aria = ariaLabel ? ` aria-label="${esc(ariaLabel)}"` : '';
    return `<span class="${classes.join(' ')}"${style}${aria}>${esc(value)}</span>`;
  };

  const navItems = cat.categories
    .map((c) => {
      const tweaks = categoryTweaks(c.id);
      const applied = tweaks.filter((t) => statusOf(t.id).state === 'applied').length;
      const active = state.view === 'category' && state.categoryId === c.id;
      const counter = state.statusesReady ? `${applied}/${tweaks.length}` : `—/${tweaks.length}`;
      const done = state.statusesReady && tweaks.length > 0 && applied === tweaks.length;
      const count = countMarkup(`cat:${c.id}`, counter, done, `Применено ${applied} из ${tweaks.length}`);
      return `<button type="button" class="nav-item ${active ? 'active' : ''}" data-action="goto-category" data-id="${esc(c.id)}" data-focus-key="nav-${esc(c.id)}" title="${esc(c.title)} — ${esc(c.short)}" ${active ? 'aria-current="page"' : ''}>
        ${active ? pillMarkup : ''}
        <span class="nav-icon">${icon(CATEGORY_ICONS[c.id] ?? 'tune', 22)}</span>
        <span class="nav-text">
          <span class="nav-title">${esc(c.title)}</span>
          <span class="nav-sub">${esc(c.short)}</span>
        </span>
        ${count}
      </button>`;
    })
    .join('');

  const backupCount = state.backupsLoaded ? String(state.backups.length) : null;
  const journalCount = String(state.journal.length);

  sidebarEl.innerHTML = `
    <div class="brand">
      <div class="brand-mark">${icon('mouse', 22)}</div>
      <div class="brand-text">
        <div class="brand-name">Mouse Optimizer</div>
        <div class="brand-version mono">v${esc(cat.version)} · ${isTauri ? 'Windows' : 'mock'}</div>
      </div>
    </div>
    <nav class="nav" aria-label="Разделы">
      <div class="nav-section">Категории</div>
      ${navItems}
      <md-divider class="nav-divider"></md-divider>
      <button type="button" class="nav-item ${state.view === 'backups' ? 'active' : ''}" data-action="goto-backups" data-focus-key="nav-backups" title="Резервные копии" ${state.view === 'backups' ? 'aria-current="page"' : ''}>
        ${state.view === 'backups' ? pillMarkup : ''}
        <span class="nav-icon">${icon('backup', 22)}</span>
        <span class="nav-text">
          <span class="nav-title">Резервные копии</span>
          <span class="nav-sub">Точки восстановления реестра</span>
        </span>
        ${backupCount !== null ? countMarkup('backups', backupCount, false) : ''}
      </button>
      <button type="button" class="nav-item ${state.view === 'journal' ? 'active' : ''}" data-action="goto-journal" data-focus-key="nav-journal" title="Журнал операций" ${state.view === 'journal' ? 'aria-current="page"' : ''}>
        ${state.view === 'journal' ? pillMarkup : ''}
        <span class="nav-icon">${icon('history', 22)}</span>
        <span class="nav-text">
          <span class="nav-title">Журнал операций</span>
          <span class="nav-sub">История текущего сеанса</span>
        </span>
        ${journalCount !== '0' ? countMarkup('journal', journalCount, false) : ''}
      </button>
    </nav>
    <div class="side-foot">
      <div class="admin-indicator ${cat.isAdmin ? 'is-admin' : 'is-user'}" title="${cat.isAdmin ? 'Доступны твики HKLM' : 'Твики HKLM требуют прав администратора'}">
        <span class="admin-icon">${icon(cat.isAdmin ? 'admin' : 'lock', 20)}</span>
        <span class="admin-text">
          <span class="admin-title">${cat.isAdmin ? 'Администратор' : 'Обычный режим'}</span>
          <span class="admin-sub">${cat.isAdmin ? `HKLM доступен · твиков: ${cat.adminTweakCount}` : `HKLM недоступен · твиков: ${cat.adminTweakCount}`}</span>
        </span>
      </div>
    </div>`;
  lastNavActiveKey = activeNavKey;
  prevNavCounts = nextCounts;
  restoreFocusKey(sidebarEl, focusKey);
}

function topbarHeading(): { heading: string; sub: string } {
  if (state.view === 'backups') return { heading: 'Резервные копии', sub: 'Сохранённые снимки реестра' };
  if (state.view === 'journal') return { heading: 'Журнал операций', sub: 'Действия текущего сеанса' };
  const c = currentCategory();
  if (c) return { heading: c.title, sub: c.short };
  return { heading: 'Mouse Optimizer', sub: 'Оптимизация ввода мыши' };
}

function renderTopbar(): void {
  if (!topbarEl) return;
  const ae = document.activeElement as HTMLElement | null;
  const focusKey = ae?.getAttribute?.('data-focus-key') ?? null;
  const { heading, sub } = topbarHeading();
  const hasCatalog = !!state.catalog && !state.catalogError;
  const themeLabel = state.theme === 'dark' ? 'Переключить на светлую тему' : 'Переключить на тёмную тему';
  const themeChanged = lastThemeIcon !== null && lastThemeIcon !== state.theme && motionOK();
  topbarEl.innerHTML = `
    <div class="topbar-title">
      <div class="topbar-heading">${esc(heading)}</div>
      <div class="topbar-sub">${esc(sub)}</div>
    </div>
    <div class="topbar-actions">
      <md-outlined-button data-action="refresh" data-focus-key="refresh" ${state.busy || state.statusesLoading ? 'disabled' : ''}>${slotIcon('refresh')}Обновить</md-outlined-button>
      <md-filled-tonal-button data-action="apply-all" data-focus-key="apply-all" ${!hasCatalog || state.busy ? 'disabled' : ''}>${slotIcon('check')}Применить всё</md-filled-tonal-button>
      <md-icon-button data-action="toggle-theme" data-focus-key="theme" aria-label="${themeLabel}" title="${themeLabel}">${icon(state.theme === 'dark' ? 'light' : 'dark', 22, themeChanged ? 'theme-icon-enter' : '')}</md-icon-button>
    </div>`;
  lastThemeIcon = state.theme;
  restoreFocusKey(topbarEl, focusKey);
}

function renderLoading(): void {
  if (!loadingBarEl) return;
  const active = state.loadingCatalog || state.statusesLoading || state.backupsLoading || state.busy;
  loadingBarEl.innerHTML = active
    ? '<md-linear-progress indeterminate aria-label="Выполняется операция"></md-linear-progress>'
    : '';
}

function adminBanner(): string {
  const cat = state.catalog;
  if (!cat || cat.isAdmin) return '';
  return `<div class="banner" role="status" data-stagger>
    <span class="banner-icon">${icon('lock', 20)}</span>
    <div class="banner-text">
      <div class="banner-title">Обычный режим: твики HKLM требуют прав администратора</div>
      <div class="banner-sub">Твики в разделах HKCU применяются без ограничений. Для изменения HKLM перезапустите приложение от имени администратора.</div>
    </div>
    <md-filled-button data-action="relaunch-admin" data-focus-key="relaunch-admin" ${state.busy ? 'disabled' : ''}>${slotIcon('admin')}Перезапустить от имени администратора</md-filled-button>
  </div>`;
}

function skeletonBlock(showProgress = true): string {
  return `<div class="skeleton" aria-busy="true">
      <div class="sk-line sk-h28 w45"></div>
      <div class="sk-line w85"></div>
      <div class="sk-line w70"></div>
      ${showProgress ? `<div class="sk-progress"><md-circular-progress indeterminate aria-label="Загрузка"></md-circular-progress><span>Загрузка каталога твиков…</span></div>` : ''}
      ${[0, 1, 2]
        .map(
          () => `<div class="sk-row">
            <span class="sk-block sk-square"></span>
            <div class="sk-row-body">
              <div class="sk-line w35"></div>
              <div class="sk-line w80"></div>
              <div class="sk-line w55"></div>
            </div>
          </div>`,
        )
        .join('')}
    </div>`;
}

function skeletonContent(showProgress = true): string {
  return `<div class="${innerClass()}">${skeletonBlock(showProgress)}</div>`;
}

function errorContent(title: string, message: string, retryAction: string): string {
  return `<div class="${innerClass()}">
    <div class="error-state" role="alert" data-stagger>
      <span class="error-icon">${icon('error', 28)}</span>
      <div class="error-body">
        <div class="error-title">${esc(title)}</div>
        <div class="error-message mono">${esc(message)}</div>
        <md-filled-button data-action="${retryAction}" data-focus-key="retry">${slotIcon('refresh')}Повторить</md-filled-button>
      </div>
    </div>
  </div>`;
}

function statusChip(st: TweakState, changed = false): string {
  return `<span class="status-chip status-${st.state}${changed ? ' chip-enter' : ''}" title="${esc(STATUS_LABELS[st.state])}">${icon(STATUS_ICONS[st.state], 14)}<span>${STATUS_LABELS[st.state]}</span></span>`;
}

function stepperHtml(t: TweakDef): string {
  const raw = state.overrides[t.id] ?? t.value;
  const err = state.overrideErrors[t.id] ?? null;
  const min = t.min ?? 0;
  const max = t.max ?? 0;
  const cur = parseStrict(raw) ?? Number(t.value);
  const decDisabled = cur <= min;
  const incDisabled = cur >= max;
  const hintParts = [`${min}–${max}`];
  if (t.recommended !== null) hintParts.push(`рекомендуется ${t.recommended}`);
  if (t.defaultValue !== null) hintParts.push(`по умолчанию ${t.defaultValue}`);
  return `<div class="stepper-row">
    <span class="stepper-label">Значение</span>
    <div class="stepper ${err ? 'is-invalid' : ''}" role="group" aria-label="Целевое значение ${esc(t.key)}">
      <button type="button" class="step-btn" data-action="step" data-id="${esc(t.id)}" data-dir="-1" aria-label="Уменьшить значение" ${decDisabled ? 'disabled' : ''}>${icon('remove', 18)}</button>
      <input class="step-input mono" data-override="${esc(t.id)}" data-focus-key="override-${esc(t.id)}" type="text" inputmode="numeric" autocomplete="off" spellcheck="false"
        role="spinbutton" aria-valuemin="${min}" aria-valuemax="${max}" aria-valuenow="${Number.isFinite(cur) ? cur : min}" aria-invalid="${err ? 'true' : 'false'}"
        aria-label="Целевое значение ${esc(t.key)}" value="${esc(raw)}">
      <button type="button" class="step-btn" data-action="step" data-id="${esc(t.id)}" data-dir="1" aria-label="Увеличить значение" ${incDisabled ? 'disabled' : ''}>${icon('add', 18)}</button>
    </div>
    <span class="stepper-hint mono">${hintParts.join(' · ')}</span>
  </div>
  ${err ? `<div class="stepper-error stepper-error-enter" role="alert">${esc(err)}</div>` : ''}`;
}

function patchOverrideRow(id: string): void {
  const t = tweakById(id);
  if (!t || !isNumeric(t) || !contentEl) return;
  const row = contentEl.querySelector<HTMLElement>(`.tweak-row[data-tweak="${CSS.escape(id)}"]`);
  if (!row) return;
  const raw = state.overrides[id] ?? t.value;
  const err = state.overrideErrors[id] ?? null;
  const input = row.querySelector<HTMLInputElement>('.step-input');
  if (input) {
    if (input.value !== raw) input.value = raw;
    input.setAttribute('aria-invalid', err ? 'true' : 'false');
    const n = parseStrict(raw);
    if (n !== null) input.setAttribute('aria-valuenow', String(n));
  }
  row.querySelector<HTMLElement>('.stepper')?.classList.toggle('is-invalid', !!err);
  const target = effectiveTarget(t);
  const targetBox = row.querySelector<HTMLElement>('.val-box.is-target');
  if (targetBox) {
    targetBox.textContent = valueDisplay(target, t);
    targetBox.title = target;
  }
  const min = t.min ?? 0;
  const max = t.max ?? 0;
  const cur = parseStrict(raw) ?? Number(t.value);
  row.querySelector<HTMLButtonElement>('.step-btn[data-dir="-1"]')?.toggleAttribute('disabled', cur <= min);
  row.querySelector<HTMLButtonElement>('.step-btn[data-dir="1"]')?.toggleAttribute('disabled', cur >= max);
  const stepperRow = row.querySelector<HTMLElement>('.stepper-row');
  let errEl = row.querySelector<HTMLElement>('.stepper-error');
  if (err) {
    if (!errEl) {
      errEl = document.createElement('div');
      errEl.className = 'stepper-error stepper-error-enter';
      errEl.setAttribute('role', 'alert');
      errEl.textContent = err;
      stepperRow?.insertAdjacentElement('afterend', errEl);
    } else if (errEl.textContent !== err) {
      errEl.textContent = err;
    }
  } else if (errEl) {
    errEl.remove();
  }
}

function tweakRow(t: TweakDef): string {
  const st = statusOf(t.id);
  const sel = !!state.selected[t.id];
  const changed = pendingStatusChanges.has(t.id);
  const cur = st.current;
  const target = effectiveTarget(t);
  const canRevert = st.state === 'applied' || st.state === 'default' || (st.exists && cur !== t.defaultValue);
  const flags: string[] = [];
  if (t.requiresAdmin) flags.push(`<span class="flag flag-admin">${icon('lock', 14)}Требуются права администратора</span>`);
  if (t.reboot) flags.push(`<span class="flag flag-reboot">${icon('restart', 14)}Рекомендуется перезагрузка</span>`);
  if (st.error) flags.push(`<span class="flag flag-error">${icon('warning', 14)}${esc(st.error)}</span>`);
  return `<article class="tweak-row ${sel ? 'is-selected' : ''} ${changed ? 'status-changed' : ''}" data-tweak="${esc(t.id)}" data-stagger>
    <div class="tweak-check">
      <md-checkbox data-check="${esc(t.id)}" data-focus-key="check-${esc(t.id)}" aria-label="Выбрать твик ${esc(t.key)}" ${sel ? 'checked' : ''}></md-checkbox>
    </div>
    <div class="tweak-body">
      <div class="tweak-head">
        <span class="tweak-key mono">${esc(t.key)}</span>
        ${t.valueName !== t.key ? `<span class="tweak-vname mono">${esc(t.valueName)}</span>` : ''}
        ${statusChip(st, changed)}
      </div>
      <div class="tweak-values">
        <span class="val-group">
          <span class="val-label">Текущее</span>
          <code class="val-box mono ${cur === null ? 'is-empty' : ''}" title="${esc(cur ?? 'не задано')}">${esc(valueDisplay(cur, t))}</code>
        </span>
        <span class="val-arrow" aria-hidden="true">${icon('arrow', 16)}</span>
        <span class="val-group">
          <span class="val-label">Целевое</span>
          <code class="val-box is-target mono" title="${esc(target)}">${esc(valueDisplay(target, t))}</code>
        </span>
        <span class="val-type mono">${esc(t.valueType)}</span>
      </div>
      <p class="tweak-desc">${esc(t.description)}</p>
      <p class="tweak-effect">${esc(t.effect)}</p>
      <div class="tweak-path mono" title="Путь в реестре">
        ${icon('folder', 14)}<span>${esc(t.registryPath)}</span>
      </div>
      ${isNumeric(t) ? stepperHtml(t) : ''}
      ${flags.length ? `<div class="tweak-flags">${flags.join('')}</div>` : ''}
      <div class="tweak-actions">
        <md-text-button data-action="open-reg" data-id="${esc(t.id)}" data-focus-key="reg-${esc(t.id)}">${slotIcon('openNew', 16)}Открыть в реестре</md-text-button>
        ${canRevert ? `<md-text-button data-action="revert-one" data-id="${esc(t.id)}" data-focus-key="revert-${esc(t.id)}" ${state.busy ? 'disabled' : ''}>${slotIcon('undo', 16)}Откатить</md-text-button>` : ''}
      </div>
    </div>
  </article>`;
}

function categoryContent(): string {
  const cat = currentCategory();
  if (!cat) {
    return `<div class="${innerClass()}">
      <div class="empty-state" data-stagger>
        <span class="empty-icon">${icon('tune', 28)}</span>
        <div class="empty-title">Категория не выбрана</div>
        <div class="empty-text">Выберите раздел в левой панели.</div>
      </div>
    </div>`;
  }
  const tweaks = categoryTweaks(cat.id);
  if (!state.statusesReady && state.statusesLoading) {
    return `<div class="${innerClass()}">${adminBanner()}${skeletonBlock(false)}</div>`;
  }
  const counts = statusCounts(tweaks);
  const total = tweaks.length;
  const adminCount = tweaks.filter((t) => t.requiresAdmin).length;
  const ratio = total > 0 ? counts.applied / total : 0;
  const startRatio = progressAnimPlan ? progressAnimPlan.start : ratio;
  const breakdown = [
    `по умолчанию: ${counts.default}`,
    `не найдено: ${counts.not_found}`,
    counts.unknown ? `неизвестно: ${counts.unknown}` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  return `<div class="${innerClass()}">
    ${adminBanner()}
    <header class="view-head" data-stagger>
      <h1 class="view-title">${esc(cat.title)}</h1>
      <p class="view-subtitle">${esc(cat.subtitle)}</p>
      <div class="summary" data-stagger>
        <div class="summary-progress">
          <div class="summary-progressbar" role="progressbar" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${counts.applied}" aria-valuetext="${counts.applied} из ${total}" aria-label="Применено твиков: ${counts.applied} из ${total}">
            <div class="summary-fill" style="transform: scaleX(${startRatio})"></div>
          </div>
          <div class="summary-text"><span class="mono summary-num">${counts.applied} из ${total}</span> применено</div>
        </div>
        <div class="summary-meta">
          <div class="summary-breakdown mono">${breakdown}</div>
          <div class="view-meta mono">твиков: ${total}${adminCount ? ` · HKLM: ${adminCount}` : ''}</div>
        </div>
      </div>
    </header>
    <section class="tweak-list" aria-label="Твики категории ${esc(cat.title)}">
      ${tweaks.map(tweakRow).join('')}
    </section>
  </div>`;
}

function backupRow(b: BackupInfo): string {
  return `<div class="backup-row" data-stagger>
    <span class="backup-icon">${icon('backup', 22)}</span>
    <div class="backup-body">
      <div class="backup-file mono">${esc(b.file)}</div>
      <div class="backup-meta">
        <span class="mono">${esc(b.createdLabel)}</span>
        <span class="dot">·</span>
        <span>${esc(triggerLabel(b.trigger))}</span>
        <span class="dot">·</span>
        <span class="mono">записей: ${b.entryCount} (существовало: ${b.existingCount})</span>
        <span class="dot">·</span>
        <span class="mono">${formatBytes(b.sizeBytes)}</span>
      </div>
      ${b.needsAdmin ? `<div class="tweak-flags"><span class="flag flag-admin">${icon('lock', 14)}Требуются права администратора</span></div>` : ''}
    </div>
    <md-filled-tonal-button data-action="restore-backup" data-file="${esc(b.file)}" data-focus-key="restore-${esc(b.file)}" ${state.busy ? 'disabled' : ''}>${slotIcon('rotate')}Восстановить</md-filled-tonal-button>
  </div>`;
}

function backupsContent(): string {
  if (state.backupsLoading && !state.backupsLoaded) {
    return `<div class="${innerClass()}">${adminBanner()}${skeletonBlock(false)}</div>`;
  }
  if (state.backupsError && !state.backupsLoaded) {
    return `<div class="${innerClass()}">
      ${adminBanner()}
      <div class="error-state" role="alert" data-stagger>
        <span class="error-icon">${icon('error', 28)}</span>
        <div class="error-body">
          <div class="error-title">Не удалось получить список резервных копий</div>
          <div class="error-message mono">${esc(state.backupsError)}</div>
          <md-filled-button data-action="reload-backups" data-focus-key="retry">${slotIcon('refresh')}Повторить</md-filled-button>
        </div>
      </div>
    </div>`;
  }
  const dir = state.catalog?.backupDir ?? '';
  const body = !state.backupsLoaded
    ? skeletonBlock(false)
    : state.backups.length === 0
      ? `<div class="empty-state" data-stagger>
          <span class="empty-icon">${icon('backup', 28)}</span>
          <div class="empty-title">Резервных копий пока нет</div>
          <div class="empty-text">Резервная копия реестра создаётся автоматически перед каждым применением или откатом твиков. После первой операции она появится в этом списке.</div>
          <md-filled-tonal-button data-action="goto-first-category" data-focus-key="goto-first">${slotIcon('tune')}К категориям</md-filled-tonal-button>
        </div>`
      : `<section class="backup-list" aria-label="Резервные копии">
          ${state.backups.map(backupRow).join('')}
        </section>`;
  return `<div class="${innerClass()}">
    ${adminBanner()}
    <header class="view-head" data-stagger>
      <h1 class="view-title">Резервные копии</h1>
      <p class="view-subtitle">Перед каждым изменением реестра приложение сохраняет резервную копию затронутых ключей. Копию можно восстановить в любой момент.</p>
      ${dir ? `<div class="tweak-path mono" title="Каталог резервных копий">${icon('folder', 14)}<span>${esc(dir)}</span></div>` : ''}
    </header>
    ${body}
  </div>`;
}

function journalEntryHtml(e: JournalEntry, isNew: boolean): string {
  const resultsOpen = e.results.length > 0 && e.results.length <= 4 ? 'open' : '';
  return `<article class="journal-entry ${isNew ? 'journal-new' : ''}" data-stagger>
    <div class="journal-head">
      <span class="journal-time mono">${formatTime(e.time)}</span>
      <span class="journal-label">${esc(e.label)}</span>
      ${e.target ? `<span class="journal-target">${esc(e.target)}</span>` : ''}
      <span class="journal-counts mono ${e.failed > 0 ? 'has-errors' : ''}">применено: ${e.applied} · ошибок: ${e.failed}</span>
    </div>
    <div class="journal-msg">${esc(e.message)}${e.rebootRecommended ? ' · рекомендуется перезагрузка' : ''}</div>
    ${e.backup ? `<div class="journal-backup mono">${icon('backup', 14)}<span>${esc(e.backup.file)} · ${esc(e.backup.createdLabel)} · записей: ${e.backup.entryCount}</span></div>` : ''}
    ${e.results.length ? `<details class="journal-results" ${resultsOpen}>
      <summary>${icon('expandMore', 18)}<span>Результаты (${e.results.length})</span></summary>
      <ul class="result-list">
        ${e.results
          .map(
            (r) => `<li class="result-item ${r.ok ? 'is-ok' : 'is-fail'}">
              <span class="result-icon">${icon(r.ok ? 'checkCircle' : 'error', 16)}</span>
              <span class="result-key mono">${esc(r.key)}</span>
              <span class="result-msg">${esc(r.message)}</span>
            </li>`,
          )
          .join('')}
      </ul>
    </details>` : ''}
  </article>`;
}

function journalContent(): string {
  const newId = journalNewAllowed ? pendingJournalNewId : null;
  return `<div class="${innerClass()}">
    ${adminBanner()}
    <header class="view-head" data-stagger>
      <h1 class="view-title">Журнал операций</h1>
      <p class="view-subtitle">История применений, откатов и восстановлений в текущем сеансе. Записи хранятся до закрытия приложения.</p>
    </header>
    ${
      state.journal.length === 0
        ? `<div class="empty-state" data-stagger>
            <span class="empty-icon">${icon('history', 28)}</span>
            <div class="empty-title">Журнал пуст</div>
            <div class="empty-text">Примените или откатите твики — сведения о каждой операции, резервной копии и результатах по ключам появятся здесь.</div>
            <md-filled-tonal-button data-action="goto-first-category" data-focus-key="goto-first">${slotIcon('tune')}К категориям</md-filled-tonal-button>
          </div>`
        : `<section class="journal-list" aria-label="История операций">${state.journal.map((e) => journalEntryHtml(e, e.id === newId)).join('')}</section>`
    }
  </div>`;
}

function computeViewKey(): string {
  if (state.loadingCatalog) return 'loading';
  if (state.catalogError) return 'error';
  if (state.view === 'backups') {
    return `backups:${state.backupsLoaded ? 'ready' : state.backupsError ? 'error' : 'loading'}`;
  }
  if (state.view === 'journal') return 'journal';
  const id = state.categoryId;
  if (!state.statusesReady) return `category:${id}:${state.statusesLoading ? 'pending' : 'idle'}`;
  return `category:${id}`;
}

function renderContent(): void {
  if (!contentEl) return;
  const ae = document.activeElement as HTMLElement | null;
  const focusKey = ae?.getAttribute?.('data-focus-key') ?? null;
  const scrollTop = contentEl.scrollTop;

  const viewKey = computeViewKey();
  const viewChanged = viewKey !== lastViewKey;
  const animateView = viewChanged && motionOK();
  viewEnterAllowed = animateView;
  journalNewAllowed = motionOK() && !viewChanged;
  progressAnimPlan = null;

  if (state.view === 'category' && state.catalog && !state.loadingCatalog && !state.catalogError && state.statusesReady) {
    const cat = currentCategory();
    if (cat) {
      const tw = categoryTweaks(cat.id);
      const applied = tw.filter((t) => statusOf(t.id).state === 'applied').length;
      const ratio = tw.length > 0 ? applied / tw.length : 0;
      const key = `cat:${cat.id}`;
      const prev = lastProgress && lastProgress.key === key ? lastProgress.ratio : null;
      if (!animateView && prev !== null && Math.abs(prev - ratio) > 0.0001) {
        progressAnimPlan = { start: prev, target: ratio };
      }
      lastProgress = { key, ratio };
    }
  } else if (viewChanged) {
    lastProgress = null;
  }
  const progressPlan = progressAnimPlan;

  let html: string;
  if (state.loadingCatalog) {
    html = skeletonContent(true);
  } else if (state.catalogError) {
    html = errorContent('Не удалось загрузить каталог твиков', state.catalogError, 'reload-catalog');
  } else if (state.view === 'backups') {
    html = backupsContent();
  } else if (state.view === 'journal') {
    html = journalContent();
  } else {
    html = categoryContent();
  }
  contentEl.innerHTML = html;
  contentEl.scrollTop = scrollTop;

  viewEnterAllowed = false;
  journalNewAllowed = false;
  progressAnimPlan = null;
  pendingStatusChanges.clear();
  pendingJournalNewId = null;
  lastViewKey = viewKey;

  const inner = contentEl.firstElementChild as HTMLElement | null;
  if (animateView && inner) scheduleEnterAnimation(inner);
  if (progressPlan) {
    const fill = inner?.querySelector<HTMLElement>('.summary-fill');
    if (fill) {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (!fill.isConnected) return;
          void fill.getBoundingClientRect();
          fill.classList.add('is-animating');
          fill.style.transform = `scaleX(${progressPlan.target})`;
        });
      });
    }
  }

  if (focusKey) {
    const selector = `[data-focus-key="${CSS.escape(focusKey)}"]`;
    const focusTarget = (): void => {
      const el = contentEl?.querySelector<HTMLElement>(selector);
      if (!el) return;
      el.focus({ preventScroll: true });
      if (el instanceof HTMLInputElement) {
        const end = el.value.length;
        try {
          el.setSelectionRange(end, end);
        } catch {
          /* setSelectionRange недоступен для некоторых типов input */
        }
      }
    };
    focusTarget();
    window.setTimeout(() => {
      if (!contentEl?.isConnected) return;
      const active = document.activeElement;
      if (active && active !== document.body) return;
      focusTarget();
    }, 0);
  }
}

function renderActionBar(): void {
  if (!actionBarEl || !shellEl) return;
  const show = state.view === 'category' && !!state.catalog && !state.catalogError && !!currentCategory();
  if (!show) {
    actionBarEl.classList.add('hidden');
    actionBarEl.innerHTML = '';
    shellEl.classList.remove('has-action-bar');
    return;
  }
  const cat = currentCategory() as CategoryDef;
  const tweaks = categoryTweaks(cat.id);
  const selCount = tweaks.filter((t) => state.selected[t.id]).length;
  const allSelected = selCount === tweaks.length && tweaks.length > 0;
  const appliedIds = tweaks.filter((t) => statusOf(t.id).state === 'applied').map((t) => t.id);
  actionBarEl.classList.remove('hidden');
  shellEl.classList.add('has-action-bar');
  actionBarEl.innerHTML = `<div class="action-bar-inner">
    <div class="action-selection">
      <span class="sel-count mono">Выбрано: ${selCount} из ${tweaks.length}</span>
      <md-text-button data-action="select-all" data-focus-key="act-select-all" ${allSelected ? 'disabled' : ''}>Выбрать все</md-text-button>
      <md-text-button data-action="clear-selection" data-focus-key="act-clear" ${selCount === 0 ? 'disabled' : ''}>Снять выбор</md-text-button>
    </div>
    <div class="action-buttons">
      <md-outlined-button data-action="revert-all" data-focus-key="act-revert-all" ${appliedIds.length === 0 || state.busy ? 'disabled' : ''}>${slotIcon('undo')}Откатить все применённые (${appliedIds.length})</md-outlined-button>
      <md-filled-button data-action="apply-selected" data-focus-key="act-apply-selected" ${selCount === 0 || state.busy ? 'disabled' : ''}>${slotIcon('check')}Применить выбранные (${selCount})</md-filled-button>
    </div>
  </div>`;
}

function dialogKey(d: ConfirmDialog): string {
  return [d.title, d.confirmLabel, d.danger ? '1' : '0', d.body.join('|'), d.warnings.map((w) => `${w.kind}:${w.text}`).join('|')].join('#');
}

function warningIcon(kind: string): string {
  if (kind === 'admin') return 'lock';
  if (kind === 'reboot') return 'restart';
  if (kind === 'error') return 'error';
  return 'info';
}

function closeActiveDialog(): void {
  if (!activeDialog) return;
  const el = activeDialog.el;
  activeDialog = null;
  try {
    el.open = false;
  } catch {
    /* элемент уже удалён */
  }
  window.setTimeout(() => {
    if (!el.isConnected) return;
  }, 0);
}

function renderDialog(): void {
  if (!state.dialog) {
    closeActiveDialog();
    return;
  }
  const d = state.dialog;
  const key = dialogKey(d);
  if (activeDialog && activeDialog.key === key && activeDialog.el.isConnected) return;
  if (activeDialog) {
    activeDialog.el.remove();
    activeDialog = null;
  }
  const dlg = document.createElement('md-dialog') as HTMLElement & { open: boolean };
  dlg.className = `mo-dialog${motionOK() ? ' dialog-enter' : ''}`;
  dlg.innerHTML = `
    <div slot="icon" class="dialog-icon ${d.danger ? 'is-danger' : ''}">${icon(d.danger ? 'warning' : 'info', 24)}</div>
    <h2 slot="headline" class="dialog-headline">${esc(d.title)}</h2>
    <div slot="content" class="dialog-content">
      ${d.body.map((p) => `<p>${esc(p)}</p>`).join('')}
      ${d.warnings
        .map(
          (w) =>
            `<div class="dialog-warning warning-${w.kind}">${icon(warningIcon(w.kind), 18)}<span>${esc(w.text)}</span></div>`,
        )
        .join('')}
    </div>
    <div slot="actions" class="dialog-actions">
      <md-text-button data-action="dialog-cancel" data-focus-key="dialog-cancel">Отмена</md-text-button>
      <md-filled-button class="${d.danger ? 'danger-button' : ''}" data-action="dialog-confirm" data-focus-key="dialog-confirm">${esc(d.confirmLabel)}</md-filled-button>
    </div>`;
  document.body.appendChild(dlg);
  activeDialog = { el: dlg, key };
  dlg.addEventListener('closed', () => {
    dlg.remove();
    if (activeDialog?.el === dlg) activeDialog = null;
    if (state.dialog && dialogKey(state.dialog) === key) state.dialog = null;
  });
  try {
    dlg.open = true;
  } catch {
    dlg.setAttribute('open', '');
  }
}

function renderAll(): void {
  renderSidebar();
  renderTopbar();
  renderLoading();
  renderContent();
  renderActionBar();
  renderDialog();
  renderSnackbar();
}

async function refreshStatuses(quiet = false): Promise<void> {
  if (!state.catalog) return;
  const seq = ++statusSeq;
  if (!quiet) {
    state.statusesLoading = true;
    renderAll();
  }
  try {
    const list = await call<TweakState[]>('get_statuses', { overrides: buildOverrides() });
    if (seq !== statusSeq) return;
    const map: Record<string, TweakState> = {};
    for (const s of list) map[s.id] = s;
    const changed = new Set<string>();
    if (state.statusesReady) {
      for (const s of list) {
        const prev = state.statuses[s.id];
        if (prev && prev.state !== s.state) changed.add(s.id);
      }
    }
    pendingStatusChanges = changed;
    state.statuses = map;
    state.statusesReady = true;
  } catch (e) {
    if (seq !== statusSeq) return;
    if (!quiet) showSnackbar(`Не удалось прочитать статусы реестра: ${errorText(e)}`, 'error');
  } finally {
    if (seq === statusSeq) {
      state.statusesLoading = false;
      renderAll();
    }
  }
}

function scheduleStatusRefresh(): void {
  if (statusTimer !== undefined) window.clearTimeout(statusTimer);
  statusTimer = window.setTimeout(() => {
    statusTimer = undefined;
    void refreshStatuses(true);
  }, 350);
}

async function loadBackups(quiet = false): Promise<void> {
  state.backupsLoading = true;
  if (!quiet) {
    state.backupsError = null;
    renderAll();
  } else {
    renderLoading();
  }
  try {
    const list = await call<BackupInfo[]>('list_backups');
    state.backups = list;
    state.backupsLoaded = true;
    state.backupsError = null;
  } catch (e) {
    if (!state.backupsLoaded) {
      state.backupsError = errorText(e);
    } else if (!quiet) {
      showSnackbar(`Не удалось обновить список резервных копий: ${errorText(e)}`, 'error');
    }
  } finally {
    state.backupsLoading = false;
    renderAll();
  }
}

async function loadCatalog(): Promise<void> {
  state.loadingCatalog = true;
  state.catalogError = null;
  renderAll();
  try {
    const cat = await call<Catalog>('get_catalog');
    state.catalog = cat;
    state.loadingCatalog = false;
    if (!state.categoryId || !cat.categories.some((c) => c.id === state.categoryId)) {
      state.categoryId = cat.categories[0]?.id ?? '';
    }
    initOverrides(cat);
    state.statusesReady = false;
    state.statuses = {};
    renderAll();
    await refreshStatuses();
  } catch (e) {
    state.loadingCatalog = false;
    state.catalogError = errorText(e);
    renderAll();
  }
}

function reportSnackbar(report: ApplyReport, fallback: string): { text: string; kind: 'ok' | 'error' } {
  let text = report.message || fallback;
  if (report.rebootRecommended) text += '. Рекомендуется перезагрузка';
  return { text, kind: report.failed > 0 ? 'error' : 'ok' };
}

function confirmDialog(title: string, body: string[], warnings: ConfirmDialog['warnings'], confirmLabel: string, onConfirm: () => void, danger = false): void {
  state.dialog = { title, body, warnings, confirmLabel, onConfirm, danger };
  renderDialog();
}

async function doApply(ids: string[], targetLabel: string): Promise<void> {
  if (ids.length === 0 || state.busy) return;
  state.busy = true;
  renderTopbar();
  renderLoading();
  renderActionBar();
  try {
    const report = await call<ApplyReport>('apply_tweaks', { ids, overrides: buildOverrides() });
    pushJournal({
      action: 'apply',
      label: 'Применение твиков',
      target: targetLabel,
      applied: report.applied,
      failed: report.failed,
      results: report.results,
      backup: report.backup,
      message: report.message,
      rebootRecommended: report.rebootRecommended,
    });
    const note = reportSnackbar(report, `Применено твиков: ${report.applied}`);
    showSnackbar(note.text, note.kind);
    state.busy = false;
    await refreshStatuses(true);
    if (state.backupsLoaded) await loadBackups(true);
  } catch (e) {
    state.busy = false;
    showSnackbar(`Ошибка применения: ${errorText(e)}`, 'error');
    renderAll();
  } finally {
    if (state.busy) state.busy = false;
  }
}

async function doRevert(ids: string[], targetLabel: string): Promise<void> {
  if (ids.length === 0 || state.busy) return;
  state.busy = true;
  renderTopbar();
  renderLoading();
  renderActionBar();
  try {
    const report = await call<ApplyReport>('revert_tweaks', { ids });
    pushJournal({
      action: 'revert',
      label: 'Откат твиков',
      target: targetLabel,
      applied: report.applied,
      failed: report.failed,
      results: report.results,
      backup: report.backup,
      message: report.message,
      rebootRecommended: report.rebootRecommended,
    });
    const note = reportSnackbar(report, `Откатано твиков: ${report.applied}`);
    showSnackbar(note.text, note.kind);
    state.busy = false;
    await refreshStatuses(true);
    if (state.backupsLoaded) await loadBackups(true);
  } catch (e) {
    state.busy = false;
    showSnackbar(`Ошибка отката: ${errorText(e)}`, 'error');
    renderAll();
  } finally {
    if (state.busy) state.busy = false;
  }
}

async function doRestore(file: string): Promise<void> {
  if (state.busy) return;
  state.busy = true;
  renderTopbar();
  renderLoading();
  renderActionBar();
  try {
    const report = await call<ApplyReport>('restore_backup', { file });
    pushJournal({
      action: 'restore',
      label: 'Восстановление резервной копии',
      target: file,
      applied: report.applied,
      failed: report.failed,
      results: report.results,
      backup: report.backup,
      message: report.message,
      rebootRecommended: report.rebootRecommended,
    });
    const note = reportSnackbar(report, report.failed > 0 ? 'Не удалось восстановить копию' : 'Резервная копия восстановлена');
    showSnackbar(note.text, note.kind);
    state.busy = false;
    await refreshStatuses(true);
    await loadBackups(true);
  } catch (e) {
    state.busy = false;
    showSnackbar(`Ошибка восстановления: ${errorText(e)}`, 'error');
    renderAll();
  } finally {
    if (state.busy) state.busy = false;
  }
}

async function relaunchAdmin(): Promise<void> {
  if (state.busy) return;
  state.busy = true;
  renderTopbar();
  renderLoading();
  renderActionBar();
  try {
    await call<void>('relaunch_as_admin');
    showSnackbar('Запрос на перезапуск с правами администратора отправлен', 'info');
  } catch (e) {
    const msg = errorText(e);
    showSnackbar(msg, 'error');
    pushJournal({
      action: 'relaunch',
      label: 'Перезапуск от имени администратора',
      target: '',
      applied: 0,
      failed: 1,
      results: [],
      backup: null,
      message: msg,
      rebootRecommended: false,
    });
  } finally {
    state.busy = false;
    renderAll();
  }
}

function askApply(ids: string[], scopeLabel: string): void {
  const cat = state.catalog;
  if (!cat || ids.length === 0) return;
  const list = ids.map((id) => tweakById(id)).filter((t): t is TweakDef => !!t);
  const adminTweaks = list.filter((t) => t.requiresAdmin).length;
  const reboot = list.some((t) => t.reboot);
  const warnings: ConfirmDialog['warnings'] = [];
  if (!cat.isAdmin && adminTweaks > 0) {
    warnings.push({
      kind: 'admin',
      text: `Приложение запущено без прав администратора: ${adminTweaks} из ${list.length} твиков изменяют разделы HKLM и могут завершиться ошибкой.`,
    });
  } else if (adminTweaks > 0) {
    warnings.push({
      kind: 'admin',
      text: `Часть твиков (${adminTweaks}) изменяет системные разделы HKLM — требуются права администратора.`,
    });
  }
  if (reboot) warnings.push({ kind: 'reboot', text: 'Для выбранных твиков рекомендуется перезагрузка Windows.' });
  warnings.push({ kind: 'info', text: 'Перед изменением реестра автоматически создаётся резервная копия.' });
  const title = ids.length === 1 ? `Применить твик?` : `Применить выбранные твики (${ids.length})?`;
  confirmDialog(
    title,
    [`Область: ${scopeLabel}.`, `Будет применено твиков: ${ids.length}.`],
    warnings,
    `Применить (${ids.length})`,
    () => {
      void doApply(ids, scopeLabel);
    },
  );
}

function askRevert(ids: string[], scopeLabel: string): void {
  const list = ids.map((id) => tweakById(id)).filter((t): t is TweakDef => !!t);
  const needsAdmin = list.some((t) => t.requiresAdmin);
  const warnings: ConfirmDialog['warnings'] = [
    { kind: 'info', text: 'Значения реестра будут возвращены к значениям по умолчанию (или удалены, если значение по умолчанию отсутствует).' },
  ];
  if (needsAdmin && !state.catalog?.isAdmin) {
    warnings.push({ kind: 'admin', text: 'Часть твиков расположена в HKLM: без прав администратора откат может завершиться ошибкой.' });
  }
  if (list.some((t) => t.reboot)) warnings.push({ kind: 'reboot', text: 'Для части твиков может потребоваться перезагрузка.' });
  confirmDialog(
    `Откатить твики (${ids.length})?`,
    [`Область: ${scopeLabel}.`, `Будет откачено твиков: ${ids.length}.`],
    warnings,
    `Откатить (${ids.length})`,
    () => {
      void doRevert(ids, scopeLabel);
    },
    true,
  );
}

function askRestore(file: string): void {
  const b = state.backups.find((x) => x.file === file);
  const warnings: ConfirmDialog['warnings'] = [
    { kind: 'info', text: 'Текущие значения затронутых ключей будут заменены значениями из резервной копии.' },
  ];
  if (b?.needsAdmin && !state.catalog?.isAdmin) {
    warnings.push({ kind: 'admin', text: 'Копия содержит ключи HKLM: без прав администратора восстановление может завершиться ошибкой.' });
  }
  confirmDialog(
    'Восстановить резервную копию?',
    [`Файл: ${file}`, b ? `Создана: ${b.createdLabel} · записей: ${b.entryCount}` : ''],
    warnings,
    'Восстановить',
    () => {
      void doRestore(file);
    },
    true,
  );
}

function doRevertAllCurrent(): void {
  const cat = currentCategory();
  if (!cat) return;
  const ids = categoryTweaks(cat.id)
    .filter((t) => statusOf(t.id).state === 'applied')
    .map((t) => t.id);
  if (ids.length === 0) return;
  askRevert(ids, `Категория «${cat.title}», все применённые`);
}

function doApplyAll(): void {
  if (!state.catalog) return;
  const ids = state.catalog.tweaks.map((t) => t.id);
  askApply(ids, 'Все твики каталога');
}

function handleDialogAction(action: string): boolean {
  if (action === 'dialog-cancel') {
    state.dialog = null;
    closeActiveDialog();
    return true;
  }
  if (action === 'dialog-confirm') {
    const d = state.dialog;
    state.dialog = null;
    closeActiveDialog();
    if (d) d.onConfirm();
    return true;
  }
  return false;
}

function onDocumentClick(ev: MouseEvent): void {
  const target = ev.target as HTMLElement | null;
  const el = target?.closest?.('[data-action]') as HTMLElement | null;
  if (!el) return;
  const action = el.dataset.action ?? '';
  if (handleDialogAction(action)) return;

  switch (action) {
    case 'goto-category': {
      const id = el.dataset.id;
      if (!id) return;
      state.view = 'category';
      state.categoryId = id;
      if (contentEl) contentEl.scrollTop = 0;
      renderAll();
      break;
    }
    case 'goto-backups': {
      state.view = 'backups';
      renderAll();
      if (!state.backupsLoaded && !state.backupsLoading) void loadBackups();
      break;
    }
    case 'goto-journal': {
      state.view = 'journal';
      renderAll();
      break;
    }
    case 'goto-first-category': {
      const first = state.catalog?.categories[0];
      if (first) {
        state.view = 'category';
        state.categoryId = first.id;
        if (contentEl) contentEl.scrollTop = 0;
      }
      renderAll();
      break;
    }
    case 'toggle-theme': {
      toggleTheme();
      break;
    }
    case 'refresh': {
      if (state.busy) return;
      void refreshStatuses();
      if (state.view === 'backups' || state.backupsLoaded) void loadBackups(true);
      break;
    }
    case 'reload-catalog': {
      void loadCatalog();
      break;
    }
    case 'reload-backups': {
      void loadBackups();
      break;
    }
    case 'relaunch-admin': {
      void relaunchAdmin();
      break;
    }
    case 'apply-all': {
      doApplyAll();
      break;
    }
    case 'select-all': {
      const cat = currentCategory();
      if (!cat) return;
      for (const t of categoryTweaks(cat.id)) state.selected[t.id] = true;
      renderContent();
      renderActionBar();
      break;
    }
    case 'clear-selection': {
      const cat = currentCategory();
      if (!cat) return;
      for (const t of categoryTweaks(cat.id)) delete state.selected[t.id];
      renderContent();
      renderActionBar();
      break;
    }
    case 'apply-selected': {
      const cat = currentCategory();
      if (!cat) return;
      const ids = selectedIds(cat.id);
      askApply(ids, `Категория «${cat.title}»`);
      break;
    }
    case 'revert-all': {
      doRevertAllCurrent();
      break;
    }
    case 'revert-one': {
      const id = el.dataset.id;
      const t = id ? tweakById(id) : undefined;
      if (!id || !t) return;
      void doRevert([id], `Твик ${t.key}`);
      break;
    }
    case 'restore-backup': {
      const file = el.dataset.file;
      if (!file) return;
      askRestore(file);
      break;
    }
    case 'open-reg': {
      const id = el.dataset.id;
      const t = id ? tweakById(id) : undefined;
      if (!t) return;
      void call<void>('open_registry_key', { path: t.registryPath }).catch((e: unknown) => {
        showSnackbar(`Не удалось открыть раздел реестра: ${errorText(e)}`, 'error');
      });
      break;
    }
    case 'step': {
      const id = el.dataset.id;
      const dir = Number(el.dataset.dir ?? '0');
      const t = id ? tweakById(id) : undefined;
      if (!id || !t || !isNumeric(t) || !dir) return;
      const cur = parseStrict(state.overrides[id] ?? t.value);
      const base = cur === null ? Number(t.value) : cur;
      const min = t.min ?? base;
      const max = t.max ?? base;
      const next = Math.min(max, Math.max(min, base + dir));
      state.overrides[id] = String(next);
      delete state.overrideErrors[id];
      patchOverrideRow(id);
      if (motionOK()) {
        el.classList.remove('step-pressed');
        void el.offsetWidth;
        el.classList.add('step-pressed');
        window.setTimeout(() => el.classList.remove('step-pressed'), 150);
      }
      scheduleStatusRefresh();
      break;
    }
    default:
      break;
  }
}

function onDocumentChange(ev: Event): void {
  const target = ev.target as HTMLElement | null;
  const cb = target?.closest?.('[data-check]') as (HTMLElement & { checked: boolean }) | null;
  if (cb) {
    const id = cb.dataset.check;
    if (!id) return;
    if (cb.checked) state.selected[id] = true;
    else delete state.selected[id];
    renderContent();
    renderActionBar();
    return;
  }
  const inp = target?.closest?.('[data-override]') as HTMLInputElement | null;
  if (inp) {
    const id = inp.dataset.override;
    if (!id) return;
    const t = tweakById(id);
    if (!t || !isNumeric(t)) return;
    const n = parseStrict(inp.value);
    if (n !== null && !validateOverride(t, inp.value)) {
      state.overrides[id] = String(n);
      delete state.overrideErrors[id];
      patchOverrideRow(id);
    }
  }
}

function onDocumentInput(ev: Event): void {
  const target = ev.target as HTMLElement | null;
  const inp = target?.closest?.('[data-override]') as HTMLInputElement | null;
  if (!inp) return;
  const id = inp.dataset.override;
  if (!id) return;
  const t = tweakById(id);
  if (!t || !isNumeric(t)) return;
  state.overrides[id] = inp.value;
  const err = validateOverride(t, inp.value);
  if (err) state.overrideErrors[id] = err;
  else delete state.overrideErrors[id];
  patchOverrideRow(id);
  if (!err) scheduleStatusRefresh();
}

function mount(root: HTMLElement): void {
  root.innerHTML = `<div class="app-shell" id="shell">
    <aside class="sidebar" id="sidebar"></aside>
    <div class="main">
      <div class="topbar-zone">
        <header class="topbar" id="topbar"></header>
        <div class="loading-bar" id="loadingbar"></div>
      </div>
      <div class="content" id="content" tabindex="-1"></div>
      <footer class="action-bar hidden" id="actionbar"></footer>
    </div>
  </div>
  <div class="snackbar" id="snackbar" role="status" aria-live="polite"></div>`;

  shellEl = root.querySelector<HTMLElement>('#shell');
  sidebarEl = root.querySelector<HTMLElement>('#sidebar');
  topbarEl = root.querySelector<HTMLElement>('#topbar');
  loadingBarEl = root.querySelector<HTMLElement>('#loadingbar');
  contentEl = root.querySelector<HTMLElement>('#content');
  actionBarEl = root.querySelector<HTMLElement>('#actionbar');
  snackbarEl = root.querySelector<HTMLElement>('#snackbar');

  document.addEventListener('click', onDocumentClick);
  document.addEventListener('change', onDocumentChange);
  document.addEventListener('input', onDocumentInput);
}

export function startApp(root: HTMLElement): void {
  initTheme();
  mount(root);
  renderAll();
  void loadCatalog();
}
