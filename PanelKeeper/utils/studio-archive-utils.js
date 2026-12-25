'use strict';

 
 
 
 
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const zip = require('./zip-utils');

const EXTENSIONS = new Set(['.jpg','.jpeg','.png','.webp','.gif','.bmp','.avif','.tif','.tiff']);
const MAX_IMAGES = 1200;
const MAX_OFFSET = 0xffffffff;
const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const END_SIG = 0x06054b50;
const MAX_UNCOMPRESSED = 16 * 1024 * 1024 * 1024;
const CRC_TABLE=Uint32Array.from({length:256},(_,i)=>{
    let crc=i;for(let n=0;n<8;n++)crc=(crc>>>1)^(crc&1?0xedb88320:0);
    return crc>>>0;
});
function studioCrc32(bytes){
    let crc=0xffffffff;
    for(const byte of bytes)crc=(crc>>>8)^CRC_TABLE[(crc^byte)&0xff];
    return (crc^0xffffffff)>>>0;
}
async function verifyZipImageCrc(archivePath,entry){
    const stream=await zip.createEntryReadStream(archivePath,entry);
    let size=0,crc=0xffffffff;
    for await(const data of stream){
        size+=data.length;
        if(size>entry.uncompressedSize)fail(`image ${entry.name} expanded beyond its declared size`);
        for(const byte of data)crc=(crc>>>8)^CRC_TABLE[(crc^byte)&0xff];
    }
    crc=(crc^0xffffffff)>>>0;
    if(size!==entry.uncompressedSize||crc!==entry.crc32)
        fail(`image ${entry.name} failed its ZIP CRC/size check. No output was published`);
}


function fail(message) { throw new Error(`Studio archive: ${message}`); }
function dosTimeDate(date = new Date()) {
    const year = Math.min(2107,Math.max(1980,date.getFullYear()));
    return [(date.getHours()<<11)|(date.getMinutes()<<5)|Math.floor(date.getSeconds()/2),
        ((year-1980)<<9)|((date.getMonth()+1)<<5)|date.getDate()];
}
async function writeAll(output,data,position) {
    let written=0;
    while(written<data.length) {
        const next=await output.write(data,written,data.length-written,position+written);
        if(!next.bytesWritten)fail('staged output stopped accepting bytes');
        written+=next.bytesWritten;
    }
}
async function readExact(input,data,position) {
    let received=0;
    while(received<data.length){
        const next=await input.read(data,received,data.length-received,position+received);
        if(!next.bytesRead)fail('source ZIP entry is truncated');
        received+=next.bytesRead;
    }
}
async function preparePage(page, directories) {
    const filePath=path.resolve(String(page?.filePath||''));
    const index=Number(page?.entryIndex);
    if(!Number.isSafeInteger(index)||index<0)fail('invalid source page index');
    let dir=directories.get(filePath);
    if(!dir){dir=await zip.readZipDirectory(filePath);directories.set(filePath,dir);}
    const entry=dir.entries[index];
    if(!entry || entry.index!==index || entry.isDirectory || entry.encrypted || ![0,8].includes(entry.method))
        fail('selected page is not an ordinary, unencrypted ZIP image');
    const ext=path.extname(entry.name).toLowerCase();
    if(!EXTENSIONS.has(ext))fail(`unsupported page format ${ext||'(none)'}; convert it before merging or splitting`);
    if(!zip.imageEntries(dir,{includeManaged:true,includeUnsupported:true}).some(candidate=>candidate.index===index))
        fail('a selected item is not a chapter image');
    if(entry.uncompressedSize>MAX_UNCOMPRESSED)fail('a selected image exceeds the supported size');
    if(page.generatedImage!==undefined){
         
         
         
        const image=page.generatedImage;
        if(!image || !Buffer.isBuffer(image.bytes) || image.bytes.length<20 || image.bytes.length>32*1024*1024 || image.extension!=='.webp')
            fail('invalid edited Studio image');
        const compressed=zlib.deflateRawSync(image.bytes);
        return {filePath,dir,extension:'.webp',compressed,
            entry:{...entry,method:8,compressedSize:compressed.length,uncompressedSize:image.bytes.length,crc32:studioCrc32(image.bytes)}};
    }
    return {filePath,entry,dir,extension:ext};
}

 
async function assembleStudioArchive(pages,stagePath) {
    if(!Array.isArray(pages)||!pages.length||pages.length>MAX_IMAGES)
        fail(`select 1–${MAX_IMAGES} chapter pages`);
    const directories=new Map();
    const prepared=[];
    let totalUncompressed=0;
    for(const page of pages){
        const item=await preparePage(page,directories);
        totalUncompressed+=item.entry.uncompressedSize;
        if(totalUncompressed>MAX_UNCOMPRESSED)fail('selected images exceed the 16 GiB safety limit');
        prepared.push(item);
    }
    const snapshot=await Promise.all([...directories.values()].map(async dir=>{
        const state=await fsp.stat(dir.filePath);
        if(!state.isFile() || state.size!==dir.fileSize || state.mtimeMs!==dir.mtimeMs)
            fail('a source CBZ changed while preparing output');
        return {path:dir.filePath,size:state.size,mtimeMs:state.mtimeMs,ctimeMs:state.ctimeMs,ino:state.ino};
    }));
    let output;
    let success=false;
    let created=false;
    try {
        output=await fsp.open(stagePath,'wx');
        created=true;
        let offset=0;
        const central=[];
        const [time,date]=dosTimeDate();
        for(let i=0;i<prepared.length;i++){
            const {filePath,entry,dir,extension,compressed}=prepared[i];
            const name=Buffer.from(`${String(i+1).padStart(6,'0')}${extension}`,'utf8');
            const local=Buffer.alloc(30);
            local.writeUInt32LE(LOCAL_SIG,0);
            local.writeUInt16LE(20,4);
            local.writeUInt16LE(0x800,6);
            local.writeUInt16LE(entry.method,8);
            local.writeUInt16LE(time,10);local.writeUInt16LE(date,12);
            local.writeUInt32LE(entry.crc32,14);
            local.writeUInt32LE(entry.compressedSize,18);
            local.writeUInt32LE(entry.uncompressedSize,22);
            local.writeUInt16LE(name.length,26);
            if(offset+30+name.length+entry.compressedSize>MAX_OFFSET)
                fail('output exceeds the standard ZIP 4 GiB limit');
            await writeAll(output,local,offset);await writeAll(output,name,offset+30);
            const centralEntry=Buffer.alloc(46);
            centralEntry.writeUInt32LE(CENTRAL_SIG,0);
            centralEntry.writeUInt16LE(20,4);centralEntry.writeUInt16LE(20,6);
            centralEntry.writeUInt16LE(0x800,8);centralEntry.writeUInt16LE(entry.method,10);
            centralEntry.writeUInt16LE(time,12);centralEntry.writeUInt16LE(date,14);
            centralEntry.writeUInt32LE(entry.crc32,16);
            centralEntry.writeUInt32LE(entry.compressedSize,20);
            centralEntry.writeUInt32LE(entry.uncompressedSize,24);
            centralEntry.writeUInt16LE(name.length,28);
            centralEntry.writeUInt32LE(offset,42);
            central.push(centralEntry,name);
            offset+=30+name.length;
            if(compressed){
                await writeAll(output,compressed,offset);
                offset+=compressed.length;
                continue;
            }
            const source=await fsp.open(filePath,'r');
            try{
                const header=Buffer.alloc(30);
                await readExact(source,header,entry.localOffset);
                if(header.readUInt32LE(0)!==LOCAL_SIG || header.readUInt16LE(8)!==entry.method)
                    fail('source local ZIP header does not match its directory');
                const originalNameLength=header.readUInt16LE(26);
                const extraLength=header.readUInt16LE(28);
                const start=entry.localOffset+30+originalNameLength+extraLength;
                if(start+entry.compressedSize>dir.directoryOffset)fail('source ZIP image overlaps its directory');
                 
                 
                 
                await source.close();
                if(entry.compressedSize){
                    const stream=fs.createReadStream(filePath,{start,end:start+entry.compressedSize-1,highWaterMark:1024*1024});
                    let copied=0;
                    for await(const chunk of stream){await writeAll(output,chunk,offset+copied);copied+=chunk.length;}
                    if(copied!==entry.compressedSize)fail('incomplete compressed image copy');
                }
            }finally{await source.close().catch(error=>{if(error.code!=='EBADF')throw error;});}
            offset+=entry.compressedSize;
        }
        const directoryOffset=offset;
        for(const record of central){if(offset+record.length>MAX_OFFSET)fail('ZIP directory exceeds the size limit');await writeAll(output,record,offset);offset+=record.length;}
        const directorySize=offset-directoryOffset;
        const eocd=Buffer.alloc(22);
        eocd.writeUInt32LE(END_SIG,0);
        eocd.writeUInt16LE(prepared.length,8);eocd.writeUInt16LE(prepared.length,10);
        eocd.writeUInt32LE(directorySize,12);eocd.writeUInt32LE(directoryOffset,16);
        await writeAll(output,eocd,offset);offset+=eocd.length;
        await output.sync();await output.close();output=null;
        const made=await zip.readZipDirectory(stagePath);
        if(made.entryCount!==prepared.length || made.entries.some((item,i)=>
            item.crc32!==prepared[i].entry.crc32 || item.uncompressedSize!==prepared[i].entry.uncompressedSize))
            fail('staged archive validation failed');
         
         
         
         
        for(const entry of made.entries)await verifyZipImageCrc(stagePath,entry);
        for(const original of snapshot){
            const now=await fsp.stat(original.path);
            if(now.size!==original.size||now.mtimeMs!==original.mtimeMs||
                now.ctimeMs!==original.ctimeMs||now.ino!==original.ino)
                fail('a source CBZ changed while its images were being copied');
        }
        success=true;
        return {pageCount:prepared.length,bytes:offset,sourceCount:directories.size};
    } finally {
        if(output)await output.close().catch(()=>{});
         
         
        if(created&&!success)await fsp.unlink(stagePath).catch(()=>{});
    }
}

module.exports={assembleStudioArchive,studioCrc32};
