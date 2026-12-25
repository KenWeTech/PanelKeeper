'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

async function syncFileWhenSupported(handle,{platform=process.platform}={}) {
    try { await handle.sync(); return true; }
    catch (error) {
        if(platform==='win32' && ['EPERM','ENOTSUP','EOPNOTSUPP','EINVAL','ENOSYS'].includes(error.code))return false;
        throw error;
    }
}

function stagingPath(target) {
    return `${target}.pk-verifying-${process.pid}-${crypto.randomBytes(8).toString('hex')}.tmp`;
}

async function sha256(filename) {
    const hasher = crypto.createHash('sha256');
    for await (const block of fs.createReadStream(filename, { highWaterMark: 1024 * 1024 })) hasher.update(block);
    return hasher.digest('hex');
}

async function regularFile(filename) {
    const st = await fsp.lstat(filename);
    if (!st.isFile() || st.isSymbolicLink()) throw new Error(`Recovery requires a regular, non-linked file: ${filename}`);
    return st;
}

async function verifyMatchingFile(source, target, expected = null) {
    const [src, dst] = await Promise.all([regularFile(source), regularFile(target)]);
    if (src.size !== dst.size || (expected && src.size !== expected.size)) throw new Error('Recovery copy verification failed: file sizes differ.');
    const [srcHash, dstHash] = await Promise.all([sha256(source), sha256(target)]);
    if (srcHash !== dstHash || (expected && srcHash !== expected.sha256)) {
        throw new Error('Recovery copy verification failed: SHA-256 hashes differ.');
    }
    return { size: src.size, sha256: srcHash };
}

async function copyVerifiedFile(source, target) {
    const before = await regularFile(source);
    const stage = stagingPath(target);
    let published = false;
    try {
        await fsp.copyFile(source, stage, fs.constants.COPYFILE_EXCL);
        const handle = await fsp.open(stage, 'r+');
        try { await syncFileWhenSupported(handle); } finally { await handle.close(); }
        const initial = await verifyMatchingFile(source, stage);
        const after = await regularFile(source);
        if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) {
            throw new Error('Source changed while preparing Recovery backup; original was not modified.');
        }
        try {
            await fsp.link(stage, target);
            published = true;
        } catch (error) {
            if (!['ENOTSUP','EOPNOTSUPP','EXDEV','EPERM','ENOSYS','EINVAL'].includes(error.code)) throw error;

            const output = await fsp.open(target, 'wx');
            published = true;
            try {
                for await (const chunk of fs.createReadStream(stage, { highWaterMark: 1024 * 1024 })) {
                    let offset = 0;
                    while (offset < chunk.length) {
                        const { bytesWritten } = await output.write(chunk, offset, chunk.length - offset);
                        if (!bytesWritten) throw new Error('Recovery output stopped accepting bytes.');
                        offset += bytesWritten;
                    }
                }
                await syncFileWhenSupported(output);
            } finally { await output.close(); }
        }
        const final = await verifyMatchingFile(source, target, initial);
        const finalSource = await regularFile(source);
        if (before.size !== finalSource.size || before.mtimeMs !== finalSource.mtimeMs || before.ino !== finalSource.ino) {
            throw new Error('Source changed before Recovery verification completed; original was not modified.');
        }
        return final;
    } catch (error) {
        if (published) {

            try { await fsp.unlink(target); }
            catch (cleanup) { throw new Error(`Recovery staging failed; unindexed copy remains at ${target}: ${cleanup.message}`, { cause: error }); }
        }
        throw error;
    } finally {
        try { await fsp.unlink(stage); }
        catch (error) { if (error.code !== 'ENOENT') {   } }
    }
}

async function unlinkUnchangedSource(source, expected) {
    const now = await regularFile(source);
    if (now.size !== expected.size || (await sha256(source)) !== expected.sha256) {
        throw new Error('Source changed after Recovery copy; refusing to remove the original.');
    }
    await fsp.unlink(source);
}

module.exports = { sha256, verifyMatchingFile, copyVerifiedFile, unlinkUnchangedSource, syncFileWhenSupported };
