'use strict';

const BYTES = 512;
function add(bloom, digest) {
    if (!Buffer.isBuffer(bloom) || bloom.length !== BYTES) throw new TypeError('Invalid blacklist membership index.');
    const hash = Buffer.isBuffer(digest) ? digest : Buffer.from(digest, 'hex');
    if (hash.length !== 32) throw new TypeError('Expected a SHA-256 image digest.');
    for (let i = 0; i < 5; i++) {
        const index = hash.readUInt32BE(i * 4) % (BYTES * 8);
        bloom[index >> 3] |= (1 << (index & 7));
    }
    return bloom;
}
function mayContain(bloom, digest) {
    if (!Buffer.isBuffer(bloom) || bloom.length !== BYTES) return true;
    const hash = Buffer.isBuffer(digest) ? digest : Buffer.from(digest, 'hex');
    if (hash.length !== 32) return true;
    for (let i = 0; i < 5; i++) {
        const index = hash.readUInt32BE(i * 4) % (BYTES * 8);
        if (!(bloom[index >> 3] & (1 << (index & 7)))) return false;
    }
    return true;
}
function anyMayContain(bloom, hashes) {
    for (const hash of hashes) if (mayContain(bloom, hash)) return true;
    return false;
}

function needsInspection(cache, revision, activeHashes) {
    if (!cache || Number(cache.blacklist_revision || 0) === Number(revision || 0)) return false;
    if (!cache.page_hash_bloom) return true;
    if (String(cache.issues || '').includes('blacklisted_image_pages')) return true;
    return anyMayContain(cache.page_hash_bloom, activeHashes);
}
module.exports = { BYTES, add, mayContain, anyMayContain, needsInspection };
