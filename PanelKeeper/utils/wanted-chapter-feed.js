'use strict';

const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { isLibrarySeriesFolderName } = require('./text-utils');

const REFRESH_MS = 12000;
const MAX_FILES = 20000;
const MAX_DIRS = 5000;
const MAX_GAPS_PER_SERIES = 1000;
const SKIP = new Set(['.panelkeeper-recovery', '.panelkeeper-trash', '$recycle.bin', 'node_modules', '.git', '.hist']);
const STATES = new Set(['need','searching','found','checked','paused']);
const natural = (a,b) => String(a).localeCompare(String(b), undefined, {numeric:true,sensitivity:'base'});
const matchesPath = (parent, child) => {
    if (!parent || !child) return false;
    const relative = path.relative(path.resolve(parent),path.resolve(child));
    return relative === '' || (relative !== '..' && !relative.startsWith('..'+path.sep) && !path.isAbsolute(relative));
};
const numericLabel = num => String(num);
function watchKey(mode, volumeKey, chapter) {
    if (mode === 'volume-only') return `volume:${chapter}`;
    if (mode === 'volume-chapters') return `volume:${volumeKey || ''}|chapter:${chapter}`;
    return `chapter:${chapter}`;
}
function parsedMatchesItem(item, parsed, mode) {
    if (!parsed) return false;
    if (item.source === 'completed' && item.chapterKey && parsed.key === item.chapterKey) return true;
    if (item.chapterNumber !== null && item.chapterNumber !== undefined) {
        if (mode === 'volume-only') {
            const begin=Number(parsed.volumeNumber ?? (parsed.isVolume ? parsed.number : NaN));
            const end=Number(parsed.volumeEndNumber ?? begin);
            return Number.isFinite(begin) && item.chapterNumber >= begin && item.chapterNumber <= end;
        }
        if (mode === 'volume-chapters' && String(item.volumeKey || '') !== String(parsed.volumeKey || '')) return false;
        return !parsed.special && !parsed.isVolume && !parsed.letterSuffix && Number.isInteger(Number(parsed.number)) && Number(parsed.number) === item.chapterNumber;
    }
    return Boolean(item.chapterKey && parsed.key === item.chapterKey);
}

function missingGapMatcher(rows, volumeMode) {
    const present=new Map();
    const add=(key,value)=>{
        if(!Number.isSafeInteger(value))return;
        if(!present.has(key))present.set(key,new Set());
        present.get(key).add(value);
    };
    if(volumeMode==='volume-only') {
        for(const row of rows){
            const begin=Number(row.volume_number ?? row.chapter_number);
            const end=Number(row.volume_end_number ?? row.volume_number ?? row.chapter_number);
            if(!Number.isFinite(begin)||!Number.isFinite(end))continue;
            for(let value=Math.ceil(begin);value<=Math.floor(end)&&value-begin<1001;value++)add('volume',value);
        }
    } else {
        for(const row of rows) {
            if(row.is_special || row.chapter_number===null || row.chapter_number===undefined ||
               String(row.letter_suffix||''))continue;
            add(volumeMode==='volume-chapters'?String(row.volume_key||''):'all',Number(row.chapter_number));
        }
    }
    const sorted=new Map([...present].map(([key,nums])=>[key,[...nums].sort((a,b)=>a-b)]));
    return parsed=>{
        if(!parsed || parsed.special || parsed.letterSuffix)return false;
        if(volumeMode!=='volume-only' && parsed.isVolume)return false;
        const number=volumeMode==='volume-only'
            ? Number(parsed.volumeNumber ?? (parsed.isVolume ? parsed.number : NaN))
            : Number(parsed.number);
        if(!Number.isSafeInteger(number))return false;
        const key=volumeMode==='volume-only'?'volume':
            volumeMode==='volume-chapters'?String(parsed.volumeKey||''):'all';
        const values=sorted.get(key)||[];
        if(values.length<2 || number<=values[0] || number>=values[values.length-1])return false;
        let lo=0,hi=values.length-1;
        while(lo<=hi){
            const mid=(lo+hi)>>1;
            if(values[mid]===number)return false;
            if(values[mid]<number)lo=mid+1;
            else hi=mid-1;
        }
        return hi>=0 && lo<values.length && values[hi]<number && values[lo]>number;
    };
}

function safeText(value, max = 200) {
    return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g,' ').trim().slice(0,max);
}
function makeWantedFeed({db, manager, now=()=>Date.now()}) {
    let snapshot = null;
    let snapshotAt = 0;
    let snapshotRoot='';
    let reading=null;
    const getRoots = () => manager.getRoots();
    function validSeries(name) {
        const value=safeText(name,240);
        if (!value || value === '.' || value === '..' || /[/\\]/.test(value) || value.startsWith('.panelkeeper-')) throw new Error('Choose a valid library series.');
        const {destRoot}=getRoots();
        if (!destRoot) throw new Error('Configure the Library destination first.');
        const canonical=db.prepare('SELECT series FROM library_series_state WHERE lower(series)=lower(?) LIMIT 1').get(value)?.series || value;
        const physical=path.resolve(destRoot,canonical);
        if(!matchesPath(destRoot,physical) || path.dirname(physical)!==path.resolve(destRoot)) throw new Error('Invalid library series path.');
        try{const st=fsSync.lstatSync(physical);if(!st.isDirectory() || st.isSymbolicLink()) throw new Error('Not a manga directory.'); }
        catch{ throw new Error('The selected manga folder is not accessible.'); }
        return canonical;
    }
    const getTracked = db.prepare('SELECT * FROM missing_chapter_tracker WHERE lower(series)=lower(?) AND item_key=?');
    const put = db.prepare(`INSERT INTO missing_chapter_tracker (series,item_key,label,manual,state,note,updated_at)
        VALUES (?,?,?,?,?,?,?) ON CONFLICT(series,item_key) DO UPDATE SET
        label=excluded.label,manual=MAX(manual,excluded.manual),state=excluded.state,
        note=excluded.note,updated_at=excluded.updated_at`);

    function save({series,key,label,state,note,manual=false}) {
        const selected=validSeries(series);
        const itemKey=safeText(key,220);
        if (!itemKey || !/^(?:chapter:|volume:|completed:|manual:)/.test(itemKey)) throw new Error('Invalid chapter identity.');
        const existing=getTracked.get(selected,itemKey);
        const chapterLabel=safeText(label || existing?.label,200);
        if (!chapterLabel) throw new Error('Chapter label is required.');
        const nextState=safeText(state || 'need',40);
        if (!STATES.has(nextState)) throw new Error('Invalid checklist status.');
        put.run(selected,itemKey,chapterLabel,manual?1:Number(existing?.manual||0),nextState,
            safeText(note === undefined ? existing?.note : note,1500),new Date(now()).toISOString());
        return {success:true};
    }
    function addManual({series,label,note=''}) {
        const selected=validSeries(series);
        const raw=safeText(label,140);
        if (!raw) throw new Error('Enter the chapter/volume you want to track.');
        const parsed=manager.parseSeriesChapterLabel?.(raw,selected);
        const mode=manager.getSeriesVolumeMode(selected);
        let key = `manual:${raw.toLocaleLowerCase()}`;
        if (parsed && !parsed.special && parsed.numberText) {
            if (mode==='off') key=`chapter:${parsed.numberText}${parsed.letterSuffix||''}`;
            if (mode==='volume-chapters' && parsed.volumeKey) key=`volume:${parsed.volumeKey}|chapter:${parsed.numberText}${parsed.letterSuffix||''}`;
        }
        if (mode==='volume-only' && /^\s*(?:volume|vol\.?|v)\s*0*(\d+)\s*$/i.test(raw)) {
            key=`volume:${Number(raw.match(/\d+/)[0])}`;
        }
        const old=getTracked.get(selected,key);
        if (old) return {success:false,exists:true,key};
        put.run(selected,key,raw,1,'need',safeText(note,1500),new Date(now()).toISOString());
        return {success:true,key};
    }
    function removeManual({series,key}) {
        const selected=validSeries(series),itemKey=safeText(key,220);
        const result=db.prepare('DELETE FROM missing_chapter_tracker WHERE lower(series)=lower(?) AND item_key=? AND manual=1').run(selected,itemKey);
        if (!result.changes) throw new Error('Only personal checklist additions can be deleted.');
        return {success:true};
    }

    async function readDownloads({force=false}={}) {
        const {sourceRoot,destRoot}=getRoots();
        if (!sourceRoot) return {configured:false,available:false,items:[],warnings:[],checkedAt:new Date(now()).toISOString()};
        const root=path.resolve(sourceRoot);
        if (!force && snapshot && snapshotRoot===root && now()-snapshotAt<REFRESH_MS) return snapshot;
        if (reading && snapshotRoot===root) return reading;
        snapshotRoot=root;
        reading=(async()=>{
            const seen=[];const warnings=[];
            let available=true,visited=0,fileCount=0,limited=false;
            const requestedMode = manager.getSetting?.('sourceFolderMode','auto') || 'auto';
            const sourceFolderMode = ['auto','direct','nested'].includes(requestedMode) ? requestedMode : 'auto';

            const candidateSources=[];
            const mapPaths=[];
            for (const row of db.prepare(`SELECT m.target_series,m.source_folder,m.source_path,s.source_path AS extra_path
                FROM series_mappings m LEFT JOIN series_mapping_sources s ON s.mapping_id=m.id
                WHERE m.active=1`).all()) {
                for(const source of [row.extra_path,row.source_path, row.source_folder ? path.join(root,row.source_folder) : '']) {
                    if (!source || !matchesPath(root,source)) continue;
                    mapPaths.push({root:path.resolve(source),series:row.target_series});
                }
            }
            mapPaths.sort((a,b)=>b.root.length-a.root.length);
            const stack=[{dir:root,depth:0}];
            while(stack.length){
                const {dir,depth}=stack.pop();
                if (++visited>MAX_DIRS){limited=true;break;}
                if(destRoot && matchesPath(destRoot,dir)) continue;
                let entries;
                try { entries=await fs.readdir(dir,{withFileTypes:true}); }
                catch(error){
                    if (dir===root) {available=false;warnings.push('Download folder is unavailable or cannot be read.');}
                    else warnings.push(`Could not read ${path.basename(dir)}: ${error.code||error.message}`);
                    continue;
                }
                const hasCbz=entries.some(x=>x.isFile() && path.extname(x.name).toLowerCase()==='.cbz');
                const mapperDepth = sourceFolderMode==='direct' ? depth===1 :
                    sourceFolderMode==='nested' ? depth>=2 : depth>=1;
                if (hasCbz && depth<=6 && mapperDepth) candidateSources.push({dir,depth});

                if (dir !== root && /^(?:chapter|chap|ch\.?|episode|ep\.?|volume|vol\.?|special|sp\s*\d|c\d)\s*[-_.#0-9]/i.test(path.basename(dir))) {
                    const pageCount=entries.filter(x=>x.isFile()&&/\.(?:jpe?g|png|webp|gif|bmp|tiff?|avif)$/i.test(x.name)).length;
                    if(pageCount) {
                        fileCount++;
                        if(fileCount>MAX_FILES){limited=true;break;}
                        const mapping=mapPaths.find(mapping=>matchesPath(mapping.root,dir));
                        seen.push({file:`${path.basename(dir)} (${pageCount} images)`,
                            parseName:`${path.basename(dir)}.cbz`,folder:path.relative(root,path.dirname(dir))||'(source root)',
                            mappedSeries:mapping?.series||null,full:dir,
                            folders:path.relative(root,dir).split(path.sep).filter(Boolean),loose:true});
                    }
                }
                for(const entry of entries){
                    const full=path.join(dir,entry.name);
                    if(entry.isDirectory()){
                        if (depth<7 && !SKIP.has(entry.name.toLowerCase()) && !entry.name.toLowerCase().startsWith('.panelkeeper-') &&
                            !(destRoot && matchesPath(destRoot,full))) stack.push({dir:full,depth:depth+1});
                    }else if(entry.isFile() && path.extname(entry.name).toLowerCase()==='.cbz'){
                        fileCount++;
                        if (fileCount>MAX_FILES){limited=true;break;}
                        const mapping=mapPaths.find(mapping=>matchesPath(mapping.root,full));
                        const sourceDir=path.dirname(full);
                        const matched=mapping?.series || null;

                        seen.push({file:entry.name,full,folder:path.relative(root,sourceDir)||'(source root)',mappedSeries:matched,
                            folders:path.relative(root,sourceDir).split(path.sep).filter(Boolean)});
                    }
                }
                if(limited)break;
                if(visited%40===0) await new Promise(resolve=>setImmediate(resolve));
            }
            if(limited)warnings.push('Downloads scan reached its safety limit; pending results may be incomplete.');

            const mapperSources=[];
            for(const source of candidateSources.sort((a,b)=>a.depth-b.depth||natural(a.dir,b.dir))) {
                if (!mapperSources.some(parent=>matchesPath(parent,source.dir))) mapperSources.push(source.dir);
            }
            for(const item of seen) {
                const mappedRoot=mapperSources.find(source=>matchesPath(source,item.full));
                item.mapperSourceFolder=mappedRoot ? path.relative(root,mappedRoot)||'(source root)' : null;
                delete item.full;
            }
            return {configured:true,available,items:seen,warnings,limited,sourceFolderMode,
                checkedAt:new Date(now()).toISOString()};
        })();
        try {snapshot=await reading;snapshotAt=now();return snapshot;}
        finally {reading=null;}
    }

    async function getPage({page=0,limit=50,search='',filter='all',sort='name_asc',fresh=false}={}) {
        const {destRoot}=getRoots();
        const safeLimit=[25,50,100,250].includes(Number(limit)) ? Number(limit) : 50;
        const safePage=Math.max(0,Math.min(100000,Number.parseInt(page,10)||0));
        const q=safeText(search,200).toLocaleLowerCase();
        const modeFilter=['all','missing','pending','tracked','manual','resolved'].includes(filter)?filter:'all';
        const safeSort=['name_asc','name_desc','missing_asc','missing_desc','pending_desc','pending_asc'].includes(sort)?sort:'name_asc';
        const catalog=db.prepare('SELECT series,completed,last_scanned_at,missing_count FROM library_series_state ORDER BY series COLLATE NOCASE').all();
        const statesBySeries=new Map(catalog.map(x=>[x.series.toLocaleLowerCase(),x]));
        const inventory=db.prepare(`SELECT series,chapter_number,letter_suffix,is_special,volume_key,volume_label,
            volume_number,volume_end_number,is_volume,chapter_key
            FROM library_chapter_inventory ORDER BY series COLLATE NOCASE`).all();
        const bySeries=new Map();
        for(const row of inventory){const key=row.series.toLocaleLowerCase();if(!bySeries.has(key))bySeries.set(key,[]);bySeries.get(key).push(row);}
        const tracked=db.prepare('SELECT * FROM missing_chapter_tracker').all();
        const watches=new Map();
        for(const entry of tracked){const key=entry.series.toLocaleLowerCase();if(!watches.has(key))watches.set(key,[]);watches.get(key).push(entry);}
        const completed=db.prepare(`SELECT series,identity_key,chapter_label,file_name,missing_since
            FROM library_completed_chapters WHERE missing_since IS NOT NULL`).all();
        const completedBy=new Map();
        for(const row of completed){const key=row.series.toLocaleLowerCase();if(!completedBy.has(key))completedBy.set(key,[]);completedBy.get(key).push(row);}
        let folders=[];let libraryAvailable=false;
        if(destRoot){try{folders=(await fs.readdir(destRoot,{withFileTypes:true})).filter(x=>x.isDirectory() && isLibrarySeriesFolderName(x.name)).map(x=>x.name);libraryAvailable=true;}
            catch{libraryAvailable=false;}}
        const folderByName=new Map(folders.map(x=>[x.toLocaleLowerCase(),x]));
        const rawDownloads=await readDownloads({force:fresh===true || fresh==='1'});
        const incomingBySeries=new Map();

        const mappedAwaitingImport=new Map();
        let unattributed=0;
        const unmatchedByKind=new Map();
        function noteUnmatched(item) {
            unattributed++;
            const kind = !libraryAvailable ? 'library_unavailable' :
                item.mappedSeries ? 'mapped_target_absent' :
                item.mapperSourceFolder ? 'mapper_source_unmapped' :
                item.loose ? 'loose_folder' : 'outside_mapper_scope';
            const folder = kind==='mapper_source_unmapped' ? item.mapperSourceFolder : item.folder;
            let entry=unmatchedByKind.get(kind);
            if (!entry) { entry={kind,count:0,folders:new Map()}; unmatchedByKind.set(kind,entry); }
            entry.count++;
            entry.folders.set(folder,(entry.folders.get(folder)||0)+1);
        }

        for(const item of rawDownloads.items){
            let series=item.mappedSeries;
            if(!series){
                const candidates=item.folders.slice().reverse().map(x=>folderByName.get(x.toLocaleLowerCase())).filter(Boolean);
                if(candidates.length)series=candidates[0];
            }
            if(!series){noteUnmatched(item);continue;}
            const key=series.toLocaleLowerCase();
            const canonical=folderByName.get(key);
            if (!canonical) {
                if (item.mappedSeries) {
                    const mappedKey=item.mappedSeries.toLocaleLowerCase();
                    if (!mappedAwaitingImport.has(mappedKey))
                        mappedAwaitingImport.set(mappedKey,{series:item.mappedSeries,items:[]});
                    mappedAwaitingImport.get(mappedKey).items.push({
                        file:item.file,folder:item.folder,loose:Boolean(item.loose),
                        label:item.file,matched:false
                    });
                    continue;
                }
                noteUnmatched(item);continue;
            }
            let parsed=null;
            try{parsed=manager.parseSeriesChapter(item.parseName||item.file,canonical);}catch{}
            if(!incomingBySeries.has(key))incomingBySeries.set(key,[]);
            incomingBySeries.get(key).push({file:item.file,folder:item.folder,loose:Boolean(item.loose),parsed,
                label:parsed?.label||item.file,chapterKey:parsed?.key||'',
                numberText:parsed?.numberText||'',volumeKey:parsed?.volumeKey||''});
        }
        const result=[];
        const summary={missing:0,seriesWithGaps:0,pending:0,pendingReplacements:0,incomingAdditional:0,
            pendingFirstImport:0,tracked:0,series:0};

        for (const [seriesKey] of folderByName) {
            const state=statesBySeries.get(seriesKey);
            if (!state?.last_scanned_at) continue;
            const count=Number(state.missing_count || 0);
            if (count > 0) summary.seriesWithGaps++;
            summary.missing+=count;
        }
        for(const [seriesKey,series] of folderByName){
            const state=statesBySeries.get(seriesKey);
            const volumeMode=manager.getSeriesVolumeMode(series);
            const data=bySeries.get(seriesKey)||[];
            const watchesByKey=new Map((watches.get(seriesKey)||[]).map(x=>[x.item_key,x]));
            const gaps=state?.last_scanned_at ? manager.calculateVolumeAwareMissingChapterNumbers(data,volumeMode) : {missing:[],count:0,ranges:[]};
            const parts=[];const known=new Set();
            const add=(item)=>{if(known.has(item.key))return;known.add(item.key);parts.push(item);};
            for(const missing of gaps.missing.slice(0,MAX_GAPS_PER_SERIES)){
                const detail=typeof missing==='object'?missing:{chapter:missing,volumeKey:'',volumeLabel:''};
                const key=watchKey(volumeMode,detail.volumeKey,detail.chapter);
                const label=`${volumeMode==='volume-only'?'Volume':'Chapter'} ${numericLabel(detail.chapter)}`;
                add({key,label:detail.volumeLabel?`${detail.volumeLabel} · ${label}`:label,
                    chapterNumber:detail.chapter,volumeKey:detail.volumeKey||'',source:'gap'});
            }
            for(const missing of completedBy.get(seriesKey)||[]){
                let parsed=null;
                try{parsed=manager.parseSeriesChapterLabel(missing.chapter_label,series);}catch{}
                const num=Number(parsed?.number);
                const isInteger=Number.isInteger(num) && !parsed?.special && !parsed?.letterSuffix;
                const key=isInteger ? watchKey(volumeMode,parsed?.volumeKey||'',num) : `completed:${missing.identity_key}`;
                add({key,label:missing.chapter_label||missing.file_name||missing.identity_key,
                    chapterNumber:isInteger?num:null,volumeKey:parsed?.volumeKey||'',chapterKey:parsed?.key||'',source:'completed'});
            }
            for(const extra of watchesByKey.values()){
                if(!extra.manual||known.has(extra.item_key))continue;
                let parsed=null;
                try{parsed=manager.parseSeriesChapterLabel(extra.label,series);}catch{}
                let chapterNumber=parsed && !parsed.special && !parsed.letterSuffix && Number.isInteger(Number(parsed.number))
                    ? Number(parsed.number) : null;
                if(volumeMode==='volume-only' && /^volume:(\d+)$/.test(extra.item_key))
                    chapterNumber=Number(extra.item_key.slice(7));
                add({key:extra.item_key,label:extra.label,chapterNumber,
                    volumeKey:parsed?.volumeKey||'',chapterKey:parsed?.key||'',source:'manual'});
            }
            const arrivals=incomingBySeries.get(seriesKey)||[];
            const presentKeys=new Set(data.filter(x=>x.chapter_key).map(x=>x.chapter_key));
            const presentNumbers=new Set(data.filter(x=>x.chapter_number!==null && !x.is_special && !x.is_volume && !x.letter_suffix)
                .map(x=>`${volumeMode==='volume-chapters'?String(x.volume_key||''):'all'}|${Number(x.chapter_number)}`));
            const presentVolumeRanges=data.map(x=>({begin:Number(x.volume_number),end:Number(x.volume_end_number??x.volume_number)}))
                .filter(x=>Number.isFinite(x.begin)&&Number.isFinite(x.end));
            for(const part of parts){
                const saved=watchesByKey.get(part.key);
                const eligible=arrivals.filter(x=>parsedMatchesItem(part,x.parsed,volumeMode));
                part.pending=eligible.map(x=>({file:x.file,folder:x.folder}));
                part.tracking={state:saved?.state||'need',note:saved?.note||'',manual:Boolean(saved?.manual),updatedAt:saved?.updated_at||null};

                part.inLibrary=Boolean((part.chapterKey&&presentKeys.has(part.chapterKey)) ||
                    (part.chapterNumber!==null && (volumeMode==='volume-only'
                        ? presentVolumeRanges.some(range=>part.chapterNumber>=range.begin&&part.chapterNumber<=range.end)
                        : presentNumbers.has(`${volumeMode==='volume-chapters'?String(part.volumeKey||''):'all'}|${part.chapterNumber}`))));
                part.isMissing=!part.inLibrary;
            }

            for(const saved of watchesByKey.values()){
                if(known.has(saved.item_key))continue;
                let parsed=null;
                try{parsed=manager.parseSeriesChapterLabel(saved.label,series);}catch{}
                const exists=data.some(row=>parsed?.key && row.chapter_key===parsed.key);
                if(exists){add({key:saved.item_key,label:saved.label,chapterNumber:null,volumeKey:'',chapterKey:parsed?.key||'',source:'resolved',
                    pending:[],tracking:{state:saved.state,note:saved.note,manual:Boolean(saved.manual),updatedAt:saved.updated_at},inLibrary:true,isMissing:false});}
            }
            const pendingCount=arrivals.length;
            const active=parts.filter(x=>x.isMissing);
            const matchesGap=missingGapMatcher(data,volumeMode);
            const classifiedIncoming=arrivals.map(x=>({file:x.file,folder:x.folder,label:x.label,
                loose:Boolean(x.loose),matched:matchesGap(x.parsed)||active.some(part=>parsedMatchesItem(part,x.parsed,volumeMode))}));
            const pendingReplacementCount=classifiedIncoming.filter(x=>x.matched).length;
            const incomingAdditionalCount=pendingCount-pendingReplacementCount;
            summary.pending+=pendingCount;
            summary.pendingReplacements=(summary.pendingReplacements||0)+pendingReplacementCount;
            summary.incomingAdditional=(summary.incomingAdditional||0)+incomingAdditionalCount;
            summary.tracked+=parts.filter(x=>x.tracking?.updatedAt).length;
            let shown=parts.filter(x=>modeFilter==='resolved'?!x.isMissing:
                x.isMissing && (modeFilter==='all'||
                (modeFilter==='missing' && !x.pending.length)||
                (modeFilter==='pending' && x.pending.length)||
                (modeFilter==='tracked' && Boolean(x.tracking?.updatedAt))||
                (modeFilter==='manual' && x.source==='manual')));
            const seriesMatched=series.toLocaleLowerCase().includes(q);
            if(q&&!seriesMatched)shown=shown.filter(x=>[x.label,...x.pending.map(p=>p.file)]
                .some(value=>String(value||'').toLocaleLowerCase().includes(q)));

            if (modeFilter==='all' && !q && !shown.length && !pendingCount)continue;
            const incomingMatchesSearch = arrivals.some(x=>[x.file,x.folder,x.label]
                .some(value=>String(value||'').toLocaleLowerCase().includes(q)));
            if(!shown.length && !((modeFilter==='all'||modeFilter==='pending')&&pendingCount&&
                (!q || incomingMatchesSearch || seriesMatched)))continue;
            const allPending=classifiedIncoming;
            result.push({series,volumeMode,completed:Boolean(state?.completed),scanned:Boolean(state?.last_scanned_at),
                lastScannedAt:state?.last_scanned_at||null,missingCount:gaps.count,

                missingTotal:gaps.count+active.filter(x=>x.source!=='gap').length,
                missingRanges:gaps.ranges,
                additionalMissingLabels:active.filter(x=>x.source!=='gap').map(x=>x.label),
                displayedGaps:gaps.missing.length,pendingCount,pendingReplacementCount,incomingAdditionalCount,items:shown,
                incoming:allPending.slice(0,350),incomingTruncated:allPending.length>350,
                warnings:!state?.last_scanned_at?['Inventory has not scanned this series yet.']:[]});
        }

        summary.pendingLibrary=summary.pending;
        summary.pendingFirstImport=[...mappedAwaitingImport.values()]
            .reduce((total,row)=>total+row.items.length,0);
        summary.pending=summary.pendingLibrary+summary.pendingFirstImport;

        if (modeFilter === 'all' || modeFilter === 'pending') {
            for (const mapped of mappedAwaitingImport.values()) {
                const files=mapped.items;
                const matchesSeries=mapped.series.toLocaleLowerCase().includes(q);
                const matchesFiles=files.some(file=>[file.file,file.folder].some(value=>String(value).toLocaleLowerCase().includes(q)));
                if(q && !matchesSeries && !matchesFiles)continue;
                result.push({series:mapped.series,volumeMode:'off',completed:false,scanned:false,
                    mappedAwaitingImport:true,mappedLibraryUnavailable:!libraryAvailable,
                    lastScannedAt:null,missingCount:0,missingTotal:0,
                    missingRanges:[],additionalMissingLabels:[],displayedGaps:0,
                    pendingCount:files.length,pendingReplacementCount:0,incomingAdditionalCount:0,
                    pendingFirstImportCount:files.length,items:[],
                    incoming:files.slice(0,350).map(x=>({...x,category:'first_import'})),
                    incomingTruncated:files.length>350,warnings:[]});
            }
        }

        const compareNumber=(a,b,key,direction)=>direction*(Number(a[key]||0)-Number(b[key]||0));
        result.sort((a,b)=>{
            if(safeSort==='name_desc')return natural(b.series,a.series);
            let delta=0;
            if(safeSort==='missing_asc')delta=compareNumber(a,b,'missingTotal',1);
            else if(safeSort==='missing_desc')delta=compareNumber(a,b,'missingTotal',-1);
            else if(safeSort==='pending_asc')delta=compareNumber(a,b,'pendingCount',1);
            else if(safeSort==='pending_desc')delta=compareNumber(a,b,'pendingCount',-1);
            return delta || natural(a.series,b.series);
        });
        summary.series=result.length;
        const pages=Math.max(1,Math.ceil(result.length/safeLimit));
        const actualPage=Math.min(safePage,pages-1);
        return {items:result.slice(actualPage*safeLimit,(actualPage+1)*safeLimit),total:result.length,page:actualPage,
            pages,limit:safeLimit,sort:safeSort,stats:summary,inventory:{available:libraryAvailable,configured:Boolean(destRoot)},
            downloads:{configured:rawDownloads.configured,available:rawDownloads.available,
                warnings:rawDownloads.warnings,limited:rawDownloads.limited||false,
                unmatched:unattributed,
                mappedWaitingFiles:summary.pendingFirstImport,
                mappedWaitingSeries:mappedAwaitingImport.size,

                unmatchedDetails:[...unmatchedByKind.values()].map(entry=>{
                    const sorted=[...entry.folders.entries()].map(([folder,count])=>({folder,count}))
                        .sort((a,b)=>b.count-a.count||natural(a.folder,b.folder));
                    return {kind:entry.kind,count:entry.count,folderCount:sorted.length,
                        folders:sorted.slice(0,8)};
                }),
                sourceFolderMode:rawDownloads.sourceFolderMode||'auto',
                checkedAt:rawDownloads.checkedAt},
            generatedAt:new Date(now()).toISOString()};
    }
    return {getPage,save,addManual,removeManual,readDownloads};
}
module.exports={makeWantedFeed,watchKey,parsedMatchesItem};
