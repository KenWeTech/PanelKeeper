'use strict';

function isEmptyChapter(quality) {
    return Boolean(quality && quality.total === 0 && !quality.broken?.length &&
        !quality.unverified?.length && !quality.unsupported?.length);
}
function isAllBlacklistedChapter(quality, includeVisual = false) {
    if (!quality || !Number.isSafeInteger(quality.total) || quality.total < 1 ||
        !Array.isArray(quality.blacklisted) || quality.whitelisted?.length ||
        quality.broken?.length || quality.unverified?.length || quality.unsupported?.length) return false;
    const matches = new Set(quality.blacklisted.filter(item =>
        Number.isSafeInteger(item.index) && item.index >= 0 &&
        (item.verified === true || (includeVisual && item.matchType === 'visual' && item.verified === false))
    ).map(item => item.index));
    return matches.size === quality.total;
}
module.exports = { isEmptyChapter, isAllBlacklistedChapter };
