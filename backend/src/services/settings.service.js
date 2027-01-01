'use strict';

const repo = require('../repositories/settings.repository');
const access = require('./access');
const config = require('../config');
const { ValidationError } = require('../utils/http-errors');

const DICOM_GROUP = 'DICOM receiver';

const yesNo = (raw) => {
  const v = raw.trim().toLowerCase();
  if (['yes', 'y', 'true', 'on', '1', 'enabled'].includes(v)) return 'Yes';
  if (['no', 'n', 'false', 'off', '0', 'disabled'].includes(v)) return 'No';
  throw new ValidationError({ 'dicom.enabled': 'Enter Yes or No.' });
};

const aeTitle = (raw, key = 'dicom.aeTitle') => {
  const v = raw.trim();
  if (v.length > 16 || !/^[\x20-\x7e]+$/.test(v) || v.includes('\\')) {
    throw new ValidationError({ [key]: 'An AE title is 1 to 16 letters, digits or symbols (no backslash).' });
  }
  return v;
};

/**
 * The simple one-value settings an administrator can change. To add one: add an entry here (with a `check` that returns the
 * value to store, or throws a ValidationError, and a `defaultValue`) and read it through `get`.
 * Document folders are a list, so they live in document-folder.service.
 */
const DEFINITIONS = [
  {
    key: 'dicom.enabled',
    group: DICOM_GROUP,
    label: 'Receive DICOM images',
    description: 'Yes lets other PACS, modalities and workstations send studies to this system (DICOM C-STORE). Nothing is listening while this is No.',
    placeholder: 'Yes or No',
    options: ['Yes', 'No'],
    defaultValue: () => 'No',
    check: async (raw) => yesNo(raw),
  },
  {
    key: 'dicom.aeTitle',
    group: DICOM_GROUP,
    label: 'AE title',
    description: 'The Application Entity title of this system. Senders must use it as the called AE title. Up to 16 characters; not case sensitive.',
    placeholder: 'DIVPACS',
    defaultValue: () => 'DIVPACS',
    check: async (raw) => aeTitle(raw),
  },
  {
    key: 'dicom.port',
    group: DICOM_GROUP,
    label: 'Port',
    description: 'The TCP port the receiver listens on. Allow it through the Windows firewall for the sending systems.',
    placeholder: '11112',
    defaultValue: () => '11112',
    check: async (raw) => {
      const n = Number(raw.trim());
      if (!Number.isInteger(n) || n < 1 || n > 65535) throw new ValidationError({ 'dicom.port': 'Enter a port from 1 to 65535.' });
      if (n === config.http.port || n === config.https.port) throw new ValidationError({ 'dicom.port': 'That port is used by the web application.' });
      return String(n);
    },
  },
];
const byKey = new Map(DEFINITIONS.map((d) => [d.key, d]));

/* ---------- Cache: file reads must not wait on the database every time ---------- */

let cache = null; // { rows: Map(key -> stored row) }
let loading = null;

async function load() {
  const rows = await repo.getAll();
  cache = { rows: new Map(rows.map((r) => [r.key, r])) };
  return cache;
}

async function ensureLoaded() {
  if (cache) return cache;
  loading ||= load().finally(() => {
    loading = null;
  });
  return loading;
}

function effective(def, row) {
  return row?.value ? row.value : def.defaultValue();
}

/** The current value of a setting (its default when nobody changed it). */
async function get(key) {
  const def = byKey.get(key);
  const { rows } = await ensureLoaded();
  return effective(def, rows.get(key));
}

/** Calls fn(changedKeys) after a successful save, so a running feature can apply the new value without a restart. */
const listeners = [];
const onChange = (fn) => listeners.push(fn);

/* ---------- Screen ---------- */

const canEdit = (user) => access.canAnywhere(user.access, 'SETTINGS_EDIT');

async function list(user) {
  const { rows } = await load(); // always fresh for the screen
  return {
    canEdit: canEdit(user),
    settings: DEFINITIONS.map((d) => {
      const row = rows.get(d.key);
      return {
        key: d.key,
        group: d.group,
        label: d.label,
        description: d.description,
        placeholder: d.placeholder,
        options: d.options || null,
        value: row?.value ?? '',
        defaultValue: d.defaultValue(),
        isDefault: !row?.value,
        updatedAt: row?.updatedAt ?? null,
        updatedBy: row?.updatedBy ?? null,
      };
    }),
  };
}

/** body: { settings: { [key]: value } } — an empty value restores the default. Returns the keys that changed. */
async function update(body, user) {
  const submitted = body && typeof body.settings === 'object' && body.settings && !Array.isArray(body.settings) ? body.settings : null;
  if (!submitted || !Object.keys(submitted).length) throw new ValidationError({}, 'Nothing to save.');
  const unknown = Object.keys(submitted).filter((k) => !byKey.has(k));
  if (unknown.length) throw new ValidationError({}, `Unknown setting: ${unknown.join(', ')}.`);
  for (const [k, v] of Object.entries(submitted)) {
    if (typeof v !== 'string') throw new ValidationError({ [k]: 'Enter a value.' });
  }

  const { rows } = await load();
  // Check every value first so one bad entry saves nothing.
  const fields = {};
  const checked = [];
  for (const [key, raw] of Object.entries(submitted)) {
    try {
      checked.push([key, raw.trim() === '' ? null : await byKey.get(key).check(raw)]);
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      Object.assign(fields, err.fields || { [key]: err.message });
    }
  }
  if (Object.keys(fields).length) throw new ValidationError(fields);

  const changed = [];
  for (const [key, next] of checked) {
    if (next === (rows.get(key)?.value ?? null)) continue;
    await repo.set(key, next, user.id);
    changed.push(key);
  }
  if (changed.length) {
    await load();
    for (const fn of listeners) Promise.resolve(fn(changed)).catch(() => {});
  }
  return { changed };
}

module.exports = { DEFINITIONS, get, list, update, canEdit, onChange };
