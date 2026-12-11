'use strict';

const zip = require('./zip-utils');

const MANUAL_CLEANUP_CHOICES = Object.freeze([
    'consecutive_duplicates', 'nonconsecutive_duplicates', 'matching_bookends',
    'all_blank_pages', 'first_blank_page', 'blacklisted_pages'
]);
function validateManualCleanupChoices(choices) {
    if (!Array.isArray(choices) || !choices.length || choices.length > MANUAL_CLEANUP_CHOICES.length ||
        choices.some(choice => !MANUAL_CLEANUP_CHOICES.includes(choice)) ||
        new Set(choices).size !== choices.length ||
        (choices.includes('all_blank_pages') && choices.includes('first_blank_page'))) {
        throw new Error('Choose specific, nonconflicting page cleanup actions before removing pages. No pages were removed.');
    }
    return choices;
}

function planImagePageRemoval(inspection, directory, {
    mode = 'attention', selectedEntries = null, manualChoices = null,
    manualVerified = false, allowVisualBlacklistReview = false,
    allowDuplicates = false, allowBlanks = false,
    duplicateKeepConsecutive = true, duplicateRemoveNonAdjacent = false, duplicateRemoveBookends = false,
    blankFirstOnly = false, noReviewDuplicates = false, noReviewBlanks = false
} = {}) {
    if (!inspection || !directory) throw new Error('A fresh chapter inspection is required.');
    if (mode !== 'attention' && mode !== 'automatic') throw new Error('Invalid page-removal mode.');
    const pageEntries = zip.imageEntries(directory, { includeUnsupported: true });
    const sourceEntries = new Set(inspection.duplicates.map(entry => entry.duplicateOfIndex).filter(Number.isSafeInteger));
    const approved = new Set((inspection.whitelisted || []).map(item => item.index));
    const manualCandidates = new Set([
        ...inspection.duplicates.map(entry => entry.index), ...sourceEntries,
        ...inspection.blanks.map(entry => entry.index),
        ...(inspection.blacklisted || []).filter(entry => entry.verified === true ||
            (allowVisualBlacklistReview && entry.matchType === 'visual' && entry.verified === false))
            .map(entry => entry.index)
    ]);
    const allowedDuplicateEntries = inspection.duplicates.filter(entry =>
        (entry.matchType !== 'visual' || noReviewDuplicates) &&
        ((entry.adjacent && duplicateKeepConsecutive) || (!entry.adjacent && duplicateRemoveNonAdjacent)) &&
        !approved.has(entry.index)
    ).map(entry => entry.index);

    const bookendPages = zip.imageEntries(directory, { includeUnsupported: true });
    const first = bookendPages[0], last = bookendPages[bookendPages.length - 1];
    const matchingBookends = first && last && first.index !== last.index &&
        inspection.duplicates.some(item =>
            (item.matchType !== 'visual' || (mode === 'attention' && manualVerified === true) ||
                (mode === 'automatic' && noReviewDuplicates)) &&
            item.index === last.index && item.duplicateOfIndex === first.index);
    const allowedBookends = allowDuplicates && duplicateRemoveBookends && matchingBookends &&
        !approved.has(first.index) && !approved.has(last.index) ? [first.index, last.index] : [];

    const verifiedBlanks = inspection.blanks.filter(entry => !approved.has(entry.index) && entry.verified === true &&
        pageEntries.some(page => page.index === entry.index));
    const automaticBlankCandidates = verifiedBlanks.filter(entry => noReviewBlanks ||
        (entry.automaticSafe === true && entry.index !== pageEntries[0]?.index)
    ).map(entry => entry.index);
    const manualBlankCandidates = verifiedBlanks.map(entry => entry.index);
    const allowedBlankEntries = blankFirstOnly ? automaticBlankCandidates.slice(0, 1) : automaticBlankCandidates;

    const manual = mode === 'attention' && !Array.isArray(selectedEntries)
        ? validateManualCleanupChoices(manualChoices) : [];

    const selectedDuplicateCopies = inspection.duplicates.filter(item =>
        (item.matchType !== 'visual' || (mode === 'attention' && manualVerified === true)) && (
        (item.adjacent && manual.includes('consecutive_duplicates')) ||
        (!item.adjacent && manual.includes('nonconsecutive_duplicates'))
    )).map(item => item.index);
    const selectedBookends = manual.includes('matching_bookends') && matchingBookends ? [first.index,last.index] : [];

    const manualBlacklistEntries = manual.includes('blacklisted_pages') ? (inspection.blacklisted || [])
        .filter(item=>item.verified===true || (manualVerified && item.matchType==='visual'))
        .map(item => item.index) : [];
    const manualBlankEntries = manual.includes('all_blank_pages') ? manualBlankCandidates
        : manual.includes('first_blank_page') ? manualBlankCandidates.slice(0, 1) : [];
    const chosen = mode === 'attention' && Array.isArray(selectedEntries)
        ? selectedEntries
        : mode === 'automatic'
            ? [...new Set([...allowedBookends, ...(allowDuplicates ? allowedDuplicateEntries : []),
                ...(allowBlanks ? allowedBlankEntries : [])])]
            : [...new Set([...manualBlacklistEntries, ...selectedBookends, ...selectedDuplicateCopies, ...manualBlankEntries])];
    if (chosen.some(index => approved.has(index)))
        throw new Error('Approved whitelist images are protected from cleanup. No pages were removed.');
    if (!Array.isArray(chosen) || !chosen.length || new Set(chosen).size !== chosen.length ||
        chosen.some(index => !Number.isSafeInteger(index) || !(mode === 'automatic'
            ? (allowDuplicates && (allowedDuplicateEntries.includes(index) || allowedBookends.includes(index))) || (allowBlanks && allowedBlankEntries.includes(index))
            : manualCandidates.has(index)))) {
        const error = new Error('No verified duplicate or blank pages match the selected cleanup options.');
        error.code = 'NO_MATCHING_CLEANUP_PAGES';
        throw error;
    }
    const selectedSet = new Set(chosen);

    const managed = zip.imageEntries(directory, { includeManaged:true, includeUnsupported:true })
        .filter(entry => zip.isManagedFirstImage(entry.name));
    if (managed.some(entry => selectedSet.has(entry.index))) throw new Error('PanelKeeper-managed cover pages cannot be removed here.');

    return [...chosen];
}

module.exports = { planImagePageRemoval, validateManualCleanupChoices, MANUAL_CLEANUP_CHOICES };
