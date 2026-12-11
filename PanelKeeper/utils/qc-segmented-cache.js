'use strict';

const zlib = require('node:zlib');

const VERSION = 2;
const MAX_INFLATED_BYTES = 3 * 1024 * 1024;
const PAGE_ISSUES = new Set([
    'broken_image_page', 'unverified_image_pages',
    'blank_image_pages', 'duplicate_image_pages', 'blacklisted_image_pages', 'empty_image_chapter'
]);

function capture(quality) {
    if (!quality || !quality.blacklistBloom || !Array.isArray(quality.pageHashes) ||
        quality.pageHashes.length !== quality.total || quality.broken?.length ||
        quality.unverified?.length || quality.unsupported?.length) return null;
    const entries = quality.pageHashes.map(page => [page.index, page.name, page.hash, page.pageNumber,
        /^[0-9a-f]{16}$/.test(page.visualSignature || '') ? page.visualSignature : null,
        Number.isInteger(page.visualRatio) ? page.visualRatio : null]);
    if (entries.some(row => !Number.isSafeInteger(row[0]) || row[0] < 0 ||
        typeof row[1] !== 'string' || row[1].length > 4096 ||
        !/^[0-9a-f]{64}$/.test(row[2]) || !Number.isSafeInteger(row[3]))) return null;
    const facts = {
        total: quality.total,
        familyRevision:Number(quality.imageFamilyRevision||0),
        broken: quality.broken || [],
        unverified: quality.unverified || [],
        unsupported: quality.unsupported || [],
        blanks: quality.blanks || [],
        duplicates: quality.duplicates || [],
        previouslyBlacklisted: (quality.blacklisted || []).filter(item=>item.verified!==false).map(item => item.index),
        previouslyBlacklistedVisual: (quality.blacklisted || []).filter(item=>item.verified===false)
            .map(item=>[item.index,item.blacklistId]),
        previouslyWhitelisted: (quality.whitelisted || []).map(item => item.index),
        previouslyWhitelistedVisual: (quality.whitelisted || []).filter(item => item.matchType === 'visual')
            .map(item => [item.index, item.whitelistId])
    };

    const payload = Buffer.from(JSON.stringify({version: VERSION, entries, facts}), 'utf8');
    if (payload.length > MAX_INFLATED_BYTES) return null;
    return zlib.deflateSync(payload, {level: 3});
}

function unpack(blob) {
    if (!Buffer.isBuffer(blob) || blob.length < 4) return null;
    try {
        const raw = zlib.inflateSync(blob, {maxOutputLength:MAX_INFLATED_BYTES});
        const value = JSON.parse(raw.toString('utf8'));
        if (value.version !== VERSION || !Array.isArray(value.entries) ||
            !value.facts || value.entries.length !== value.facts.total ||
            value.entries.length > 1200 || !Array.isArray(value.facts.previouslyBlacklisted) ||
            !Array.isArray(value.facts.previouslyWhitelisted)) return null;
        for (const row of value.entries) {
            if (!Array.isArray(row) || ![4,6].includes(row.length) || !Number.isSafeInteger(row[0]) ||
                typeof row[1] !== 'string' || !/^[0-9a-f]{64}$/.test(row[2]) ||
                !Number.isSafeInteger(row[3]) ||
                (row.length === 6 && (row[4] !== null && !/^[0-9a-f]{16}$/.test(row[4]) ||
                    row[5] !== null && !Number.isInteger(row[5])))) return null;
        }
        if (value.facts.previouslyBlacklistedVisual !== undefined &&
            (!Array.isArray(value.facts.previouslyBlacklistedVisual) ||
                value.facts.previouslyBlacklistedVisual.length>1200 ||
                value.facts.previouslyBlacklistedVisual.some(row=>!Array.isArray(row)||row.length!==2||
                    !Number.isSafeInteger(row[0])||row[0]<0||!Number.isSafeInteger(row[1])||row[1]<=0))) return null;
        if (value.facts.previouslyWhitelistedVisual !== undefined &&
            (!Array.isArray(value.facts.previouslyWhitelistedVisual) ||
                value.facts.previouslyWhitelistedVisual.length > 1200 ||
                value.facts.previouslyWhitelistedVisual.some(row => !Array.isArray(row) || row.length !== 2 ||
                    !Number.isSafeInteger(row[0]) || row[0] < 0 ||
                    !Number.isSafeInteger(row[1]) || row[1] <= 0))) return null;
        for (const key of ['blanks','duplicates','broken','unverified','unsupported']) {
            if (!Array.isArray(value.facts[key])) return null;
        }
        return value;
    } catch (_) { return null; }
}

function reconcile(snapshot, activeHashIds, whitelistHashes = new Map(), visualWhitelistIndex = null, visualBlacklistIndex = null, currentFamilyRevision = 0) {
    if (!snapshot || !Array.isArray(snapshot.entries) || !(activeHashIds instanceof Map) || !(whitelistHashes instanceof Map)) return null;
    if (Number(snapshot.facts.familyRevision||0)!==Number(currentFamilyRevision||0) &&
        ((snapshot.facts.previouslyWhitelistedVisual||[]).length ||
        (snapshot.facts.previouslyBlacklistedVisual||[]).length ||

        snapshot.facts.duplicates.length ||
        (snapshot.facts.previouslyBlacklisted||[]).length)) return {needsInspection:true};
    const matches = [], matched = new Set();
    for (const [index, name, hash, pageNumber] of snapshot.entries) {
        const id = activeHashIds.get(hash);
        if (id !== undefined && id !== null) {
            matched.add(index);
            matches.push({index, name, pageNumber, blacklistId:id, verified:true});
        }
    }
    const suspects=new Map(Array.isArray(snapshot.facts.previouslyBlacklistedVisual)
        ? snapshot.facts.previouslyBlacklistedVisual : []);
    const activeBlockedIds=new Set(visualBlacklistIndex?.entries.map(item=>item.id)||[]);

    for (const [index,id] of suspects) if (!activeBlockedIds.has(id)) return {needsInspection:true};

    if (visualBlacklistIndex?.entries.length && snapshot.entries.some(([index,,, ,signature,ratio]) =>
        !!signature && !matched.has(index) && !suspects.has(index) &&
        visualBlacklistIndex.mayMatchSignature(signature,ratio))) return {needsInspection:true};
    const whitelisted = new Set(snapshot.entries.filter(([, , hash]) => whitelistHashes.has(hash)).map(([index]) => index));
    const visualIds = new Map(Array.isArray(snapshot.facts.previouslyWhitelistedVisual)
        ? snapshot.facts.previouslyWhitelistedVisual : []);
    const activeVisualIds = new Set(visualWhitelistIndex?.entries.map(item => item.id) || []);

    for (const [index, id] of visualIds) {
        if (!activeVisualIds.has(id)) return {needsInspection:true};
        whitelisted.add(index);
    }

    if (snapshot.facts.previouslyWhitelisted.some(index => !whitelisted.has(index)))
        return {needsInspection:true};

    if (visualWhitelistIndex?.entries.length && snapshot.facts.duplicates.length &&
        snapshot.entries.some(([index, , , , signature, ratio]) =>
            !whitelisted.has(index) && !matched.has(index) &&
            visualWhitelistIndex.mayMatchSignature(signature, ratio)))
        return {needsInspection:true};

    if (snapshot.facts.previouslyBlacklisted.some(index => !matched.has(index))) {
        return {needsInspection:true};
    }
    const facts = snapshot.facts;
    if (facts.duplicates.some(page => page.matchType === 'visual' &&
        (whitelisted.has(page.duplicateOfIndex) || whitelisted.has(page.index)) &&
        !snapshot.facts.previouslyWhitelisted.includes(page.duplicateOfIndex) &&
        !snapshot.facts.previouslyWhitelisted.includes(page.index))) {
        return {needsInspection:true};
    }
    const remainingBlanks = facts.blanks.filter(page => !matched.has(page.index));
    const blankIndices = new Set(remainingBlanks.map(page => page.index));

    const seen = new Map();
    const exactDuplicates = [];
    for (let position = 0; position < snapshot.entries.length; position++) {
        const [index,name,hash,pageNumber] = snapshot.entries[position];
        if (matched.has(index) || whitelisted.has(index) || blankIndices.has(index)) continue;
        const first = seen.get(hash);
        if (first) {
            exactDuplicates.push({index,name,pageNumber,duplicateOf:first.name,
                duplicateOfIndex:first.index,duplicateOfPage:first.pageNumber,
                matchType:'exact',adjacent:first.lastPosition === position - 1});
            first.lastPosition = position;
        } else seen.set(hash,{index,name,pageNumber,lastPosition:position});
    }
    const visualDuplicates = facts.duplicates.filter(page => page.matchType === 'visual' &&
        !matched.has(page.index) && !matched.has(page.duplicateOfIndex) &&
        !whitelisted.has(page.index) && !whitelisted.has(page.duplicateOfIndex));
    const duplicates = [...exactDuplicates,...visualDuplicates].sort((a,b)=>a.pageNumber-b.pageNumber);
    const quality = {
        total: facts.total,
        broken: facts.broken,
        unverified: facts.unverified,
        unsupported: facts.unsupported,
        blanks: remainingBlanks,
        duplicates,
        blacklisted: [...matches,...snapshot.entries.filter(([index])=>suspects.has(index) &&
            !whitelisted.has(index) && !matched.has(index)).map(([index,name,hash,pageNumber])=>({
            index,name,pageNumber,blacklistId:suspects.get(index),verified:false,matchType:'visual'
        }))],
        whitelisted: snapshot.entries.filter(([index]) => whitelisted.has(index)).map(([index,name,hash,pageNumber]) =>
            ({index,name,pageNumber,whitelistId:whitelistHashes.get(hash) || visualIds.get(index),
                matchType:visualIds.has(index) ? 'visual':'exact'}))
    };
    return {needsInspection:false, matches, quality};
}

function coreIssues(issues) {
    return [...new Set((issues || []).filter(issue => !PAGE_ISSUES.has(issue)))];
}

function combineIssues(core, page) {
    return [...new Set([...(core || []), ...(page || [])])];
}

module.exports = {VERSION, PAGE_ISSUES, capture, unpack, reconcile, coreIssues, combineIssues};
