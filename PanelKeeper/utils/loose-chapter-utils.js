'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { crc32 } = require('node:zlib');
const crypto = require('node:crypto');
const sharp = require('sharp');
const { finished } = require('node:stream/promises');

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif', '.bmp', '.tif', '.tiff']);
const UNSUPPORTED_IMAGES = new Set(['.jxl', '.heic', '.heif', '.svg', '.ico', '.psd']);
const IGNORABLE = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);
const MAX_COMICINFO_BYTES = 256 * 1024;
const MAX_PAGES = 3000;
const MAX_PAGE_BYTES = 250 * 1024 * 1024;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024 * 1024 - 4096;

const UNSUPPORTED_HARD_LINK = new Set(['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EPERM', 'EACCES', 'EINVAL']);

function within(parent, child) {
    const rel = path.relative(path.resolve(parent), path.resolve(child));
    return !!rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}
function naturalNames(a, b) { return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }); }
function signatureOf(pages, comicInfo = null) {
    const entries = comicInfo ? [...pages, comicInfo] : pages;
    return crypto.createHash('sha256').update(entries.map(p => `${p.name}\0${p.size}\0${p.mtimeMs}`).join('\n')).digest('hex');
}

async function inspectFolder(folder, { verifyPages = false } = {}) {
    const stat = await fsp.lstat(folder);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('The chapter source is not a normal directory.');
    const entries = await fsp.readdir(folder, { withFileTypes: true });
    const pages = [];
    const blocked = [];
    let comicInfo = null;
    for (const entry of entries) {
        const extension = path.extname(entry.name).toLowerCase();
        if (entry.isSymbolicLink() || entry.isDirectory() || !entry.isFile()) { blocked.push(entry.name); continue; }
        if (IGNORABLE.has(entry.name.toLowerCase())) continue;

        if (entry.name.toLowerCase() === 'comicinfo.xml') {
            const info = await fsp.lstat(path.join(folder, entry.name));
            if (comicInfo || !info.isFile() || info.isSymbolicLink() || info.size > MAX_COMICINFO_BYTES) {
                blocked.push(entry.name);
            } else {
                comicInfo = { name: entry.name, path: path.join(folder, entry.name),
                    size: info.size, mtimeMs: Math.floor(info.mtimeMs) };
            }
            continue;
        }
        if (!IMAGE_EXTENSIONS.has(extension)) { blocked.push(entry.name); continue; }
        const actual = path.join(folder, entry.name);
        const info = await fsp.lstat(actual);
        if (!info.isFile() || info.isSymbolicLink() || !Number.isSafeInteger(info.size) || info.size <= 0 || info.size > MAX_PAGE_BYTES) {
            blocked.push(entry.name); continue;
        }
        pages.push({ name: entry.name, path: actual, size: info.size, mtimeMs: Math.floor(info.mtimeMs) });
    }
    pages.sort((a,b)=>naturalNames(a.name,b.name));
    const total = pages.reduce((sum,p)=>sum+p.size, comicInfo?.size || 0);
    const result = {
        folder: path.resolve(folder), pages, comicInfo, count: pages.length,
        signature: signatureOf(pages, comicInfo),
        eligible: pages.length >= 2 && pages.length <= MAX_PAGES && total < MAX_TOTAL_BYTES && blocked.length === 0,
        reason: ''
    };
    if (blocked.length) result.reason = `Other files or subfolders require review: ${blocked.slice(0, 8).join(', ')}`;
    else if (pages.length < 2) result.reason = 'At least two supported image pages are required.';
    else if (pages.length > MAX_PAGES || total >= MAX_TOTAL_BYTES) result.reason = 'The chapter exceeds safe ZIP limits.';
    if (!result.eligible || !verifyPages) return result;
    for (const page of pages) {
        try {

            const source = fs.createReadStream(page.path);
            const decoder = sharp({ limitInputPixels: 300_000_000, failOn: 'error' })
                .resize({ width: 32, height: 32, fit: 'inside', withoutEnlargement: true })
                .raw();
            source.on('error', error => decoder.destroy(error));
            const result = decoder.toBuffer();
            const sourceClosed = finished(source);
            source.pipe(decoder);
            try {
                await Promise.all([result, sourceClosed]);
            } finally {
                source.destroy();
            }
        } catch (error) {
            result.eligible = false;
            result.reason = `Unreadable image ${page.name}: ${error.message}`;
            break;
        }
    }
    return result;
}

function dosTime(date) {
    const year = Math.min(2107, Math.max(1980,date.getFullYear()));
    const time = (date.getHours()<<11) | (date.getMinutes()<<5) | Math.floor(date.getSeconds()/2);
    const day = ((year-1980)<<9) | ((date.getMonth()+1)<<5) | date.getDate();
    return {time, day};
}
async function writeAll(handle, data, offset) {
    let cursor = 0;
    while (cursor < data.length) {
        const out = await handle.write(data, cursor, data.length-cursor, offset+cursor);
        if (!out.bytesWritten) throw new Error('Could not write CBZ archive.');
        cursor += out.bytesWritten;
    }
}

async function packageChapter(inspection, output, { beforeCommit = null } = {}) {
    if (!inspection?.eligible || !Array.isArray(inspection.pages)) throw new Error('Chapter folder is not eligible for packaging.');
    const current = await inspectFolder(inspection.folder, { verifyPages: true });
    if (!current.eligible || current.signature !== inspection.signature) throw new Error('The chapter changed or contains invalid pages. No CBZ was created.');
    await fsp.mkdir(path.dirname(output), { recursive: true });
    try { await fsp.lstat(output); throw new Error('A CBZ already exists at this destination. Nothing was replaced.'); }
    catch(error) { if (error.code !== 'ENOENT') throw error; }
    const tmp = `${output}.pk-loose-${crypto.randomBytes(8).toString('hex')}.tmp`;
    let handle;
    try {
        handle = await fsp.open(tmp, 'wx', 0o600);
        const central = [];
        let position = 0;
        const buf = Buffer.allocUnsafe(1024*1024);

        const archiveFiles = current.comicInfo ? [...current.pages, current.comicInfo] : current.pages;
        for (const page of archiveFiles) {
            const name = Buffer.from(page.name, 'utf8');
            if (name.length > 65535) throw new Error('A page name is too long for a CBZ.');
            const localStart = position;
            const stamp = dosTime(new Date(page.mtimeMs));
            const local = Buffer.alloc(30);
            local.writeUInt32LE(0x04034b50,0); local.writeUInt16LE(20,4); local.writeUInt16LE(0x0800,6);
            local.writeUInt16LE(0,8); local.writeUInt16LE(stamp.time,10); local.writeUInt16LE(stamp.day,12);
            local.writeUInt16LE(name.length,26);
            await writeAll(handle,local,position); position+=local.length;
            await writeAll(handle,name,position); position+=name.length;
            let value = 0, bytes = 0;
            const input = await fsp.open(page.path,'r');
            try {
                for (;;) {
                    const {bytesRead} = await input.read(buf,0,buf.length,null);
                    if (!bytesRead) break;
                    value = crc32(buf.subarray(0,bytesRead),value);
                    await writeAll(handle,buf.subarray(0,bytesRead),position);
                    position += bytesRead; bytes += bytesRead;
                }
            } finally { await input.close(); }
            if (bytes !== page.size) throw new Error(`Page changed while packaging: ${page.name}`);
            const patch = Buffer.alloc(12);
            patch.writeUInt32LE(value>>>0,0); patch.writeUInt32LE(bytes,4); patch.writeUInt32LE(bytes,8);
            await writeAll(handle,patch,localStart+14);
            const cd = Buffer.alloc(46);
            cd.writeUInt32LE(0x02014b50,0); cd.writeUInt16LE(20,4); cd.writeUInt16LE(20,6);
            cd.writeUInt16LE(0x0800,8); cd.writeUInt16LE(stamp.time,12); cd.writeUInt16LE(stamp.day,14);
            cd.writeUInt32LE(value>>>0,16); cd.writeUInt32LE(bytes,20); cd.writeUInt32LE(bytes,24);
            cd.writeUInt16LE(name.length,28); cd.writeUInt32LE(localStart,42);
            central.push({cd,name});
        }
        const directoryOffset = position;
        for (const {cd,name} of central) { await writeAll(handle,cd,position); position+=cd.length; await writeAll(handle,name,position); position+=name.length; }
        const eocd = Buffer.alloc(22);
        eocd.writeUInt32LE(0x06054b50,0); eocd.writeUInt16LE(central.length,8);
        eocd.writeUInt16LE(central.length,10); eocd.writeUInt32LE(position-directoryOffset,12);
        eocd.writeUInt32LE(directoryOffset,16);
        await writeAll(handle,eocd,position);
        await handle.sync();
        await handle.close(); handle=null;

        const after = await inspectFolder(inspection.folder);
        if (!after.eligible || after.signature !== current.signature) throw new Error('Source pages changed before the CBZ was committed.');
        if (typeof beforeCommit === 'function' && beforeCommit() !== true) throw new Error('Loose chapter packaging was disabled before the archive was committed.');
        try {
            await fsp.link(tmp, output);
        } catch (linkError) {
            if (!UNSUPPORTED_HARD_LINK.has(linkError.code)) {
                linkError.looseArchivePublishFailure = true;
                throw linkError;
            }
            try {
                await fsp.copyFile(tmp, output, fs.constants.COPYFILE_EXCL);
            } catch (copyError) {
                copyError.looseArchivePublishFailure = true;
                throw copyError;
            }
        }

        await fsp.unlink(tmp).catch(() => {});
        return { path: output, pages: current.count, comicInfo: Boolean(current.comicInfo) };
    } catch (error) {
        if (handle) await handle.close().catch(()=>{});
        await fsp.unlink(tmp).catch(()=>{});
        throw error;
    }
}

async function cbzSha256(file) {
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
}
async function publishStagedChapter(staged, destination) {
    let published=false;
    try {
        try {
            await fsp.link(staged,destination);
        } catch (error) {
            if (!UNSUPPORTED_HARD_LINK.has(error.code)) throw error;
            try { await fsp.copyFile(staged,destination,fs.constants.COPYFILE_EXCL); }
            catch(copyError) {

                if (copyError.code !== 'EEXIST') await fsp.unlink(destination).catch(()=>{});
                throw copyError;
            }
        }
        published=true;

        const [expected,actual]=await Promise.all([cbzSha256(staged),cbzSha256(destination)]);
        if (expected!==actual) throw new Error('Published CBZ bytes do not match the validated staged archive. Original chapter will not be cleaned.');
    } catch(error) {
        if (published) await fsp.unlink(destination).catch(()=>{});
        throw error;
    }

    await fsp.unlink(staged).catch(()=>{});
    return destination;
}
module.exports = { IMAGE_EXTENSIONS, inspectFolder, packageChapter, publishStagedChapter, within };
