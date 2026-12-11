'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { folderBirthtime } = require('./loose-folder-identity');

async function sha256(file) {
    const hash = crypto.createHash('sha256');
    for await (const block of fs.createReadStream(file, { highWaterMark: 1024 * 1024 })) hash.update(block);
    return hash.digest('hex');
}

async function ordinaryFiles(dir) {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    if (entries.some(entry => !entry.isFile() || entry.isSymbolicLink())) {
        throw new Error('The loose chapter has an unsupported filesystem entry; original folder was not moved.');
    }
    return entries.map(entry => entry.name).sort();
}

async function verifyDirectory(dir, manifest) {
    const actualNames = await ordinaryFiles(dir);
    const expectedNames = manifest.map(file => file.name).sort();
    if (actualNames.length !== expectedNames.length || actualNames.some((name, i) => name !== expectedNames[i])) {
        throw new Error('Recovery verification failed: the folder file list changed.');
    }
    for (const item of manifest) {
        const current = path.join(dir, item.name);
        const stat = await fsp.lstat(current);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== item.size ||
            (await sha256(current)) !== item.sha256) {
            throw new Error(`Recovery verification failed for ${item.name}.`);
        }
    }
    return true;
}

async function createVerifiedCopy(source, destination) {
    const origin = await fsp.lstat(source);
    if (!origin.isDirectory() || origin.isSymbolicLink()) throw new Error('The source is not an ordinary loose chapter folder.');
    const names = await ordinaryFiles(source);
    if (!names.length) throw new Error('The loose chapter folder is empty.');

    await fsp.mkdir(destination);
    const manifest = [];
    try {
        for (const name of names) {
            const sourceFile = path.join(source, name);
            const copiedFile = path.join(destination, name);
            const before = await fsp.lstat(sourceFile);
            if (!before.isFile() || before.isSymbolicLink()) throw new Error(`Unsafe source file: ${name}`);
            await fsp.copyFile(sourceFile, copiedFile, fs.constants.COPYFILE_EXCL);

            const handle = await fsp.open(copiedFile, 'r+');
            try { await handle.sync(); } finally { await handle.close(); }
            const [after, copied] = await Promise.all([fsp.lstat(sourceFile), fsp.lstat(copiedFile)]);
            if (!after.isFile() || after.isSymbolicLink() || before.size !== after.size ||
                before.mtimeMs !== after.mtimeMs || copied.size !== before.size) {
                throw new Error(`Source file changed during Recovery copy: ${name}`);
            }
            const sourceHash = await sha256(sourceFile);
            const copiedHash = await sha256(copiedFile);
            if (sourceHash !== copiedHash) throw new Error(`Recovery copy bytes do not match original: ${name}`);
            manifest.push({ name, size: before.size, sha256: sourceHash });
        }
        await verifyDirectory(source, manifest);
        await verifyDirectory(destination, manifest);
        return manifest;
    } catch (error) {

        try { await fsp.rm(destination, { recursive: true, force: true }); }
        catch (cleanupError) {
            const failure = new Error(`Recovery verification failed, and temporary copy cleanup also failed at ${destination}: ${cleanupError.message}. Original folder was not modified.`, { cause: error });
            failure.code = error.code || cleanupError.code;
            throw failure;
        }
        throw error;
    }
}

async function cleanupVerifiedSource(source, backup, {expectedBirthtime=0} = {}) {
    const manifest=[];
    for (const name of await ordinaryFiles(backup)) {
        const stat=await fsp.lstat(path.join(backup,name));
        manifest.push({name,size:stat.size,sha256:await sha256(path.join(backup,name))});
    }
    if (!manifest.length) throw new Error('Recovery backup is empty; source cleanup refused.');
    await verifyDirectory(backup,manifest);
    let sourceStat;
    try { sourceStat=await fsp.lstat(source); }
    catch(error) { if (error.code==='ENOENT') return {cleaned:true,alreadyAbsent:true}; throw error; }
    if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) throw new Error('Source folder is not an ordinary directory; cleanup refused.');
    if (expectedBirthtime > 0 && folderBirthtime(sourceStat) !== expectedBirthtime) throw new Error('Source folder was replaced; cleanup refused.');
    const allowed=new Map(manifest.map(item=>[item.name,item]));
    const remaining=await ordinaryFiles(source);
    for (const name of remaining) {
        const expected=allowed.get(name);
        if (!expected) throw new Error(`Source folder has a new file ${name}; cleanup refused.`);
        const stat=await fsp.lstat(path.join(source,name));
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size!==expected.size ||
            await sha256(path.join(source,name))!==expected.sha256) {
            throw new Error(`Source file ${name} differs from the verified Recovery copy; cleanup refused.`);
        }
    }

    for (const name of remaining) {
        if (expectedBirthtime > 0 && folderBirthtime(await fsp.lstat(source)) !== expectedBirthtime) {
            throw new Error('Source folder was replaced while cleanup was running; further deletion refused.');
        }
        const file=path.join(source,name),expected=allowed.get(name);
        const stat=await fsp.lstat(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size!==expected.size ||
            await sha256(file)!==expected.sha256) throw new Error(`Source ${name} changed before deletion; cleanup refused.`);
        await fsp.unlink(file);
    }
    await fsp.rmdir(source);
    return {cleaned:true,removedFiles:remaining.length};
}

module.exports = { createVerifiedCopy, verifyDirectory, cleanupVerifiedSource };
