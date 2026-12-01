// What this browser remembers about each card: which project it last held.
// A card that was wiped (or replaced) keeps no record of itself, so this small
// map is what lets Studio offer "Restore <name> to this card". It lives in this
// browser only and never blocks anything: every read and write is best effort.

export const CARD_PROJECT_MEMORY_KEY = 'lw_card_project_memory_v1';
const MAX_CARDS = 24;

function storageOf(options = {}) {
  if (options.storage) return options.storage;
  try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch { return null; }
}

function clean(value) { return String(value ?? '').trim(); }

function normalizeEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const projectId = clean(entry.projectId);
  if (!projectId) return null;
  return {
    libraryRecordId: clean(entry.libraryRecordId),
    // The signed-in library's record id, when this browser has seen one.
    cloudId: clean(entry.cloudId),
    projectId,
    name: clean(entry.name) || 'Untitled Project',
    fingerprint: clean(entry.fingerprint).toLowerCase(),
    at: Number.isFinite(Number(entry.at)) ? Number(entry.at) : 0,
  };
}

/** The whole map, cardId -> entry. Never throws. */
export function readCardProjectMemory(options = {}) {
  const storage = storageOf(options);
  if (!storage) return {};
  try {
    const parsed = JSON.parse(storage.getItem(CARD_PROJECT_MEMORY_KEY) || '{}');
    const out = {};
    for (const [cardId, entry] of Object.entries(parsed && typeof parsed === 'object' ? parsed : {})) {
      const normalized = normalizeEntry(entry);
      if (cardId && normalized) out[cardId] = normalized;
    }
    return out;
  } catch { return {}; }
}

export function recallCardProject(cardId, options = {}) {
  const id = clean(cardId);
  return id ? (readCardProjectMemory(options)[id] || null) : null;
}

/** Remember that `cardId` now holds this project. Returns the entry, or null. */
export function rememberCardProject(cardId, entry, options = {}) {
  const id = clean(cardId);
  const normalized = normalizeEntry({ at: options.now ?? Date.now(), ...entry });
  const storage = storageOf(options);
  if (!id || !normalized || !storage) return null;
  try {
    const map = readCardProjectMemory(options);
    map[id] = normalized;
    const keep = Object.entries(map).sort((a, b) => b[1].at - a[1].at).slice(0, MAX_CARDS);
    storage.setItem(CARD_PROJECT_MEMORY_KEY, JSON.stringify(Object.fromEntries(keep)));
    return normalized;
  } catch { return null; }
}

export function forgetCardProject(cardId, options = {}) {
  const id = clean(cardId);
  const storage = storageOf(options);
  if (!id || !storage) return;
  try {
    const map = readCardProjectMemory(options);
    delete map[id];
    storage.setItem(CARD_PROJECT_MEMORY_KEY, JSON.stringify(map));
  } catch { /* nothing to forget */ }
}

/**
 * The library record that holds this project, created when there is none, so a
 * remembered libraryRecordId always resolves. `deps` are the project-library
 * functions, injected so this stays testable without a browser.
 */
export function ensureLibraryRecordFor(project, deps = {}) {
  const { listRecords, createRecord, saveRecord } = deps;
  if (!project?.id || !listRecords || !createRecord || !saveRecord) return '';
  try {
    const existing = listRecords().find(record => record?.project?.id === project.id);
    if (existing) return existing.id;
    return saveRecord(createRecord(project))?.id || '';
  } catch { return ''; }
}
