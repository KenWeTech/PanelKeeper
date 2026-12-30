'use strict';

const schema=require('./curator-filter-schema');
const RULE_KEYS=new Set(['field','comparison','value']);
const GROUP_HINTS=new Set(['groups','group','children','clauses','items','operator','rules','subgroups']);
function inspect(definition) {
    if(!definition || typeof definition!=='object' || Array.isArray(definition) || Number(definition.entityType)!==0)
        return {editable:false,reason:'This native filter type is not supported by the Series editor.'};
    if(Object.keys(definition).some(key=>GROUP_HINTS.has(key)))
        return {editable:false,reason:'This filter contains native rule groups or a newer rule structure. It is preserved in Kavita, but cannot yet be edited safely here.'};
    if(Object.keys(definition).some(key=>!['id','name','entityType','combination','statements','sortOptions','limitTo'].includes(key)))
        return {editable:false,reason:'Kavita returned native filter properties not yet supported by this editor.'};
    if(!definition.sortOptions || typeof definition.sortOptions!=='object' || Array.isArray(definition.sortOptions))
        return {editable:false,reason:'Kavita did not supply a supported native sort definition. This filter is preserved as read-only.'};
    if(!Array.isArray(definition.statements) || !definition.statements.length || definition.statements.length>40)
        return {editable:false,reason:'Kavita returned a rule structure the current Series editor cannot safely edit.'};
    for(const [index,row] of definition.statements.entries()) {
        if(!row || typeof row!=='object' || Array.isArray(row) || Object.keys(row).some(key=>!RULE_KEYS.has(key)) ||
            (row.value!=null && typeof row.value!=='string' && typeof row.value!=='number' && typeof row.value!=='boolean'))
            return {editable:false,reason:`Rule ${index+1} contains native attributes or grouped values that the editor cannot safely preserve.`};
        const field=Number(row.field),comparison=Number(row.comparison);
        const type=schema.fieldType(field),options=schema.clientSchema().fields.find(f=>f.id===field);
        if(type==='unknown' || !options?.operators?.includes(comparison))
            return {editable:false,reason:`Rule ${index+1} uses a field or comparison that is not yet supported by this editor.`};
    }
    if(definition.sortOptions && (typeof definition.sortOptions!=='object'||Array.isArray(definition.sortOptions)||
        Object.keys(definition.sortOptions).some(key=>!['sortField','isAscending'].includes(key))))
        return {editable:false,reason:'Kavita returned newer sorting options that the editor cannot safely preserve.'};
    if(typeof definition.sortOptions.isAscending!=='boolean' ||
        !schema.clientSchema().sorts.some(sort=>sort.id===Number(definition.sortOptions.sortField)))
        return {editable:false,reason:'Kavita uses a sorting option this editor cannot safely preserve.'};
    return {editable:true,reason:''};
}
function projected(definition) {
    return {
        entityType:Number(definition.entityType), combination:Number(definition.combination), limitTo:Number(definition.limitTo||0),
        sortOptions:{sortField:Number(definition.sortOptions?.sortField||1),isAscending:definition.sortOptions?.isAscending!==false},
        statements:definition.statements.map(row=>({field:Number(row.field),comparison:Number(row.comparison),value:String(row.value??'')}))
    };
}
function equivalent(a,b) {
    if(!inspect(a).editable||!inspect(b).editable)return false;
    return JSON.stringify(projected(a))===JSON.stringify(projected(b));
}
module.exports={inspect,equivalent};
