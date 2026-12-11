'use strict';

const zlib = require('node:zlib');
const {nearVisualMatch} = require('./page-similarity-utils');
const PIXEL_BYTES = 64 * 64 * 4;
const HEX_SIGNATURE = /^[0-9a-f]{16}$/;

function signatureHex(thumb) {
    return typeof thumb?.signature === 'bigint'
        ? thumb.signature.toString(16).padStart(16, '0') : null;
}
function serialise(thumb) {
    if (!Buffer.isBuffer(thumb?.pixels) || thumb.pixels.length !== PIXEL_BYTES) return null;
    const signature = signatureHex(thumb);
    if (!signature) return null;
    return {
        pixels: zlib.deflateSync(thumb.pixels, {level: 3}),
        signature,
        ratio: Number.isInteger(thumb.ratio) ? thumb.ratio : null,
        insufficient: thumb.insufficientVisualDetail ? 1 : 0
    };
}
function decode(row) {
    if (!row || !Buffer.isBuffer(row.visual_pixels) ||
        row.visual_pixels.length > 256 * 1024 || !HEX_SIGNATURE.test(row.visual_signature || '')) return null;
    try {
        const pixels = zlib.inflateSync(row.visual_pixels, {maxOutputLength: PIXEL_BYTES});
        if (pixels.length !== PIXEL_BYTES) return null;
        const signature = BigInt(`0x${row.visual_signature}`);
        return {
            id: row.id,
            thumb: {
                pixels, signature,
                ratio: Number.isInteger(row.visual_ratio) ? row.visual_ratio : null,
                insufficientVisualDetail: Boolean(row.visual_insufficient)
            }
        };
    } catch (_) { return null; }
}
function ratioCompatible(a, b) {

    if (!Number.isInteger(a) || !Number.isInteger(b)) return true;
    return Math.abs(a - b) <= Math.max(12, Math.round(Math.max(a, b) * 0.012));
}

const POPCOUNT = new Uint8Array(65536);
for (let i=1;i<65536;i++) POPCOUNT[i]=POPCOUNT[i>>1]+(i&1);
function hamming(a,b) {
    let bits=BigInt(a)^BigInt(b);
    let total=0;
    for(let n=0;n<4;n++) { total+=POPCOUNT[Number(bits&0xffffn)];bits>>=16n; }
    return total;
}

function nearApprovedImage(first, second) {
    if (!first?.pixels || !second?.pixels || first.pixels.length !== PIXEL_BYTES ||
        second.pixels.length !== PIXEL_BYTES || first.insufficientVisualDetail ||
        second.insufficientVisualDetail || !ratioCompatible(first.ratio, second.ratio)) return false;

    if (typeof first.signature !== 'bigint' || typeof second.signature !== 'bigint') return false;
    const distance = hamming(first.signature, second.signature);
    if (distance > 8) return false;

    if (nearVisualMatch(first, second)) return true;

    if (distance > 4) return false;
    let deltaSum = 0, changed = 0;
    const tileSums = new Float64Array(64);
    for (let pixel = 0; pixel < 4096; pixel++) {
        const offset = pixel * 4;
        if (Math.abs(first.pixels[offset + 3] - second.pixels[offset + 3]) > 6) return false;
        const x = pixel % 64, y = Math.floor(pixel / 64);
        const tile = Math.floor(y / 8) * 8 + Math.floor(x / 8);
        for (let channel = 0; channel < 3; channel++) {
            const delta = Math.abs(first.pixels[offset + channel] - second.pixels[offset + channel]);
            deltaSum += delta;
            tileSums[tile] += delta;
            if (delta > 16) changed++;
        }
    }
    const count = 4096 * 3;
    return deltaSum / count <= 3.7 && changed / count <= 0.055 &&
        Math.max(...tileSums) / (8 * 8 * 3) <= 6.8;
}

const CROPS = [0, 0.035, 0.07];
const descriptorCache = new WeakMap();
function lumaAt(pixels, x, y) {
    const ix = Math.max(0, Math.min(63, Math.round(x)));
    const iy = Math.max(0, Math.min(63, Math.round(y)));
    const i = (iy * 64 + ix) * 4;
    const alpha = pixels[i+3] / 255;
    return (pixels[i] * .299 + pixels[i+1] * .587 + pixels[i+2] * .114) * alpha + 255 * (1 - alpha);
}
function grid(thumb, crop, size) {
    const data = new Float32Array(size * size);
    let sum = 0, squares = 0;
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
        const cx = (crop + (x + .5) * (1 - 2 * crop) / size) * 63;
        const cy = (crop + (y + .5) * (1 - 2 * crop) / size) * 63;

        const value = (lumaAt(thumb.pixels,cx-.5,cy-.5)+lumaAt(thumb.pixels,cx+.5,cy-.5)+
            lumaAt(thumb.pixels,cx-.5,cy+.5)+lumaAt(thumb.pixels,cx+.5,cy+.5)) / 4;
        const offset = y * size + x;
        data[offset] = value;
        sum += value; squares += value*value;
    }
    const mean = sum / data.length;
    const dev = Math.sqrt(Math.max(1, squares / data.length - mean*mean));
    for (let i = 0; i < data.length; i++) data[i] = Math.max(-3,Math.min(3,(data[i]-mean)/dev));
    return data;
}
function features(thumb) {
    if (descriptorCache.has(thumb)) return descriptorCache.get(thumb);
    const variants = CROPS.map(crop => ({
        coarse:grid(thumb,crop,16), fine:null, crop, thumb
    }));
    for (const variant of variants) {
        let bits = 0n;
        for (let by = 0; by < 8; by++) for (let bx = 0; bx < 8; bx++) {
            const i = by*2*16+bx*2;
            const mean = (variant.coarse[i]+variant.coarse[i+1]+variant.coarse[i+16]+variant.coarse[i+17])/4;
            bits = (bits << 1n) | BigInt(mean >= 0);
        }
        variant.signature = bits;
    }
    descriptorCache.set(thumb,variants);
    return variants;
}
function fingerprintDifference(a,b) {
    let total=0, outliers=0, peak=0;
    const size=Math.sqrt(a.length);
    const tile=4;
    for (let by=0;by<size;by+=tile) for (let bx=0;bx<size;bx+=tile) {
        let block=0;
        for(let y=by;y<by+tile;y++) for(let x=bx;x<bx+tile;x++) {
            const diff=Math.abs(a[y*size+x]-b[y*size+x]);
            total+=diff;block+=diff;
            if(diff>.95) outliers++;
        }
        peak=Math.max(peak,block/(tile*tile));
    }
    return {mean:total/a.length,outliers:outliers/a.length,peak};
}

function preservesLocalDetail(a,b) {
    let meanA=0,meanB=0,sqA=0,sqB=0;
    const lumaA=new Float32Array(4096),lumaB=new Float32Array(4096);
    for (let i=0;i<4096;i++) {
        const x=i*4;
        const va=a.pixels[x]*.299+a.pixels[x+1]*.587+a.pixels[x+2]*.114;
        const vb=b.pixels[x]*.299+b.pixels[x+1]*.587+b.pixels[x+2]*.114;
        lumaA[i]=va;lumaB[i]=vb;
        meanA+=va;meanB+=vb;sqA+=va*va;sqB+=vb*vb;
    }
    meanA/=4096;meanB/=4096;
    const devA=Math.sqrt(Math.max(1,sqA/4096-meanA*meanA));
    const devB=Math.sqrt(Math.max(1,sqB/4096-meanB*meanB));
    for (let by=0;by<8;by++) for(let bx=0;bx<8;bx++) {
        let diff=0;
        for(let y=by*8;y<by*8+8;y++) for(let x=bx*8;x<bx*8+8;x++) {
            const i=y*64+x;
            diff+=Math.abs((lumaA[i]-meanA)/devA-(lumaB[i]-meanB)/devB);
        }
        if(diff/64>.25) return false;
    }
    return true;
}
function adjustedVisualScore(a,b) {
    if (!a?.pixels || !b?.pixels || a.insufficientVisualDetail || b.insufficientVisualDetail ||
        !ratioCompatible(a.ratio,b.ratio) &&
        Number.isInteger(a.ratio) && Number.isInteger(b.ratio) &&
        Math.abs(a.ratio-b.ratio)>Math.max(55,Math.max(a.ratio,b.ratio)*.055)) return null;
    const av=features(a),bv=features(b);
    let best=Infinity;
    for (const left of av) for (const right of bv) {
        if (hamming(left.signature,right.signature)>18) continue;
        const quick=fingerprintDifference(left.coarse,right.coarse);
        if (quick.mean>.37 || quick.outliers>.12) continue;
        if (!left.fine) left.fine=grid(left.thumb,left.crop,32);
        if (!right.fine) right.fine=grid(right.thumb,right.crop,32);
        const fine=fingerprintDifference(left.fine,right.fine);
        const score=Math.max(quick.mean,fine.mean);
        if (fine.outliers<=.09 && fine.peak<=.95) best=Math.min(best,score);
    }
    return Number.isFinite(best) ? best : null;
}
class VisualWhitelistIndex {
    constructor(rows = []) {
        this.entries = [];
        this.buckets = new Map();
        this.families = new Map();
        for (const row of rows) {
            const item = decode(row);
            if (!item || item.thumb.insufficientVisualDetail) continue;
            item.familyId = Number(row.family_id) || item.id;
            this.entries.push(item);
            if (!this.families.has(item.familyId)) this.families.set(item.familyId,[]);
            this.families.get(item.familyId).push(item);
            const keys = this._keys(item.thumb);
            for (const key of keys) {
                if (!this.buckets.has(key)) this.buckets.set(key,[]);
                this.buckets.get(key).push(item);
            }
        }

        this.familyBuckets = new Map();
        for (const family of this.families.values()) {
            if (family.length < 2) continue;
            for (const item of family) for (const variant of features(item.thumb)) {
                for (let shift=0n; shift<64n; shift+=8n) {
                    const key=`crop:${shift}:${(variant.signature >> shift) & 255n}`;
                    if (!this.familyBuckets.has(key)) this.familyBuckets.set(key,[]);
                    this.familyBuckets.get(key).push(item);
                }
            }
        }
    }
    _keys(thumb) {
        const keys=[];
        if (typeof thumb.signature === 'bigint') {

            for(let shift=0n;shift<64n;shift+=8n)
                keys.push(`original:${shift}:${(thumb.signature>>shift)&255n}`);
        }
        return keys;
    }
    mayMatchSignature(signature,ratio) {
        if (!this.entries.length) return false;
        if (!HEX_SIGNATURE.test(signature||'')) return true;
        const bits=BigInt(`0x${signature}`);
        return this.entries.some(item=>ratioCompatible(ratio,item.thumb.ratio) &&
            hamming(bits,item.thumb.signature)<=12);

    }
    match(thumb) {
        if (!this.entries.length || !Buffer.isBuffer(thumb?.pixels) || thumb.insufficientVisualDetail) return null;
        const candidates=new Set();
        for (const key of this._keys(thumb)) {
            const bucket=this.buckets.get(key)||[];

            for (const item of bucket.length>64 ? [...bucket.slice(0,8),...bucket.slice(-56)] : bucket)
                candidates.add(item);
        }

        if (this.entries.length<=256 && candidates.size<8 && typeof thumb.signature === 'bigint')
            for (const item of this.entries) if (ratioCompatible(thumb.ratio,item.thumb.ratio) &&
                hamming(thumb.signature,item.thumb.signature)<=20) candidates.add(item);

        if (this.familyBuckets.size && candidates.size < 256) {
            const variants=features(thumb);
            for (const variant of variants) for (let shift=0n;shift<64n;shift+=8n) {
                const bucket=this.familyBuckets.get(`crop:${shift}:${(variant.signature>>shift)&255n}`)||[];
                if (bucket.length>120) continue;
                for (const item of bucket) {
                    if (candidates.size>=256) break;
                    candidates.add(item);
                }
            }
        }
        const ranked=[];
        for (const item of candidates) {
            if (!ratioCompatible(thumb.ratio,item.thumb.ratio) &&
                !(Number.isInteger(thumb.ratio)&&Number.isInteger(item.thumb.ratio)&&
                Math.abs(thumb.ratio-item.thumb.ratio)<=Math.max(55,Math.max(thumb.ratio,item.thumb.ratio)*.055))) continue;
            const coarseDistance=hamming(item.thumb.signature,thumb.signature);
            if (coarseDistance > 20 && (this.families.get(item.familyId)?.length||0)<2) continue;
            if (coarseDistance <= 20 && nearApprovedImage(item.thumb,thumb) &&
                preservesLocalDetail(item.thumb,thumb)) return item.id;
            const score=adjustedVisualScore(item.thumb,thumb);
            if (score!==null && score<=.36) ranked.push({item,score});
        }
        ranked.sort((a,b)=>a.score-b.score);
        for (const {item,score} of ranked) {

            if (score<=.155) {
                if (preservesLocalDetail(item.thumb,thumb)) return item.id;
                return null;
            }
            const family=this.families.get(item.familyId)||[];
            if (family.length<2) continue;
            const votes=ranked.filter(other=>other.item.familyId===item.familyId && other.score<=.36);
            if (votes.length>=2 && score<=.34) return item.id;
        }
        return null;
    }
}
module.exports = {serialise,decode,signatureHex,hamming,nearApprovedImage,adjustedVisualScore,
    conservativeSameImage:(a,b)=>nearApprovedImage(a,b)&&preservesLocalDetail(a,b),VisualWhitelistIndex};
