'use strict';

const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const sharp = require('sharp');
const zip = require('./zip-utils');
const { isSupportedPageExtension, isRecognizedImageExtension } = require('./image-format-utils');
const { thumbnailForPage, confirmVisualDuplicate, SimilarPageIndex } = require('./page-similarity-utils');
const blacklistBloom = require('./qc-blacklist-bloom');
const visualWhitelist = require('./qc-visual-whitelist');

const MAX_PAGES = 1200;
const MAX_PAGE_BYTES = 60 * 1024 * 1024;
const MAX_TOTAL_BYTES = 1200 * 1024 * 1024;
const MAX_PIXELS = 160000000;

function checksum(buffer) {
    return zlib.crc32(buffer) >>> 0;
}
async function extractPage(archivePath, entry, reader = null) {
    if (entry.uncompressedSize > MAX_PAGE_BYTES) throw Object.assign(new Error('Page exceeds the inspection size limit.'), { code: 'IMAGE_UNVERIFIED' });
    const stream = await (reader ? reader.createEntryReadStream(entry) : zip.createEntryReadStream(archivePath, entry));
    const chunks = [];
    let length = 0;
    for await (const block of stream) {
        length += block.length;
        if (length > MAX_PAGE_BYTES) {
            stream.destroy();
            throw Object.assign(new Error('Decompressed page exceeds the inspection size limit.'), { code: 'IMAGE_UNVERIFIED' });
        }
        chunks.push(block);
    }
    const data = Buffer.concat(chunks, length);
    if (length !== entry.uncompressedSize) throw new Error('Decompressed page length does not match the CBZ directory.');
    if (checksum(data) !== (entry.crc32 >>> 0)) throw new Error('CBZ page checksum verification failed.');
    return data;
}
function blankTone(stats) {
    if (!stats || !Array.isArray(stats.channels)) return null;

    const channels = stats.channels || [];
    if (channels.length < 1) return null;
    if (stats.isOpaque === false && channels.length >= 4 && channels[3].max === 0) return { tone: 'transparent', verified: true, automaticSafe: true };
    if (!stats.isOpaque) return null;
    const colors = channels.slice(0, Math.min(3, channels.length));

    const allWhite = colors.every(c => c.min >= 235 && c.max <= 255 && c.max === c.min);
    const allBlack = colors.every(c => c.min >= 0 && c.max <= 30 && c.max === c.min);

    const uniform = colors.every(c => c.min === c.max);
    if (allWhite) {

        const automaticWhite = colors.every(c => c.mean >= 235 && c.min >= 215 && c.stdev <= 1.9);
        return { tone: 'white', verified: true, automaticSafe: automaticWhite };
    }
    if (allBlack) return { tone: 'black', verified: true, automaticSafe: false };
    if (uniform) return { tone: 'solid', verified: true, automaticSafe: false };

    return null;
}

function possibleBlankToneFromThumbnail(data, info) {

    if (!data || !info || info.channels !== 4 || !data.length) return null;
    let white = true, black = true, transparent = true, solid = true;
    const base = [data[0], data[1], data[2], data[3]];
    for (let offset = 0; offset < data.length; offset += 4) {
        const r = data[offset], g = data[offset+1], b = data[offset+2], a = data[offset+3];
        if (a !== 0) transparent = false;

        if (a !== 255 || r < 165 || g < 165 || b < 165) white = false;
        if (a !== 255 || r > 95 || g > 95 || b > 95) black = false;
        if (r !== base[0] || g !== base[1] || b !== base[2] || a !== base[3]) solid = false;
        if (!white && !black && !transparent && !solid) return null;
    }
    return transparent ? 'transparent' : white ? 'white' : black ? 'black' : solid ? 'solid' : null;
}
function summarizeQuality(result) {
    const parts = [];
    const pageNames = entries => entries.slice(0, 3).map(item => path.posix.basename(item.name)).join(', ') + (entries.length > 3 ? ` (+${entries.length - 3} more)` : '');
    if (result.total === 0 && !result.broken.length && !result.unverified.length && !result.unsupported.length)
        parts.push('This CBZ contains no chapter image pages.');
    if (result.broken.length) parts.push(`Broken/unreadable pages (${result.total > 0 && result.broken.length >= result.total ? 'All' : result.broken.length}): ${pageNames(result.broken)}.`);
    if (result.total > 0 && result.broken.length / result.total >= 0.25) parts.push(`Severely damaged chapter: ${result.broken.length} of ${result.total} pages are broken.`);
    if (result.duplicates.length) {
        const pairs = result.duplicates.slice(0, 8).map(item =>
            `page ${item.pageNumber} (${path.posix.basename(item.name)}) matches page ${item.duplicateOfPage} (${path.posix.basename(item.duplicateOf)})`);
        const visuallySimilar = result.duplicates.filter(item => item.matchType === 'visual').length;
        parts.push(`Duplicate pages (${result.duplicates.length}${visuallySimilar ? `, ${visuallySimilar} visually matching` : ''}): ${pairs.join('; ')}${result.duplicates.length > pairs.length ? ` (+${result.duplicates.length - pairs.length} more pairs)` : ''}. Visual matches need manual review unless explicitly permitted by the selected Automatic QC duplicate handling rules.`);
    }
    if (result.blanks.length) {

        parts.push(`Verified blank pages (${result.blanks.length}): ${pageNames(result.blanks)}.`);
        for (const [tone, description] of [
            ['white', 'White blank pages'], ['transparent', 'Transparent blank pages'],
            ['black', 'Solid-black blank pages'], ['solid', 'Other solid-color blank pages']
        ]) {
            const matches = result.blanks.filter(item => item.tone === tone);
            if (matches.length) parts.push(`${description} (${matches.length}): ${pageNames(matches)}.`);
        }
        if (result.blanks.some(item => item.tone === 'black' || item.tone === 'solid')) {
            parts.push('Solid-black and other solid-color blanks require Attention review unless Blank Process without review is enabled.');
        }
    }
    if (result.total > 0 && result.blacklisted?.length === result.total &&
        !result.broken.length && !result.unverified.length && !result.unsupported.length &&
        !result.whitelisted.length) parts.push('Every chapter image matches the blacklist; a whole-CBZ decision is required.');
    if (result.blacklisted?.length) {
        const possible=result.blacklisted.filter(item=>item.verified===false).length;
        const exact=result.blacklisted.length-possible;
        if (exact) parts.push(`Exact blacklisted images (${exact}): ${pageNames(result.blacklisted.filter(item=>item.verified!==false))}.`);
        if (possible) parts.push(`Visual blacklist matches (${possible}): ${pageNames(result.blacklisted.filter(item=>item.verified===false))}. Automatic QC includes these only when visual blacklist handling is selected; other unresolved page issues may still require review.`);
    }
    if (result.unverified.length) parts.push(`Pages not safely inspectable (${result.unverified.length}): ${pageNames(result.unverified)}.`);
    if (result.unsupported.length) parts.push(`Unsupported image formats (${result.unsupported.length}): ${pageNames(result.unsupported)}.`);

    const counts = [
        ['broken', result.broken.length], ['duplicate', result.duplicates.length],
        ['blank', result.blanks.length], ['blacklisted', result.blacklisted?.length || 0], ['unverified', result.unverified.length], ['unsupported', result.unsupported.length]
    ].filter(([, count]) => count).map(([name, count]) => `${name === 'broken' && result.total > 0 && count >= result.total ? 'All' : count} ${name}`);
    return counts.length ? `Image findings: ${counts.join(', ')}. ${parts.join(' ')}` : parts.join(' ');
}
async function inspectArchive(archivePath, { directory = null, quickScreen = false, shouldCancel = null, blacklistHashes = null, whitelistHashes = null, whitelistVisualIndex = null, blacklistVisualIndex = null, cropBlacklistVisualIndex = null } = {}) {
    const before = await fs.stat(archivePath);
    const index = directory || await zip.readZipDirectory(archivePath);
    const pages = zip.imageEntries(index, { includeUnsupported: true });

    const viewerPageNumbers = new Map(zip.imageEntries(index, { includeManaged: true, includeUnsupported: true })
        .map((entry, position) => [entry.index, position + 1]));
    const encryptedPages = index.entries.filter(entry => entry.encrypted && !entry.isDirectory &&
        isRecognizedImageExtension(path.posix.extname(entry.name).toLowerCase()));
    const result = { total: pages.length, broken: [], duplicates: [], blanks: [], blacklisted: [], cropSuggestions: [], whitelisted: [], unverified: [], unsupported: [], removable: [], pageHashes: [], safe: true };
    if (encryptedPages.length) for (const entry of encryptedPages) {
        result.unverified.push({ name: entry.name, index: entry.index, reason: 'Encrypted page cannot be inspected.' });
    }
    if (!pages.length) {

        result.safe = false;
        result.size = before.size;
        result.mtimeMs = before.mtimeMs;
        if (!result.unverified.length) result.blacklistBloom = Buffer.alloc(blacklistBloom.BYTES);
        result.summary = summarizeQuality(result);
        return result;
    }
    if (pages.length > MAX_PAGES) {
        result.unverified.push({ name: '(archive)', index: -1, reason: `More than ${MAX_PAGES} chapter pages.` });
        result.safe = false;
        result.summary = summarizeQuality(result);
        return result;
    }
    const hashes = new Map();
    const bloom = Buffer.alloc(blacklistBloom.BYTES);
    let allPagesIndexed = true;
    const repeatBlankChecks = new Map();
    const similarPages = new SimilarPageIndex();
    let inspectedBytes = 0;
    const reader = await zip.openEntryReader(archivePath);

    const prefetched = new Map();
    const queuePage = number => {
        if (number >= pages.length || prefetched.has(number)) return;
        const entry = pages[number];
        if (!isSupportedPageExtension(path.posix.extname(entry.name).toLowerCase())) return;
        prefetched.set(number, (async () => {
            const data = await extractPage(archivePath, entry, reader);

            const hash = crypto.createHash('sha256').update(data).digest('hex');
            const blacklistId = blacklistHashes?.get(hash) || null;
            const whitelistId = whitelistHashes?.get(hash) || null;

            if (blacklistId) return { data, hash, blacklistId, blacklistMatchType:'exact' };

            const thumbnail = await thumbnailForPage(data, {includeRatio:Boolean(whitelistVisualIndex?.entries.length || blacklistVisualIndex?.entries.length || cropBlacklistVisualIndex?.entries.length)});
            const possibleTone = possibleBlankToneFromThumbnail(thumbnail.pixels, { channels: 4 });

            const checkSolid = Boolean(possibleTone) || thumbnail.insufficientVisualDetail === true;
            const blank = checkSolid ? blankTone(await sharp(data, {
                failOn: 'error', limitInputPixels: MAX_PIXELS, sequentialRead: true
            }).stats()) : null;
            const visualWhitelistId = !whitelistId && !blank ? whitelistVisualIndex?.match(thumbnail) || null : null;
            const visualBlacklistId = !blank && !whitelistId && !visualWhitelistId
                ? blacklistVisualIndex?.match(thumbnail)||null : null;
            const cropBlacklistId = !blank && !whitelistId && !visualWhitelistId && !visualBlacklistId
                ? cropBlacklistVisualIndex?.match(thumbnail)||null : null;
            return { data, hash, thumbnail, blank, whitelistId: whitelistId || visualWhitelistId,
                whitelistMatchType: whitelistId ? 'exact' : visualWhitelistId ? 'visual' : null,
                blacklistId:visualBlacklistId,blacklistMatchType:visualBlacklistId?'visual':null,
                cropBlacklistId };
        })().then(value => ({ value }), error => ({ error })));
    };
    try {
    for (let number = 0; number < pages.length; number++) {
        if (typeof shouldCancel === 'function') shouldCancel();
        const entry = pages[number];
        const extension = path.posix.extname(entry.name).toLowerCase();
        if (!isSupportedPageExtension(extension)) {
            allPagesIndexed = false;
            result.unsupported.push({ name: entry.name, index: entry.index, reason: 'Unsupported image format.' });
            continue;
        }
        if (inspectedBytes + entry.uncompressedSize > MAX_TOTAL_BYTES) {
            allPagesIndexed = false;
            result.unverified.push({ name: entry.name, index: entry.index, reason: 'Archive inspection byte limit reached.' });
            continue;
        }
        try {
            queuePage(number);

            if (number + 1 < pages.length &&
                inspectedBytes + entry.uncompressedSize + pages[number + 1].uncompressedSize <= MAX_TOTAL_BYTES) {
                queuePage(number + 1);
            }
            const loaded = await prefetched.get(number);
            prefetched.delete(number);
            if (loaded.error) throw loaded.error;
            const { data, hash, thumbnail, blacklistId, blacklistMatchType, whitelistId, whitelistMatchType, cropBlacklistId } = loaded.value;
            blacklistBloom.add(bloom, hash);
            result.pageHashes.push({index:entry.index, name:entry.name, hash,
                pageNumber: viewerPageNumbers.get(entry.index) || number + 1,
                visualSignature: visualWhitelist.signatureHex(thumbnail),
                visualRatio: Number.isInteger(thumbnail?.ratio) ? thumbnail.ratio : null});

            let blank = loaded.value.blank;
            if (!blank && hashes.has(hash)) {
                if (!repeatBlankChecks.has(hash)) repeatBlankChecks.set(hash, blankTone(await sharp(data, {
                    failOn: 'error', limitInputPixels: MAX_PIXELS, sequentialRead: true
                }).stats()));
                blank = repeatBlankChecks.get(hash);
            }
            inspectedBytes += data.length;
            if (blacklistId) {
                result.blacklisted.push({ name: entry.name, index: entry.index,
                    pageNumber: viewerPageNumbers.get(entry.index) || number + 1,
                    blacklistId, verified: blacklistMatchType !== 'visual', matchType:blacklistMatchType||'exact' });
                continue;
            }
            if(cropBlacklistId && !blank){

                result.blacklisted.push({name:entry.name,index:entry.index,
                    pageNumber:viewerPageNumbers.get(entry.index)||number+1,
                    cropBlacklistId,referenceType:'crop-section',verified:false,matchType:'visual'});
                continue;
            }
            if (whitelistId) result.whitelisted.push({ name:entry.name,index:entry.index,
                pageNumber: viewerPageNumbers.get(entry.index) || number + 1, whitelistId,
                matchType: whitelistMatchType || 'exact' });

            if (blank) {

                result.blanks.push({ name: entry.name, index: entry.index,
                    pageNumber: viewerPageNumbers.get(entry.index) || number + 1,
                    tone: blank.tone, verified: blank.verified,
                    automaticSafe: blank.automaticSafe === true });
                continue;
            }

            if (whitelistId) continue;
            const previous = hashes.get(hash);
            if (previous) {
                result.duplicates.push({ name: entry.name, index: entry.index,
                    pageNumber: viewerPageNumbers.get(entry.index) || number + 1,
                    duplicateOf: previous.name, duplicateOfIndex: previous.index,
                    duplicateOfPage: previous.displayPage,
                    matchType: 'exact', adjacent: previous.lastPosition === number - 1 });
                previous.lastPosition = number;
            } else {
                let matching = null;
                for (const candidate of similarPages.findCandidates(thumbnail)) {
                    if (typeof shouldCancel === 'function') shouldCancel();
                    const original = index.entries.find(item => item.index === candidate.index);
                    if (!original) continue;
                    try {
                        const originalData = await extractPage(archivePath, original, reader);
                        if (await confirmVisualDuplicate(originalData, data)) { matching = candidate; break; }
                    } catch (error) {
                        if (error.code === 'QC_SCAN_CANCELLED') throw error;

                    }
                }
                if (matching) {
                    result.duplicates.push({ name: entry.name, index: entry.index,
                        pageNumber: viewerPageNumbers.get(entry.index) || number + 1,
                        duplicateOf: matching.name, duplicateOfIndex: matching.index,
                        duplicateOfPage: matching.displayPage,
                        matchType: 'visual', adjacent: matching.position === number - 1 });
                }
                hashes.set(hash, { name: entry.name, index: entry.index,
                    position: number, lastPosition: number,
                    displayPage: viewerPageNumbers.get(entry.index) || number + 1 });
            }
            similarPages.add({ name: entry.name, index: entry.index,
                position: number, displayPage: viewerPageNumbers.get(entry.index) || number + 1 }, thumbnail);
        } catch (error) {
            if (error.code === 'QC_SCAN_CANCELLED') throw error;
            allPagesIndexed = false;

            const unverifiable = error.code === 'IMAGE_UNVERIFIED' || /pixel limit|exceeds.*pixel/i.test(String(error.message || ''));
            const target = unverifiable ? result.unverified : result.broken;
            target.push({ name: entry.name, index: entry.index, position:number, reason: String(error.message || 'Image decode failed').slice(0, 160) });
        }
    }
    } finally {

        await Promise.allSettled([...prefetched.values()]);
        await reader.close();
    }

    const approvedIndices = new Set(result.whitelisted.map(item => item.index));
    const candidates = new Set([
        ...result.duplicates.filter(item => item.adjacent && item.matchType !== 'visual').map(item => item.index),
        ...result.blanks.filter(item => item.verified === true && item.automaticSafe === true &&
            (item.tone === 'white' || item.tone === 'transparent')).map(item => item.index)
    ]);

    result.removable = [...candidates].filter(index => !approvedIndices.has(index));
    result.safe = result.total > 0 && !result.blacklisted.length && !result.broken.length && !result.unverified.length && !result.unsupported.length &&
        result.duplicates.every(item => item.adjacent && item.matchType !== 'visual') &&
        result.blanks.every(item => !approvedIndices.has(item.index) && item.verified === true &&
            item.automaticSafe === true && (item.tone === 'white' || item.tone === 'transparent')) &&
        pages.length - result.removable.length >= 1;
    const after = await fs.stat(archivePath);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
        result.unverified.push({ name: '(archive changed during inspection)', index: -1 });
        result.safe = false;
    }
    result.size = after.size;
    result.mtimeMs = after.mtimeMs;
    result.blacklistBloom = allPagesIndexed && result.pageHashes.length === result.total &&
        !result.unverified.length && !result.broken.length ? bloom : null;
    result.summary = summarizeQuality(result);
    return result;
}
function issueKinds(result) {
    const issues = [];
    if (result.total === 0 && !result.broken.length && !result.unverified.length && !result.unsupported.length)
        issues.push('empty_image_chapter');
    if (result.broken.length) issues.push('broken_image_page');
    if (result.duplicates.length) issues.push('duplicate_image_pages');
    if (result.blanks.length) issues.push('blank_image_pages');
    if (result.blacklisted?.length) issues.push('blacklisted_image_pages');

    if (result.unverified.length) issues.push('unverified_image_pages');
    return issues;
}

module.exports = { inspectArchive, issueKinds, summarizeQuality, extractPage, isBlankImage: stats => Boolean(blankTone(stats)), checksum, MAX_PAGES };
