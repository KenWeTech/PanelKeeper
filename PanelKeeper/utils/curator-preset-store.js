'use strict';
const crypto = require('node:crypto');
const filterSchema = require('./curator-filter-schema');
const SCHEMA = 'panelkeeper-curator-preset/v1';
function cleanTitle(value) {
    const name = String(value ?? '').trim();
    if (!name || name.length > 120 || /[\x00-\x1f]/.test(name)) throw new Error('Preset name must contain 1–120 characters.');
    return name;
}
function validatePreset(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || input.schema !== SCHEMA) throw new Error('Choose a supported Curator preset JSON file.');
    const name = cleanTitle(input.name);
    if (!Array.isArray(input.smart_filters) || !Array.isArray(input.collections) || input.smart_filters.length > 40 || input.collections.length > 50 || !(input.smart_filters.length + input.collections.length)) throw new Error('Preset must contain 1–40 Smart Filters or 1–50 collections.');
    const filterNames = new Set(), collectionNames = new Set();
    const smart_filters = input.smart_filters.map((entry) => {
        if (!entry || !['panelkeeper-curator-smart-filter/v1','panelkeeper-curator-smart-filter/v2'].includes(entry.schema) || entry.kind !== 'series') throw new Error('A preset Smart Filter has an unsupported format.');
        const title = cleanTitle(entry.name), key = title.normalize('NFKC').toLowerCase();
        if (filterNames.has(key)) throw new Error('Preset contains duplicate Smart Filter names.');
        filterNames.add(key);
        if (!Array.isArray(entry.rules) || !entry.rules.length || entry.rules.length > 40 || !['all','any'].includes(entry.match)) throw new Error('Preset Smart Filter rules are invalid.');
        const options = filterSchema.clientSchema();
        const names = options.fields.map(row => row.key), operators=options.operators.map(row => row.key);
        const rules = entry.rules.map(row => {
            if (!row || !names.includes(row.field) || !operators.includes(row.comparison)) throw new Error('Preset contains an unsupported Smart Filter field or comparison.');
            const data={field:row.field,comparison:row.comparison};
            const field=options.fields.find(item=>item.key===row.field);
            if (Array.isArray(row.names)) {
                if (!['collection','library'].includes(field.type)) throw new Error('Named references are only valid for collections and libraries.');
                if (row.names.length > 40 || row.names.some(v=>v!==null && (typeof v!=='string' || v.length>160))) throw new Error('Preset contains invalid collection or library names.');
                data.names=row.names.map(v=>v===null?null:String(v));
            } else if (row.unmapped===true) data.unmapped=true;
            else if (typeof row.value==='string' && row.value.length<=800) {
                if ((['reference','collection','library'].includes(field.type) || ['Path','FilePath'].includes(row.field)) && !['IsEmpty','IsNotEmpty'].includes(row.comparison)) throw new Error('Server-local references and paths cannot be saved in portable presets.');
                data.value=row.value;
            }
            else throw new Error('Preset Smart Filter rule is missing a valid value.');
            return data;
        });
        const sort=entry.sort||{};
        if (!options.sorts.some(row=>row.key===sort.field)|| !['ascending','descending'].includes(sort.direction)) throw new Error('Preset Smart Filter sort is invalid.');
        const limit=Number(entry.limit??0);
        if (!Number.isSafeInteger(limit)||limit<0||limit>100000) throw new Error('Preset Smart Filter limit is invalid.');
        const rawPlacements=entry.placements||{};
        const placements={};
        for (const kind of ['dashboard','sidebar']) {
            const value=rawPlacements[kind];
            if (value && typeof value==='object' && value.present===true) placements[kind]={present:true,visible:value.visible===true};
        }
        const sourceKavitaVersion=typeof entry.sourceKavitaVersion==='string'&&/^[0-9]+\.[0-9]+\.[0-9]+(?:[.\-+][a-zA-Z0-9.]+)?$/.test(entry.sourceKavitaVersion)?entry.sourceKavitaVersion:undefined;
        return {schema:entry.schema,kind:'series',name:title,match:entry.match,sort:{field:sort.field,direction:sort.direction},limit,rules,placements,...(sourceKavitaVersion?{sourceKavitaVersion}:{})};
    });
    const collections=input.collections.map(entry=>{
        if (!entry || !Array.isArray(entry.series)) throw new Error('Preset collection has invalid series.');
        const title=cleanTitle(entry.name),key=title.normalize('NFKC').toLowerCase();
        if (collectionNames.has(key)) throw new Error('Preset contains duplicate collection names.');
        collectionNames.add(key);
        if (!entry.series.length || entry.series.length>10000) throw new Error('Preset collection must have 1–10,000 series.');
        const seen=new Set();
        const series=entry.series.map((row,index)=>{
            if (typeof row==='string') row={title:row};
            if (!row || typeof row.title!=='string') throw new Error('Preset series title is missing.');
            const title=cleanTitle(row.title);
            const key=String(row.key??index+1);
            if (!key || key.length>200 || /[\x00-\x1f]/.test(key) || seen.has(key)) throw new Error('Preset collection contains a duplicate or invalid series key.');
            seen.add(key);
            const aliases=Array.isArray(row.aliases)?row.aliases.slice(0,5).map(cleanTitle):[];
            const libraryName=typeof row.libraryName==='string'?row.libraryName.slice(0,160):'';
            return {key,title,aliases,libraryName};
        });
        return {name:title,series};
    });
    const value={schema:SCHEMA,name,smart_filters,collections};
    if (Buffer.byteLength(JSON.stringify(value),'utf8')>1000000) throw new Error('Preset exceeds the 1 MB limit.');
    return value;
}
const FILTER_SCHEMA = 'panelkeeper-curator-smart-filter/v2';
function validateSingleFilter(input) {
    if (!input || !['panelkeeper-curator-smart-filter/v1',FILTER_SCHEMA].includes(input.schema) || input.kind!=='series') throw new Error('Paste an individual Curator Smart Filter JSON export. Collection imports belong in Import & Export.');
    const validated=validatePreset({schema:SCHEMA,name:input.name,smart_filters:[input],collections:[]});
    const {placements,...portable}=validated.smart_filters[0];
    return portable;
}
function singleFromStored(input) {
    if (['panelkeeper-curator-smart-filter/v1',FILTER_SCHEMA].includes(input?.schema)) return validateSingleFilter(input);
    if (input?.schema===SCHEMA && Array.isArray(input.smart_filters) && input.smart_filters.length===1 && Array.isArray(input.collections) && input.collections.length===0) {
        return validateSingleFilter({...input.smart_filters[0],name:input.name || input.smart_filters[0].name});
    }
    return null;
}
function normalizePresetImport(input) {
    const one=singleFromStored(input);
    if(one)return one;
    throw new Error('Paste one Curator Smart Filter JSON export. Collection JSON, CSV, TXT and Paperback files belong in Import & Export.');
}
function createPresetStore(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS curator_presets (
        id TEXT PRIMARY KEY, account_scope TEXT NOT NULL, name TEXT NOT NULL,
        data_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    ); CREATE INDEX IF NOT EXISTS idx_curator_presets_scope ON curator_presets(account_scope);`);
    const list=db.prepare('SELECT id,name,created_at,updated_at,data_json FROM curator_presets WHERE account_scope=? ORDER BY name COLLATE NOCASE, id');
    const get=db.prepare('SELECT * FROM curator_presets WHERE account_scope=? AND id=?');
    const insert=db.prepare('INSERT INTO curator_presets(id,account_scope,name,data_json,created_at,updated_at) VALUES(?,?,?,?,?,?)');
    const update=db.prepare('UPDATE curator_presets SET name=?,data_json=?,updated_at=? WHERE account_scope=? AND id=?');
    const del=db.prepare('DELETE FROM curator_presets WHERE account_scope=? AND id=?');
    function scope(value) {
        if (!/^[a-f0-9]{64}$/.test(value||'')) throw new Error('Invalid connected account scope.');
        return value;
    }
    function classify(row) {
        const raw=JSON.parse(row.data_json);
        const filter=singleFromStored(raw);
        return {id:row.id,name:row.name,createdAt:row.created_at,updatedAt:row.updated_at,
            ...(filter?{filter}:{legacy:true})};
    }
    return {
        list(accountScope){return list.all(scope(accountScope)).map(classify).filter(row=>!!row.filter).map(({filter,...row})=>({...row,rules:filter.rules.length}));},
        legacyList(accountScope){return list.all(scope(accountScope)).map(classify).filter(row=>row.legacy).map(({legacy,...row})=>({...row,legacy:true}));},
        legacyGet(accountScope,id){const row=get.get(scope(accountScope),String(id));if(!row)return null;const saved=classify(row);return saved.legacy?{...saved,bundle:JSON.parse(row.data_json)}:null;},
        get(accountScope,id){const row=get.get(scope(accountScope),String(id));if(!row)return null;const saved=classify(row);return saved.filter?saved:null;},
        save(accountScope,input,id=''){
            const key=scope(accountScope), filter=validateSingleFilter(input), existing=id?get.get(key,String(id)):null;
            if(id&&!existing)throw new Error('Preset not found for this account.');
            if(existing&&!singleFromStored(JSON.parse(existing.data_json)))throw new Error('Legacy bundles cannot be edited as individual presets. Export them from Import & Export.');
            if(list.all(key).some(row=>row.id!==id&&singleFromStored(JSON.parse(row.data_json))&&row.name.normalize('NFKC').toLowerCase()===filter.name.normalize('NFKC').toLowerCase()))throw new Error('A saved preset already has this name.');
            if(!existing && list.all(key).length>=200)throw new Error('Maximum 200 saved records per account.');
            const time=new Date().toISOString(), data=JSON.stringify(filter);
            if(existing)update.run(filter.name,data,time,key,id);
            else{id=crypto.randomUUID();insert.run(id,key,filter.name,data,time,time);}
            return this.get(key,id);
        },
        delete(accountScope,id){const key=scope(accountScope);return this.get(key,id)?del.run(key,String(id)).changes===1:false;}
    };
}
module.exports={SCHEMA,FILTER_SCHEMA,validatePreset,validateSingleFilter,normalizePresetImport,createPresetStore};
