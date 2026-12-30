'use strict';

const FIELD_NAMES = [
    'Summary','Series Name','Publication Status','Languages','Age Rating','My Rating','Tags','Collections',
    'Translators','Characters','Publisher','Editor','Cover Artist','Letterer','Colorist','Inker','Penciller',
    'Writers','Genres','Libraries','Read Progress','Formats','Release Year','Time to Read','Series Path','File Path',
    'Want to Read','Last Reading Date','Average Rating','Imprint','Team','Location','Days Since Read',
    'File Size','Collapse Related Series'
];
const FIELD_KEYS = [
    'Summary','SeriesName','PublicationStatus','Languages','AgeRating','UserRating','Tags','CollectionTags',
    'Translators','Characters','Publisher','Editor','CoverArtist','Letterer','Colorist','Inker','Penciller',
    'Writers','Genres','Libraries','ReadProgress','Formats','ReleaseYear','ReadTime','Path','FilePath',
    'WantToRead','ReadingDate','AverageRating','Imprint','Team','Location','ReadLast','FileSize',
    'CollapseSeriesRelationships'
];
const SORT_NAMES = ['Sort Name','Date Created','Date Modified','Last Chapter Added','Time to Read',
    'Release Year','Reading Progress','Average Rating','Random','My Rating','Unread Chapters'];
const SORT_KEYS = ['SortName','CreatedDate','LastModifiedDate','LastChapterAdded','TimeToRead','ReleaseYear',
    'ReadProgress','AverageRating','Random','UserRating','UnreadChapterCount'];
const COMPARISONS = [
    ['Equal','Is'],['GreaterThan','Greater Than'],['GreaterThanEqual','At Least'],['LessThan','Less Than'],
    ['LessThanEqual','At Most'],['Contains','Contains Any'],['MustContains','Contains All'],
    ['Matches','Matches'],['NotContains','Contains None'],['NotEqual','Is Not'],
    ['BeginsWith','Begins With'],['EndsWith','Ends With'],['IsBefore','Before'],['IsAfter','After'],
    ['IsInLast','Within Last'],['IsNotInLast','Not Within Last'],['IsEmpty','Is Empty'],['IsNotEmpty','Is Not Empty']
].map(([key,label],id)=>({id,key,label}));
const STRING_FIELDS = new Set([0,1,24,25]);
const NUMBER_FIELDS = new Set([5,20,22,23,28,32,33]);
const BOOL_FIELDS = new Set([26,34]);
const DATE_FIELDS = new Set([27]);
const COLLECTION_FIELDS = new Set([7]);
const LIBRARY_FIELDS = new Set([19]);
const ID_FIELDS = new Set(FIELD_KEYS.map((_,i)=>i).filter(i=>!STRING_FIELDS.has(i)&&!NUMBER_FIELDS.has(i)&&!BOOL_FIELDS.has(i)&&!DATE_FIELDS.has(i)));
const OPERATORS = {
    text: [0,9,7,10,11,16,17], number:[0,9,1,2,3,4,16,17],
    boolean:[0,9], date:[0,9,12,13,14,15,16,17],
    collection:[0,9,5,6,8], library:[0,9,5,6,8], reference:[0,9,5,6,8,16,17]
};
function fieldType(id) {
    if(STRING_FIELDS.has(id))return 'text';
    if(NUMBER_FIELDS.has(id))return 'number';
    if(BOOL_FIELDS.has(id))return 'boolean';
    if(DATE_FIELDS.has(id))return 'date';
    if(COLLECTION_FIELDS.has(id))return 'collection';
    if(LIBRARY_FIELDS.has(id))return 'library';
    return ID_FIELDS.has(id)?'reference':'unknown';
}
function idForKey(key,keys) {return keys.indexOf(String(key||''));}
function clientSchema(collections=[],libraries=[]) {
    return {fields:FIELD_NAMES.map((name,id)=>({id,key:FIELD_KEYS[id],name,type:fieldType(id),operators:OPERATORS[fieldType(id)]||[]})),
        operators:COMPARISONS,sorts:SORT_NAMES.map((name,i)=>({id:i+1,key:SORT_KEYS[i],name})),
        collections:collections.map(c=>({id:Number(c.id),name:String(c.title||c.name||'')})),
        libraries:libraries.map(c=>({id:Number(c.id),name:String(c.name||'')}))};
}
function validISODate(value){
    const match=/^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?(?:Z|[+-]\d{2}:\d{2}))?$/.exec(value);
    if(!match)return false;
    if(match[0].includes('T')&&!Number.isFinite(Date.parse(value)))return false;
    const year=Number(match[1]),month=Number(match[2]),day=Number(match[3]);
    const date=new Date(Date.UTC(year,month-1,day));
    return date.getUTCFullYear()===year&&date.getUTCMonth()===month-1&&date.getUTCDate()===day;
}
function validateValue(field,comparison,value,index){
    const type=fieldType(field),needed=![16,17].includes(comparison);
    if(!needed)return;
    if(type==='date'){
        if([14,15].includes(comparison)){
            if(!/^\d+$/.test(value)||Number(value)<1||Number(value)>365000)
                throw new Error(`Rule ${index+1} needs a whole number of days (1–365000).`);
        } else if(!validISODate(value))throw new Error(`Rule ${index+1} needs a valid date (YYYY-MM-DD).`);
    }
    if(type==='number'){
        if(!Number.isFinite(Number(value)))throw new Error(`Rule ${index+1} needs a number.`);
        const n=Number(value);
        if([5,20,28].includes(field)&&(n<0||n>100))throw new Error(`Rule ${index+1} needs a percentage from 0 to 100.`);
        if([22,32].includes(field)&&(!Number.isSafeInteger(n)||n<0))throw new Error(`Rule ${index+1} needs a non-negative whole number of ${field===32?'days':'years'}.`);
        if(field===23&&n<0)throw new Error(`Rule ${index+1} needs a non-negative reading time.`);
    }
}
function validateFilter(definition,{allowUnmapped=false}={}) {
    if(!definition||typeof definition!=='object'||Array.isArray(definition)||Number(definition.entityType)!==0)throw new Error('Only Kavita Series Smart Filters are editable here.');
    if(['groups','group','children','clauses','items','rules','subgroups'].some(key=>Object.hasOwn(definition,key)))throw new Error('This native filter contains grouped or unfamiliar rules. Inspect it in Kavita rather than overwriting its structure.');
    if(!Array.isArray(definition.statements)||!definition.statements.length||definition.statements.length>40)throw new Error('Choose between 1 and 40 rules.');
    if(![0,1].includes(Number(definition.combination)))throw new Error('Choose All or Any for rule matching.');
    if(definition.sortOptions && (!SORT_NAMES[Number(definition.sortOptions.sortField)-1]||typeof definition.sortOptions.isAscending!=='boolean'))throw new Error('Choose a valid sort order.');
    const limit=Number(definition.limitTo||0);
    if(!Number.isSafeInteger(limit)||limit<0||limit>100000)throw new Error('Enter a valid limit between 0 and 100,000.');
    const statements=definition.statements.map((row,index)=>{
        if(!row||typeof row!=='object'||Array.isArray(row)||Object.keys(row).some(key=>!['field','comparison','value'].includes(key))|| (row.value!=null&&typeof row.value==='object'))throw new Error(`Rule ${index+1} has native attributes that Curator cannot safely edit.`);
        const field=Number(row?.field),comparison=Number(row?.comparison),type=fieldType(field),value=String(row?.value??'').trim();
        if(type==='unknown')throw new Error(`Rule ${index+1} uses a field this Curator version cannot safely edit.`);
        if(!(OPERATORS[type]||[]).includes(comparison))throw new Error(`Rule ${index+1}: the comparison is not valid for ${FIELD_NAMES[field]}.`);
        if(value.length>800)throw new Error(`Rule ${index+1} is too long.`);
        if(![16,17].includes(comparison)&&!value)throw new Error(`Rule ${index+1} needs a value.`);
        if(type==='boolean'&&!['true','false'].includes(value.toLowerCase()))throw new Error(`Rule ${index+1} needs Yes or No.`);
        validateValue(field,comparison,value,index);
        if(type==='reference'||type==='library'||type==='collection') {
            if(!allowUnmapped && ![16,17].includes(comparison) && !/^\d+(,\d+)*$/.test(value.replace(/\s/g,'')))throw new Error(`Rule ${index+1} needs validated destination IDs.`);
        }
        return {field,comparison,value};
    });
    return {...definition,entityType:0,statements,combination:Number(definition.combination),limitTo:limit,
        sortOptions:definition.sortOptions||{sortField:1,isAscending:true}};
}
function readableStatement(row,lists={}) {
    const field=Number(row?.field),type=fieldType(field),comparison=Number(row?.comparison),value=String(row?.value??'');
    const label=FIELD_NAMES[field]||`Unknown field (${row?.field})`;
    const op=COMPARISONS[comparison]?.label||`Comparison ${row?.comparison}`;
    let display=value;
    if(type==='boolean')display=value==='true'?'Yes':value==='false'?'No':value;
    if((field===32||(type==='date'&&[14,15].includes(comparison)))&&/^\d+$/.test(value))display=value+' days';
    if(type==='collection'||type==='library') {
        const options=type==='collection'?lists.collections:lists.libraries;
        display=value.split(',').map(key=>options?.find(x=>String(x.id)===key.trim())?.name||`${type==='collection'?'Collection':'Library'} #${key.trim()} (unmatched)`).join(', ');
    }
    return {field,label,operator:op,value:display,type,unmapped: type==='reference'||((type==='collection'||type==='library')&&display.includes('(unmatched)'))};
}
function portableFromDefinition(definition,lookups) {
    const safe=validateFilter(definition);
    return {schema:'panelkeeper-curator-smart-filter/v1',kind:'series',name:String(safe.name||''),match:safe.combination===1?'all':'any',
        sort:{field:SORT_KEYS[safe.sortOptions.sortField-1],direction:safe.sortOptions.isAscending?'ascending':'descending'},limit:safe.limitTo,
        rules:safe.statements.map(row=>{
            const type=fieldType(row.field);
            const data={field:FIELD_KEYS[row.field],comparison:COMPARISONS[row.comparison].key,value:row.value};
            if((type==='collection'||type==='library')&&![16,17].includes(row.comparison)){
                const lookup=type==='collection'?lookups.collections:lookups.libraries;
                data.names=row.value.split(',').map(id=>lookup?.find(x=>String(x.id)===id.trim())?.name||null);
                delete data.value;
            } else if(type==='reference'||row.field===24||row.field===25){
                data.unmapped=true;delete data.value;
            }
            return data;
        })};
}
function definitionFromPortable(input,lookups) {
    if(!input||!['panelkeeper-curator-smart-filter/v1','panelkeeper-curator-smart-filter/v2'].includes(input.schema)||input.kind!=='series'||!['all','any'].includes(input.match)||!Array.isArray(input.rules)||!input.rules.length||input.rules.length>40)throw new Error('Paste a valid Curator Series Smart Filter export.');
    const issues=[];
    const statements=input.rules.map((rule,index)=>{
        const field=idForKey(rule.field,FIELD_KEYS),comparison=idForKey(rule.comparison,COMPARISONS.map(c=>c.key)),type=fieldType(field);
        let value=String(rule.value??'');
        if((type==='collection'||type==='library')&&![16,17].includes(comparison)){
            const list=type==='collection'?lookups.collections:lookups.libraries;
            const names=rule.names;
            const matches=Array.isArray(names)?names.map(name=>name?list.filter(item=>String(item.name).normalize('NFKC').toLowerCase()===String(name).normalize('NFKC').toLowerCase()):[]):[];
            if(!matches.length||matches.some(results=>results.length!==1)) {issues.push(`Rule ${index+1}: choose a valid ${type} in this account.`);value='';}
            else value=matches.map(results=>results[0].id).join(',');
        }else if((type==='reference'||field===24||field===25) && ![16,17].includes(comparison)) {issues.push(`Rule ${index+1}: select a destination-specific value for ${FIELD_NAMES[field]}.`);value='';}
        return {field,comparison,value};
    });
    const sortField=idForKey(input.sort?.field,SORT_KEYS)+1;
    const definition={id:0,entityType:0,name:String(input.name||''),statements,
        combination:input.match==='any'?0:1,sortOptions:{sortField,isAscending:input.sort?.direction!=='descending'},limitTo:Number(input.limit||0)};
    if(sortField<=0)issues.push('Choose a valid sort order.');
    if(statements.some(s=>fieldType(s.field)==='unknown'||s.comparison<0))issues.push('Unknown field or comparison; review every rule.');
    return {definition,issues};
}
module.exports={clientSchema,fieldType,validISODate,validateFilter,readableStatement,portableFromDefinition,definitionFromPortable,FIELD_KEYS,FIELD_NAMES,COMPARISONS};
