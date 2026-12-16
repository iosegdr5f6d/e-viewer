'use strict';

const $ = id => document.getElementById(id);
const ratingEl = $('rating');
const orderEl = $('order');
const inputEl = $('tagInput');
const loadBtn = $('loadBtn');
const copyBtn = $('copyBtn');
const openBtn = $('openBtn');
const prevBtn = $('prevBtn');
const nextBtn = $('nextBtn');
const mediaStage = $('mediaStage');
const tagsToggle = $('tagsToggle');
const tagsCaret = $('tagsCaret');
const tagList = $('tagList');
const toast = $('toast');
const confirmDialog = $('confirmDialog');
const confirmText = $('confirmText');
const cancelOpen = $('cancelOpen');
const confirmOpen = $('confirmOpen');
const tagHighlight = $('tagHighlight');
const tagHighlightContent = $('tagHighlightContent');
const tagAutocomplete = $('tagAutocomplete');
const invalidTagMenu = $('invalidTagMenu');

const state = {
  sessionId: sessionStorage.getItem('e621-browser-session') || crypto.randomUUID(),
  query: '',
  page: 1,
  window: [],
  index: 0,
  hasMore: true,
  currentPost: null,
  tagsOpen: false,
  loading: false,
  mode: 'search',
  lastErrorSignature: '',
  requestToken: 0,
  search: {input: '', rating: 'safe', order: 'favcount'},
  prefetchPromise: null,
};

// Keep only the four neighbouring media resources warm; never mount or play
// hidden media elements in the visible media stage.
const mediaPreloads = new Map();
const tagValidationCache = new Map();
const tagValidationRequests = new Map();
const tagSuggestionCache = new Map();
const TAG_SUGGESTION_CACHE_MS = 24 * 60 * 60_000;
const TAG_EMPTY_SUGGESTION_CACHE_MS = 60_000;
const TAG_VALIDATION_CACHE_MS = 24 * 60 * 60_000;
const TAG_INVALID_CACHE_MS = 10 * 60_000;
const TAG_INDEX_CACHE_MS = 7 * 24 * 60 * 60_000;
const TAG_INDEX_MAX = 5000;
const TAG_QUERY_MAX = 1000;
const TAG_CACHE_DB_NAME = 'e621-tag-cache';
const TAG_CACHE_DB_VERSION = 1;
let tagCacheDbPromise = null;
const localTagIndex = new Map();
let tagValidationQueue = Promise.resolve();
let autocompleteSequence = 0;
let autocompleteTimer = null;
let autocompleteController = null;
let activeAutocompleteRange = null;
let autocompleteItems = [];
let selectedSuggestionIndex = -1;
let invalidMenuHideTimer = null;
let hoveredInvalidTag = null;
const submittedTagKeys = new Set();

sessionStorage.setItem('e621-browser-session', state.sessionId);

// Only e621-returned tag names and recommendation sets are persisted. IndexedDB
// keeps this small, incrementally learned cache across page reloads and visits.
function openTagCacheDb() {
  if (!window.indexedDB) return Promise.resolve(null);
  if (tagCacheDbPromise) return tagCacheDbPromise;

  tagCacheDbPromise = new Promise(resolve => {
    try {
      const request = window.indexedDB.open(TAG_CACHE_DB_NAME, TAG_CACHE_DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('tags')) db.createObjectStore('tags', {keyPath: 'key'});
        if (!db.objectStoreNames.contains('queries')) db.createObjectStore('queries', {keyPath: 'key'});
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => db.close();
        resolve(db);
      };
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch (_) {
      resolve(null);
    }
  });
  return tagCacheDbPromise;
}

function tagCacheTransaction(storeName, mode, operation) {
  return openTagCacheDb().then(db => new Promise(resolve => {
    if (!db) return resolve(null);

    let result = null;
    try {
      const transaction = db.transaction(storeName, mode);
      const request = operation(transaction.objectStore(storeName));
      if (request && typeof request === 'object' && 'onsuccess' in request) {
        request.onsuccess = () => { result = request.result ?? null; };
        request.onerror = () => { result = null; };
      }
      transaction.oncomplete = () => resolve(result);
      transaction.onerror = () => resolve(null);
      transaction.onabort = () => resolve(null);
    } catch (_) {
      resolve(null);
    }
  }));
}

function normalizedTagName(value) {
  const name = String(value || '').trim();
  if (!name || /\s/.test(name) || name.includes(':')) return '';
  return name;
}

function setBoundedMap(map, key, value, maximum) {
  map.delete(key);
  map.set(key, value);
  while (map.size > maximum) map.delete(map.keys().next().value);
}

async function pruneTagCacheStore(storeName, maximum) {
  const records = await tagCacheTransaction(storeName, 'readonly', store => store.getAll());
  if (!Array.isArray(records) || records.length <= maximum) return;

  records.sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
  const staleKeys = records.slice(maximum).map(record => record.key);
  if (staleKeys.length) {
    await tagCacheTransaction(storeName, 'readwrite', store => {
      staleKeys.forEach(key => store.delete(key));
      return store.getAll();
    });
  }
}

function rememberVerifiedTags(names) {
  const now = Date.now();
  const records = [];
  for (const rawName of names || []) {
    const name = normalizedTagName(rawName);
    const key = name.toLowerCase();
    if (!name) continue;

    localTagIndex.delete(key);
    localTagIndex.set(key, {name, verifiedAt: now});
    setBoundedMap(tagValidationCache, key, {valid: true, suggestions: [], validatedAt: now}, TAG_INDEX_MAX);
    records.push({key, name, valid: true, validatedAt: now, updatedAt: now});
  }

  while (localTagIndex.size > TAG_INDEX_MAX) localTagIndex.delete(localTagIndex.keys().next().value);
  if (!records.length) return Promise.resolve();

  return tagCacheTransaction('tags', 'readwrite', store => {
    records.forEach(record => store.put(record));
    return store.getAll();
  }).then(recordsInStore => {
    if (Array.isArray(recordsInStore) && recordsInStore.length > TAG_INDEX_MAX) {
      return pruneTagCacheStore('tags', TAG_INDEX_MAX);
    }
  }).catch(() => {});
}

function rememberInvalidTag(tag, suggestions = []) {
  const name = normalizedTagName(tag);
  const key = name.toLowerCase();
  if (!name) return Promise.resolve();

  const now = Date.now();
  const verifiedSuggestions = [...new Set((Array.isArray(suggestions) ? suggestions : [])
    .map(normalizedTagName).filter(Boolean))];
  localTagIndex.delete(key);
  setBoundedMap(tagValidationCache, key, {valid: false, suggestions: verifiedSuggestions, validatedAt: now}, TAG_INDEX_MAX);

  return tagCacheTransaction('tags', 'readwrite', store => {
    store.put({key, name, valid: false, suggestions: verifiedSuggestions, validatedAt: now, updatedAt: now});
    return store.getAll();
  }).then(records => {
    if (Array.isArray(records) && records.length > TAG_INDEX_MAX) {
      return pruneTagCacheStore('tags', TAG_INDEX_MAX);
    }
  }).catch(() => {});
}

function rememberSuggestionSet(query, suggestions) {
  const key = String(query || '').trim().toLowerCase();
  if (!key || !Array.isArray(suggestions)) return Promise.resolve();

  const names = [...new Set(suggestions.map(normalizedTagName).filter(Boolean))];
  const now = Date.now();
  setBoundedMap(tagSuggestionCache, key, {time: now, suggestions: names}, TAG_QUERY_MAX);
  const saveVerifiedTags = names.length ? rememberVerifiedTags(names) : Promise.resolve();

  return saveVerifiedTags.then(() => tagCacheTransaction('queries', 'readwrite', store => {
    store.put({key, suggestions: names, updatedAt: now});
    return store.getAll();
  })).then(records => {
    if (Array.isArray(records) && records.length > TAG_QUERY_MAX) {
      return pruneTagCacheStore('queries', TAG_QUERY_MAX);
    }
  }).catch(() => {});
}

async function loadPersistentTagCache() {
  const [tagRecords, queryRecords] = await Promise.all([
    tagCacheTransaction('tags', 'readonly', store => store.getAll()),
    tagCacheTransaction('queries', 'readonly', store => store.getAll())
  ]);
  const now = Date.now();
  const expiredTagKeys = [];
  const sortedTags = (Array.isArray(tagRecords) ? tagRecords : [])
    .filter(record => record?.key && record?.name)
    .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));

  for (const record of sortedTags) {
    const key = String(record.key).toLowerCase();
    const validatedAt = Number(record.validatedAt || record.updatedAt || 0);
    const verifiedAt = Number(record.updatedAt || validatedAt);

    if (record.valid === false) {
      if (now - validatedAt < TAG_INVALID_CACHE_MS) {
        setBoundedMap(tagValidationCache, key, {
          valid: false,
          suggestions: Array.isArray(record.suggestions) ? record.suggestions : [],
          validatedAt
        }, TAG_INDEX_MAX);
      } else {
        expiredTagKeys.push(record.key);
      }
      continue;
    }

    if (record.valid !== true || now - verifiedAt >= TAG_INDEX_CACHE_MS) {
      expiredTagKeys.push(record.key);
      continue;
    }

    if (localTagIndex.size < TAG_INDEX_MAX) {
      localTagIndex.set(key, {name: record.name, verifiedAt});
    }
    if (now - validatedAt < TAG_VALIDATION_CACHE_MS) {
      setBoundedMap(tagValidationCache, key, {valid: true, suggestions: [], validatedAt}, TAG_INDEX_MAX);
    }
  }

  if (expiredTagKeys.length) {
    await tagCacheTransaction('tags', 'readwrite', store => {
      expiredTagKeys.forEach(key => store.delete(key));
      return store.getAll();
    });
  }
  if (sortedTags.length > TAG_INDEX_MAX) await pruneTagCacheStore('tags', TAG_INDEX_MAX);

  const sortedQueries = (Array.isArray(queryRecords) ? queryRecords : [])
    .filter(record => record?.key && Array.isArray(record.suggestions))
    .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
  const expiredQueryKeys = [];

  for (const record of sortedQueries.slice(0, TAG_QUERY_MAX)) {
    const age = now - Number(record.updatedAt || 0);
    const ttl = record.suggestions.length ? TAG_SUGGESTION_CACHE_MS : TAG_EMPTY_SUGGESTION_CACHE_MS;
    if (age < ttl) {
      setBoundedMap(tagSuggestionCache, String(record.key).toLowerCase(), {
        time: Number(record.updatedAt),
        suggestions: record.suggestions.map(normalizedTagName).filter(Boolean)
      }, TAG_QUERY_MAX);
    } else {
      expiredQueryKeys.push(record.key);
    }
  }
  if (expiredQueryKeys.length) {
    await tagCacheTransaction('queries', 'readwrite', store => {
      expiredQueryKeys.forEach(key => store.delete(key));
      return store.getAll();
    });
  }
  if (sortedQueries.length > TAG_QUERY_MAX) await pruneTagCacheStore('queries', TAG_QUERY_MAX);
}

const tagCacheReady = loadPersistentTagCache().catch(() => {});

function editDistanceWithin(a, b, limit) {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let previous = Array.from({length: b.length + 1}, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const value = Math.min(
        current[j - 1] + 1,
        previous[j] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
      current[j] = value;
      rowMin = Math.min(rowMin, value);
    }
    if (rowMin > limit) return limit + 1;
    previous = current;
  }
  return previous[b.length];
}

function localTagSuggestions(query, limit = 8) {
  const needle = String(query || '').trim().toLowerCase();
  if (needle.length < 2) return [];

  const now = Date.now();
  const ranked = [];
  for (const [key, record] of localTagIndex) {
    if (now - Number(record.verifiedAt || 0) >= TAG_INDEX_CACHE_MS) {
      localTagIndex.delete(key);
      continue;
    }
    if (key === needle) continue;

    let score = Infinity;
    if (key.startsWith(needle)) score = 0;
    else if (key.includes(needle)) score = 1;
    else if (needle.length >= 3 && Math.abs(key.length - needle.length) <= 3) {
      const distance = editDistanceWithin(needle, key, needle.length < 6 ? 2 : 3);
      if (distance <= (needle.length < 6 ? 2 : 3)) score = 2 + distance;
    }
    if (Number.isFinite(score)) ranked.push({name: record.name, score});
  }

  ranked.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name));
  return ranked.slice(0, limit).map(item => item.name);
}

function hasFreshTagValidation(key) {
  const status = tagValidationCache.get(key);
  if (!status || typeof status.valid !== 'boolean') return false;
  const age = Date.now() - Number(status.validatedAt || 0);
  const ttl = status.valid ? TAG_VALIDATION_CACHE_MS : TAG_INVALID_CACHE_MS;
  if (age < ttl) return true;
  tagValidationCache.delete(key);
  return false;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function tagDetails(raw, start, end) {
  const value = String(raw || '');
  const prefix = (value.match(/^[-~]+/) || [''])[0];
  const name = value.slice(prefix.length);
  if (!name || name.includes(':') || name === '(' || name === ')') return null;
  return {raw: value, name, key: name.toLowerCase(), prefix, start, end};
}

function allTagRanges() {
  const value = inputEl.value;
  const ranges = [];
  const regex = /\S+/g;
  let match;
  while ((match = regex.exec(value))) {
    const start = match.index;
    const end = start + match[0].length;
    const details = tagDetails(match[0], start, end);
    if (details) ranges.push(details);
  }
  return ranges;
}

function completedTagRanges(includeFinal = false) {
  const value = inputEl.value;
  const cursorStart = Number.isInteger(inputEl.selectionStart) ? inputEl.selectionStart : value.length;
  const cursorEnd = Number.isInteger(inputEl.selectionEnd) ? inputEl.selectionEnd : cursorStart;
  return allTagRanges().filter(range => {
    const hasFollowingSpace = range.end < value.length && /\s/.test(value[range.end]);
    const containsCaret = cursorStart === cursorEnd
      ? cursorStart >= range.start && cursorStart <= range.end
      : cursorStart < range.end && cursorEnd > range.start;
    return includeFinal
      ? range.end === value.length || hasFollowingSpace
      : hasFollowingSpace && !containsCaret;
  });
}

function activeTagRange() {
  const value = inputEl.value;
  const startPos = Number.isInteger(inputEl.selectionStart) ? inputEl.selectionStart : value.length;
  const endPos = Number.isInteger(inputEl.selectionEnd) ? inputEl.selectionEnd : startPos;
  if (startPos !== endPos) return null;

  let start = startPos;
  while (start > 0 && !/\s/.test(value[start - 1])) start--;
  let end = startPos;
  while (end < value.length && !/\s/.test(value[end])) end++;
  if (start === end) return null;
  return tagDetails(value.slice(start, end), start, end);
}

function renderTagHighlight() {
  if (!tagHighlightContent) return;
  const value = inputEl.value;
  const cursorStart = Number.isInteger(inputEl.selectionStart) ? inputEl.selectionStart : value.length;
  const cursorEnd = Number.isInteger(inputEl.selectionEnd) ? inputEl.selectionEnd : cursorStart;
  tagHighlightContent.replaceChildren();

  const regex = /\S+|\s+/g;
  let match;
  while ((match = regex.exec(value))) {
    const raw = match[0];
    const start = match.index;
    const end = start + raw.length;
    const details = /^\s+$/.test(raw) ? null : tagDetails(raw, start, end);
    const status = details ? tagValidationCache.get(details.key) : null;
    const hasFollowingSpace = end < value.length && /\s/.test(value[end]);
    const containsCaret = cursorStart === cursorEnd
      ? cursorStart >= start && cursorStart <= end
      : cursorStart < end && cursorEnd > start;
    const completed = details && ((hasFollowingSpace && !containsCaret) || submittedTagKeys.has(details.key));

    if (!details || !completed || status?.valid !== false) {
      tagHighlightContent.appendChild(document.createTextNode(raw));
      continue;
    }

    const span = document.createElement('span');
    span.className = 'tag-token-invalid';
    span.textContent = raw;
    span.addEventListener('mouseenter', () => {
      showInvalidTagMenu(details, status.suggestions || []);
    });
    span.addEventListener('mouseleave', scheduleHideInvalidTagMenu);
    span.addEventListener('click', () => {
      inputEl.focus();
      inputEl.setSelectionRange(details.start, details.end);
    });
    tagHighlightContent.appendChild(span);
  }

  tagHighlight.scrollLeft = inputEl.scrollLeft;
}

function hideTagAutocomplete() {
  tagAutocomplete.hidden = true;
  tagAutocomplete.replaceChildren();
  inputEl.setAttribute('aria-expanded', 'false');
  inputEl.removeAttribute('aria-activedescendant');
  autocompleteItems = [];
  selectedSuggestionIndex = -1;
}

function hideInvalidTagMenu() {
  clearTimeout(invalidMenuHideTimer);
  invalidTagMenu.hidden = true;
  invalidTagMenu.replaceChildren();
  hoveredInvalidTag = null;
}

function scheduleHideInvalidTagMenu() {
  clearTimeout(invalidMenuHideTimer);
  invalidMenuHideTimer = setTimeout(() => {
    if (!invalidTagMenu.matches(':hover')) hideInvalidTagMenu();
  }, 180);
}

function replaceTagRange(range, suggestion) {
  if (!range) return;
  const value = inputEl.value;
  if (value.slice(range.start, range.end) !== range.raw) return;

  const suffix = value.slice(range.end);
  let replacement = `${range.prefix || ''}${suggestion}`;
  if (!suffix) replacement += ' ';
  inputEl.value = value.slice(0, range.start) + replacement + suffix;
  const caret = range.start + replacement.length;
  inputEl.focus();
  inputEl.setSelectionRange(caret, caret);

  rememberVerifiedTags([suggestion]);
  submittedTagKeys.clear();
  hideTagAutocomplete();
  hideInvalidTagMenu();
  onTagInputChanged();
}

function replaceTagOccurrence(tag, suggestion) {
  const key = String(tag || '').replace(/^[-~]+/, '').toLowerCase();
  const range = allTagRanges().find(item => item.key === key);
  if (range) replaceTagRange(range, suggestion);
}

function showInvalidTagMenu(details, suggestions = []) {
  clearTimeout(invalidMenuHideTimer);
  hideTagAutocomplete();
  hoveredInvalidTag = details;
  invalidTagMenu.replaceChildren();

  const title = document.createElement('div');
  title.className = 'invalid-tag-title';
  title.textContent = 'Invalid e621 tag';
  const message = document.createElement('div');
  message.className = 'invalid-tag-message';
  message.textContent = `“${details.name}” is not a valid tag recognised by e621.`;
  invalidTagMenu.append(title, message);

  if (suggestions.length) {
    suggestions.forEach(suggestion => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = suggestion;
      button.setAttribute('role', 'option');
      button.addEventListener('mousedown', event => event.preventDefault());
      button.addEventListener('click', () => replaceTagRange(details, suggestion));
      invalidTagMenu.appendChild(button);
    });
  } else {
    const empty = document.createElement('div');
    empty.className = 'invalid-tag-empty';
    empty.textContent = 'No close e621 tag matches were found.';
    invalidTagMenu.appendChild(empty);
  }

  invalidTagMenu.hidden = false;
}

function showBackendInvalidTag(tag, suggestions) {
  const key = String(tag || '').replace(/^[-~]+/, '').toLowerCase();
  const range = allTagRanges().find(item => item.key === key);
  if (!range) return;

  const seen = new Set();
  const validSuggestions = [...(Array.isArray(suggestions) ? suggestions : []), ...localTagSuggestions(key)]
    .map(normalizedTagName)
    .filter(name => {
      const normalized = name.toLowerCase();
      if (!name || normalized === key || seen.has(normalized)) return false;
      seen.add(normalized);
      return true;
    })
    .slice(0, 8);
  rememberInvalidTag(key, validSuggestions);
  rememberSuggestionSet(key, validSuggestions);
  submittedTagKeys.add(key);
  renderTagHighlight();
  const currentRange = allTagRanges().find(item => item.key === key);
  if (currentRange) showInvalidTagMenu(currentRange, validSuggestions);
}

function queueTagValidation(tag) {
  const key = String(tag || '').toLowerCase();
  if (!key || hasFreshTagValidation(key) || tagValidationRequests.has(key)) return;

  const task = tagValidationQueue.catch(() => {}).then(async () => {
    await tagCacheReady;
    if (hasFreshTagValidation(key)) {
      renderTagHighlight();
      return;
    }

    const params = new URLSearchParams({tag, validate: 'true'});
    const data = await api(`/api/tag-suggestions?${params.toString()}`);
    // null means the server could not verify the tag. Do not cache it as invalid.
    if (typeof data.valid !== 'boolean') return;

    const suggestions = Array.isArray(data.suggestions) ? data.suggestions : [];
    if (data.valid) {
      rememberVerifiedTags([tag]);
      const cachedSuggestions = tagSuggestionCache.get(key);
      if (cachedSuggestions) setBoundedMap(tagSuggestionCache, key, cachedSuggestions, TAG_QUERY_MAX);
    } else {
      rememberInvalidTag(tag, suggestions);
      if (suggestions.length) rememberSuggestionSet(key, suggestions);
    }
    renderTagHighlight();
  }).catch(() => {});

  tagValidationQueue = task;
  tagValidationRequests.set(key, task);
  task.then(() => tagValidationRequests.delete(key), () => tagValidationRequests.delete(key));
}

function validateCompletedTags(includeFinal = false) {
  if (isDirectInput()) return;
  completedTagRanges(includeFinal).forEach(range => queueTagValidation(range.name));
}

function renderAutocompleteSuggestions(suggestions, range) {
  hideInvalidTagMenu();
  autocompleteItems = suggestions;
  selectedSuggestionIndex = suggestions.length ? 0 : -1;
  activeAutocompleteRange = range;
  tagAutocomplete.replaceChildren();

  if (!suggestions.length) {
    hideTagAutocomplete();
    return;
  }

  suggestions.forEach((suggestion, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.id = `tag-suggestion-${index}`;
    button.textContent = suggestion;
    button.setAttribute('role', 'option');
    button.setAttribute('aria-selected', String(index === selectedSuggestionIndex));
    button.addEventListener('mousedown', event => event.preventDefault());
    button.addEventListener('mouseenter', () => {
      selectedSuggestionIndex = index;
      updateAutocompleteSelection();
    });
    button.addEventListener('click', () => replaceTagRange(range, suggestion));
    tagAutocomplete.appendChild(button);
  });

  tagAutocomplete.hidden = false;
  inputEl.setAttribute('aria-expanded', 'true');
}

function updateAutocompleteSelection() {
  [...tagAutocomplete.children].forEach((button, index) => {
    const selected = index === selectedSuggestionIndex;
    button.setAttribute('aria-selected', String(selected));
    if (selected) inputEl.setAttribute('aria-activedescendant', `tag-suggestion-${index}`);
  });
}

function scheduleTagAutocomplete() {
  clearTimeout(autocompleteTimer);
  const requestId = ++autocompleteSequence;
  if (autocompleteController) autocompleteController.abort();
  autocompleteController = null;

  const range = activeTagRange();
  activeAutocompleteRange = range;
  if (!range || range.name.length < 2 || isDirectInput()) {
    hideTagAutocomplete();
    return;
  }

  const key = range.key;
  const cached = tagSuggestionCache.get(key);
  if (cached) {
    const ttl = cached.suggestions.length ? TAG_SUGGESTION_CACHE_MS : TAG_EMPTY_SUGGESTION_CACHE_MS;
    if (Date.now() - cached.time < ttl) {
      renderAutocompleteSuggestions(cached.suggestions, range);
      return;
    }
  }

  // Search the current in-memory index immediately. The persistent index is
  // loaded independently, so a warm browser can show suggestions before e621
  // is contacted and without blocking the input event on IndexedDB.
  const immediateLocal = localTagSuggestions(range.name);
  if (immediateLocal.length) renderAutocompleteSuggestions(immediateLocal, range);

  autocompleteTimer = setTimeout(async () => {
    await tagCacheReady;
    if (requestId !== autocompleteSequence) return;

    const persistentQuery = tagSuggestionCache.get(key);
    if (persistentQuery) {
      const ttl = persistentQuery.suggestions.length ? TAG_SUGGESTION_CACHE_MS : TAG_EMPTY_SUGGESTION_CACHE_MS;
      if (Date.now() - persistentQuery.time < ttl) {
        renderAutocompleteSuggestions(persistentQuery.suggestions, range);
        return;
      }
    }

    const local = localTagSuggestions(range.name);
    if (local.length) renderAutocompleteSuggestions(local, range);
    if (local.length >= 8) return;

    const controller = new AbortController();
    autocompleteController = controller;
    const params = new URLSearchParams({tag: range.name});
    try {
      const data = await api(`/api/tag-suggestions?${params.toString()}`, {signal: controller.signal});
      if (requestId !== autocompleteSequence) return;

      const online = Array.isArray(data.suggestions)
        ? [...new Set(data.suggestions.map(normalizedTagName).filter(Boolean))]
        : [];
      const seen = new Set();
      const combined = [...online, ...local].filter(name => {
        const normalized = name.toLowerCase();
        if (!normalized || seen.has(normalized)) return false;
        seen.add(normalized);
        return true;
      }).slice(0, 8);

      renderAutocompleteSuggestions(combined, range);
      // Both online results and local index entries were previously verified
      // by e621. Persist the combined set so a local-only fallback is not lost
      // behind an empty exact-query cache entry on the next visit.
      rememberSuggestionSet(key, combined);
    } catch (error) {
      if (error.name !== 'AbortError' && requestId === autocompleteSequence && !local.length) {
        hideTagAutocomplete();
      }
    }
  }, 220);
}

function onTagInputChanged() {
  submittedTagKeys.clear();
  hideInvalidTagMenu();
  renderTagHighlight();
  validateCompletedTags();
  scheduleTagAutocomplete();
}

function showToast(message) {
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toast.classList.remove('show'), 1600);
}

function postIdFor(post) {
  return post?.id == null ? '' : String(post.id);
}

function postUrl(post) {
  const id = postIdFor(post);
  return id ? `https://e621.net/posts/${id}` : '';
}

function mediaUrl(post) {
  const ext = String(post?.file?.ext || '').toLowerCase();
  if (['mp4', 'webm'].includes(ext)) {
    return post?.sample?.alternates?.variants?.mp4?.url || post?.file?.url || post?.sample?.url || '';
  }
  return post?.file?.url || post?.sample?.url || '';
}

function extensionFor(post) {
  const url = mediaUrl(post).split('?')[0];
  return url.includes('.') ? url.slice(url.lastIndexOf('.') + 1).toLowerCase() : '';
}

function releaseMediaPreload(entry) {
  if (entry?.type !== 'video' || !entry.element) return;
  entry.element.pause();
  entry.element.removeAttribute('src');
  entry.element.load();
}

function clearMediaPreloads() {
  for (const entry of mediaPreloads.values()) releaseMediaPreload(entry);
  mediaPreloads.clear();
}

function createMediaPreload(post, url, ext) {
  if (['jpg', 'jpeg', 'png', 'gif', 'webp'].includes(ext)) {
    const image = document.createElement('img');
    image.decoding = 'async';
    image.loading = 'eager';
    if ('fetchPriority' in image) image.fetchPriority = 'low';
    image.src = url;
    if (typeof image.decode === 'function') image.decode().catch(() => {});
    return {type: 'image', url, element: image};
  }

  if (['mp4', 'webm'].includes(ext)) {
    const video = document.createElement('video');
    // Metadata-only preload warms the container without autoplaying, decoding
    // frames in the page, or competing with the active video for playback.
    video.preload = 'metadata';
    video.muted = true;
    video.defaultMuted = true;
    video.playsInline = true;
    video.src = url;
    video.load();
    return {type: 'video', url, element: video};
  }

  return null;
}

function updateMediaPreloads() {
  const desired = new Map();
  if (state.mode === 'search' && state.currentPost) {
    for (const offset of [-1, 1, 2, 3]) {
      const post = state.window[state.index + offset];
      if (!post || post.id == null) continue;
      const url = mediaUrl(post);
      if (!url) continue;
      desired.set(String(post.id), {url, post, ext: extensionFor(post)});
    }
  }

  for (const [id, entry] of mediaPreloads) {
    if (desired.get(id)?.url !== entry.url) {
      releaseMediaPreload(entry);
      mediaPreloads.delete(id);
    }
  }

  for (const [id, item] of desired) {
    if (mediaPreloads.has(id)) continue;
    const entry = createMediaPreload(item.post, item.url, item.ext);
    if (entry) mediaPreloads.set(id, entry);
  }
}

function clearError() {
  state.lastErrorSignature = '';
}

function showMessage(message) {
  mediaStage.replaceChildren();
  const card = document.createElement('div');
  card.className = 'status-card';
  card.textContent = message;
  mediaStage.appendChild(card);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.detail || data.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

async function logAction(action, tags = state.query, post = state.currentPost) {
  try {
    const payload = {action, tags: tags || 'none'};
    if (action === 'next' || action === 'previous') {
      payload.postId = postIdFor(post) || null;
    }
    await api('/api/log', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  } catch (_) {}
}

async function logError(errorType) {
  const signature = `${errorType}:${state.query}:${state.currentPost?.id || 'none'}`;
  if (state.lastErrorSignature === signature) return;
  state.lastErrorSignature = signature;
  try {
    await api('/api/log', {
      method: 'POST',
      body: JSON.stringify({action: 'error', errorType})
    });
  } catch (_) {}
}

async function logWarning(message) {
  try {
    await api('/api/log', {
      method: 'POST',
      body: JSON.stringify({action: 'warning', message})
    });
  } catch (_) {}
}

function showWarning(message) {
  showMessage(message);
  logWarning(message);
}

function tagStringFromPost(post) {
  const cats = post?.tags || {};
  const groups = [];
  for (const key of Object.keys(cats)) {
    if (Array.isArray(cats[key])) groups.push(...cats[key]);
  }
  return [...new Set(groups)].sort();
}

function updateTags(post) {
  const tags = tagStringFromPost(post);
  tagList.replaceChildren();
  if (tags.length) {
    for (const tag of tags) {
      const chip = document.createElement('span');
      chip.className = 'tag-chip';
      chip.textContent = tag;
      tagList.appendChild(chip);
    }
  } else {
    const chip = document.createElement('span');
    chip.className = 'tag-chip';
    chip.textContent = 'No tags returned';
    tagList.appendChild(chip);
  }

  // The hidden attribute is the source of truth for actual visibility.
  tagList.hidden = !state.tagsOpen;
  tagsToggle.setAttribute('aria-expanded', String(state.tagsOpen));
  tagsCaret.textContent = state.tagsOpen ? '⏷' : '⏵';
}

function resizeMediaElement() {
  const media = mediaStage.querySelector('img, video');
  if (!media) return;
  const availableWidth = Math.max(0, mediaStage.clientWidth - 8);
  const availableHeight = Math.max(0, mediaStage.clientHeight - 8);
  media.style.maxWidth = `${availableWidth}px`;
  media.style.maxHeight = `${availableHeight}px`;
}

const mediaResizeObserver = typeof ResizeObserver !== 'undefined'
  ? new ResizeObserver(resizeMediaElement)
  : null;

function attachMediaResizeObserver() {
  mediaResizeObserver?.disconnect();
  if (mediaResizeObserver) mediaResizeObserver.observe(mediaStage);
  resizeMediaElement();
}

function renderPost(post) {
  const postId = post?.id == null ? '' : String(post.id);
  const warmedMedia = postId ? mediaPreloads.get(postId) : null;
  if (postId) mediaPreloads.delete(postId);

  state.currentPost = post;
  updateTags(post);
  updateMediaPreloads();
  maybePrefetchNextPage();

  const ext = extensionFor(post);
  const url = mediaUrl(post);
  mediaStage.replaceChildren();
  if (warmedMedia && warmedMedia.url !== url) releaseMediaPreload(warmedMedia);

  if (!url) {
    showWarning('This post has no usable media URL.');
    return;
  }

  if (['jpg', 'jpeg', 'png', 'gif', 'webp'].includes(ext)) {
    const img = warmedMedia?.type === 'image' && warmedMedia.url === url
      ? warmedMedia.element
      : document.createElement('img');
    img.alt = `e621 post ${post.id}`;
    img.decoding = 'async';
    img.loading = 'eager';
    if ('fetchPriority' in img) img.fetchPriority = 'auto';
    if (img.src !== url) img.src = url;
    img.addEventListener('error', () => {
      if (state.currentPost?.id !== post.id) return;
      showWarning('The media is currently unavailable.');
    }, {once: true});
    img.addEventListener('load', resizeMediaElement, {once: true});
    mediaStage.appendChild(img);
    attachMediaResizeObserver();
    return;
  }

  if (['mp4', 'webm'].includes(ext)) {
    const reuseVideo = warmedMedia?.type === 'video' && warmedMedia.url === url;
    const video = reuseVideo ? warmedMedia.element : document.createElement('video');

    // Keep the browser from falling back to its 300x150 default object size while
    // media metadata is loading by using the dimensions e621 already supplies.
    const width = Number(post?.file?.width);
    const height = Number(post?.file?.height);
    if (width > 0 && height > 0) {
      video.width = width;
      video.height = height;
    }

    // Playback behavior copied from the supplied working video-only reference:
    // native controls + autoplay + inline playback + an explicit media load.
    video.controls = true;
    video.autoplay = true;
    video.loop = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.setAttribute('autoplay', '');
    video.setAttribute('playsinline', '');
    video.referrerPolicy = 'no-referrer';

    if (!reuseVideo) {
      const source = document.createElement('source');
      source.src = url;
      source.type = ext === 'webm' ? 'video/webm' : 'video/mp4';
      video.appendChild(source);
    }

    const fail = () => {
      if (state.currentPost?.id !== post.id) return;
      showWarning('The video media is currently unavailable or unsupported by this browser.');
    };

    video.addEventListener('error', fail, {once: true});
    video.addEventListener('loadedmetadata', () => {
      resizeMediaElement();
      video.play().catch(() => {});
    }, {once: true});
    video.addEventListener('canplay', () => {
      resizeMediaElement();
      video.play().catch(() => {});
    }, {once: true});

    mediaStage.appendChild(video);
    attachMediaResizeObserver();
    if (!reuseVideo) video.load();
    video.volume = 1.0;
    video.muted = false;
    video.defaultMuted = false;
    video.play().catch(() => {});
    return;
  }

  showWarning(`Unsupported media format: ${ext || 'unknown'}`);
}

function renderTagNotFound(tag, suggestions) {
  showBackendInvalidTag(tag, suggestions);
  mediaStage.replaceChildren();
  const card = document.createElement('div');
  card.className = 'error-card point-up';

  const title = document.createElement('div');
  title.className = 'error-title';
  title.textContent = 'Tag not found';
  card.appendChild(title);

  const text = document.createElement('div');
  text.className = 'error-text';
  text.innerHTML = `The tag <strong>${escapeHtml(tag)}</strong> doesn't exist.`;
  card.appendChild(text);

  if (suggestions?.length) {
    const wrap = document.createElement('div');
    wrap.className = 'suggestions';
    const label = document.createElement('div');
    label.className = 'suggestions-label';
    label.textContent = 'Similar tags:';
    wrap.appendChild(label);

    suggestions.forEach(suggestion => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = suggestion;
      b.addEventListener('mousedown', event => event.preventDefault());
      b.addEventListener('click', () => {
        replaceTagOccurrence(tag, suggestion);
        loadSearch();
      });
      wrap.appendChild(b);
    });
    card.appendChild(wrap);
  }

  mediaStage.appendChild(card);
}

function renderEndError() {
  mediaStage.replaceChildren();
  const card = document.createElement('div');
  card.className = 'error-card point-right';
  const title = document.createElement('div');
  title.className = 'error-title';
  title.textContent = 'End of posts';
  const text = document.createElement('div');
  text.className = 'error-text';
  text.textContent = 'Reached end of posts. Try other tags to see more.';
  card.append(title, text);
  mediaStage.appendChild(card);
}

function updateNavDisabled() {
  prevBtn.disabled = state.loading || state.index === 0;
  nextBtn.disabled = state.loading;
}

async function getNormalizedQuery() {
  const params = new URLSearchParams({
    rating: ratingEl.value,
    order: orderEl.value,
    tags: inputEl.value.trim()
  });
  const data = await api(`/api/query?${params.toString()}`);
  return data.query || '';
}

function buildSearchUrl(page) {
  const params = new URLSearchParams({
    input: state.search.input,
    rating: state.search.rating,
    order: state.search.order,
    page: String(page),
    limit: '5'
  });
  return `/api/posts?${params.toString()}`;
}

async function fetchPage(page) {
  return api(buildSearchUrl(page));
}

function isDirectInput() {
  const value = inputEl.value.trim();
  return /^\d+$/.test(value) || /^(?:https?:\/\/)?(?:www\.)?e621\.net\/posts\/\d+(?:[/?#].*)?$/i.test(value);
}

async function loadDirectPost(requestToken = state.requestToken) {
  const data = await fetchPage(1);
  if (requestToken !== state.requestToken) return;
  state.mode = 'post';
  state.query = data.query;
  state.page = 1;
  state.window = data.posts || [];
  state.index = 0;
  state.hasMore = false;
  if (!state.window.length) {
    showMessage('Post not found.');
    state.currentPost = null;
    clearMediaPreloads();
    updateTags(null);
    updateNavDisabled();
    return;
  }
  clearError();
  renderPost(state.window[0]);
  updateNavDisabled();
}

async function loadSearch() {
  if (state.loading) return;
  clearTimeout(autocompleteTimer);
  autocompleteSequence++;
  if (autocompleteController) autocompleteController.abort();
  autocompleteController = null;
  hideTagAutocomplete();
  hideInvalidTagMenu();
  const requestToken = ++state.requestToken;
  state.prefetchPromise = null;
  state.search = {
    input: inputEl.value.trim(),
    rating: ratingEl.value,
    order: orderEl.value
  };
  clearMediaPreloads();
  state.loading = true;
  updateNavDisabled();
  showMessage('Loading e621 posts…');

  const direct = isDirectInput();
  let queryForLog = inputEl.value.trim() || 'none';
  if (!direct) {
    try {
      queryForLog = await getNormalizedQuery() || 'none';
    } catch (_) {}
  }
  await logAction('load', queryForLog);

  try {
    if (direct) {
      await loadDirectPost(requestToken);
      return;
    }

    const data = await fetchPage(1);
    if (requestToken !== state.requestToken) return;

    state.mode = 'search';
    state.query = data.query || 'none';
    state.page = 1;
    state.window = (data.posts || []).slice(0, 5);
    state.index = 0;
    state.hasMore = state.window.length === 5;
    clearError();

    if (!state.window.length) {
      if (data.invalidTag) {
        renderTagNotFound(data.invalidTag, data.suggestions || []);
        await logError('tagNotFound');
      } else {
        showMessage('No posts matched this search.');
      }
      updateNavDisabled();
      return;
    }

    renderPost(state.window[0]);
    // Fetch the following page while the user is viewing the first posts. This
    // gives navigation a warm buffer before the initial five posts are consumed.
    maybePrefetchNextPage(true);
  } catch (err) {
    if (requestToken !== state.requestToken) return;
    showMessage(`Unable to load e621 posts: ${err.message}`);
    state.window = [];
    state.index = 0;
    state.currentPost = null;
    clearMediaPreloads();
    updateTags(null);
  } finally {
    if (requestToken === state.requestToken) {
      state.loading = false;
      updateNavDisabled();
    }
  }
}

function fetchNextPage() {
  if (state.mode !== 'search' || !state.hasMore) return Promise.resolve();
  if (state.prefetchPromise?.token === state.requestToken) {
    return state.prefetchPromise.promise;
  }

  const requestToken = state.requestToken;
  const nextPage = state.page + 1;
  const entry = {token: requestToken, promise: null};
  entry.promise = (async () => {
    try {
      const data = await fetchPage(nextPage);
      if (requestToken !== state.requestToken || state.mode !== 'search') return;

      const posts = Array.isArray(data.posts) ? data.posts : [];
      const knownIds = new Set(state.window.map(post => String(post?.id)));
      const newPosts = posts.filter(post => {
        if (!post || post.id == null) return false;
        const id = String(post.id);
        if (knownIds.has(id)) return false;
        knownIds.add(id);
        return true;
      });

      state.page = nextPage;
      state.window.push(...newPosts);
      state.hasMore = posts.length >= 5 && newPosts.length > 0;
      updateMediaPreloads();
    } finally {
      if (state.prefetchPromise === entry) state.prefetchPromise = null;
    }
  })();
  state.prefetchPromise = entry;
  return entry.promise;
}

function maybePrefetchNextPage(force = false) {
  if (state.mode !== 'search' || !state.hasMore) return;
  const availableAhead = state.window.length - state.index - 1;
  if (!force && availableAhead > 3) return;
  fetchNextPage().catch(() => {});
}

async function moveNext() {
  if (state.loading) return;

  const tagsInUse = state.query || 'none';
  let displayedPost = state.currentPost;

  if (state.mode === 'post') {
    renderEndError();
    await logAction('next', tagsInUse, displayedPost);
    await logError('endOfTags');
    return;
  }

  if (state.index < state.window.length - 1) {
    state.index += 1;
    displayedPost = state.window[state.index];
    renderPost(displayedPost);
    updateNavDisabled();
    await logAction('next', tagsInUse, displayedPost);
    return;
  }

  if (!state.hasMore && !state.prefetchPromise) {
    renderEndError();
    await logAction('next', tagsInUse, displayedPost);
    await logError('endOfTags');
    updateNavDisabled();
    return;
  }

  state.loading = true;
  updateNavDisabled();
  try {
    // A background page request may already be filling the buffer. Reuse it
    // rather than issuing a duplicate request when the user reaches its edge.
    while (state.index >= state.window.length - 1 && state.hasMore) {
      const previousLength = state.window.length;
      await fetchNextPage();
      if (state.window.length === previousLength && state.hasMore) break;
    }

    if (state.index < state.window.length - 1) {
      state.index += 1;
      displayedPost = state.window[state.index];
      renderPost(displayedPost);
    } else {
      renderEndError();
      await logError('endOfTags');
    }
  } catch (err) {
    showMessage(`Unable to load the next posts: ${err.message}`);
  } finally {
    state.loading = false;
    updateNavDisabled();
  }

  // Log the exact post selected for display, not the post that was visible
  // before the navigation action. postUrl() uses the same postIdFor() source.
  await logAction('next', tagsInUse, displayedPost);
}

async function movePrevious() {
  if (state.loading || !state.currentPost) return;

  const tagsInUse = state.query || 'none';
  let displayedPost = state.currentPost;

  if (state.index > 0) {
    state.index -= 1;
    displayedPost = state.window[state.index];
    renderPost(displayedPost);
    updateNavDisabled();
  }

  // Use the same post object that renderPost() just displayed. At the start
  // of the result set, this remains the currently displayed post.
  await logAction('previous', tagsInUse, displayedPost);
}

async function copyCurrentLink() {
  const url = postUrl(state.currentPost);
  if (!url) return;
  try {
    await navigator.clipboard.writeText(url);
  } catch (_) {
    const textarea = document.createElement('textarea');
    textarea.value = url;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand('copy');
    textarea.remove();
  }
  showToast('Link copied!');
}

function openConfirm() {
  const url = postUrl(state.currentPost);
  if (!url) return;
  confirmText.textContent = `This will open ${url} in another tab. Are you sure you want to continue?`;
  if (typeof confirmDialog.showModal === 'function') confirmDialog.showModal();
  else if (window.confirm(`This will open ${url} in another tab. Are you sure you want to continue?`)) {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

async function startSession() {
  try {
    await api('/api/session/start', {method:'POST', body: JSON.stringify({sessionId: state.sessionId})});
  } catch (_) {}
}

function leaveSession() {
  const body = JSON.stringify({sessionId: state.sessionId});
  try {
    const blob = new Blob([body], {type:'application/json'});
    if (navigator.sendBeacon) {
      navigator.sendBeacon('/api/session/leave', blob);
      return;
    }
    fetch('/api/session/leave', {
      method:'POST',
      body,
      headers:{'Content-Type':'application/json'},
      keepalive:true
    }).catch(() => {});
  } catch (_) {}
}

async function populateOrders() {
  const data = await api('/api/orders');
  orderEl.replaceChildren();
  data.orders.forEach(value => {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = value === 'default' ? 'order:default' : `order:${value}`;
    orderEl.appendChild(option);
  });
  orderEl.value = 'favcount';
}

tagsToggle.addEventListener('click', () => {
  state.tagsOpen = !state.tagsOpen;
  updateTags(state.currentPost);
  resizeMediaElement();
});
loadBtn.addEventListener('click', loadSearch);
copyBtn.addEventListener('click', copyCurrentLink);
openBtn.addEventListener('click', openConfirm);
prevBtn.addEventListener('click', movePrevious);
nextBtn.addEventListener('click', moveNext);

cancelOpen.addEventListener('click', () => confirmDialog.close());
confirmOpen.addEventListener('click', () => {
  const url = postUrl(state.currentPost);
  confirmDialog.close();
  if (url) window.open(url, '_blank', 'noopener,noreferrer');
});

inputEl.addEventListener('input', onTagInputChanged);
inputEl.addEventListener('scroll', renderTagHighlight, {passive: true});
inputEl.addEventListener('click', () => {
  renderTagHighlight();
  validateCompletedTags();
  scheduleTagAutocomplete();
});
inputEl.addEventListener('keyup', event => {
  if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
    renderTagHighlight();
    validateCompletedTags();
    scheduleTagAutocomplete();
  }
});
inputEl.addEventListener('keydown', event => {
  if (event.key === 'ArrowDown' && !tagAutocomplete.hidden && autocompleteItems.length) {
    event.preventDefault();
    selectedSuggestionIndex = (selectedSuggestionIndex + 1) % autocompleteItems.length;
    updateAutocompleteSelection();
    tagAutocomplete.children[selectedSuggestionIndex]?.scrollIntoView?.({block: 'nearest'});
    return;
  }
  if (event.key === 'ArrowUp' && !tagAutocomplete.hidden && autocompleteItems.length) {
    event.preventDefault();
    selectedSuggestionIndex = (selectedSuggestionIndex - 1 + autocompleteItems.length) % autocompleteItems.length;
    updateAutocompleteSelection();
    tagAutocomplete.children[selectedSuggestionIndex]?.scrollIntoView?.({block: 'nearest'});
    return;
  }
  if (event.key === 'Escape') {
    hideTagAutocomplete();
    hideInvalidTagMenu();
    return;
  }
  if (event.key === 'Enter' && !event.isComposing) {
    event.preventDefault();
    if (!tagAutocomplete.hidden && autocompleteItems.length) {
      const index = selectedSuggestionIndex >= 0 ? selectedSuggestionIndex : 0;
      replaceTagRange(activeAutocompleteRange, autocompleteItems[index]);
    } else {
      loadSearch();
    }
  }
});

tagAutocomplete.addEventListener('mouseenter', () => clearTimeout(invalidMenuHideTimer));
invalidTagMenu.addEventListener('mouseenter', () => clearTimeout(invalidMenuHideTimer));
invalidTagMenu.addEventListener('mouseleave', scheduleHideInvalidTagMenu);

document.addEventListener('keydown', event => {
  if (event.target === inputEl || event.target.isContentEditable) return;
  if (event.key === 'ArrowLeft') { event.preventDefault(); movePrevious(); }
  if (event.key === 'ArrowRight') { event.preventDefault(); moveNext(); }
  if (event.key === 'Enter' && event.target !== loadBtn) { event.preventDefault(); loadSearch(); }
});

window.addEventListener('resize', resizeMediaElement, {passive: true});
window.addEventListener('orientationchange', resizeMediaElement, {passive: true});
window.addEventListener('pagehide', leaveSession);

(async function init() {
  state.tagsOpen = false;
  updateTags(null);
  renderTagHighlight();
  await startSession();
  try {
    await populateOrders();
  } catch (_) {
    orderEl.innerHTML = '<option value="favcount">order:favcount</option><option value="default">order:default</option>';
    orderEl.value = 'favcount';
  }
  ratingEl.value = 'safe';
  inputEl.value = '';
  await loadSearch();
})();
