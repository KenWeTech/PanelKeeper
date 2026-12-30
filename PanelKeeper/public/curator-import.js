'use strict';

(function(root, build) {
    const parser=build();
    if(typeof module==='object' && module.exports)module.exports=parser;
    if(root)root.CuratorCollectionImport=parser;
})(typeof window!=='undefined'?window:null,function(){
    function csvRows(raw){
        const rows=[];let row=[],field='',quoted=false,afterQuote=false,started=false;
        const push=()=>{row.push(field);if(row.some(value=>value.trim()))rows.push(row);row=[];field='';quoted=false;afterQuote=false;started=false;};
        for(let i=0;i<raw.length;i++){
            const char=raw[i];
            if(quoted){
                if(char==='"'){
                    if(raw[i+1]==='"'){field+='"';i++;}else{quoted=false;afterQuote=true;}
                }else field+=char;
            }else if(char==='"'&&!started&&!afterQuote){quoted=true;started=true;}
            else if(char===','){row.push(field);field='';started=false;afterQuote=false;}
            else if(char==='\n'||char==='\r'){
                if(char==='\r'&&raw[i+1]==='\n')i++;
                push();
            }else if(afterQuote&&char!==' '&&char!=='\t')throw new Error('Invalid CSV quotation.');
            else if(char==='"')throw new Error('Invalid CSV quotation.');
            else{field+=char;started=true;}
        }
        if(quoted)throw new Error('CSV contains an unclosed quotation.');
        if(field||row.length)push();
        return rows;
    }
    function parseText(raw,format){
        if(typeof raw!=='string'||raw.length>1500000)throw new Error('Import file exceeds the 1.5 MB limit.');
        if(format==='json'){
            try{return JSON.parse(raw.replace(/^\ufeff/,''));}catch{throw new Error('Invalid JSON collection file.');}
        }
        const groups=new Map();
        function ensure(name){const clean=String(name||'').trim();if(!clean)throw new Error('Collection name is missing.');if(!groups.has(clean))groups.set(clean,[]);return groups.get(clean);}
        if(format==='csv'){
            const rows=csvRows(raw.replace(/^\ufeff/,''));
            const headers=(rows.shift()||[]).map(value=>value.trim().toLowerCase());
            const ci=headers.indexOf('collection'),ti=headers.indexOf('title'),ai=headers.indexOf('alternate_titles'),ki=headers.indexOf('entry_key'),ii=headers.indexOf('kavita_ids');
            if(ci<0||ti<0)throw new Error('CSV requires collection and title headers.');
            rows.forEach((row,index)=>{
                const name=String(row[ci]||'').trim(),title=String(row[ti]||'').trim();
                if(!name){if(row.some(value=>value.trim()))throw new Error(`CSV row ${index+2} has no collection name.`);return;}
                const entries=ensure(name);
                if(!title){
                    if(row.some((value,i)=>i!==ci&&value.trim()))throw new Error(`CSV row ${index+2} has series details but no title.`);
                    return;
                }
                const ids=ii<0?[]:String(row[ii]||'').split(/[|;,]/).map(item=>item.trim()).filter(Boolean);
                const key=ki>=0&&String(row[ki]||'').trim()?String(row[ki]).trim():`csv-row-${index+2}`;
                entries.push({key,title,aliases:ai<0?[]:String(row[ai]||'').split('|').map(x=>x.trim()).filter(Boolean),kavita_ids:ids});
            });
        }else if(format==='txt'){
            let name='',declared=null,actual=0;
            const finish=()=>{if(name && declared!==null && declared!==actual)throw new Error(`TXT collection "${name}" says ${declared} series but lists ${actual}.`);};
            for(const [index,line] of raw.replace(/^\ufeff/,'').split(/\r?\n/).entries()){
                const item=line.trim();if(!item)continue;
                const counted=!/^[-*]\s/.test(item)&&item.match(/^(.+?)\s+\((\d+)\)\s*:?$/);
                const colon=!counted&&!/^[-*]\s/.test(item)&&item.endsWith(':');
                if(counted||colon){finish();name=(counted?counted[1]:item.slice(0,-1)).trim();declared=counted?Number(counted[2]):null;actual=0;ensure(name);continue;}
                if(!name)throw new Error(`TXT series at line ${index+1} is outside a collection.`);
                const title=item.replace(/^[-*]\s*/, '').trim();if(!title)continue;
                ensure(name).push({key:`txt-line-${index+1}`,title});actual++;
            }
            finish();
        }else throw new Error('Unsupported file type.');
        return {schema:'panelkeeper-curator-collections/v1',collections:[...groups].map(([name,series])=>({name,series}))};
    }
    return {csvRows,parseText};
});
