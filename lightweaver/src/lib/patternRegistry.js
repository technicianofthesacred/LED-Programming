import { PATTERNS as LIBRARY_PATTERNS } from './patterns-library.js';
import { PATTERN_PACK } from './patternPack.js';
import { loadCustomPatterns } from './customPatterns.js';

// The library first, then the shape pack. Ids never collide (patternPack.test.js).
const BUILT_IN_PATTERNS = [...LIBRARY_PATTERNS, ...PATTERN_PACK];

export function listBuiltInPatterns() {
  return BUILT_IN_PATTERNS;
}

export function listPatterns(options = {}) {
  return [...BUILT_IN_PATTERNS, ...loadCustomPatterns(options)];
}

export function getPatternById(id, options = {}) {
  return listPatterns(options).find(pattern => pattern.id === id) || null;
}

export function getPatternCode(id, options = {}) {
  return getPatternById(id, options)?.code || '';
}

export function isBuiltInPattern(id) {
  return BUILT_IN_PATTERNS.some(pattern => pattern.id === id);
}
