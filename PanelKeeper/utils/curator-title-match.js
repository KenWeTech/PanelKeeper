'use strict';

const strictTitle = value => String(value || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en');
const comparableTitle = value => strictTitle(value).replace(/[’‘ʼ]/g, "'")
    .replace(/&/g, ' and ').replace(/[_‐‑‒–—−]+/g, ' ')
    .replace(/[()[\]{}:;,!?"'`~|]+/g, ' ').replace(/\s*\/\s*/g, ' ')
    .replace(/\s+/g, ' ').trim();
const qualifier = /^(?:official|official translation|english|eng|digital release|scanlation|fan translation)$/i;
function stripSuffix(value, knownOnly = false) {
    let result=String(value||'').trim();
    while (true) {
        const matched=result.match(/^(.*?)\s*[([{]\s*([^()\[\]{}]{1,70})\s*[)\]}]\s*$/);
        if(!matched || !matched[1].trim() || knownOnly && !qualifier.test(matched[2].trim()))return result;
        result=matched[1].trim();
    }
}
function searchVariants(title) {
    const value=String(title||'').trim(), forms=[], used=new Set();
    function add(item){const query=String(item||'').replace(/\s+/g,' ').trim();if(query.length<3 || used.has(query.toLowerCase()))return;used.add(query.toLowerCase());forms.push(query);}
    add(value);
    add(value.replace(/_/g,' '));
    const base=stripSuffix(value);
    if(base!==value)add(base);
    const segment=value.split(/[_:([{]/)[0].trim();
    if(segment.length>=5 && segment!==value)add(segment);
    return forms;
}
function candidateTier(sourceTitles, candidate) {
    const titles=[candidate.name,candidate.originalName,candidate.localizedName].filter(Boolean);
    if(titles.some(item=>sourceTitles.some(src=>strictTitle(src)===strictTitle(item))))return 1;
    if(titles.some(item=>sourceTitles.some(src=>comparableTitle(src)===comparableTitle(item))))return 2;
    if(titles.some(item=>sourceTitles.some(src=>{
        const safeSource=stripSuffix(src,true),safeTarget=stripSuffix(item,true);
        return (safeSource!==src||safeTarget!==item)&&comparableTitle(safeSource)===comparableTitle(safeTarget);
    })))return 3;
    return 0;
}
module.exports={strictTitle,comparableTitle,stripSuffix,searchVariants,candidateTier};
