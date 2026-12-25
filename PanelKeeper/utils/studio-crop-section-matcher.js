'use strict';

const sharp = require('sharp');

const SAMPLE_WIDTH = 96;
const CHANNELS = 3;
const MAX_PER_PAGE = 24;
const ANCHOR_X = [8, 24, 40, 56, 72, 88];
const ANCHOR_Y = [0.16, 0.34, 0.51, 0.68, 0.84];

async function previewPixels(bytes, width, height) {
    const pipeline = sharp(bytes, {limitInputPixels: 80000000, failOn: 'error'})
        .rotate().flatten({background: '#ffffff'});
    const resized = height
        ? pipeline.resize({width, height, fit: 'fill', kernel: 'lanczos3'})
        : pipeline.resize({width, kernel: 'lanczos3'});
    return resized.removeAlpha().raw().toBuffer({resolveWithObject: true});
}

async function prepareCropReferences(rows) {
    const refs = [];
    for (const row of rows) {
        const width = Number(row.source_width);
        const bandHeight = Number(row.end_y) - Number(row.start_y);
        const height = Math.round(bandHeight * SAMPLE_WIDTH / width);

        const thumbnail = Buffer.isBuffer(row.thumbnail) ? row.thumbnail :
            row.thumbnail instanceof Uint8Array ? Buffer.from(row.thumbnail) : null;
        if (!thumbnail || !Number.isSafeInteger(width) || width <= 0 ||
            !Number.isSafeInteger(bandHeight) || bandHeight < 2 ||
            height < 10 || height > 320 || Number(row.visual_insufficient) !== 0) continue;
        try {
            const preview = await previewPixels(thumbnail, SAMPLE_WIDTH, height);
            if (preview.info.channels !== CHANNELS || preview.data.length !== SAMPLE_WIDTH * height * CHANNELS) continue;

            let sum = 0, sumSquares = 0;
            for (let i = 0; i < preview.data.length; i += CHANNELS) {
                const value = preview.data[i] * .299 + preview.data[i+1] * .587 + preview.data[i+2] * .114;
                sum += value; sumSquares += value * value;
            }
            const pixels = SAMPLE_WIDTH * height;
            if (Math.sqrt(Math.max(0, sumSquares/pixels-(sum/pixels)**2)) < 13) continue;
            const anchors = [];
            for (const frac of ANCHOR_Y) for (const x of ANCHOR_X) {
                const y = Math.max(0, Math.min(height - 1, Math.round(frac * (height - 1))));
                const offset = (y * SAMPLE_WIDTH + x) * CHANNELS;
                anchors.push({x, y, r: preview.data[offset], g: preview.data[offset+1], b: preview.data[offset+2]});
            }
            refs.push({id: Number(row.id), width, bandHeight, height, pixels: preview.data, anchors});
        } catch (_) {

        }
    }
    return refs;
}

function anchorScore(page, previewHeight, ref, start) {
    let difference = 0;
    const stop = ref.anchors.length * 3 * 23;
    for (const anchor of ref.anchors) {
        const offset = ((start + anchor.y) * SAMPLE_WIDTH + anchor.x) * CHANNELS;
        difference += Math.abs(page[offset] - anchor.r) +
            Math.abs(page[offset+1] - anchor.g) + Math.abs(page[offset+2] - anchor.b);
        if (difference > stop) return Infinity;
    }
    return difference / (ref.anchors.length * 3);
}

function imageDifference(a, b) {
    if (a.length !== b.length) return Infinity;
    let total = 0, changed = 0, peak = 0;
    const w = SAMPLE_WIDTH, rows = a.length / (w * CHANNELS);
    const blockHeight = Math.max(1, Math.floor(rows / 8));
    for (let start = 0; start < rows; start += blockHeight) {
        let blockTotal = 0;
        const until = Math.min(rows, start + blockHeight);
        for (let y = start; y < until; y++) for (let x = 0; x < w; x++) {
            const at = (y * w + x) * CHANNELS;
            for (let ch = 0; ch < CHANNELS; ch++) {
                const diff = Math.abs(a[at+ch] - b[at+ch]);
                total += diff; blockTotal += diff;
                if (diff > 42) changed++;
            }
        }
        peak = Math.max(peak, blockTotal / ((until-start) * w * CHANNELS));
    }
    const mean = total / a.length;
    return changed / a.length <= .032 && peak <= 16 ? mean : Infinity;
}

async function findCropSectionMatches(contents, imageWidth, imageHeight, references) {
    const useful = references.filter(ref => ref.width === imageWidth && ref.bandHeight < imageHeight - 1);
    if (!useful.length) return [];
    const preview = await previewPixels(contents, SAMPLE_WIDTH);
    if (preview.info.width !== SAMPLE_WIDTH || preview.info.channels !== CHANNELS) return [];
    const page = preview.data, pageHeight = preview.info.height;
    const results = [];
    for (const ref of useful) {
        if (ref.height > pageHeight - 1) continue;
        const matches = [];
        for (let y = 0; y <= pageHeight - ref.height; y++) {
            const score = anchorScore(page, pageHeight, ref, y);
            if (score <= 23) matches.push({y, score});
        }
        matches.sort((a,b) => a.score - b.score);

        const candidates = [];
        const minimumDistance = Math.max(2, Math.floor(ref.height / 3));
        for (const match of matches) {
            if (candidates.some(other => Math.abs(other.y-match.y) < minimumDistance)) continue;
            candidates.push(match);
            if (candidates.length >= 30) break;
        }
        for (const candidate of candidates) {
            const guess = Math.round(candidate.y * imageHeight / pageHeight);
            const tolerance = Math.max(2, Math.ceil(imageWidth / SAMPLE_WIDTH));
            let best = {score: Infinity, start: -1};
            const positions = [guess];
            for (let distance = 1; distance <= tolerance; distance++) {
                positions.push(guess - distance, guess + distance);
            }
            for (const start of positions) {
                if (start < 0 || start + ref.bandHeight > imageHeight) continue;
                const extracted = await sharp(contents, {limitInputPixels: 80000000, failOn: 'error'})
                    .rotate().extract({left:0, top:start, width:imageWidth, height:ref.bandHeight})
                    .flatten({background:'#ffffff'})
                    .resize({width:SAMPLE_WIDTH, height:ref.height, fit:'fill', kernel:'lanczos3'})
                    .removeAlpha().raw().toBuffer();
                const score = imageDifference(ref.pixels, extracted);
                if (score < best.score) best = {score, start};
                if (score < 0.75) break;
            }

            if (best.score > 10.5 || best.start < 0) continue;
            const end = best.start + ref.bandHeight;
            if (results.some(other => best.start < other.end && end > other.start)) continue;
            results.push({start:best.start, end, cropBlacklistId:ref.id});
            if (results.length >= MAX_PER_PAGE) break;
        }
        if (results.length >= MAX_PER_PAGE) break;
    }
    return results.sort((a,b) => a.start-b.start);
}

module.exports = {prepareCropReferences, findCropSectionMatches};
