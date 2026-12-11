'use strict';

const sharp = require('sharp');
const SIZE = 64;
const MAX_PIXELS = 160_000_000;

async function thumbnailForPage(data, {includeRatio = false} = {}) {

    let ratio = null;
    if (includeRatio) {
        const source = await sharp(data, {failOn: 'error', limitInputPixels: MAX_PIXELS}).metadata();
        ratio = source.width && source.height ? Math.round(source.width / source.height * 1000) : null;
    }
    const { data: pixels, info } = await sharp(data, {
        failOn: 'error', limitInputPixels: MAX_PIXELS, sequentialRead: true
    }).resize({ width: SIZE, height: SIZE, fit: 'fill', fastShrinkOnLoad: true })
        .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    if (info.width !== SIZE || info.height !== SIZE || info.channels !== 4) {
        throw new Error('Could not read the page image for screening.');
    }

    const tiles = new Array(64).fill(0);
    let total = 0;
    let totalSquares = 0;
    let minLuminance = 255;
    let maxLuminance = 0;
    for (let y = 0; y < SIZE; y++) {
        for (let x = 0; x < SIZE; x++) {
            const o = (y * SIZE + x) * 4;
            const a = pixels[o + 3] / 255;
            const lum = (0.299 * pixels[o] + 0.587 * pixels[o + 1] + 0.114 * pixels[o + 2]) * a + 255 * (1 - a);
            tiles[Math.floor(y / 8) * 8 + Math.floor(x / 8)] += lum;
            total += lum;
            totalSquares += lum * lum;
            minLuminance = Math.min(minLuminance, lum);
            maxLuminance = Math.max(maxLuminance, lum);
        }
    }
    const avg = total / (SIZE * SIZE);
    const deviation = Math.sqrt(Math.max(0, totalSquares / (SIZE * SIZE) - avg * avg));

    const insufficientVisualDetail = maxLuminance - minLuminance < 20 || deviation < 3.5;
    let signature = 0n;
    for (const tile of tiles) signature = (signature << 1n) | (tile / 64 >= avg ? 1n : 0n);
    const bands = [];
    for (let shift = 0n; shift < 64n; shift += 16n) bands.push(`${shift}:${(signature >> shift) & 0xffffn}`);
    return { pixels, signature, bands, ratio, insufficientVisualDetail };
}

function nearVisualMatch(first, second) {
    if (!first?.pixels || !second?.pixels || first.pixels.length !== second.pixels.length) return false;
    if (first.insufficientVisualDetail || second.insufficientVisualDetail) return false;

    let diff = 0, changed = 0;
    const count = SIZE * SIZE * 3;
    for (let i = 0; i < SIZE * SIZE; i++) {
        for (let channel = 0; channel < 3; channel++) {
            const delta = Math.abs(first.pixels[i * 4 + channel] - second.pixels[i * 4 + channel]);
            diff += delta;
            if (delta > 10) changed++;
        }
        if (Math.abs(first.pixels[i * 4 + 3] - second.pixels[i * 4 + 3]) > 6) return false;
    }
    return diff / count <= 2.5 && changed / count <= 0.03;
}

class SimilarPageIndex {
    constructor() {
        this.entries = [];
        this.buckets = new Map();
    }
    findCandidates(thumb) {
        const seen = new Set();
        const candidates = [];
        const previous = this.entries[this.entries.length - 1];
        if (previous) { seen.add(previous); candidates.push(previous); }
        for (const band of thumb.bands) {
            const bucket = this.buckets.get(band) || [];

            for (const entry of bucket.length > 6 ? [bucket[0], ...bucket.slice(-5)] : bucket) {
                if (!seen.has(entry)) { seen.add(entry); candidates.push(entry); }
            }
        }

        return candidates.filter(entry => nearVisualMatch(entry.thumb, thumb)).slice(0, 16);
    }
    add(entry, thumb) {
        const indexed = { ...entry, thumb };
        this.entries.push(indexed);
        for (const band of thumb.bands) {
            const bucket = this.buckets.get(band) || [];

            if (bucket.length >= 32) bucket.splice(1, bucket.length - 31);
            bucket.push(indexed);
            this.buckets.set(band, bucket);
        }
    }
}

async function confirmVisualDuplicate(firstData, secondData) {

    const size = 384;
    const tileSize = 16;
    const tilesAcross = size / tileSize;
    const render = data => sharp(data, { failOn: 'error', limitInputPixels: MAX_PIXELS, sequentialRead: true })
        .resize({ width: size, height: size, fit: 'fill', fastShrinkOnLoad: true })
        .ensureAlpha().raw().toBuffer();
    const [first, second] = await Promise.all([render(firstData), render(secondData)]);
    if (first.length !== second.length) return false;
    const tileDiff = new Float64Array(tilesAcross * tilesAcross);
    let total = 0, changed = 0;
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const i = (y * size + x) * 4;
            if (Math.abs(first[i + 3] - second[i + 3]) > 4) return false;
            const tile = Math.floor(y / tileSize) * tilesAcross + Math.floor(x / tileSize);
            for (let c = 0; c < 3; c++) {
                const delta = Math.abs(first[i + c] - second[i + c]);
                total += delta;
                tileDiff[tile] += delta;
                if (delta > 16) changed++;
            }
        }
    }
    const samples = size * size * 3;
    const maxTileDifference = Math.max(...tileDiff) / (tileSize * tileSize * 3);
    return total / samples <= 1.8 && changed / samples <= 0.02 && maxTileDifference <= 4;
}

module.exports = { thumbnailForPage, nearVisualMatch, confirmVisualDuplicate, SimilarPageIndex };
