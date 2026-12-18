'use strict';

const TONES = [
    ['black', 'verified solid-black blank'],
    ['solid', 'verified solid-color blank'],
    ['white', 'verified white blank'],
    ['transparent', 'verified transparent blank']
];
function countPhrase(count, noun) {
    return `${count} ${noun}${count === 1 ? '' : 's'}`;
}
function examples(list) {
    const unique = [...new Set(list.map(item => String(item?.name || '').trim()).filter(Boolean))];
    if (!unique.length) return '';
    const first = unique.slice(0, 3);
    return ` (${first.join(', ')}${unique.length > 3 ? `, +${unique.length - 3} more` : ''})`;
}
function describeInspection(inspection = {}) {
    const findings = [];
    const blanks = Array.isArray(inspection.blanks) ? inspection.blanks : [];
    for (const [tone, label] of TONES) {
        const matches = blanks.filter(item => item.tone === tone);
        if (matches.length) findings.push(countPhrase(matches.length, `${label} page`) + examples(matches));
    }
    const otherBlanks = blanks.filter(item => !TONES.some(([tone]) => item.tone === tone));
    if (otherBlanks.length) findings.push(countPhrase(otherBlanks.length, 'blank page (color unrecorded)') + examples(otherBlanks));
    for (const [key, label] of [
        ['broken','broken image'], ['unverified','unverified image'],
        ['unsupported','unsupported image'], ['duplicates','duplicate page'],
        ['blacklisted','blacklisted image']
    ]) {
        const entries=Array.isArray(inspection[key])?inspection[key]:[];
        if (entries.length) findings.push(countPhrase(entries.length,label)+examples(entries));
    }
    return findings.join('; ') || 'no detected page-quality issues';
}
function combineDescriptions(incoming, library) {
    const a=String(incoming||''),b=String(library||'');
    if (a===b) return `Both versions have ${a}. Compare the affected pages before choosing a version.`;
    if (a==='no detected page-quality issues') return `Library has ${b}; incoming has no detected page-quality issues. Compare both versions before choosing.`;
    if (b==='no detected page-quality issues') return `Incoming has ${a}; library has no detected page-quality issues. Compare both versions before choosing.`;
    return `Incoming has ${a}. Library has ${b}. Compare both versions before choosing.`;
}
function summarizeComparisonQuality(incoming, library) {
    return combineDescriptions(describeInspection(incoming),describeInspection(library));
}

function describeLegacySummary(summary) {
    const result=String(summary||'');
    const findings=[];
    let coveredBlanks=0;
    for(const [tone, adjective] of [
        ['Solid-black','verified solid-black blank'],
        ['Other solid-color','verified solid-color blank'],
        ['White','verified white blank'],
        ['Transparent','verified transparent blank']
    ]) {
        const found=result.match(new RegExp(`${tone} blank pages\\s*\\((\\d+)\\)`, 'i'));
        if (!found)continue;
        const count=Number(found[1]);
        coveredBlanks+=count;
        findings.push(countPhrase(count,`${adjective} page`));
    }
    const category=result.match(/Image findings:\s*([^.]*)\./i)?.[1]||'';
    if (/\bAll broken\b/i.test(category)) findings.push('all broken image pages');
    for (const match of category.matchAll(/(\d+)\s+(broken|duplicate|blank|blacklisted|unverified|unsupported)\b/gi)) {
        const count=Number(match[1]),name=match[2].toLowerCase();
        if(name==='blank') {
            if (count>coveredBlanks) findings.push(countPhrase(count-coveredBlanks,'blank page (color unrecorded)'));
        }else findings.push(countPhrase(count,({broken:'broken image',duplicate:'duplicate page',blacklisted:'blacklisted image',unverified:'unverified image',unsupported:'unsupported image'})[name]));
    }
    if(!findings.length) return 'page-quality findings (details in QC)';
    const names=[...new Set(result.match(/[\w()\- ]+\.(?:jpe?g|png|webp|avif|bmp|gif|jxl)\b/gi)||[])].map(s=>s.trim());
    if (findings.length===1 && names.length) findings[0] += examples(names.map(name=>({name})));
    return findings.join('; ');
}
function displayConflictReason(reason) {
    const text=String(reason||'');
    const match=text.match(/^Automatic comparison stopped for page-quality review\. Incoming: ([\s\S]*?) Library: ([\s\S]*)$/i);
    if(!match) return text;
    return combineDescriptions(describeLegacySummary(match[1]),describeLegacySummary(match[2]));
}
module.exports={describeInspection,summarizeComparisonQuality,displayConflictReason};
