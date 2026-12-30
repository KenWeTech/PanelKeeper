'use strict';
(() => {
    const $=id=>document.getElementById(id);
    const openSeries=new Map();
    const shownRows=new Map();
    const shownIncoming=new Map();
    const fullRanges=new Map();
    let expandPreference=null;
    let page=0,requestNo=0,loading=false,typingTimer=null,toastTimer=null;
    let current=null;
    let inventoryPollTimer=null,inventoryHadActiveJob=false,inventorySubmitting=false;
    function showInventoryProgress(job){
        const panel=$('wantedInventoryProgress'),button=$('rescan');
        if(!job){panel.hidden=true;button.disabled=inventorySubmitting;inventoryHadActiveJob=false;return false;}
        const running=job.status==='running'||job.status==='queued';
        const done=Math.max(0,Number(job.doneSeries||0));
        const total=Math.max(0,Number(job.totalSeries||0));
        const percent=total?Math.min(100,Math.round(done/total*100)):0;
        panel.hidden=!running;
        $('wantedInventoryProgressBar').value=percent;
        $('wantedInventoryProgressPercent').textContent=total?`${percent}%`:'Preparing…';
        $('wantedInventoryProgressText').textContent=running?'Scanning library inventory…':
            job.status==='completed'?'Library inventory scan complete':
            job.status==='completed_with_errors'?'Inventory scan finished with errors':
            job.status==='failed'?'Library inventory scan failed':`Library inventory scan ${job.status}`;
        $('wantedInventoryProgressDetail').textContent=running
            ? `${number(done)} of ${number(total)} manga folders checked${job.currentSeries?` · ${job.currentSeries}`:''}`
            : `${number(done)} of ${number(total)} manga folders checked${job.errorCount?` · ${number(job.errorCount)} errors`:''}${job.error?` · ${job.error}`:''}`;
        button.disabled=inventorySubmitting||running;
        if(inventoryHadActiveJob&&!running){
            toast(job.status==='completed' ? 'Inventory scan complete.' :
                job.status==='completed_with_errors' ? 'Inventory scan finished with errors.' :
                job.status==='failed' ? 'Inventory scan failed.' : 'Inventory scan ended.');
            load(true);
        }
        inventoryHadActiveJob=running;
        return running;
    }
    async function pollInventoryProgress(){
        if(inventoryPollTimer)clearTimeout(inventoryPollTimer);
        let running=false;
        try {const job=await fetchJson('/api/library/scan/status');running=showInventoryProgress(job);}
        catch(error){
            $('wantedInventoryProgress').hidden=true;
            if(inventoryHadActiveJob){toast(`Inventory status unavailable: ${error.message}`);inventoryHadActiveJob=false;}
            $('rescan').disabled=inventorySubmitting;
        }
        inventoryPollTimer=setTimeout(pollInventoryProgress,running?1800:20000);
    }
    const number=value=>Number(value||0).toLocaleString();
    const timestamp=value=>value ? new Date(value).toLocaleString() : 'Not scanned';
    function node(type,className='',content=''){
        const el=document.createElement(type);
        if(className)el.className=className;
        if(content!==undefined && content!==null)el.textContent=String(content);
        return el;
    }
    function button(text,handler,className='btn small') {
        const el=node('button',className,text);el.type='button';el.addEventListener('click',handler);return el;
    }
    function tag(text,cls='') {return node('span',`pill ${cls}`,text);}

    let activeWantedDialog=null;
    function confirmWantedDialog(message,{title='PanelKeeper',confirmText='Continue'}={}) {
        if(activeWantedDialog)activeWantedDialog(false);
        const backdrop=$('appDialogBackdrop'),confirm=$('appDialogConfirm'),cancel=$('appDialogCancel');
        const previousFocus=document.activeElement;
        const previousOverflow=document.body.style.overflow;
        $('appDialogTitle').textContent=title;
        $('appDialogMessage').textContent=String(message);
        confirm.textContent=confirmText;
        backdrop.classList.add('open');
        backdrop.setAttribute('aria-hidden','false');
        document.body.style.overflow='hidden';
        return new Promise(resolve=>{
            let settled=false;
            const finish=value=>{
                if(settled)return;
                settled=true;
                cancel.removeEventListener('click',onCancel);
                confirm.removeEventListener('click',onConfirm);
                backdrop.removeEventListener('click',onBackdrop);
                document.removeEventListener('keydown',onKeydown);
                backdrop.classList.remove('open');
                backdrop.setAttribute('aria-hidden','true');
                document.body.style.overflow=previousOverflow;
                activeWantedDialog=null;
                if(previousFocus?.isConnected)previousFocus.focus({preventScroll:true});
                resolve(value);
            };
            const onCancel=()=>finish(false),onConfirm=()=>finish(true);
            const onBackdrop=event=>{if(event.target===backdrop)finish(false);};
            const onKeydown=event=>{
                if(event.key==='Escape'){event.preventDefault();finish(false);}
                if(event.key==='Tab'){
                    if(event.shiftKey && document.activeElement===cancel){event.preventDefault();confirm.focus();}
                    else if(!event.shiftKey && document.activeElement===confirm){event.preventDefault();cancel.focus();}
                }
            };
            activeWantedDialog=finish;
            cancel.addEventListener('click',onCancel);
            confirm.addEventListener('click',onConfirm);
            backdrop.addEventListener('click',onBackdrop);
            document.addEventListener('keydown',onKeydown);
            requestAnimationFrame(()=>confirm.focus({preventScroll:true}));
        });
    }
    function toast(text) {
        const el=$('toast');el.textContent=String(text);el.classList.remove('hidden');
        clearTimeout(toastTimer);toastTimer=setTimeout(()=>el.classList.add('hidden'),4500);
    }
    async function fetchJson(url,options){
        const response=await fetch(url,{cache:'no-store',...options});
        const data=await response.json().catch(()=>({}));
        if(!response.ok)throw new Error(data.error||`Request failed (${response.status})`);
        return data;
    }
    async function send(url,method,payload){return fetchJson(url,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});}
    async function copy(text){
        try {
            if(navigator.clipboard && window.isSecureContext)await navigator.clipboard.writeText(text);
            else {
                const input=node('textarea');input.value=text;input.style.position='fixed';input.style.opacity='0';
                document.body.append(input);input.select();
                if(!document.execCommand('copy'))throw new Error('Clipboard unavailable');
                input.remove();
            }
            toast(`Copied: ${text}`);
        }catch{toast('Copy failed. Select the series name and copy it manually.');}
    }
    let healthPollSequence=0;
    async function updateServerPill(){
        const seq=++healthPollSequence;
        try{
            const status=await fetchJson('/api/health');
            if(seq!==healthPollSequence)return;
            const pill=$('serverPill');
            pill.className=status.running?'server-pill running':'server-pill good';
            $('serverPillText').textContent=status.running?'Pipeline running':'Server online';
            pill.title=status.running?'The processing pipeline is currently active.':'PanelKeeper server is online.';
        }catch{
            if(seq!==healthPollSequence)return;
            $('serverPill').className='server-pill bad';
            $('serverPillText').textContent='Server not responding';
            $('serverPill').title='PanelKeeper server is not responding.';
        }
    }
    function updateStats(data){
        $('sum-series').textContent=number(data.stats?.seriesWithGaps);
        $('sum-missing').textContent=number(data.stats?.missing);
        $('sum-broken').textContent=number(data.stats?.brokenChapters);
        $('sum-broken-overlap').textContent=number(data.stats?.brokenAndMissing);
        $('sum-pending').textContent=number(data.stats?.pending);
        $('sum-replacements').textContent=number(data.stats?.pendingReplacements);
        $('sum-additional').textContent=number(data.stats?.incomingAdditional);
        $('sum-firstimport').textContent=number(data.stats?.pendingFirstImport);
        $('sum-tracked').textContent=number(data.stats?.tracked);
        const brokenFilter=$('filter').querySelector('option[value="broken"]');
        if(brokenFilter)brokenFilter.textContent=`Broken chapters (${number(data.stats?.brokenChapters)})`;
        $('checked-time').textContent=`· Downloads checked ${timestamp(data.downloads?.checkedAt)} · Inventory updates after pipeline/catalog scans`;
        $('live-status').textContent=data.downloads?.configured
            ? data.downloads.available ? 'Live monitoring · 20s' : 'Downloads unavailable'
            : 'No Download folder configured';
        $('live-dot').classList.toggle('off',Boolean(data.downloads?.configured&&!data.downloads.available));
        $('pager').textContent=`Page ${number(data.page+1)} of ${number(data.pages)} · ${number(data.total)} series`;
        $('previous').disabled=data.page<=0;
        $('next').disabled=data.page>=data.pages-1;
        const warnings=[];
        if(!data.inventory?.configured)warnings.push('Library path is not configured. Set the destination in PanelKeeper Settings.');
        else if(!data.inventory?.available)warnings.push('The library folder cannot be read. Inventory and gap results may be outdated.');
        if(!data.downloads?.configured)warnings.push('No download source is configured. Incoming chapters cannot be checked until Source Root is configured.');
        else if(!data.downloads?.available)warnings.push('The download directory is unavailable. Do not assume a chapter has no pending download.');
        for(const warning of data.downloads?.warnings||[])warnings.push(warning);
        const area=$('warnings');area.replaceChildren();
        if(warnings.length){const panel=node('div','notice');for(const warning of [...new Set(warnings)])panel.append(node('div','',warning));area.append(panel);}
        const unmatched=Number(data.downloads?.unmatched||0);
        if(unmatched){
            const audit=node('details','download-audit');
            const summary=node('summary','download-audit-heading',`${number(unmatched)} incoming file${unmatched===1?'':'s'} without a confirmed series mapping`);
            audit.append(summary);
            const content=node('div','download-audit-content');
            content.append(node('p','hint','Files with valid mappings to series awaiting their first import are tracked separately as pending, not listed here.'));
            const labels={
                mapper_source_unmapped:'Inside a Series Mapper candidate source folder',
                outside_mapper_scope:'Outside the current Series Mapper scan scope',
                loose_folder:'Loose image-chapter folders (not CBZ Mapper entries)',
                library_unavailable:'Library unavailable for matching'
            };
            for(const group of data.downloads.unmatchedDetails||[]){
                const section=node('section','download-audit-group');
                const heading=node('div','download-audit-group-heading');
                heading.append(node('strong','',labels[group.kind]||'Unmatched download location'));
                heading.append(node('span','audit-count',`${number(group.count)} file${Number(group.count)===1?'':'s'} · ${number(group.folderCount)} folder${Number(group.folderCount)===1?'':'s'}`));
                section.append(heading);
                const list=node('ul','audit-folders');
                for(const folder of group.folders||[]){
                    const li=node('li');li.append(node('code','',folder.folder),node('span','hint',`${number(folder.count)} file${Number(folder.count)===1?'':'s'}`));list.append(li);
                }
                section.append(list);
                if(Number(group.folderCount)>(group.folders||[]).length)section.append(node('p','hint',`Only the first ${number((group.folders||[]).length)} folders are shown.`));
                content.append(section);
            }
            if(!data.downloads?.unmatchedDetails?.length)content.append(node('p','hint','A detailed breakdown is not yet available. Refresh the page to update the incoming-file scan.'));
            content.append(node('p','hint',`Series Mapper mode: ${data.downloads.sourceFolderMode||'auto'}. Review Source Root settings or the displayed folders if a file should be matched. A file outside Mapper scan scope will not necessarily appear on the Mapper tab.`));
            audit.append(content);area.append(audit);
        }
    }
    function copyTitleButton(title){
        const control=button('',async event=>{
            event.preventDefault();event.stopPropagation();await copy(title);
        },'icon-copy');
        control.title='Copy series title';
        control.setAttribute('aria-label',`Copy series title: ${title}`);

        control.innerHTML='<svg aria-hidden="true" viewBox="0 0 24 24"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>';
        control.addEventListener('keydown',event=>{
            if(event.key==='Enter'||event.key===' ')event.stopPropagation();
        });
        return control;
    }
    function rangePreview(text, limit=200){
        if(text.length<=limit)return text;
        const cut=text.lastIndexOf(', ',limit);
        return text.slice(0,cut>=limit/2?cut:limit).trimEnd()+', …';
    }
    function appendRangeSummary(header,series){

        const parts=[];
        if(series.missingRanges?.length)parts.push(['Missing chapters',series.missingRanges.join(', ')]);
        if(series.additionalMissingLabels?.length)parts.push(['Also missing',series.additionalMissingLabels.join(', ')]);
        if(!parts.length)return;
        const block=node('div','series-range');
        const expanded=Boolean(fullRanges.get(series.series));
        for(const [label,text] of parts){
            const line=node('div','series-range-line');
            line.append(node('span','series-range-label',label+': '));
            const content=node('span','',expanded?text:rangePreview(text));
            line.append(content);
            if(text.length>200){
                const control=button(expanded?'Show less':'Show all numbers',event=>{
                    event.preventDefault();event.stopPropagation();
                    const next=!Boolean(fullRanges.get(series.series));
                    fullRanges.set(series.series,next);
                    content.textContent=next?text:rangePreview(text);
                    control.textContent=next?'Show less':'Show all numbers';
                    control.setAttribute('aria-expanded',String(next));
                },'range-expand');
                control.setAttribute('aria-expanded',String(expanded));
                control.setAttribute('aria-label',`${expanded?'Collapse':'Show all'} ${label.toLowerCase()} for ${series.series}`);
                line.append(control);
            }
            block.append(line);
        }
        header.append(block);
    }
    function heading(series){
        const details=node('details','series');
        const was=openSeries.get(series.series);

        const initial=expandPreference===null ? false : expandPreference;
        details.open=was===undefined ? initial : was;
        details.addEventListener('toggle',()=>openSeries.set(series.series,details.open));
        const summary=node('summary');
        const countRail=node('div','series-status-rail');
        const missing=Number(series.missingTotal??series.missingCount??0);
        const incoming=Number(series.pendingCount||0);
        const replacing=Number(series.pendingReplacementCount||0);
        const additional=Number(series.incomingAdditionalCount||0);
        const firstImport=Number(series.pendingFirstImportCount||0);

        const missingCount=node('div','series-count');
        missingCount.append(node('b','',series.mappedAwaitingImport?'—':number(missing)));
        missingCount.append(node('span','',series.mappedAwaitingImport?'Not yet scanned':'Missing'));
        countRail.append(missingCount);
        if(series.brokenCount){
            const brokenCount=node('div','series-count count-broken');
            brokenCount.append(node('b','',number(series.brokenCount)));
            brokenCount.append(node('span','','Broken'));
            countRail.append(brokenCount);
        }
        const header=node('div','series-header');
        const nameRow=node('div','series-name-row');
        nameRow.append(node('div','name',series.series),copyTitleButton(series.series));
        header.append(nameRow);
        const meta=node('div','meta');
        if(replacing)meta.append(tag(`${number(replacing)} pending replacement${replacing===1?'':'s'}`,'pending'));
        if(additional)meta.append(tag(`${number(additional)} additional incoming`,'incoming'));
        if(firstImport)meta.append(tag(`${number(firstImport)} incoming for first import`,'incoming'));
        if(series.volumeMode!=='off')meta.append(tag(series.volumeMode==='volume-only'?'Volume-only':'Volumes + chapters'));
        if(series.completed)meta.append(tag('Completed series','done'));
        if(series.mappedAwaitingImport)meta.append(tag(series.mappedLibraryUnavailable?'Mapped · library unavailable':'Mapped · awaiting first import','pending'));
        else if(!series.scanned)meta.append(tag('Inventory unscanned','warn'));
        header.append(meta);
        if($('filter').value!=='incoming')appendRangeSummary(header,series);
        summary.append(header,countRail,node('span','caret','⌄'));
        details.append(summary);
        const inside=node('div','inside');
        const tools=node('div','series-tools');
        if(!series.mappedAwaitingImport)
            tools.append(node('div','source-caption',`Library inventory: ${timestamp(series.lastScannedAt)}`));
        inside.append(tools);
        if(series.brokenCount){
            const broken=node('section','broken-chapter-list');
            broken.append(node('strong','broken-chapter-heading',`${number(series.brokenCount)} broken chapter${series.brokenCount===1?'':'s'}`));
            const files=node('ul','broken-chapter-items');
            for(const entry of series.brokenEntries||[]) {
                const location={library:'In Library',downloads:'In Downloads',recovery:'In Recovery',expired:'Recovery expired'}[entry.source]||'Location unavailable';
                const line=node('li','',`${entry.file} · ${location}`);
                if(entry.alsoMissing)line.append(node('span','pending-file',' · Also Missing'));
                if(entry.pendingReplacements?.length) {
                    line.append(node('span','pending-file',` · ${number(entry.pendingReplacements.length)} replacement${entry.pendingReplacements.length===1?'':'s'} in Downloads`));
                }
                files.append(line);
            }
            broken.append(files);
            if(series.brokenTruncated)broken.append(node('p','hint','Showing the first 100 filenames.'));
            inside.append(broken);
        }
        if(series.possiblyHiddenGap){
            const gap=series.possiblyHiddenGap;
            const container=node('div',gap.dismissed?'hidden-gap-dismissed':'notice hidden-gap-warning');
            container.append(node('span','',gap.dismissed?
                `Previously dismissed possible gap: ${number(gap.from)}–${number(gap.to)}.`:
                `Possible earlier gap: chapters ${number(gap.from)}–${number(gap.to)} are no longer inferred because a higher broken chapter was removed (${gap.anchor}). The Missing count is unchanged.`));
            const action=button(gap.dismissed?'Reopen warning':'Mark expected',async()=>{
                try {await send('/api/wanted/gap-review','POST',{series:series.series,recoveryId:gap.recoveryId,dismissed:!gap.dismissed});
                    await load(false,true);
                }catch(error){toast(error.message);}
            },'btn small ghost');
            container.append(action);inside.append(container);
        }
        const entries=node('div','entries');
        const renderEntries=()=>{
            entries.replaceChildren();
            const count=shownRows.get(series.series)||35;
            const parts=(series.items||[]).slice(0,count);
            if(!series.items?.length && !series.mappedAwaitingImport && $('filter').value!=='incoming')
                entries.append(node('p','muted','No missing chapters in this view.'));
            for(const item of parts) entries.append(chapterRow(series,item));
            if(series.items.length>count){
                entries.append(button(`Show more chapters (${number(series.items.length-count)} remaining)`,()=>{
                    shownRows.set(series.series,count+100);renderEntries();
                },'btn small ghost'));
            }
            if(series.missingCount>series.displayedGaps)
                entries.append(node('p','hint',`There are ${number(series.missingCount)} inferred gaps. Display limited to ${number(series.displayedGaps)} per series for safety; gaps are inferred from the latest inventory.`));
        };
        renderEntries();inside.append(entries);
        inside.append(incomingSection(series));
        if (!series.mappedAwaitingImport) {
        const addRow=node('div','add-row');
        const input=node('input');input.type='text';input.maxLength=140;input.placeholder='Add another chapter, decimal, special, or volume';input.setAttribute('aria-label',`Chapter to track for ${series.series}`);
        const addButton=button('＋ Add to checklist',async()=>{
            if(!input.value.trim()){input.focus();return;}
            addButton.disabled=true;
            try {const result=await send('/api/wanted/track','POST',{series:series.series,label:input.value});
                if(result.exists)toast('That chapter is already on your checklist.');
                else {input.value='';input.blur();toast('Added to personal checklist.');await load(false);}
            }catch(error){toast(error.message);}finally{addButton.disabled=false;}
        },'btn small');
        input.addEventListener('keydown',event=>{if(event.key==='Enter'){event.preventDefault();addButton.click();}});
        addRow.append(input,addButton);inside.append(addRow);
        }
        details.append(inside);
        return details;
    }
    function chapterRow(series,item){
        const row=node('div','chapter');
        const info=node('div');
        info.append(node('div','chapter-name',item.label));
        const source=node('div','hint',item.source==='completed'?'Previously present · completed series':item.source==='manual'?'Personal addition':item.source==='resolved'?'Confirmed present in catalog':'Gap in scanned sequence');
        info.append(source);
        if(item.pending?.length){
            const files=node('div','pending-files');
            files.append(tag(`${number(item.pending.length)} download${item.pending.length===1?'':'s'} waiting`,'pending'));
            item.pending.slice(0,4).forEach(file=>files.append(node('div','pending-file',`${file.file} · ${file.folder}`)));
            if(item.pending.length>4)files.append(node('span','hint',`+${item.pending.length-4} additional source files`));
            info.append(files);
        }
        const status=node('div','');
        status.append(tag(item.pending?.length?'Pending pipeline':item.inLibrary?'In library':'Not downloaded',item.pending?.length?'pending':item.inLibrary?'done':''));
        if(item.tracking?.updatedAt)status.append(node('div','hint',`Tracked: ${timestamp(item.tracking.updatedAt)}`));
        const editor=node('div','tracker');
        const select=node('select');select.setAttribute('aria-label',`Checklist state for ${series.series} ${item.label}`);
        for(const [value,text] of [['need','Need'],['searching','Searching'],['found','Found source'],['checked','Checked'],['paused','On hold']]){
            const option=node('option','',text);option.value=value;option.selected=value===(item.tracking?.state||'need');select.append(option);
        }
        const noteRow=node('div','note-row');
        const input=node('input');input.type='text';input.maxLength=1500;input.placeholder='Notes / downloader / source';input.value=item.tracking?.note||'';
        input.setAttribute('aria-label',`Notes for ${series.series} ${item.label}`);
        const saveButton=button('Save',async()=>save(),'btn small primary');
        async function save(){
            saveButton.disabled=true;select.disabled=true;
            try{await send('/api/wanted/track','PUT',{series:series.series,key:item.key,label:item.label,state:select.value,note:input.value,manual:item.source==='manual'});
                toast('Checklist saved.');
            }catch(error){toast(error.message);}finally{saveButton.disabled=false;select.disabled=false;}
        }
        select.addEventListener('change',save);
        input.addEventListener('keydown',event=>{if(event.key==='Enter'){event.preventDefault();save();}});
        noteRow.append(input,saveButton);
        if(item.tracking?.manual){
            noteRow.append(button('Remove',async()=>{
                if(!await confirmWantedDialog(`Remove your personal tracker for ${item.label}?`,{title:'Remove personal checklist entry?',confirmText:'Remove Entry'}))return;
                try{await send('/api/wanted/track','DELETE',{series:series.series,key:item.key});toast('Personal entry removed.');await load(false);}
                catch(error){toast(error.message);}
            },'btn small ghost warn'));
        }
        editor.append(select,noteRow);
        row.append(info,status,editor);
        return row;
    }
    function incomingSection(series){
        const details=node('details','incoming-box');
        details.open=shownIncoming.get(series.series)||false;
        details.addEventListener('toggle',()=>shownIncoming.set(series.series,details.open));
        const incomingCount=Number(series.incomingAdditionalCount||0)+Number(series.pendingFirstImportCount||0);
        const replacementCount=Number(series.pendingReplacementCount||0);
        const labels=[];
        if(incomingCount)labels.push(`${number(incomingCount)} incoming`);
        if(replacementCount)labels.push(`${number(replacementCount)} pending replacements`);
        const summary=node('summary','',`Downloads · ${labels.join(' · ')||'0 files'}`);details.append(summary);
        const list=node('div','incoming-list');
        const files=series.incoming||[];
        if(!files.length)list.append(node('p','muted','No matching download files currently detected for this series.'));
        for(const file of files){
            const row=node('div','incoming-line');
            row.append(node('span','filename',file.file));
            row.append(tag(series.mappedAwaitingImport?'Awaiting first import':
                file.replacementType==='broken'?'Pending broken chapter replacement':
                file.matched?'Pending missing chapter':'Additional incoming chapter',
                file.matched?'pending':'incoming'));
            row.append(node('span','origin',file.folder));
            list.append(row);
        }
        if(series.incomingTruncated)list.append(node('div','hint','Only the first 350 incoming files are shown.'));
        details.append(list);return details;
    }
    function render(data){
        current=data;page=data.page;updateStats(data);
        $('result-count').textContent=`${number(data.total)} matching series · ${number(data.items?.length)} on this page`;
        const container=$('results');container.replaceChildren();
        if(!data.items?.length){
            const empty=node('div','empty');empty.append(node('strong','','No matching series right now'));
            empty.append(node('div','','Try a different search or filter. If you haven’t scanned the Library inventory yet, select Rescan inventory.'));
            container.append(empty);return;
        }
        data.items.forEach(series=>container.append(heading(series)));
    }
    async function load(force=false,priority=false){

        if(loading&&!force&&!priority)return;
        if(!force && document.activeElement && ['INPUT','TEXTAREA','SELECT'].includes(document.activeElement.tagName) &&
            document.activeElement.id!=='search'&&document.activeElement.id!=='filter'&&document.activeElement.id!=='sort'&&document.activeElement.id!=='pageSize')return;
        const serial=++requestNo;
        loading=true;$('refresh').disabled=true;
        const params=new URLSearchParams({page:String(page),limit:$('pageSize').value,
            search:$('search').value,filter:$('filter').value,sort:$('sort').value});
        if(force)params.set('fresh','1');
        try{
            const result=await fetchJson('/api/wanted?'+params.toString());
            if(serial===requestNo)render(result);
        }catch(error){
            $('live-dot').classList.add('off');$('live-status').textContent='Unable to update';
            toast(error.message);
        }finally{if(serial===requestNo){loading=false;$('refresh').disabled=false;}}
    }
    function setAllExpanded(open){
        expandPreference=Boolean(open);
        for(const series of current?.items||[])openSeries.set(series.series,Boolean(open));
        for(const details of $('results').querySelectorAll('details.series'))details.open=Boolean(open);
    }
    $('expandAll').addEventListener('click',()=>setAllExpanded(true));
    $('collapseAll').addEventListener('click',()=>setAllExpanded(false));
    $('refresh').addEventListener('click',()=>load(true));
    $('rescan').addEventListener('click',async()=>{
        inventorySubmitting=true;$('rescan').disabled=true;
        showInventoryProgress({status:'queued',doneSeries:0,totalSeries:0});
        try{
            const result=await send('/api/library/scan','POST',{});
            toast(result.job?.alreadyRunning?'Inventory scan already running.':'Library inventory scan started.');
            showInventoryProgress(result.job);
        }catch(error){toast(error.message);}
        finally{inventorySubmitting=false;await pollInventoryProgress();}
    });
    $('search').addEventListener('input',()=>{clearTimeout(typingTimer);page=0;typingTimer=setTimeout(()=>load(false,true),300);});
    for(const id of ['filter','sort','pageSize'])$(id).addEventListener('change',()=>{page=0;load(false,true);});
    $('previous').addEventListener('click',()=>{if(page>0){page--;load(false,true);window.scrollTo({top:210,behavior:'smooth'});}});
    $('next').addEventListener('click',()=>{if(current && page<current.pages-1){page++;load(false,true);window.scrollTo({top:210,behavior:'smooth'});}});
    const backToTop = $('backToTop');
    const updateBackToTop = () => backToTop.classList.toggle('visible', window.scrollY > 500);
    window.addEventListener('scroll', updateBackToTop, {passive:true});
    backToTop.addEventListener('click',()=>window.scrollTo({top:0,behavior:'smooth'}));
    updateBackToTop();
    setInterval(()=>{if(document.visibilityState==='visible'){load(false);updateServerPill();}},20000);
    document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible'){load(false);updateServerPill();}});
    pollInventoryProgress();
    updateServerPill();
    load(true);
})();
