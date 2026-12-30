'use strict';

const crypto = require('node:crypto');
const filterSchema = require('./curator-filter-schema');
const nativeFilter = require('./curator-native-filter');
const { validateSingleFilter, normalizePresetImport } = require('./curator-preset-store');
const {searchVariants,candidateTier}=require('./curator-title-match');

const normalize = value => String(value || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en');
const positiveId = value => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : 0;
const cleanName = value => {
    const name = String(value || '').trim();
    if (!name || name.length > 160 || /[\x00-\x1f]/.test(name)) throw new Error('Enter a valid collection or filter name (1–160 characters).');
    return name;
};
const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
function collectionRows(value) {
    if (!Array.isArray(value)) throw new Error('Unexpected Kavita collection response.');
    return value.map(item => ({
        id: positiveId(item.id), title: String(item.title || item.name || ''), summary: String(item.summary || ''),
        promoted: Boolean(item.promoted), source: Number(item.source || 0),
        seriesCount: item.seriesCount!=null || item.itemCount!=null ? Number(item.seriesCount ?? item.itemCount) : null, raw: item
    })).filter(item => item.id && item.title);
}
function parseImport(input) {
    if (!isObject(input)) throw new Error('Choose a supported JSON collection export.');
    const groups = [];
    if (input.schema === 'paperback-collections/v1') {
        if (!Array.isArray(input.series) || !Array.isArray(input.collections)) throw new Error('Invalid Paperback export.');
        const byKey = new Map();
        for (const row of input.series) {
            if (!isObject(row) || typeof row.key !== 'string' || !row.key || byKey.has(row.key)) throw new Error('Invalid or repeated Paperback series key.');
            byKey.set(row.key, row);
        }
        for (const collection of input.collections) {
            if (!isObject(collection) || !Array.isArray(collection.entry_keys)) throw new Error('Invalid Paperback collection entries.');
            const entries = collection.entry_keys.map(key => {
                const row = byKey.get(String(key));
                if (!row) throw new Error('A Paperback collection refers to a missing series key.');
                return { key: String(key), title: row.title, aliases: row.titles, kavita_ids: row.kavita_ids };
            });
            groups.push({ name: collection.name, entries });
        }
    } else if (Array.isArray(input.collections) && (!input.schema || input.schema === 'panelkeeper-curator-collections/v1')) {
        for (const group of input.collections) {
            if (!isObject(group) || !Array.isArray(group.series || group.entries)) throw new Error('Invalid collection entries.');
            groups.push({ name: group.name, entries: group.series || group.entries });
        }
    } else throw new Error('Unsupported collection export schema.');
    if (!groups.length || groups.length > 50) throw new Error('Import 1–50 collections at a time.');
    let count = 0;
    const seenNames = new Set();
    return groups.map(group => {
        const name = cleanName(group.name);
        if (seenNames.has(normalize(name))) throw new Error('Collection names must be unique in the import.');
        seenNames.add(normalize(name));
        const entries = [];
        const seen = new Set();
        for (const inputRow of group.entries) {
            if (++count > 1000) throw new Error('Import at most 1,000 series entries per preview.');
            const row = typeof inputRow === 'string' ? { title: inputRow } : inputRow;
            if (!isObject(row)) throw new Error('Invalid series entry.');
            const title = cleanName(row.title);
            const aliases = [...new Set((Array.isArray(row.aliases) ? row.aliases : Array.isArray(row.titles) ? row.titles : [])
                .filter(s => typeof s === 'string' && s.trim()).slice(0, 8).map(s => s.trim().slice(0, 160)))];
            const key = String(row.key || title).slice(0, 200);
            if (/[\x00-\x1f]/.test(key)) throw new Error('Import keys cannot contain control characters.');
            const identity = normalize(key);
            if (seen.has(identity)) {

                const previous=entries.find(item=>normalize(item.key)===identity);
                if(previous.title!==title)throw new Error('The import reuses a series key for different titles.');
                continue;
            }
            seen.add(identity);
            const rawIds=row.kavita_ids ?? row.sourceKavitaIds ?? row.kavitaIds ?? [];
            const idValues=Array.isArray(rawIds)?rawIds:typeof rawIds==='string'?rawIds.split(/[|;,]/):[];
            const sourceKavitaIds=[...new Set(idValues.map(positiveId).filter(Boolean))].slice(0,8);
            entries.push({ key, title, aliases, sourceKavitaIds });
        }
        return { name, entries };
    });
}

function createCuratorService({ getConnection, fetchImpl = globalThis.fetch, record = () => {}, presetStore = null, getHealthSeries = null }) {
    const plans = new Map();
    let applying = false;
    let capabilityCache = null;
    function configured() {
        const value = getConnection();
        if (!value?.baseUrl || !value?.apiKey) throw new Error('Connect a Kavita account in PanelKeeper Settings first.');
        const url = new URL(value.baseUrl);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Invalid saved Kavita connection.');
        return { baseUrl: value.baseUrl.replace(/\/+$/, ''), apiKey: value.apiKey };
    }
    function fingerprint(config, account) {
        return crypto.createHash('sha256').update(config.baseUrl + '\0' + config.apiKey + '\0' + String(account.id)).digest('hex');
    }
    async function request(method, route, body, config = configured()) {
        if (typeof route !== 'string' || !route.startsWith('/api/') || /[\x00-\x20#]/.test(route)) throw new Error('Invalid Curator API route.');
        const target = new URL(config.baseUrl + route);
        const base = new URL(config.baseUrl);
        if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname.replace(/\/$/, '') + '/api/')) throw new Error('Invalid Kavita API target.');
        let response;
        try {
            response = await fetchImpl(target.toString(), {
                method, redirect: 'error', headers: {
                    'x-api-key': config.apiKey, accept: 'application/json',
                    ...(body === undefined ? {} : { 'content-type': 'application/json' })
                }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20000)
            });
        } catch (error) { throw new Error(`Unable to contact Kavita: ${error.message}`); }
        if (!response.ok) {
            const error = new Error(response.status === 401 || response.status === 403
                ? 'This Kavita account is not authorized for the requested operation.'
                : `Kavita rejected the request (HTTP ${response.status}).`);
            error.status = response.status === 401 || response.status === 403 ? 403 : 502;
            error.httpStatus = response.status;
            throw error;
        }
        const buffer = await response.text();
        if (buffer.length > 6 * 1024 * 1024) throw new Error('Kavita returned too much data.');
        if (!buffer) return null;
        try { return JSON.parse(buffer); }
        catch { if (route.startsWith('/api/Filter/encode/')) return buffer; if (method !== 'GET') return null; throw new Error('Kavita returned an unexpected response.'); }
    }
    async function identity(config = configured()) {
        const account = await request('GET', '/api/Account', undefined, config);
        if (!positiveId(account?.id)) throw new Error('Kavita did not return an authenticated account identity.');
        return { id: Number(account.id), username: String(account.username || account.userName || 'Kavita user'),
            roles: Array.isArray(account.roles) ? account.roles : [], baseUrl: config.baseUrl };
    }
    function writable(account) {
        if (account.roles.some(role => /read.?only/i.test(String(role)))) throw new Error('This Kavita account is read-only.');
    }
    async function filterCapabilities(config = configured(), { fresh = false } = {}) {
        const key=crypto.createHash('sha256').update(config.baseUrl+'\0'+config.apiKey).digest('hex');
        if(!fresh && capabilityCache?.key===key && capabilityCache.expires>Date.now())return capabilityCache.result;
        const detect=async()=>{
            let version='';
            try {
                const info=await request('GET','/api/Server/server-info-slim',undefined,config);
                if(typeof info?.kavitaVersion==='string'&&/^[0-9]+\.[0-9]+/.test(info.kavitaVersion))version=info.kavitaVersion.slice(0,64);
            } catch(error) {  }
            let sample={id:0,name:'Curator Compatibility Check',entityType:0,combination:1,
                statements:[{field:1,comparison:7,value:'curator'}],sortOptions:{sortField:1,isAscending:true},limitTo:0};
            try {
                const saved=await filters(config);
                const source=saved.find(row=>row.entityType===0&&row.encoded);
                if(source){
                    const parsed=await request('POST','/api/Filter/decode',{encodedFilter:source.encoded},config);
                    if(nativeFilter.inspect(parsed).editable)sample=parsed;
                }
            } catch(error) {  }
            let nativeEncode=false, encodeUnavailable=false;
            try {
                const encoded=await request('POST','/api/Filter/encode/series',sample,config);
                if(typeof encoded==='string'&&encoded.length&&encoded.length<=2000000){
                    const decoded=await request('POST','/api/Filter/decode',{encodedFilter:encoded},config);
                    nativeEncode=nativeFilter.equivalent(decoded,sample);
                }
            }catch(error){
                encodeUnavailable=[404,405,501].includes(error.httpStatus);
            }
            return {version, nativeEncode, encodeUnavailable, groupedRulesEditable:false};
        };
        const result=await detect();
        capabilityCache={key,result,expires:Date.now()+120000};
        return result;
    }
    async function checkNativeEncoding(definition,config) {
        const capability=await filterCapabilities(config,{fresh:true});
        if(!capability.nativeEncode){
            if(capability.encodeUnavailable)return capability;
            throw new Error('Kavita did not verify native Series Filter encoding. No changes were saved.');
        }
        const encoded=await request('POST','/api/Filter/encode/series',definition,config);
        if(typeof encoded!=='string'||!encoded||encoded.length>2000000)throw new Error('Kavita did not return a valid native Series Filter encoding.');
        const decoded=await request('POST','/api/Filter/decode',{encodedFilter:encoded},config);
        if(!nativeFilter.equivalent(decoded,definition))throw new Error('Kavita changed the filter rules during native encoding. No changes were saved.');
        return capability;
    }
    async function portableDefinition(definition,options,config) {
        const support=nativeFilter.inspect(definition);
        if(!support.editable)throw new Error(support.reason+' Sharing requires a compatible editable definition.');
        const portable=filterSchema.portableFromDefinition(definition,options);
        const capability=await filterCapabilities(config);
        return {...portable,schema:'panelkeeper-curator-smart-filter/v2',...(capability.version?{sourceKavitaVersion:capability.version}:{})};
    }
    async function status() {
        const config = configured();
        return { connected: true, account: await identity(config), server: config.baseUrl };
    }
    async function collections(config = configured()) {
        return collectionRows(await request('GET', '/api/Collection?ownedOnly=true', undefined, config));
    }
    async function allMembers(id, config = configured()) {
        if (!positiveId(id)) throw new Error('Invalid collection ID.');
        const members = [], seen = new Set();
        for (let page = 1; page <= 100; page++) {
            const data = await request('GET', `/api/Series/series-by-collection?collectionId=${id}&PageNumber=${page}&PageSize=100`, undefined, config);
            const batch = Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : null;
            if (!batch) throw new Error('Kavita returned an unexpected collection membership response.');
            let added = 0;
            for (const item of batch) {
                const seriesId = positiveId(item.id);
                if (!seriesId || seen.has(seriesId)) continue;
                members.push({ id: seriesId, name: String(item.name || item.originalName || `Series ${seriesId}`),
                    libraryName: String(item.libraryName || '') });
                seen.add(seriesId); added++;
            }
            if (batch.length < 100) return members;
            if (!added) throw new Error('Kavita repeated a membership page; refresh instead of proceeding.');
        }
        throw new Error('Collection exceeds the bounded membership read limit.');
    }
    async function getCollection(id) {
        const config = configured();
        const account = await identity(config);
        const own = (await collections(config)).find(item => item.id === positiveId(id));
        if (!own || own.source !== 0) throw new Error('Collection is not owned by the connected Kavita account.');
        return { ...own, accountId:account.id, members: await allMembers(own.id, config) };
    }
    async function searchSeries(term, config = configured()) {
        const query = String(term || '').trim().slice(0, 160);
        if (query.length < 2) throw new Error('Enter at least two characters.');
        const data = await request('GET', `/api/Search/search?queryString=${encodeURIComponent(query)}&includeChapterAndFiles=false`, undefined, config);
        if (!Array.isArray(data?.series)) throw new Error('Kavita returned an unexpected search response.');
        return data.series.filter(item => positiveId(item.seriesId)).slice(0, 100).map(item => ({
            id: positiveId(item.seriesId), name: String(item.name || item.originalName || ''),
            originalName: String(item.originalName || ''), localizedName: String(item.localizedName || ''),
            libraryName: String(item.libraryName || ''), libraryId: Number(item.libraryId || 0)
        }));
    }
    async function resolveEntry(row, config, selection, helpers = {}) {
        const sourceTitles=[row.title,...row.aliases].filter(Boolean);
        const manualQuery = isObject(selection) ? String(selection.query || '').trim().slice(0, 160) : '';
        const selectedId = isObject(selection) ? selection.id : selection;
        const candidates = new Map(), verifiedIds=[];

        for(const id of row.sourceKavitaIds||[]){
            let data;
            try{data=await (helpers.getById?helpers.getById(id):request('GET',`/api/Series/${id}`,undefined,config));}
            catch(error){if(error.httpStatus===404)continue;throw error;}
            if(positiveId(data?.id)!==id)continue;
            const candidate={id,name:String(data.name||data.originalName||''),
                originalName:String(data.originalName||''),localizedName:String(data.localizedName||''),
                libraryName:String(data.libraryName||''),libraryId:Number(data.libraryId||0)};
            if(candidateTier(sourceTitles,candidate)>=1 && candidateTier(sourceTitles,candidate)<=2){
                verifiedIds.push(id);candidates.set(id,candidate);
            }
        }

        if(verifiedIds.length!==1 || manualQuery || positiveId(selectedId)){
            const queries=[...new Set([...sourceTitles.slice(0,5),manualQuery].flatMap(searchVariants))].slice(0,8);
            for (const query of queries) {
                for(const candidate of await (helpers.search?helpers.search(query):searchSeries(query,config)))candidates.set(candidate.id,candidate);
                if(candidates.size>80)break;
            }
        }
        const all=[...candidates.values()];
        const scored=all.map(item=>({item,tier:candidateTier(sourceTitles,item)}));
        const best=Math.min(3,...scored.filter(item=>item.tier).map(item=>item.tier));
        const matches=scored.filter(item=>item.tier===best).map(item=>item.item);
        const manual=positiveId(selectedId);
        const choice=manual?all.find(item=>item.id===manual):verifiedIds.length===1?candidates.get(verifiedIds[0]):verifiedIds.length>1?null:matches.length===1?matches[0]:null;
        return {...row,selectedId:choice?.id||0,
            match:choice?manual?'selected':verifiedIds.length===1&&choice.id===verifiedIds[0]?'verified source ID':best===1?'exact':'normalized':
                verifiedIds.length>1||matches.length>1?'ambiguous':'unmatched',
            candidates:all.slice(0,30)};
    }
    function prunePlans() {
        for (const [key, value] of plans) if (Date.now() - value.at > 10 * 60 * 1000) plans.delete(key);
        if (plans.size > 15) plans.delete(plans.keys().next().value);
    }
    async function previewImport(input, selections = {}) {
        const config = configured();
        const account = await identity(config);
        const normalized = parseImport(input);
        const current = await collections(config);
        const groups = [], cache = new Map(), idCache=new Map(), searchCache=new Map();
        const getById=id=>{
            if(!idCache.has(id))idCache.set(id,request('GET',`/api/Series/${id}`,undefined,config));
            return idCache.get(id);
        };
        const search=query=>{
            if(!searchCache.has(query))searchCache.set(query,searchSeries(query,config));
            return searchCache.get(query);
        };
        const flat = normalized.flatMap(g => g.entries.map(entry => ({ group: g.name, entry })));
        const mapped = new Array(flat.length);
        let cursor = 0;
        await Promise.all(Array.from({ length: Math.min(4, flat.length) }, async () => {
            while (cursor < flat.length) {
                const index = cursor++;
                const { group, entry } = flat[index];
                const lookup = `${entry.key}\0${normalize(entry.title)}\0${entry.aliases.map(normalize).join('|')}\0${entry.sourceKavitaIds.join(',')}\0${JSON.stringify(selections?.[JSON.stringify([group, entry.key])] || 0)}`;
                if (!cache.has(lookup)) cache.set(lookup, resolveEntry(entry, config, selections?.[JSON.stringify([group, entry.key])],{getById,search}));
                mapped[index] = await cache.get(lookup);
            }
        }));
        let offset = 0;
        for (const group of normalized) {
            const same = current.filter(item => normalize(item.title) === normalize(group.name));
            if (same.length > 1) throw new Error(`Multiple collections match ${group.name}; resolve the name collision in Kavita.`);
            const target = same[0] || null;
            if (target && target.source !== 0) throw new Error(`${group.name} is externally managed and cannot be imported into.`);
            const before = target ? await allMembers(target.id, config) : [];
            const rows = mapped.slice(offset, offset + group.entries.length);
            offset += group.entries.length;
            const already = new Set(before.map(item => item.id));
            const additions = [...new Set(rows.map(item => item.selectedId).filter(id => id && !already.has(id)))];
            groups.push({ name: group.name, targetId: target?.id || 0, beforeIds: before.map(item => item.id),
                rows, additions, createEmpty:!target&&group.entries.length===0,
                skipped: rows.filter(row => !row.selectedId).length, unchanged: rows.filter(row => already.has(row.selectedId)).length });
        }
        const id = crypto.randomBytes(18).toString('hex');
        prunePlans();
        plans.set(id, { at: Date.now(), groups, account: fingerprint(config, account), state: 'preview' });
        return { planId: id, account, expiresInSeconds: 600, groups: groups.map(({ beforeIds, ...group }) => ({ ...group, existingCount: beforeIds.length })) };
    }
    async function applyImport(planId) {
        prunePlans();
        const plan = plans.get(String(planId));
        if (!plan || plan.state !== 'preview') throw new Error('The preview expired or was already applied. Refresh the preview.');
        if (applying) throw new Error('Another Curator import is already being applied.');
        applying = true; plan.state = 'applying';
        const results = [];
        try {
            const config = configured();
            const account = await identity(config);
            if (fingerprint(config, account) !== plan.account) throw new Error('The connected Kavita account changed. Preview again.');
            writable(account);
            const healthMode=plan.mode==='health_replace';
            if(healthMode){
                const currentHealth=await getHealthSeries();
                if(!currentHealth||currentHealth.available!==true||!Array.isArray(currentHealth.series)||
                    healthFingerprint(currentHealth)!==plan.healthFingerprint)
                    throw new Error('Library health changed since the preview. Refresh and review again.');
                if(plan.groups.some(group=>group.skipped||group.rows.some(row=>!positiveId(row.selectedId))))
                    throw new Error('Resolve every unmatched health series before replacing collection memberships.');
            }
            for (const group of plan.groups) {
                const desired=new Set(group.rows.map(row=>row.selectedId).filter(Boolean));
                const removals=healthMode?group.beforeIds.filter(id=>!desired.has(id)):[];
                if (!group.additions.length && !removals.length && !group.createEmpty) {
                    results.push({ name: group.name, status: 'unchanged', added: 0, removed:0, skipped: group.skipped });continue;
                }
                try {
                    const current = await collections(config);
                    const target = current.find(row => normalize(row.title) === normalize(group.name));
                    if (Number(target?.id || 0) !== group.targetId || (target && target.source !== 0))
                        throw new Error('Collection ownership or identity changed since the preview.');
                    const existing = target ? (await allMembers(target.id, config)).map(row => row.id).sort((a,b) => a-b) : [];
                    const snapshot = [...group.beforeIds].sort((a,b) => a-b);
                    if (JSON.stringify(existing) !== JSON.stringify(snapshot)) throw new Error('Collection membership changed since preview.');
                    if(removals.length>500)throw new Error('More than 500 members would be removed. Reduce the batch and review again.');
                    for (const row of group.rows.filter(row => positiveId(row.selectedId))) {
                        const verified = await request('GET', `/api/Series/${row.selectedId}`, undefined, config);
                        if (positiveId(verified?.id) !== row.selectedId) throw new Error('A selected series is no longer available.');
                        if(!healthMode && row.match!=='selected' && (verified.name||verified.originalName||verified.localizedName) && !candidateTier([row.title,...row.aliases],verified))
                            throw new Error('A matched series title changed since preview. Review the match again.');
                    }
                    if(group.additions.length || group.createEmpty)await request('POST', '/api/Collection/update-for-series', {
                        collectionTagId: group.targetId, collectionTagTitle: group.name, seriesIds: group.additions
                    }, config);
                    const after = (await collections(config)).find(row => normalize(row.title) === normalize(group.name));
                    if (!after || after.source!==0 || (group.targetId && after.id!==group.targetId))
                        throw new Error(group.createEmpty?'Kavita did not create the empty collection. This server may require at least one series.':'Kavita did not confirm the collection identity.');
                    const beforeRemoval = new Set((await allMembers(after.id, config)).map(row=>row.id));
                    if (![...existing, ...group.additions].every(id => beforeRemoval.has(id)))
                        throw new Error('Kavita did not verify every membership before cleanup.');
                    if(healthMode && removals.length){
                        await request('POST', '/api/Collection/update-series', {
                            tag:after.raw, seriesIdsToRemove:removals
                        }, config);
                    }
                    const finalIds=new Set((await allMembers(after.id,config)).map(row=>row.id));
                    const expected=healthMode?desired:new Set([...existing,...group.additions]);
                    if(finalIds.size!==expected.size||[...expected].some(id=>!finalIds.has(id)))
                        throw new Error('Kavita did not verify the final membership set. Refresh before retrying.');
                    results.push({ name: group.name, status: 'verified', added: group.additions.length,
                        removed:removals.length, skipped: group.skipped });
                    record({category:'integration',action:healthMode?'curator_health_collection_replace':'curator_collection_import',origin:'manual',
                        summary:`Curator updated ${group.name}.`,details:{accountId:account.id,added:group.additions.length,removed:removals.length,skipped:group.skipped}});
                } catch (error) {
                    results.push({name: group.name,status:'uncertain_or_failed',error:error.message,added:0,removed:0,skipped:group.skipped});
                }
            }
            plan.state = 'completed';
            return { results, verified: results.filter(row => row.status === 'verified').length };
        } finally { applying = false; if (plan.state === 'applying') plan.state = 'preview'; }
    }
    function memberIds(members) {
        return [...new Set(members.map(row => positiveId(row.id)).filter(Boolean))].sort((a,b)=>a-b);
    }
    async function previewCollectionReorganization(input) {
        if (!isObject(input) || !['merge','split'].includes(input.type)) throw new Error('Choose Merge or Split.');
        const config = configured();
        const account = await identity(config);
        writable(account);
        const owned = await collections(config);
        const source = owned.find(row=>row.id===positiveId(input.sourceId) && row.source===0);
        if (!source) throw new Error('Choose an owned source collection.');
        const sourceMembers = await allMembers(source.id,config);
        const sourceIds = memberIds(sourceMembers);
        if (!sourceIds.length) throw new Error('The source collection has no series to reorganize.');
        let target=null, targetIds=[], selectedIds=[], targetName='', mode='copy', deleteSource=false;
        if (input.type==='merge') {
            target=owned.find(row=>row.id===positiveId(input.targetId) && row.source===0);
            if (!target || source.id===target.id) throw new Error('Choose a different owned destination collection.');
            targetIds=memberIds(await allMembers(target.id,config));
            selectedIds=sourceIds;
            targetName=target.title;
            deleteSource=input.deleteSource===true;
        } else {
            targetName=cleanName(input.name);
            if (collectionRows(await request('GET','/api/Collection?ownedOnly=false',undefined,config)).some(row=>normalize(row.title)===normalize(targetName))) throw new Error('Choose a new collection name that does not already exist.');
            if (!Array.isArray(input.ids) || input.ids.length>500) throw new Error('Select 1–500 members to split.');
            selectedIds=[...new Set(input.ids.map(positiveId))].sort((a,b)=>a-b);
            if (!selectedIds.length || !selectedIds.every(id=>sourceIds.includes(id))) throw new Error('Select existing members of the source collection.');
            mode=input.move===true?'move':'copy';
        }
        const targetSet=new Set(targetIds);
        const additions=selectedIds.filter(id=>!targetSet.has(id));
        if (additions.length>500) throw new Error('Select at most 500 new memberships for one operation.');
        const removals=input.type==='split'&&mode==='move'?selectedIds:[];
        const preview={type:input.type,source:{id:source.id,name:source.title,count:sourceIds.length},
            target:{id:target?.id||0,name:targetName,count:targetIds.length},
            selectedCount:selectedIds.length,additions:additions.length,removals:removals.length,
            deleteSource,mode, names:sourceMembers.filter(row=>selectedIds.includes(row.id)).map(row=>({id:row.id,name:row.name,libraryName:row.libraryName}))};
        const planId=crypto.randomBytes(18).toString('hex');
        prunePlans();
        plans.set(planId,{type:'collection_reorganization',at:Date.now(),state:'preview',account:fingerprint(config,account),
            preview,sourceIds,targetIds,selectedIds,additions,removals});
        return {planId,...preview,expiresInSeconds:600};
    }
    async function applyCollectionReorganization(planId) {
        prunePlans();
        const plan=plans.get(String(planId));
        if (!plan || plan.type!=='collection_reorganization' || plan.state!=='preview') throw new Error('The collection preview expired or was already used. Review again.');
        if (applying) throw new Error('Another Curator operation is already running.');
        applying=true;plan.state='applying';
        let startedWrites=false;
        try {
            const config=configured();
            const account=await identity(config);
            if(fingerprint(config,account)!==plan.account) throw new Error('The connected Kavita account changed. Review again.');
            writable(account);
            const {preview,sourceIds,targetIds,selectedIds,additions,removals}=plan;
            const owned=await collections(config);
            const source=owned.find(row=>row.id===preview.source.id && row.source===0 && row.title===preview.source.name);
            const target=preview.type==='merge'?owned.find(row=>row.id===preview.target.id && row.source===0 && row.title===preview.target.name):null;
            if (!source || (preview.type==='merge'&&!target) || (preview.type==='split'&&collectionRows(await request('GET','/api/Collection?ownedOnly=false',undefined,config)).some(row=>normalize(row.title)===normalize(preview.target.name)))) throw new Error('Collection identity or name changed. Review again.');
            if (JSON.stringify(memberIds(await allMembers(source.id,config)))!==JSON.stringify(sourceIds) ||
                (target && JSON.stringify(memberIds(await allMembers(target.id,config)))!==JSON.stringify(targetIds)))
                throw new Error('Collection membership changed since the preview. Review again.');
            let finalTargetId=target?.id||0;
            if(additions.length){
                startedWrites=true;
                await request('POST','/api/Collection/update-for-series',{
                    collectionTagId:finalTargetId,collectionTagTitle:preview.target.name,seriesIds:additions
                },config);
            }
            const updatedTarget=(await collections(config)).find(row=>normalize(row.title)===normalize(preview.target.name) && row.source===0);
            if(!updatedTarget || (finalTargetId && updatedTarget.id!==finalTargetId)) throw new Error('Kavita did not verify the destination collection.');
            finalTargetId=updatedTarget.id;
            const actualTarget=memberIds(await allMembers(finalTargetId,config));
            const expectedTarget=[...new Set([...targetIds,...additions])].sort((a,b)=>a-b);
            if(JSON.stringify(actualTarget)!==JSON.stringify(expectedTarget)) throw new Error('Kavita did not verify all destination memberships. No source members were removed.');
            if(preview.type==='split'&&removals.length){
                if(JSON.stringify(memberIds(await allMembers(source.id,config)))!==JSON.stringify(sourceIds)) throw new Error('Source membership changed during the split. No source members were removed.');
                startedWrites=true;
                await request('POST','/api/Collection/update-series',{tag:source.raw,seriesIdsToRemove:removals},config);
                const expectedSource=sourceIds.filter(id=>!removals.includes(id));
                if(JSON.stringify(memberIds(await allMembers(source.id,config)))!==JSON.stringify(expectedSource)) throw new Error('Kavita did not verify the moved source memberships.');
            }
            if(preview.type==='merge'&&preview.deleteSource){
                if(JSON.stringify(memberIds(await allMembers(source.id,config)))!==JSON.stringify(sourceIds)) throw new Error('Source membership changed during merge. Source collection was not deleted.');
                startedWrites=true;
                await request('DELETE',`/api/Collection?tagId=${source.id}`,undefined,config);
                if((await collections(config)).some(row=>row.id===source.id)) throw new Error('Kavita did not verify source collection deletion.');
            }
            plan.state='completed';
            const result={status:'verified',type:preview.type,sourceName:preview.source.name,targetName:preview.target.name,
                added:additions.length,removed:removals.length,sourceDeleted:Boolean(preview.deleteSource)};
            record({category:'integration',action:preview.type==='merge'?'curator_collection_merge':'curator_collection_split',origin:'manual',
                summary:`Curator ${preview.type}: ${preview.source.name} → ${preview.target.name}.`,
                details:{accountId:account.id,sourceId:source.id,targetId:finalTargetId,...result}});
            return result;
        } catch(error) {
            plan.state='failed';
            if(startedWrites)throw new Error(`Collection operation could not be fully verified: ${error.message} Refresh both collections before attempting another change.`);
            throw error;
        } finally { applying=false; }
    }
    async function collectionUpdate(id, action, data) {
        const config = configured();
        const account = await identity(config);
        writable(account);
        const existing = (await collections(config)).find(row => row.id === positiveId(id));
        if (!existing || existing.source !== 0) throw new Error('Only an owned, ordinary collection can be edited.');
        const old = await allMembers(existing.id, config);
        let result;
        if (action === 'rename') {
            const name = cleanName(data?.name);
            if ((await collections(config)).some(row => row.id !== existing.id && normalize(row.title) === normalize(name))) throw new Error('A collection with this name already exists.');
            await request('POST', '/api/Collection/update', { ...existing.raw, title: name, summary: typeof data.summary === 'string' ? data.summary.slice(0, 3000) : existing.summary }, config);
            result = { name };
        } else if (action === 'add') {
            if (Number(data?.accountId) !== account.id) throw new Error('The connected Kavita account changed. Reopen the collection.');
            if (!Array.isArray(data?.expectedMemberIds) || data.expectedMemberIds.length>10000 ||
                JSON.stringify([...new Set(data.expectedMemberIds.map(positiveId))].sort((a,b)=>a-b)) !== JSON.stringify([...new Set(old.map(row=>row.id))].sort((a,b)=>a-b)))
                throw new Error('Collection members changed since you opened it. Refresh the collection before adding.');
            if (!Array.isArray(data?.ids) || !data.ids.length || data.ids.length>100 ||
                data.ids.some(value=>!positiveId(value))) throw new Error('Select 1–100 valid Kavita series.');
            const selected=[...new Set(data.ids.map(positiveId))];
            if (selected.some(value=>old.some(row=>row.id===value))) throw new Error('One of the selected series is already in this collection. Refresh before adding.');

            let cursor=0;
            await Promise.all(Array.from({length:Math.min(4,selected.length)},async()=>{
                while(cursor<selected.length){
                    const seriesId=selected[cursor++];
                    let remote;
                    try { remote=await request('GET',`/api/Series/${seriesId}`,undefined,config); }
                    catch(error){if(error.httpStatus===404)throw new Error('A selected Kavita series no longer exists. Search again.');throw error;}
                    if(positiveId(remote?.id)!==seriesId)throw new Error('A selected Kavita series no longer exists. Search again.');
                }
            }));
            const before=new Set(old.map(row=>row.id));
            await request('POST','/api/Collection/update-for-series',{
                collectionTagId:existing.id,collectionTagTitle:existing.title,seriesIds:selected
            },config);
            result={added:selected.length,ids:selected};
            const after=(await collections(config)).find(row=>row.id===existing.id);
            if(!after||after.source!==0||after.title!==existing.title)
                throw new Error('Kavita did not verify the collection identity. Refresh before retrying.');
            const now=new Set((await allMembers(existing.id,config)).map(row=>row.id));
            const expected=new Set([...before,...selected]);
            if(now.size!==expected.size || [...expected].some(id=>!now.has(id)))
                throw new Error('Kavita did not verify all added members. Refresh before retrying.');
        } else if (action === 'remove') {
            const selected = [...new Set((Array.isArray(data?.ids) ? data.ids : []).map(positiveId).filter(Boolean))];
            if (!selected.length || selected.length > 500 || !selected.every(value => old.some(row => row.id === value))) throw new Error('Choose valid collection members to remove.');
            await request('POST', '/api/Collection/update-series', { tag: existing.raw, seriesIdsToRemove: selected }, config);
            result = { removed: selected.length };
        } else if (action === 'delete') {
            if (String(data?.confirmName) !== existing.title) throw new Error('Confirm the exact collection name.');
            await request('DELETE', `/api/Collection?tagId=${existing.id}`, undefined, config);
            result = { deleted: true };
        } else throw new Error('Unknown collection operation.');
        const verified=(await collections(config)).find(row=>row.id===existing.id);
        if (action==='rename' && (!verified || verified.title!==result.name)) throw new Error('Kavita did not verify the collection rename. Refresh before retrying.');
        if (action==='delete' && verified) throw new Error('Kavita did not verify collection deletion.');
        if (action==='remove') {
            const now=await allMembers(existing.id, config);
            if (result.removed && now.length !== old.length-result.removed) throw new Error('Kavita did not verify the member removal.');
        }
        record({ category:'integration', action:'curator_collection_' + action, origin:'manual', summary:`Curator ${action} operation for ${existing.title}.`, details:{ accountId:account.id, ...result } });
        return result;
    }
    async function filters(config = configured()) {
        const data = await request('GET', '/api/Filter', undefined, config);
        if (!Array.isArray(data)) throw new Error('Unexpected Smart Filters response.');
        return data.filter(row => positiveId(row.id)).map(row => ({ id:positiveId(row.id), name:String(row.name || ''), entityType:Number(row.entityType),
            encoded: typeof row.filter === 'string' ? row.filter : '' }));
    }
    async function filterOptions(config = configured()) {
        const [visible, libraries] = await Promise.all([
            request('GET', '/api/Collection?ownedOnly=false', undefined, config).catch(()=>[]),
            request('GET', '/api/Library/libraries', undefined, config).catch(()=>[])
        ]);
        const collectionList = Array.isArray(visible) ? collectionRows(visible) : [];
        const libraryList = Array.isArray(libraries) ? libraries.filter(row => positiveId(row.id) && typeof row.name === 'string') : [];
        return {...filterSchema.clientSchema(collectionList, libraryList), capabilities:await filterCapabilities(config)};
    }
    async function filterDetails(id, config = configured()) {
        const source = (await filters(config)).find(row => row.id === positiveId(id));
        if (!source || !source.encoded) throw new Error('Smart Filter not available to this account.');
        const definition = await request('POST', '/api/Filter/decode', { encodedFilter: source.encoded }, config);
        if (!isObject(definition) || Number(definition.entityType) !== Number(source.entityType)) throw new Error('Kavita returned an unexpected filter definition.');
        const options = await filterOptions(config);
        const compatibility=nativeFilter.inspect(definition);
        return { editable:compatibility.editable, compatibilityReason:compatibility.reason, id:source.id, name:source.name, entityType:source.entityType, definition,
            revision:crypto.createHash('sha256').update(source.encoded).digest('hex'),
            readableRules:Array.isArray(definition.statements) ? definition.statements.filter(row=>row && filterSchema.fieldType(Number(row.field))!=='unknown').map(rule=>filterSchema.readableStatement(rule, options)) : [],
            options };
    }
    async function saveFilter(input = {}) {
        const config=configured(), account=await identity(config);
        writable(account);
        const id=positiveId(input.id), current=await filters(config);
        const own=id?current.find(row=>row.id===id):null;
        if(id&&!own)throw new Error('The original Smart Filter no longer exists. Refresh.');
        if(own&&own.entityType!==0)throw new Error('Only Series Smart Filters can be edited here.');
        const name=cleanName(input.definition?.name);
        if(own&&name!==own.name)throw new Error('Use Rename to change an existing Smart Filter name.');
        if(!own&&current.some(row=>normalize(row.name)===normalize(name)))throw new Error('A Smart Filter already uses this name. Choose a different name.');
        const shape=nativeFilter.inspect(input.definition);
        if(!shape.editable)throw new Error(shape.reason);
        const definition=filterSchema.validateFilter({...input.definition,name});
        if(own){
            const original=await request('POST','/api/Filter/decode',{encodedFilter:own.encoded},config);
            const previous=nativeFilter.inspect(original);
            if(!previous.editable)throw new Error(previous.reason);
        }
        if(own) {
            if(!/^[a-f0-9]{64}$/.test(String(input.revision||'')))throw new Error('Reopen the Smart Filter before saving.');
            const found=crypto.createHash('sha256').update(own.encoded).digest('hex');
            if(found!==input.revision)throw new Error('This Smart Filter changed in Kavita. Reopen it before applying changes.');
        }
        const options=await filterOptions(config);
        for(const row of definition.statements) {
            if((row.field!==7&&row.field!==19)||[16,17].includes(row.comparison))continue;
            const lookup=row.field===7?options.collections:options.libraries;
            if(!lookup.length)throw new Error('Kavita did not return accessible collection/library choices. Refresh before saving.');
            if(row.value.split(',').some(id=>!lookup.some(item=>String(item.id)===id.trim())))throw new Error('One referenced collection/library is not available to the connected account.');
        }
        const dto={...definition,id:own?.id||0,name};
        await checkNativeEncoding(dto,config);
        await request('POST','/api/Filter/update/series',dto,config);
        const after=await filters(config);
        const saved=after.find(row=>normalize(row.name)===normalize(name));
        if(!saved||Number(saved.entityType)!==0||(own&&saved.id!==own.id))throw new Error('Kavita did not confirm the Smart Filter. Refresh before retrying.');
        const decoded=await request('POST','/api/Filter/decode',{encodedFilter:saved.encoded},config);
        const matching=nativeFilter.equivalent(decoded,dto);
        if(!matching)throw new Error('Kavita returned a different filter definition after saving. Refresh and inspect before retrying.');
        record({category:'integration',action:own?'curator_filter_edit':'curator_filter_create',origin:'manual',summary:`Curator ${own?'updated':'created'} Smart Filter ${name}.`,details:{accountId:account.id,ruleCount:dto.statements.length}});
        return {id:saved.id,name:saved.name,verified:true};
    }
    async function exportFilter(id) {
        const config=configured();
        const details=await filterDetails(id,config);
        if(details.entityType!==0)throw new Error('Only Series filters currently support portable JSON.');
        return portableDefinition({...details.definition,name:details.name}, details.options,config);
    }
    async function shareDraft(input={}) {
        const config=configured();
        const definition=filterSchema.validateFilter({...input.definition,name:cleanName(input.definition?.name)});
        await checkNativeEncoding({...definition,id:0},config);
        const options=await filterOptions(config);
        for(const row of definition.statements) {
            if(![7,19].includes(row.field)||[16,17].includes(row.comparison))continue;
            const choices=row.field===7?options.collections:options.libraries;
            if(row.value.split(',').some(id=>!choices.some(choice=>String(choice.id)===id.trim())))
                throw new Error('Select a valid collection or library before sharing this filter.');
        }
        return portableDefinition(definition,options,config);
    }
    async function importFilter(input) {
        const config=configured(), account=await identity(config);
        const options=await filterOptions(config);
        const result=filterSchema.definitionFromPortable(input,options);
        result.definition.name=cleanName(result.definition.name);
        return {...result,account:{id:account.id,username:account.username},options};
    }
    async function previewFilter(input) {
        const config=configured();
        const definition=filterSchema.validateFilter(input?.definition);
        const data=await request('POST','/api/Series/v2?PageNumber=1&PageSize=20',definition,config);
        const rows=Array.isArray(data)?data:Array.isArray(data?.items)?data.items:Array.isArray(data?.result)?data.result:[];
        return {items:rows.slice(0,20).map(row=>({id:positiveId(row.id),name:String(row.name||row.originalName||'')})),count:rows.length};
    }
    async function filterOperation(action, values = {}) {
        const config = configured(), account = await identity(config);
        writable(account);
        const current = await filters(config), source = current.find(row => row.id === positiveId(values.id));
        if (!source) throw new Error('Filter not owned by this Kavita account.');
        let result;
        if (action === 'rename') {
            const name = cleanName(values.name);
            if (current.some(row => row.id !== source.id && normalize(row.name) === normalize(name))) throw new Error('A filter with that name exists.');
            await request('POST', `/api/Filter/rename?filterId=${source.id}&name=${encodeURIComponent(name)}`, {}, config);
            result = { name };
        } else if (action === 'duplicate') {
            const name = cleanName(values.name);
            if (current.some(row => normalize(row.name) === normalize(name))) throw new Error('A filter with that name exists.');
            if (source.entityType !== 0 || !source.encoded) throw new Error('Only native Series filters can be duplicated in this version.');
            const decoded = await request('POST', '/api/Filter/decode', { encodedFilter: source.encoded }, config);
            if (!isObject(decoded) || Number(decoded.entityType) !== 0) throw new Error('Kavita returned an unexpected filter definition.');
            await request('POST', '/api/Filter/update/series', { ...decoded, id:0, name }, config);
            result = { name };
        } else if (action === 'delete') {
            if (values.confirmName !== source.name) throw new Error('Confirm the exact filter name.');
            await request('DELETE', `/api/Filter?filterId=${source.id}`, undefined, config);
            result = { deleted: true };
        } else throw new Error('Unknown filter operation.');
        const verified=await filters(config);
        if (action==='delete' && verified.some(row=>row.id===source.id)) throw new Error('Kavita did not confirm filter deletion.');
        if (action==='rename' && verified.find(row=>row.id===source.id)?.name !== result.name) throw new Error('Kavita did not confirm filter renaming.');
        if (action==='duplicate' && !verified.some(row=>normalize(row.name)===normalize(result.name) && row.id!==source.id)) throw new Error('Kavita did not confirm the copied filter.');
        record({ category:'integration', action:'curator_filter_' + action, origin:'manual', summary:`Curator ${action} Smart Filter ${source.name}.`, details:{accountId:account.id} });
        return result;
    }
    async function filterPreview(id) { return filterDetails(id); }
    const streamPath = type => type === 'dashboard' ? 'dashboard' : type === 'sidebar' ? 'sidenav' : (()=>{throw new Error('Unknown layout.');})();
    async function layout(type, config = configured()) {
        const data = await request('GET', `/api/Stream/${streamPath(type)}?visibleOnly=false`, undefined, config);
        if (!Array.isArray(data)) throw new Error('Kavita returned an unexpected layout.');
        return data.map(row => ({ ...row, id:positiveId(row.id) })).filter(row=>row.id);
    }
    async function layoutOperation(type, action, input = {}) {
        const config = configured(), account = await identity(config), path = streamPath(type);
        writable(account);
        const items = (await layout(type,config)).sort((a,b)=>Number(a.order)-Number(b.order));
        let output;
        if (action === 'add') {
            const id = positiveId(input.filterId);
            if (!(await filters(config)).some(row => row.id === id)) throw new Error('Filter is not owned by this account.');
            if (items.some(row => Number(row.smartFilterId || row.smartFilter?.id || 0) === id)) throw new Error('Filter is already in this layout.');
            await request('POST', `/api/Stream/add-${path === 'dashboard' ? 'dashboard' : 'sidenav'}-stream?smartFilterId=${id}`, {}, config);
            output={ added:id };
        } else {
            const index = items.findIndex(row => row.id === positiveId(input.id));
            if (index < 0) throw new Error('The layout entry changed. Refresh and try again.');
            const current = items[index];
            if (action === 'visibility') {
                await request('POST', `/api/Stream/update-${path}-stream`, { ...current, visible:Boolean(input.visible) }, config);
                output={ visible:Boolean(input.visible) };
            } else if (action === 'move') {
                const delta = input.direction === 'up' ? -1 : input.direction === 'down' ? 1 : 0;
                if (!delta || index + delta < 0 || index + delta >= items.length) throw new Error('Cannot move this entry in that direction.');
                if (!Number.isSafeInteger(Number(current.order)) || !Number.isSafeInteger(Number(items[index+delta].order))) throw new Error('Kavita did not supply valid stream order values.');
                await request('POST', `/api/Stream/update-${path}-position`, {
                    streamName: String(current.name || current.streamName || ''), id:current.id,
                    fromPosition: Number(current.order), toPosition:Number(items[index + delta].order), positionIncludesInvisible:true
                }, config);
                output={ moved:delta };
            } else if (action === 'remove') {
                const smartId = positiveId(current.smartFilterId || current.smartFilter?.id);
                if (!smartId) throw new Error('Only Smart Filter placements can be removed.');
                await request('DELETE', `/api/Stream/smart-filter-${path === 'dashboard' ? 'dashboard' : 'side-nav'}-stream?${path === 'dashboard' ? 'dashboardStreamId' : 'sideNavStreamId'}=${current.id}`, undefined, config);
                output={ removed:true };
            } else throw new Error('Unknown layout operation.');
        }
        const after=await layout(type, config);
        if (action==='visibility' && after.find(row=>row.id===positiveId(input.id))?.visible!==Boolean(input.visible)) throw new Error('Kavita did not confirm the visibility change.');
        if (action==='remove' && after.some(row=>row.id===positiveId(input.id))) throw new Error('Kavita did not confirm placement removal.');
        if (action==='add' && !after.some(row=>Number(row.smartFilterId || row.smartFilter?.id || 0)===positiveId(input.filterId))) throw new Error('Kavita did not confirm the new placement.');
        record({category:'integration',action:'curator_layout_'+action,origin:'manual',summary:`Curator updated ${type} placement.`,details:{accountId:account.id}});
        return {result:output,items:after};
    }
    function healthFingerprint(health) {
        return crypto.createHash('sha256').update(JSON.stringify((health.series||[])
            .filter(row=>row&&row.scanned===true)
            .map(row=>[String(row.series),Number(row.missingCount)||0,Number(row.brokenCount)||0])
            .sort((a,b)=>a[0].localeCompare(b[0])))).digest('hex');
    }
    async function healthCollectionPreview(kind, selections={}) {
        if (!['gaps','broken'].includes(kind)) throw new Error('Choose a valid library health collection.');
        if (typeof getHealthSeries !== 'function') throw new Error('PanelKeeper library health information is unavailable.');
        const health = await getHealthSeries();
        if (!health || health.available !== true || !Array.isArray(health.series)) {
            throw new Error('Library inventory is unavailable. Check the library path and rescan the inventory first.');
        }
        const matching = health.series.filter(item => item && item.scanned === true &&
            (kind === 'gaps' ? Number(item.missingCount) > 0 : Number(item.brokenCount) > 0));
        if (matching.length > 1000) throw new Error('More than 1,000 series match. Narrowing or batch review is needed before creating a collection.');
        const name = kind === 'gaps' ? 'Series With Gaps' : 'Series With Broken CBZs';
        const data = {schema:'panelkeeper-curator-collections/v1', collections:[{
            name, series:matching.map((row,index)=>({key:String(index+1), title:row.series}))
        }]};
        const preview = await previewImport(data,selections);
        const plan=plans.get(preview.planId),group=plan.groups[0];
        const desired=new Set(group.rows.map(row=>row.selectedId).filter(Boolean));
        group.removals=group.beforeIds.filter(id=>!desired.has(id));
        group.desiredCount=desired.size;
        plan.mode='health_replace';
        plan.healthKind=kind;
        plan.healthFingerprint=healthFingerprint(health);
        preview.mode='health_replace';
        preview.groups[0].removals=[...group.removals];
        preview.groups[0].desiredCount=desired.size;
        return {data,preview,sourceCount:matching.length,generatedAt:health.generatedAt};
    }
    async function presetContext() {
        if (!presetStore) throw new Error('Curator preset storage is not configured.');
        const config=configured(), account=await identity(config);
        const scope=crypto.createHash('sha256').update('curator-presets/v1\0'+config.baseUrl+'\0'+String(account.id)).digest('hex');
        return {config,account,scope};
    }
    async function presetList() {
        const {scope}=await presetContext();
        return presetStore.list(scope);
    }
    async function presetGet(id) {
        const {scope}=await presetContext();
        const row=presetStore.get(scope,String(id));
        if (!row) throw new Error('Preset not found for this connected account.');
        return row;
    }
    async function presetCapture(input={}) {
        const {scope,config,account}=await presetContext();
        const id=positiveId(input.filterId);
        if(!id||input.filterIds||input.collectionIds)throw new Error('Choose one Series Smart Filter to save as a preset.');
        const owned=await filters(config),source=owned.find(row=>row.id===id&&row.entityType===0);
        if(!source)throw new Error('The selected Series Smart Filter is not owned by this account.');
        const details=await filterDetails(id,config);
        const filter=validateSingleFilter(await portableDefinition({...details.definition,name:details.name},details.options,config));
        const confirmed=await identity(config);
        if(confirmed.id!==account.id)throw new Error('The Kavita account changed while saving the preset. Try again.');
        const saved=presetStore.save(scope,filter);
        record({category:'integration',action:'curator_preset_save',origin:'manual',summary:`Curator saved Smart Filter preset ${saved.name}.`,details:{accountId:account.id,filterId:id}});
        return {id:saved.id,name:saved.name};
    }
    async function presetImport(input={}) {
        const {scope,account}=await presetContext();
        let data=normalizePresetImport(input.bundle);
        if(typeof input.name==='string'&&input.name.trim())data=validateSingleFilter({...data,name:input.name.trim()});
        const saved=presetStore.save(scope,data);
        record({category:'integration',action:'curator_preset_import',origin:'manual',summary:`Curator imported Smart Filter preset ${saved.name}.`,details:{accountId:account.id}});
        return {id:saved.id,name:saved.name};
    }
    async function presetRename(id,name) {
        const {scope,account}=await presetContext();
        const row=presetStore.get(scope,String(id));
        if(!row)throw new Error('Preset not found for this connected account.');
        const saved=presetStore.save(scope,{...row.filter,name},String(id));
        record({category:'integration',action:'curator_preset_rename',origin:'manual',summary:`Curator renamed preset to ${saved.name}.`,details:{accountId:account.id}});
        return {id:saved.id,name:saved.name};
    }
    async function presetDelete(id) {
        const {scope,account}=await presetContext();
        const row=presetStore.get(scope,String(id));
        if(!row)throw new Error('Preset not found for this connected account.');
        presetStore.delete(scope,String(id));
        record({category:'integration',action:'curator_preset_delete',origin:'manual',summary:`Curator deleted saved preset ${row.name}.`,details:{accountId:account.id}});
        return {deleted:true};
    }
    async function presetLegacyList(){const {scope}=await presetContext();return presetStore.legacyList(scope);}
    async function presetLegacyGet(id){const {scope}=await presetContext();const row=presetStore.legacyGet(scope,String(id));if(!row)throw new Error('Legacy preset bundle not found for this account.');return row;}
    async function exportCollections() {
        const config=configured();
        const owned=await collections(config);
        const groups=[];
        for (const row of owned) {
            const series=await allMembers(row.id,config);
            groups.push({name:row.title,series:series.map(item=>({title:item.name,aliases:[],libraryName:item.libraryName}))});
        }
        return {schema:'panelkeeper-curator-collections/v1',collections:groups};
    }
    return { status, collections, getCollection, searchSeries, previewImport, applyImport, collectionUpdate, previewCollectionReorganization, applyCollectionReorganization,
        filters, filterOperation, filterPreview, filterOptions, saveFilter, exportFilter, shareDraft, importFilter, previewFilter, layout, layoutOperation, exportCollections, parseImport, presetList, presetGet, presetCapture, presetImport, presetRename, presetDelete, presetLegacyList, presetLegacyGet, healthCollectionPreview };
}

module.exports = { createCuratorService, parseImport, normalize };
