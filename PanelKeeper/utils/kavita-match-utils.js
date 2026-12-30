'use strict';

function normalizeSeriesMatchTitle(value) {
    return String(value || '')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLocaleLowerCase()
        .replace(/&/g, ' and ')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim()
        .replace(/\s+/g, ' ');
}

function removeBracketedSeriesTerms(value) {
    let name = String(value || '').trim();
    for (let i = 0; i < 5; i++) {
        const cleaned = name.replace(/\([^()]*\)|\[[^\[\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();
        if (cleaned === name) break;
        name = cleaned;
    }
    return name;
}
function kavitaSeriesSearchTerms(value) {
    const raw = String(value || '').trim().slice(0, 160);
    const cleaned = removeBracketedSeriesTerms(raw);
    return [...new Set([raw, cleaned].filter(term => term.length >= 2 && normalizeSeriesMatchTitle(term)))];
}
function bracketedEditionQualifier(value) {
    const segments = String(value || '').match(/\([^()]*\)|\[[^\[\]]*\]/g) || [];
    return segments.some(text => /\b(?:season|vol(?:ume)?|book|part|chapter|edition|remaster(?:ed)?|full\s*colou?r|digital|webtoon|light\s*novel|novel|\d{4})\b|\bv\s*\d+\b/i.test(text));
}
function findExactKavitaSeriesMatch(localSeriesName, kavitaSeries = []) {
    const expected = normalizeSeriesMatchTitle(localSeriesName);
    if (!expected) return { match: null, matches: [] };
    const unique = new Map();
    for (const row of Array.isArray(kavitaSeries) ? kavitaSeries : []) {
        const id = Number(row?.id ?? row?.seriesId);
        if (!Number.isSafeInteger(id) || id <= 0) continue;
        const names = [row.name, row.originalName, row.localizedName].filter(Boolean);
        if (!names.some(name => normalizeSeriesMatchTitle(name) === expected)) continue;
        if (!unique.has(id)) unique.set(id, {
            id,
            name: String(row.name || row.originalName || row.localizedName || `Kavita series ${id}`),
            originalName: String(row.originalName || ''),
            localizedName: String(row.localizedName || ''),
            libraryName: String(row.libraryName || ''),
            libraryId: Number(row.libraryId || 0),
            libraryType: row.libraryType ?? null,
            chapterCount: Number(row.chapterCount || 0),
            volumeCount: Number(row.volumeCount || 0),
            folderPath: String(row.folderPath || ''),
            lowestFolderPath: String(row.lowestFolderPath || '')
        });
    }
    const matches = [...unique.values()];
    return { match: matches.length === 1 ? matches[0] : null, matches };
}
function findRelaxedKavitaSeriesMatches(localName, rows = []) {
    const stripped = normalizeSeriesMatchTitle(removeBracketedSeriesTerms(localName));
    if (!stripped || stripped === normalizeSeriesMatchTitle(localName)) return [];
    const distinct = new Map();
    for (const row of Array.isArray(rows) ? rows : []) {
        const id = Number(row?.id ?? row?.seriesId);
        if (!Number.isSafeInteger(id) || id <= 0) continue;
        const names = [row.name, row.originalName, row.localizedName].filter(Boolean);
        if (names.some(name => normalizeSeriesMatchTitle(name) === stripped)) distinct.set(id, row);
    }
    return [...distinct.values()];
}

function normalizedAbsoluteLibraryPath(value) {
    let raw = String(value || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (!raw || !(raw.startsWith('/') || /^[a-zA-Z]:\//.test(raw))) return '';

    if (/^[a-zA-Z]:\//.test(raw)) raw = raw.toLocaleLowerCase();
    return raw.replace(/\/{2,}/g, '/');
}
function kavitaSeriesPathMatches(localFolder, series) {
    const expected = normalizedAbsoluteLibraryPath(localFolder);
    if (!expected) return false;
    return [series?.folderPath, series?.lowestFolderPath]
        .map(normalizedAbsoluteLibraryPath)
        .some(candidate => candidate && candidate === expected);
}

function kavitaSeriesPathConflicts(localRoot, localFolder, series) {
    const root = normalizedAbsoluteLibraryPath(localRoot);
    const local = normalizedAbsoluteLibraryPath(localFolder);
    const remote = normalizedAbsoluteLibraryPath(series?.folderPath);
    if (!root || !local || !remote || !local.startsWith(root + '/') ||
        !remote.startsWith(root + '/') || kavitaSeriesPathMatches(localFolder, series)) return false;
    return true;
}

module.exports = {
    normalizeSeriesMatchTitle, findExactKavitaSeriesMatch,
    removeBracketedSeriesTerms, kavitaSeriesSearchTerms, bracketedEditionQualifier,
    findRelaxedKavitaSeriesMatches, normalizedAbsoluteLibraryPath, kavitaSeriesPathMatches, kavitaSeriesPathConflicts
};
