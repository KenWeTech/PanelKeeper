'use strict';

const LIBRARY_TYPES = new Map([
    [0, 'Manga'], [1, 'Comic (Flexible)'], [2, 'Book'],
    [3, 'Image'], [4, 'Light Novel'], [5, 'Comic (ComicVine)']
]);
const VISUAL_TYPES = new Set([0, 1, 5]);
function normalizeKavitaLibraryType(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'number' || /^\d+$/.test(String(value).trim())) {
        const number = Number(value);
        return Number.isSafeInteger(number) && LIBRARY_TYPES.has(number) ? number : null;
    }
    const key = String(value).toLowerCase().replace(/[^a-z0-9]+/g, '');
    const names = {manga:0,comic:1,comicflexible:1,book:2,image:3,lightnovel:4,comicvine:5,comiccomicvine:5};
    return Object.prototype.hasOwnProperty.call(names, key) ? names[key] : null;
}
function kavitaLibraryTypeLabel(type) {
    const code = normalizeKavitaLibraryType(type);
    return code === null ? 'Type unavailable' : LIBRARY_TYPES.get(code);
}
function isVisualKavitaLibraryType(type) {
    const code = normalizeKavitaLibraryType(type);
    return code !== null && VISUAL_TYPES.has(code);
}
module.exports = {normalizeKavitaLibraryType,kavitaLibraryTypeLabel,isVisualKavitaLibraryType};
