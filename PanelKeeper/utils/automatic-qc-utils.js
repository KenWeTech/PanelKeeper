'use strict';

const AUTO_QC_ACTION_KEYS = Object.freeze([
    'autoQCRepairNames',
    'autoQCApplyGlobalIgnoresToLibrary',
    'autoQCOrganizeSpecials',
    'autoQCApplyComicInfo',
    'autoQCResolveDuplicates',
    'autoQCRouteToReview',
    'autoQCHandleUnsupportedImages',
    'autoQCRouteUnsupportedImages',
    'autoQCRemoveSvgIco',
    'autoQCConvertJxl',
    'autoQCDuplicateNoReview',
    'autoQCBlankNoReview',
    'autoQCBlacklistNoReview',
    'autoQCBrokenNoReview',
    'autoQCBrokenAnyPage',
    'autoQCBlacklistIncludeVisual',
    'autoQCRemoveBlacklistedPages',
    'autoQCRemoveDuplicatePages',
    'autoQCRemoveBlankPages',
    'autoQCProcessLooseChapters',
    'autoQCLooseLibrary',
    'autoQCLooseDownloads',
    'autoQCBlankFirstOnly',
    'autoQCRecoverAllBrokenPages',
    'autoQCArchiveEmptyCbz',
    'autoQCDuplicateKeepConsecutive',
    'autoQCDuplicateRemoveNonAdjacent',
    'autoQCDuplicateRemoveBookends'
]);

const DEFAULT_AUTO_QC_ACTION_SETTINGS = Object.freeze(Object.fromEntries(
    AUTO_QC_ACTION_KEYS.filter(key => key !== 'autoQCHandleUnsupportedImages')
        .map(key => [key, ['autoQCDuplicateNoReview', 'autoQCBlankNoReview', 'autoQCBlacklistNoReview', 'autoQCBrokenNoReview', 'autoQCBrokenAnyPage', 'autoQCBlacklistIncludeVisual', 'autoQCRemoveBlacklistedPages', 'autoQCHandleUnsupportedImages', 'autoQCRouteUnsupportedImages', 'autoQCRemoveSvgIco', 'autoQCConvertJxl', 'autoQCRemoveDuplicatePages', 'autoQCRemoveBlankPages', 'autoQCBlankFirstOnly', 'autoQCProcessLooseChapters', 'autoQCLooseDownloads', 'autoQCRecoverAllBrokenPages', 'autoQCArchiveEmptyCbz', 'autoQCDuplicateRemoveNonAdjacent', 'autoQCDuplicateRemoveBookends'].includes(key) ? 'false' : 'true'])
));

function getAutomaticQcActions(readSetting) {
    if (typeof readSetting !== 'function') throw new TypeError('A settings reader is required.');
    const enabled = key => String(readSetting(key, 'true')).toLowerCase() === 'true';
    const repairNames = enabled('autoQCRepairNames');

    const selected = key => String(readSetting(key, 'false')).toLowerCase() === 'true';
    const removeDuplicatePages = selected('autoQCRemoveDuplicatePages');
    const removeBlankPages = selected('autoQCRemoveBlankPages');
    const removeBlacklistedPages = selected('autoQCRemoveBlacklistedPages');
    const recoverAllBrokenPages = selected('autoQCRecoverAllBrokenPages');
    const noReviewDuplicates = removeDuplicatePages && selected('autoQCDuplicateNoReview');
    const noReviewBlanks = removeBlankPages && selected('autoQCBlankNoReview');
    const noReviewBlacklist = removeBlacklistedPages && selected('autoQCBlacklistNoReview');
    const noReviewBroken = recoverAllBrokenPages && selected('autoQCBrokenNoReview');

    const brokenAnyPage = recoverAllBrokenPages && selected('autoQCBrokenAnyPage');
    const blacklistIncludeVisual = removeBlacklistedPages && selected('autoQCBlacklistIncludeVisual');

    const savedUnsupportedMaster = readSetting('autoQCHandleUnsupportedImages', '');
    const handleUnsupportedImages = savedUnsupportedMaster === '' || savedUnsupportedMaster == null
        ? selected('autoQCRouteUnsupportedImages') || selected('autoQCRemoveSvgIco')
        : String(savedUnsupportedMaster).toLowerCase() === 'true';
    return {
        repairNames,
        noReviewDuplicates, noReviewBlanks, noReviewBlacklist, noReviewBroken,
        brokenAnyPage, blacklistIncludeVisual,
        applyGlobalIgnoresToLibrary: enabled('autoQCApplyGlobalIgnoresToLibrary'),
        organizeSpecials: repairNames && enabled('autoQCOrganizeSpecials'),
        applyComicInfo: enabled('autoQCApplyComicInfo'),
        resolveDuplicates: enabled('autoQCResolveDuplicates'),
        routeToReview: enabled('autoQCRouteToReview'),
        handleUnsupportedImages,
        routeUnsupportedImages: handleUnsupportedImages && selected('autoQCRouteUnsupportedImages'),
        removeSvgIco: handleUnsupportedImages && selected('autoQCRemoveSvgIco'),
        convertJxl: selected('autoQCConvertJxl'),
        removeBlacklistedPages, removeDuplicatePages, removeBlankPages,
        processLooseChapters: selected('autoQCProcessLooseChapters'),
        looseLibrary: enabled('autoQCLooseLibrary'),
        looseDownloads: selected('autoQCLooseDownloads'),
        blankFirstOnly: selected('autoQCBlankFirstOnly'),
        recoverAllBrokenPages,
        archiveEmptyCbz: selected('autoQCArchiveEmptyCbz'),
        duplicateKeepConsecutive: enabled('autoQCDuplicateKeepConsecutive'),
        duplicateRemoveNonAdjacent: selected('autoQCDuplicateRemoveNonAdjacent'),
        duplicateRemoveBookends: selected('autoQCDuplicateRemoveBookends')
    };
}

function mayRemoveImagePages({ mode, readSetting, automaticQcActions } = {}) {
    if (mode === 'attention') return true;
    if (mode !== 'automatic' || typeof readSetting !== 'function' ||
        String(readSetting('autoQC', 'false')).toLowerCase() !== 'true') return false;

    const current = getAutomaticQcActions(readSetting);
    return (current.removeDuplicatePages && automaticQcActions?.removeDuplicatePages === true) ||
        (current.removeBlankPages && automaticQcActions?.removeBlankPages === true);
}

function brokenRecoveryDecision({ inspection, actions, readSetting } = {}) {
    const no = {eligible:false,kind:'review',noReviewApplied:false};
    if (!inspection || !Number.isSafeInteger(inspection.total) || inspection.total < 1 ||
        !Array.isArray(inspection.broken) || !Array.isArray(inspection.unverified) ||
        !Array.isArray(inspection.unsupported) || typeof readSetting !== 'function' ||
        String(readSetting('autoQC','false')).toLowerCase() !== 'true') return no;
    const current = getAutomaticQcActions(readSetting);
    if (!current.recoverAllBrokenPages || actions?.recoverAllBrokenPages !== true ||
        inspection.unverified.length || inspection.unsupported.length ||
        inspection.whitelisted?.length) return no;
    const distinct = new Map();
    for (const page of inspection.broken) {
        if (!Number.isSafeInteger(page.index) || page.index < 0) return no;
        distinct.set(page.index, page);
    }
    const count = distinct.size;
    if (!count || count > inspection.total) return no;
    if (count === inspection.total) return {eligible:true,kind:'all',noReviewApplied:false};
    const any = current.brokenAnyPage && actions?.brokenAnyPage === true;
    if (!any) return no;
    if (count > inspection.total / 2) return {eligible:true,kind:'majority',noReviewApplied:false};

    const located = [...distinct.values()].map(page => page.position);
    const hasPositions = located.every(position => Number.isSafeInteger(position) &&
        position >= 0 && position < inspection.total);
    if (hasPositions) {
        const edgeOnly = count <= 2 && located.every(position =>
            position === 0 || position === inspection.total - 1 ||
            (inspection.total >= 5 && (position === 1 || position === inspection.total - 2)));
        if (!edgeOnly) return {eligible:true,kind:'interior',noReviewApplied:false};
    }
    const noReview = current.noReviewBroken && actions?.noReviewBroken === true;
    return noReview ? {eligible:true,kind:'edge-override',noReviewApplied:true} : no;
}
function mayArchiveAllBrokenPages(options = {}) {
    return brokenRecoveryDecision(options).eligible;
}

function mayArchiveEmptyCbz({ inspection, actions, readSetting } = {}) {
    if (!inspection || typeof readSetting !== 'function' ||
        String(readSetting('autoQC','false')).toLowerCase() !== 'true') return false;
    const live = getAutomaticQcActions(readSetting);
    return actions?.archiveEmptyCbz === true && live.archiveEmptyCbz &&
        inspection.total === 0 && !inspection.broken?.length &&
        !inspection.whitelisted?.length && !inspection.unverified?.length && !inspection.unsupported?.length;
}

function hasAutomaticQcActionableIssue(issues, actions, comicInfoPolicy) {
    if (!Array.isArray(issues) || !actions) return false;
    return issues.some(issue => {
        switch (issue) {
            case 'bad_name':
                return actions.repairNames && (actions.organizeSpecials || !issues.includes('special_needs_kavita_path'));
            case 'unparsed_chapter':
                return actions.routeToReview || (actions.repairNames && (actions.organizeSpecials || !issues.includes('special_needs_kavita_path')));
            case 'special_needs_kavita_path':
                return actions.organizeSpecials;
            case 'has_xml':
                return actions.applyComicInfo && comicInfoPolicy !== 'leave';
            case 'unsupported_image_format':
                return actions.routeUnsupportedImages || actions.convertJxl || actions.removeSvgIco;
            case 'blacklisted_image_pages':
                return true;
            case 'duplicate_image_pages':
            case 'blank_image_pages':
            case 'broken_image_page':
            case 'empty_image_chapter':
                return true;
            case 'unverified_image_pages':
                return true;
            case 'bad_archive':
            case 'unsupported_archive':
            case 'xml_cleanup_failed':
            case 'move_failed':
                return actions.routeToReview;
            default:
                return false;
        }
    });
}

function selectSvgIcoImageEntries(imageEntries) {
    if (!Array.isArray(imageEntries)) throw new TypeError('A validated CBZ image entry list is required.');
    return imageEntries.filter(entry => entry && Number.isSafeInteger(entry.index) &&
        typeof entry.name === 'string' && /\.(?:svg|ico)$/i.test(entry.name));
}

module.exports = {
    AUTO_QC_ACTION_KEYS,
    selectSvgIcoImageEntries,
    DEFAULT_AUTO_QC_ACTION_SETTINGS,
    getAutomaticQcActions,
    mayRemoveImagePages,
    brokenRecoveryDecision, mayArchiveAllBrokenPages,
    mayArchiveEmptyCbz,
    hasAutomaticQcActionableIssue
};
