'use strict';
(() => {
    const $ = id => document.getElementById(id);
    const html = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
    const state = { healthKind:null,collections:[], filters:[], members:null, collectionPage:0, memberPage:0,
        selectedMembers:new Set(), memberAdder:null, memberAddRequest:0, reorganization:null, layout:[], layoutType:'dashboard', imported:null, plan:null, selections:{}, area:'collections', filterOptions:null, filterEditor:null, presets:[], presetPage:0, sharedFilter:null };
    let toastTimer=0, dialogResolve=null, workspaceFocus=null, reorganizationRequest=0;
    const workspaceIds=['collection-detail','filter-view','filter-paste-panel','filter-detail','filter-share-area','preset-create','preset-paste-panel'];
    const workspaceHomes=new Map(workspaceIds.map(id=>{
        const panel=$(id),home=document.createComment('Curator '+id+' home');
        panel.before(home);return [id,home];
    }));
    function activeWorkspace(){return workspaceIds.map(id=>$(id)).find(el=>!el.hidden) || null;}
    function closeWorkspace({restoreFocus=true}={}){
        for(const id of workspaceIds){
            const panel=$(id);panel.hidden=true;workspaceHomes.get(id).after(panel);
            panel.removeAttribute('role');panel.removeAttribute('aria-modal');
        }
        if(restoreFocus&&workspaceFocus?.isConnected)workspaceFocus.focus({preventScroll:true});
        workspaceFocus=null;
    }
    function openWorkspace(id, trigger=null){
        const panel=$(id);
        if(!workspaceIds.includes(id)||!panel)throw new Error('Unknown Curator workspace.');
        const source=trigger?.isConnected?trigger:document.activeElement;
        const origin=activeWorkspace()?workspaceFocus:source;
        const section=document.getElementById('area-'+(id.startsWith('collection')?'collections':id.startsWith('filter')?'filters':'presets'));
        const row=source?.closest?.('.curator-item');
        const anchor=row&&section.contains(row)?row:(id.startsWith('collection')?$('collection-pager'):id.startsWith('filter')?$('filter-list'):$('preset-pager'));
        closeWorkspace({restoreFocus:false});
        workspaceFocus=origin;
        anchor.after(panel);
        panel.hidden=false;
        panel.tabIndex=-1;
        panel.focus({preventScroll:true});
        panel.scrollIntoView?.({behavior:'smooth',block:'start'});
    }
    function preserveWorkspacesBeforeRender(container){
        for(const id of workspaceIds){
            const panel=$(id);
            if(panel&&container.contains(panel)){
                panel.hidden=true;
                workspaceHomes.get(id).after(panel);
                workspaceFocus=null;
            }
        }
    }
    document.addEventListener('keydown',event=>{
        if(dialogResolve||!activeWorkspace())return;
        if(event.key==='Escape'){event.preventDefault();closeWorkspace();}
    });
    function message(value, bad=false) {
        const element=$('message');element.hidden=!value;element.textContent=value || '';element.style.borderColor=bad?'#b85455':'';
        const panel=activeWorkspace();
        if(panel){
            let area=panel.querySelector('.curator-workspace-message');
            if(value){if(!area){area=document.createElement('div');area.className='curator-workspace-message';area.setAttribute('role','alert');panel.prepend(area);}area.textContent=value;}
            else area?.remove();
        }
    }
    function toast(value) {
        const element=$('toast'); element.textContent=value; element.hidden=false;
        clearTimeout(toastTimer); toastTimer=setTimeout(()=>element.hidden=true,4300);
    }
    async function api(route, body) {
        const response=await fetch('/api/curator'+route,{method:body===undefined?'GET':'POST',
            headers:body===undefined?{}:{'content-type':'application/json','x-curator-request':'1'},
            ...(body===undefined?{}:{body:JSON.stringify(body)}),cache:'no-store'});
        const data=await response.json().catch(()=>({}));
        if(!response.ok) throw new Error(data.error || `Request failed (HTTP ${response.status})`);
        return data;
    }
    async function task(fn) {
        try { message(''); return await fn(); }
        catch(error) { message(error.message,true); return null; }
    }
    function showArea(area) {
        if(!['collections','filters','presets','layout','import'].includes(area))area='collections';
        if(state.area!==area){closeMemberAdder();closeWorkspace();$('collection-merge').hidden=true;$('collection-split').hidden=true;state.reorganization=null;}
        state.area=area;
        document.querySelectorAll('[data-area]').forEach(button=>{
            const active=button.dataset.area===area;
            button.classList.toggle('active',active);
            button.setAttribute('aria-current',active?'page':'false');
        });
        document.querySelectorAll('.curator-section').forEach(section=>section.hidden=section.id!=='area-'+area);
        if(location.hash!=='#'+area)history.replaceState(null,'',location.pathname+location.search+'#'+area);
    }
    function modal({title='Curator',body='',fields=[],confirm='Confirm',danger=false}={}) {
        if(dialogResolve) return Promise.resolve(null);
        const backdrop=$('appDialogBackdrop'), titleElement=$('appDialogTitle');
        titleElement.textContent=title;
        $('appDialogMessage').textContent=body;
        const container=$('dialog-fields'); container.replaceChildren();
        fields.forEach(field=>{
            const label=document.createElement('label'); label.textContent=field.label;
            const input=document.createElement(field.multiline?'textarea':'input');
            input.id='curator-dialog-'+field.id;
            if(!field.multiline)input.type=field.type||'text';
            input.value=field.value||'';
            if(field.placeholder)input.placeholder=field.placeholder;
            label.append(input);container.append(label);
        });
        const btn=$('appDialogConfirm'); btn.textContent=confirm; btn.classList.toggle('danger',danger);
        backdrop.classList.add('open');backdrop.setAttribute('aria-hidden','false');
        const previous=document.activeElement;
        const inputs=container.querySelector('input,textarea');
        (inputs || btn).focus();
        return new Promise(resolve=>{
            dialogResolve=value=>{backdrop.classList.remove('open');backdrop.setAttribute('aria-hidden','true');
                dialogResolve=null;try{previous?.focus();}catch{}resolve(value);};
        });
    }
    function finishDialog(yes) {
        if(!dialogResolve)return;
        const result={};
        if(yes) $('dialog-fields').querySelectorAll('input,textarea').forEach(input=>{
            result[input.id.slice('curator-dialog-'.length)]=input.value;
        });
        dialogResolve(yes?result:null);
    }
    $('appDialogCancel').addEventListener('click',()=>finishDialog(false));
    $('appDialogConfirm').addEventListener('click',()=>finishDialog(true));
    $('appDialogBackdrop').addEventListener('click',event=>{if(event.target===$('appDialogBackdrop'))finishDialog(false);});
    document.addEventListener('keydown',event=>{if(event.key==='Escape' && dialogResolve){event.preventDefault();event.stopImmediatePropagation();finishDialog(false);}});
    function pager(id,page,count,size,onPage) {
        const root=$(id);root.replaceChildren();
        const pages=Math.max(1,Math.ceil(count/size)),current=Math.min(pages-1,page);
        const previous=document.createElement('button'); previous.className='btn small';previous.textContent='Previous';previous.disabled=current===0;
        previous.addEventListener('click',()=>onPage(current-1));
        const next=document.createElement('button'); next.className='btn small'; next.textContent='Next';next.disabled=current+1>=pages;
        next.addEventListener('click',()=>onPage(current+1));
        const label=document.createElement('span');label.textContent=`${count} results · Page ${current+1} of ${pages}`;
        root.append(previous,label,next);
    }
    async function connection() {
        try{
            const result=await api('/status');
            $('connection-check').title='Kavita connected · Verified '+new Date().toLocaleTimeString()+' · Click to recheck';
            $('connection-check').classList.add('good');$('connection-check').classList.remove('bad');
            $('connection-check').setAttribute('aria-label','Kavita connected. Click to recheck the connection.');
            $('connection-label').textContent='Kavita · Connected';
            $('account-info').textContent=`Kavita account: ${result.account.username} · ${result.server} · Account #${result.account.id}`;
            return true;
        }catch(error){
            $('connection-check').title='Kavita connection failed · Click to recheck';
            $('connection-check').classList.remove('good');$('connection-check').classList.add('bad');
            $('connection-check').setAttribute('aria-label','Kavita disconnected. Click to recheck the connection.');
            $('connection-label').textContent='Kavita · Disconnected';
            $('account-info').innerHTML='<strong>Kavita is not connected.</strong> Configure the connection in <a href="/#settings">PanelKeeper Settings</a>.';
            message(error.message,true);
            return false;
        }
    }
    function renderCollections() {
        const query=$('collection-search').value.toLocaleLowerCase();
        const rows=state.collections.filter(item=>item.title.toLocaleLowerCase().includes(query)).sort((a,b)=>a.title.localeCompare(b.title));
        const size=Number($('collection-size').value)||10,pages=Math.max(1,Math.ceil(rows.length/size));
        state.collectionPage=Math.min(state.collectionPage,pages-1);
        preserveWorkspacesBeforeRender($('collection-list'));
        $('collection-list').innerHTML=rows.slice(state.collectionPage*size,(state.collectionPage+1)*size).map(row=>`
          <div class="curator-item"><div class="curator-item-head"><div><div class="curator-item-title">${html(row.title)}</div>
          <div class="curator-item-sub">${html(row.summary || 'No summary')}</div><div class="curator-item-sub">${[row.source===0?'Owned collection':'Externally managed',row.promoted?'Promoted':'',Number.isFinite(row.seriesCount)?row.seriesCount+' series':''].filter(Boolean).join(' · ')}</div></div>
          <div class="curator-actions"><button class="btn small" data-collection="${row.id}">Manage Members</button></div></div></div>`).join('') || '<div class="curator-placeholder">No collections match.</div>';
        pager('collection-pager',state.collectionPage,rows.length,size,page=>{state.collectionPage=page;renderCollections();});
        $('collection-list').querySelectorAll('[data-collection]').forEach(button=>button.addEventListener('click',()=>openCollection(button.dataset.collection,button)));
    }
    async function loadCollections() {
        const result=await task(async()=>await api('/collections'));
        if(!result)return;
        state.collections=result;renderCollections();renderMergeOptions();
        if(!$('collection-merge').hidden)invalidateReorganization('merge');
    }
    async function openCollection(id,trigger=null) {
        const result=await task(async()=>api('/collections/'+encodeURIComponent(id)));
        if(!result)return;
        closeMemberAdder();
        state.members=result; state.selectedMembers.clear();state.memberPage=0;closeSplit();
        $('collection-merge').hidden=true;invalidateReorganization('merge');
        openWorkspace('collection-detail',trigger||$('collection-list').querySelector('[data-collection="'+id+'"]'));
        $('collection-detail-name').textContent=result.title;
        $('collection-detail-count').textContent=`${result.members.length} series`;
        renderMembers();
    }
    function renderMembers(){
        if(!state.members)return;
        const rows=state.members.members.filter(member=>member.name.toLocaleLowerCase().includes($('member-search').value.toLocaleLowerCase()));
        const size=Number($('member-size').value)||25;
        state.memberPage=Math.min(state.memberPage,Math.max(0,Math.ceil(rows.length/size)-1));
        $('member-list').innerHTML=rows.slice(state.memberPage*size,(state.memberPage+1)*size).map(row=>`
        <div class="curator-item"><div class="curator-item-head"><label class="curator-item-select"><input type="checkbox" value="${row.id}" data-member-check ${state.selectedMembers.has(row.id)?'checked':''}><span class="curator-item-title">${html(row.name)}</span></label><span class="curator-item-sub">${html(row.libraryName)}</span></div></div>`).join('') || '<div class="curator-placeholder">No members found.</div>';
        $('member-list').querySelectorAll('[data-member-check]').forEach(box=>box.addEventListener('change',()=>{
            if(box.checked)state.selectedMembers.add(Number(box.value));else state.selectedMembers.delete(Number(box.value));
            invalidateReorganization('split');$('members-split').disabled=!state.selectedMembers.size;
        }));
        pager('member-pager',state.memberPage,rows.length,size,page=>{state.memberPage=page;renderMembers();});
        $('members-remove').disabled=!state.members.members.length;
        $('members-split').disabled=!state.selectedMembers.size;
    }
    function closeMemberAdder(){
        state.memberAddRequest++;
        state.memberAdder=null;
        $('member-add-panel').hidden=true;
        $('member-add-query').value='';
        $('member-add-results').replaceChildren();
        $('member-add-search').disabled=false;
        $('member-add-status').textContent='';
        $('member-add-selected').hidden=true;
        $('member-add-selected').replaceChildren();
        $('member-add-confirm').disabled=true;
        $('member-add-clear').disabled=true;
    }
    function showMemberAdder(){
        if(!state.members)return;
        if(!$('member-add-panel').hidden){$('member-add-query').focus();return;}
        closeMemberAdder();
        closeSplit();
        state.memberAdder={collectionId:state.members.id,selected:new Map(),results:[]};
        $('member-add-panel').hidden=false;
        $('member-add-panel').scrollIntoView?.({behavior:'smooth',block:'nearest'});
        $('member-add-query').focus({preventScroll:true});
    }
    function renderMemberAddResults(){
        const draft=state.memberAdder;
        if(!draft||$('member-add-panel').hidden)return;
        const existing=new Set((state.members?.members||[]).map(row=>row.id));
        const results=$('member-add-results');
        results.replaceChildren();
        for(const row of draft.results){
            const already=existing.has(row.id);
            const item=document.createElement('label');item.className='curator-item curator-item-select member-add-option';
            const checkbox=document.createElement('input');checkbox.type='checkbox';checkbox.disabled=already;checkbox.checked=draft.selected.has(row.id);
            checkbox.setAttribute('aria-label',already?'Already a member: '+row.name:'Select '+row.name);
            checkbox.addEventListener('change',()=>{
                if(checkbox.checked)draft.selected.set(row.id,row);else draft.selected.delete(row.id);
                renderMemberAddSelected();
            });
            const detail=document.createElement('span');detail.className='member-add-item-label';
            const name=document.createElement('strong');name.className='curator-item-title';name.textContent=row.name;
            const info=document.createElement('span');info.className='curator-item-sub';info.textContent=[row.libraryName,'Kavita #'+row.id,already?'Already in collection':''].filter(Boolean).join(' · ');
            detail.append(name,info);item.append(checkbox,detail);results.append(item);
        }
        renderMemberAddSelected();
    }
    function renderMemberAddSelected(){
        const draft=state.memberAdder;
        if(!draft)return;
        const selected=$('member-add-selected');selected.replaceChildren();
        const count=draft.selected.size;
        selected.hidden=!count;
        if(count){
            const title=document.createElement('strong');title.textContent=`Selected series (${count})`;
            const list=document.createElement('div');list.className='member-add-picked';
            for(const row of draft.selected.values()){
                const chip=document.createElement('button');chip.type='button';chip.className='btn small';
                chip.textContent=`${row.name}${row.libraryName?' · '+row.libraryName:''} · #${row.id} ×`;
                chip.title='Remove from selection';
                chip.addEventListener('click',()=>{draft.selected.delete(row.id);renderMemberAddResults();});
                list.append(chip);
            }
            selected.append(title,list);
        }
        $('member-add-confirm').disabled=!count||count>100;
        $('member-add-confirm').textContent=count?`Add ${count} Selected Series`:'Add Selected Series';
        $('member-add-clear').disabled=!count;
        if(count>100)$('member-add-status').textContent='Select at most 100 series per addition.';
    }
    async function searchMemberAdd(){
        const draft=state.memberAdder;
        if(!draft||$('member-add-panel').hidden||draft.collectionId!==state.members?.id)return;
        const term=$('member-add-query').value.trim();
        if(term.length<2){$('member-add-status').textContent='Enter at least two characters.';return;}
        const serial=++state.memberAddRequest;
        $('member-add-search').disabled=true;
        $('member-add-status').textContent='Searching…';
        try{
            const data=await api('/series-search?query='+encodeURIComponent(term));
            if(serial!==state.memberAddRequest||draft!==state.memberAdder||state.members?.id!==draft.collectionId)return;
            if(!Array.isArray(data))throw new Error('Unexpected series search result.');
            const rows=new Map();
            for(const row of data){if(Number.isSafeInteger(Number(row.id))&&Number(row.id)>0&&!rows.has(Number(row.id)))rows.set(Number(row.id),{id:Number(row.id),name:String(row.name||row.originalName||'Series '+row.id),libraryName:String(row.libraryName||'')});}
            draft.results=[...rows.values()];
            $('member-add-status').textContent=draft.results.length?`${draft.results.length} matching series`:'No matching series found.';
            renderMemberAddResults();
        }catch(error){if(serial===state.memberAddRequest)$('member-add-status').textContent=error.message;}
        finally{if(serial===state.memberAddRequest)$('member-add-search').disabled=false;}
    }
    async function addSelectedMembers(){
        const draft=state.memberAdder;
        if(!draft||draft.collectionId!==state.members?.id||!draft.selected.size)return;
        const ids=[...draft.selected.keys()];
        if(ids.length>100)return toast('Select at most 100 series.');
        const answer=await modal({title:'Add Collection Members',body:`Add ${ids.length} selected series to ${state.members.title}? Existing members will be kept.`,confirm:'Add Series'});
        if(!answer||draft!==state.memberAdder||draft.collectionId!==state.members?.id)return;
        $('member-add-confirm').disabled=true;
        const added=await task(()=>api(`/collections/${draft.collectionId}/action`,{
            action:'add',ids,accountId:state.members.accountId,
            expectedMemberIds:state.members.members.map(row=>row.id)
        }));
        if(!added){renderMemberAddSelected();return;}
        toast(`${added.added} series added to ${state.members.title}.`);
        const collectionId=draft.collectionId;
        await loadCollections();
        await openCollection(collectionId);
    }
    async function collectionAction(action,data) {
        if(!state.members)return;
        const id=state.members.id;
        const result=await task(()=>api(`/collections/${id}/action`,{action,...data}));
        if(!result)return;
        toast('Collection updated.');await loadCollections();
        if(action==='delete'){closeMemberAdder();closeWorkspace();state.members=null;}
        else await openCollection(id);
    }
    function invalidateReorganization(type){
        reorganizationRequest++;
        if(state.reorganization?.type===type)state.reorganization=null;
        const prefix=type==='merge'?'merge':'split';
        $(prefix+'-apply').disabled=true;
        $(prefix+'-result').hidden=true;
    }
    function renderMergeOptions(){
        const owned=state.collections.filter(row=>row.source===0).sort((a,b)=>a.title.localeCompare(b.title));
        for(const key of ['merge-source','merge-target']){
            const select=$(key),old=select.value;
            select.innerHTML='<option value="">Choose Collection…</option>'+owned.map(row=>`<option value="${row.id}">${html(row.title)}</option>`).join('');
            if(owned.some(row=>String(row.id)===old))select.value=old;
        }
    }
    function closeSplit(){
        $('collection-split').hidden=true;
        invalidateReorganization('split');
    }
    function formatReorganization(plan){
        return `${plan.source.name} → ${plan.target.name} · ${plan.selectedCount} selected · ${plan.additions} to add${plan.removals?' · '+plan.removals+' to move':''}${plan.deleteSource?' · Delete source collection':''}`;
    }
    async function previewReorganization(type){
        const input=type==='merge'?{
            type,sourceId:Number($('merge-source').value),targetId:Number($('merge-target').value),deleteSource:$('merge-after').value==='delete'
        }:{
            type,sourceId:state.members?.id,name:$('split-name').value.trim(),ids:[...state.selectedMembers],move:$('split-mode').value==='move'
        };
        invalidateReorganization(type);
        const currentRequest=reorganizationRequest;
        const plan=await task(()=>api('/collections/reorganize/preview',input));
        if(!plan||currentRequest!==reorganizationRequest)return;
        state.reorganization=plan;
        $(type+'-result').textContent=formatReorganization(plan);
        $(type+'-result').hidden=false;
        $(type+'-apply').disabled=false;
    }
    async function applyReorganization(type){
        const plan=state.reorganization;
        if(!plan||plan.type!==type)return toast('Preview the collection changes first.');
        const answer=await modal({title:type==='merge'?'Merge Collections':'Split Collection',body:formatReorganization(plan)+'?',
            confirm:type==='merge'?'Merge Collections':'Split Collection',danger:plan.deleteSource||plan.removals>0});
        if(!answer)return;
        const result=await task(()=>api('/collections/reorganize/apply',{planId:plan.planId}));
        invalidateReorganization(type);
        if(!result)return;
        toast(type==='merge'?'Collections merged.':'Collection split.');
        if(type==='merge')$('collection-merge').hidden=true;
        else closeSplit();
        closeWorkspace({restoreFocus:false});state.members=null;
        await loadCollections();
    }
    async function renameCollection() {
        if(!state.members)return;
        const answer=await modal({title:'Edit Collection',body:'Changes are saved to the connected Kavita account.',
            fields:[{id:'name',label:'Collection name',value:state.members.title},{id:'summary',label:'Summary',value:state.members.summary,multiline:true}],confirm:'Save Collection'});
        if(answer)await collectionAction('rename',answer);
    }
    async function removeMembers(){
        if(!state.selectedMembers.size)return toast('Select members first.');
        const yes=await modal({title:'Remove Collection Members',body:`Remove ${state.selectedMembers.size} selected series from ${state.members.title}? This does not delete the series.`,confirm:'Remove Members',danger:true});
        if(yes)await collectionAction('remove',{ids:[...state.selectedMembers]});
    }
    async function deleteCollection(){
        if(!state.members)return;
        const response=await modal({title:'Delete Collection',body:`This deletes ${state.members.title} from Kavita, not its chapter files. Type the exact name to confirm.`,
            fields:[{id:'confirmName',label:'Collection name'}],confirm:'Delete Collection',danger:true});
        if(response)await collectionAction('delete',response);
    }
    async function newGroup(existingName=''){
        const answer=await modal({title:existingName?'Add to Collection':'New Collection',body:'Search for a series to add. Review its Kavita match before applying.',
            fields:[...(existingName?[]:[{id:'name',label:'Collection name'}]),{id:'series',label:'Series title',placeholder:'Search in Kavita'}],confirm:'Preview Collection'});
        if(!answer)return;
        const name=existingName||answer.name.trim();
        if(!name||!answer.series.trim())return toast('Enter a collection name and series title.');
        state.imported={schema:'panelkeeper-curator-collections/v1',collections:[{name,series:[{title:answer.series.trim()}]}]};
        state.selections={};showArea('import');await previewImport();
    }
    function renderFilters(){
        const query=$('filters-search').value.toLocaleLowerCase();
        const rows=state.filters.filter(row=>row.name.toLocaleLowerCase().includes(query));
        preserveWorkspacesBeforeRender($('filter-list'));
        $('filter-list').innerHTML=rows.map(row=>`<div class="curator-item"><div class="curator-item-head"><div><div class="curator-item-title">${html(row.name)}</div><div class="curator-item-sub">${row.entityType===0?'Series Smart Filter':'Native Filter · View Only'}</div></div>
          <div class="curator-actions"><button class="btn small" data-filter="view" data-id="${row.id}">View Rules</button>${row.entityType===0?`<button class="btn small" data-filter="edit" data-id="${row.id}">Edit</button><button class="btn small" data-filter="copy" data-id="${row.id}">Copy JSON</button><button class="btn small" data-filter="preset" data-id="${row.id}">Save as Preset</button><button class="btn small" data-filter="duplicate" data-id="${row.id}">Duplicate</button>`:''}<button class="btn small" data-filter="rename" data-id="${row.id}">Rename</button><button class="btn small danger" data-filter="delete" data-id="${row.id}">Delete</button></div></div></div>`).join('') || '<div class="curator-placeholder">No saved Smart Filters. Choose New Smart Filter to create one, or Paste JSON to import a shared filter.</div>';
        $('filter-list').querySelectorAll('[data-filter]').forEach(button=>button.addEventListener('click',()=>filterAction(button.dataset.filter,Number(button.dataset.id),button)));
    }
    async function viewSavedFilter(id,trigger=null){
        const details=await task(()=>api('/filters/'+id));
        if(!details)return;
        const list=details.readableRules||[];
        $('filter-view-name').textContent=details.name+' · Rules';
        const summary=details.editable===false?details.compatibilityReason:`${list.length} rule(s) · ${Number(details.definition?.combination)===1?'Match All (AND)':'Match Any (OR)'} · Limit ${Number(details.definition?.limitTo)||'All'}`;
        $('filter-view-rules').innerHTML=`<div class="curator-item-sub">${html(summary)}</div>`+
            (list.length?list.map((rule,index)=>`<div class="curator-definition-row"><strong>${index+1}. ${html(rule.label)}</strong> · ${html(rule.operator)} · ${html(rule.value||'(none)')}</div>`).join(''):'<div class="curator-definition-row">No editable Series rules provided.</div>');
        openWorkspace('filter-view',trigger);
    }
    async function ensureFilterOptions(){
        if(state.filterOptions)return state.filterOptions;
        const result=await task(()=>api('/filters/options'));
        if(result)state.filterOptions=result;
        return result;
    }
    async function loadFilters(){
        const result=await task(()=>api('/filters'));
        if(!result)return;
        state.filters=result;renderFilters();
        state.filterOptions=null;
        $('layout-filter').innerHTML='<option value="">Choose a saved filter…</option>'+result.filter(row=>row.entityType===0).map(row=>`<option value="${row.id}">${html(row.name)}</option>`).join('');
    }
    function emptyFilter(){return {id:0,name:'',entityType:0,statements:[{field:1,comparison:7,value:''}],combination:1,sortOptions:{sortField:1,isAscending:true},limitTo:0};}
    function scopeFromFilter(definition) {
        const indexes=(Array.isArray(definition.statements)?definition.statements:[]).map((row,i)=>[row,i]).filter(([row])=>Number(row.field)===19||Number(row.field)===7);
        if(!indexes.length)return {mode:'global',value:'',index:-1};
        if(Number(definition.combination)===1&&indexes.length===1){
            const [row,index]=indexes[0];
            if(Number(row.comparison)===0&&/^\d+$/.test(String(row.value||'')))return {mode:Number(row.field)===19?'library':'collection',value:String(row.value),index};
        }
        return {mode:'custom',value:'',index:-1};
    }
    function renderFilterScope(){
        const editor=state.filterEditor;
        if(!editor||editor.readonly)return;
        const select=$('filter-scope'),type=select.value,choices=$('filter-scope-choice'),value=$('filter-scope-value');
        const custom=select.querySelector('option[value="custom"]');
        custom.disabled=editor.initialScope!=='custom'&&!editor.definition.statements.some(row=>[7,19].includes(Number(row.field)));
        const targeted=type==='library'||type==='collection';
        choices.hidden=!targeted;
        if(targeted){
            const rows=type==='library'?(state.filterOptions?.libraries||[]):(state.filterOptions?.collections||[]);
            const current=editor.scopeMode===type?editor.scopeValue:'';
            value.innerHTML=`<option value="">Choose ${type}…</option>`+rows.map(row=>`<option value="${row.id}" ${String(row.id)===current?'selected':''}>${html(row.name)}</option>`).join('');
            choices.firstChild.textContent=type==='library'?'Choose Library':'Choose Collection';
        } else value.replaceChildren();
        const explanation=type==='global'?'All accessible series. No library or collection restrictions are added.':
            type==='custom'?'This filter contains collection/library conditions in its native rules. Edit those rules below to change the scope.':
            'This adds a native Kavita restriction. Choose Match All (AND) to keep the filter limited to this '+type+'.';
        $('filter-scope-note').textContent=explanation;
    }
    function openFilterEditor(definition,{id=0,revision='',issues=[],readonly=false,readonlyReason='',trigger=null}={}){
        const copy=structuredClone(definition||emptyFilter());
        const scope=scopeFromFilter(copy);
        if(!readonly&&scope.index>=0)copy.statements.splice(scope.index,1);
        state.filterEditor={id,revision,definition:copy,issues,readonly,initialScope:scope.mode,scopeMode:scope.mode,scopeValue:scope.value,scopeIndex:scope.index};
        openWorkspace('filter-detail',trigger);
        $('filter-preview-results').hidden=true;$('filter-share-area').hidden=true;
        $('filter-readonly-summary').hidden=!readonly;
        $('filter-builder').hidden=readonly;
        $('filter-detail-name').textContent=readonly?'Smart Filter Details':id?'Edit Smart Filter':'New Smart Filter';
        if(readonly){
            $('filter-readonly-summary').textContent=readonlyReason||'This Kavita filter is available for inspection but cannot be edited with the current Series editor.';
        } else {
            $('filter-name').value=copy.name||'';
            $('filter-name').readOnly=Boolean(id);
            $('filter-combination').value=String(copy.combination??1);
            const options=state.filterOptions||{sorts:[]};
            $('filter-sort').innerHTML=options.sorts.map(row=>`<option value="${row.id}">${html(row.name)}</option>`).join('');
            $('filter-sort').value=String(copy.sortOptions?.sortField||1);
            $('filter-sort-direction').value=copy.sortOptions?.isAscending===false?'0':'1';
            $('filter-limit').value=String(copy.limitTo||0);
            $('filter-scope').value=scope.mode;
            renderFilterScope();
            $('filter-copy').disabled=false;
            renderFilterRules();
        }
        $('filter-editor-issues').hidden=!issues.length;
        $('filter-editor-issues').textContent=issues.join(' ');
        $('filter-name').focus({preventScroll:true});
    }
    function fieldOptions(selected){
        const fields=state.filterOptions?.fields||[];
        return fields.map(f=>`<option value="${f.id}" ${f.id===selected?'selected':''}>${html(f.name)}</option>`).join('') +
            (!fields.some(f=>f.id===selected)?`<option value="${selected}" selected>Unknown field (${selected})</option>`:'');
    }
    function comparatorOptions(field,selected){
        const options=state.filterOptions||{fields:[],operators:[]};
        const allowed=options.fields.find(f=>f.id===field)?.operators||[];
        const operators=options.operators.filter(row=>allowed.includes(row.id));
        const all=operators.some(row=>row.id===selected)?operators:[...operators,{id:selected,label:`Unknown comparison (${selected})`}];
        return all.map(row=>`<option value="${row.id}" ${row.id===selected?'selected':''}>${html(row.label)}</option>`).join('');
    }
    function filterReferenceLabel(type,value){
        const options=state.filterOptions||{};
        const choices=type==='collection'?options.collections:options.libraries;
        return String(value||'').split(',').map(id=>choices?.find(row=>String(row.id)===id.trim())?.name||`Unknown #${id.trim()}`).join(', ');
    }
    function renderFilterRules(){
        const editor=state.filterEditor;
        if(!editor||editor.readonly)return;
        const rows=editor.definition.statements;
        const fields=state.filterOptions?.fields||[];
        const el=$('filter-rules');
        el.innerHTML=rows.map((rule,i)=>{
            const field=fields.find(f=>f.id===Number(rule.field));
            const type=field?.type||'unknown';
            const name=html(rule.value??'');
            const empty=[16,17].includes(Number(rule.comparison));
            let valueControl;
            if(type==='boolean')valueControl=`<select data-input="value" ${empty?'disabled':''}><option value="true" ${String(rule.value).toLowerCase()==='true'?'selected':''}>Yes</option><option value="false" ${String(rule.value).toLowerCase()==='false'?'selected':''}>No</option></select>`;
            else if(type==='collection'||type==='library'){
                const list=type==='collection'?state.filterOptions.collections:state.filterOptions.libraries;
                const exact=list?.some(x=>String(x.id)===String(rule.value));
                valueControl=String(rule.value).includes(',')?`<input data-input="value" value="${name}" placeholder="Comma-separated IDs" ${empty?'disabled':''}>`:`<select data-input="value" ${empty?'disabled':''}><option value="">Choose ${type}…</option>${!exact&&rule.value?`<option value="${name}" selected>Unmatched ID ${name}</option>`:''}${(list||[]).map(row=>`<option value="${row.id}" ${String(row.id)===String(rule.value)?'selected':''}>${html(row.name)}</option>`).join('')}</select>`;
            }else if(type==='unknown')valueControl=`<input data-input="value" readonly value="${name}">`;
            else if(type==='date'&&![14,15].includes(Number(rule.comparison)))valueControl=`<input data-input="value" type="date" value="${html(String(rule.value||'').slice(0,10))}" ${empty?'disabled':''}>`;
            else if(type==='number'||(type==='date'&&[14,15].includes(Number(rule.comparison)))){
                const isDays=Number(rule.field)===32||(type==='date'&&[14,15].includes(Number(rule.comparison)));
                const percentage=[5,20,28].includes(Number(rule.field));
                valueControl=`<input data-input="value" type="number" step="${isDays||[22].includes(Number(rule.field))?'1':'any'}" min="0" ${percentage?'max="100"':''} value="${name}" ${empty?'disabled':''} placeholder="${isDays?'Days':percentage?'Percent':Number(rule.field)===23?'Hours':'Number'}">`;
            } else valueControl=`<input data-input="value" type="text" value="${name}" ${empty?'disabled':''} placeholder="${type==='reference'?'Kavita value ID(s)':'Value'}">`;
            let note='';
            if(type==='collection'||type==='library')note=`Currently: ${html(filterReferenceLabel(type,rule.value))}`;
            if(type==='reference')note='This field uses Kavita-specific values; shared JSON requires remapping.';
            if(type==='unknown')note='Unsupported field; change it to a supported field before saving.';
            return `<div class="curator-filter-rule" data-rule="${i}"><label class="curator-field">Field<select data-input="field">${fieldOptions(Number(rule.field))}</select></label>
                <label class="curator-field">Comparison<select data-input="comparison">${comparatorOptions(Number(rule.field),Number(rule.comparison))}</select></label>
                <label class="curator-field curator-rule-value">Value${valueControl}</label>
                <button class="btn small danger" type="button" data-rule-remove="${i}" aria-label="Remove rule ${i+1}">Remove</button>${note?`<div class="curator-filter-rule-note">${note}</div>`:''}</div>`;
        }).join('');
        el.querySelectorAll('[data-rule]').forEach(node=>{
            const i=Number(node.dataset.rule);
            node.querySelector('[data-input="field"]').addEventListener('change',event=>{
                const row=rows[i]; row.field=Number(event.target.value);
                const field=fields.find(f=>f.id===row.field);
                row.comparison=field?.operators?.[0]??0;
                row.value=field?.type==='boolean'?'false':'';
                renderFilterRules();
            });
            node.querySelector('[data-input="comparison"]').addEventListener('change',event=>{
                rows[i].comparison=Number(event.target.value);renderFilterRules();
            });
            node.querySelector('[data-input="value"]').addEventListener('input',event=>{rows[i].value=event.target.value;});
            node.querySelector('[data-rule-remove]').addEventListener('click',()=>{
                if(rows.length===1&&$('filter-scope').value==='global'){toast('Add another rule before removing the last rule from a global filter.');return;}
                rows.splice(i,1);renderFilterRules();
            });
        });

        if(editor.initialScope==='global'){
            const customScope=rows.some(row=>[7,19].includes(Number(row.field)));
            if(customScope&&editor.scopeMode!=='custom')editor.scopeMode='custom';
            else if(!customScope&&editor.scopeMode==='custom')editor.scopeMode='global';
            $('filter-scope').value=editor.scopeMode;
            renderFilterScope();
        }
    }
    function editedFilter(){
        const editor=state.filterEditor;
        if(!editor||editor.readonly)throw new Error('Open an editable Series Smart Filter first.');
        const draft=structuredClone(editor.definition);
        draft.name=$('filter-name').value.trim();
        draft.combination=Number($('filter-combination').value);
        draft.sortOptions={sortField:Number($('filter-sort').value),isAscending:$('filter-sort-direction').value==='1'};
        draft.limitTo=Number($('filter-limit').value);
        const mode=$('filter-scope').value;
        if(mode==='custom'&&editor.initialScope!=='custom'&&!draft.statements.some(row=>[7,19].includes(Number(row.field))))throw new Error('Unsupported custom scope. Reopen the filter.');
        if(editor.initialScope==='custom'&&mode!=='custom')throw new Error('Edit the existing native library or collection rules to change this custom scope.');
        if(editor.initialScope==='global'&&draft.statements.some(row=>[7,19].includes(Number(row.field)))&&mode!=='custom')throw new Error('Remove custom native collection/library rules before choosing a different scope.');
        if(mode==='library'||mode==='collection'){
            if(draft.combination!==1)throw new Error('A selected library or collection requires Match All (AND); Kavita Any (OR) would also include series outside the selected scope.');
            const value=$('filter-scope-value').value;
            const rows=mode==='library'?(state.filterOptions?.libraries||[]):(state.filterOptions?.collections||[]);
            if(!rows.some(row=>String(row.id)===value))throw new Error(`Choose a valid ${mode} before saving or previewing the Smart Filter.`);
            if(draft.statements.length>=40)throw new Error('A Smart Filter supports at most 40 total rules including its selected scope.');
            const row={field:mode==='library'?19:7,comparison:0,value};
            draft.statements.splice(editor.scopeIndex<0?draft.statements.length:Math.min(editor.scopeIndex,draft.statements.length),0,row);
        }
        return draft;
    }
    async function openSavedFilter(id,duplicate=false,trigger=null){
        if(!(await ensureFilterOptions()))return;
        const details=await task(()=>api('/filters/'+id));
        if(!details)return;
        state.filterOptions=details.options;
        if(duplicate&&details.entityType!==0)return toast('Only Series Smart Filters can be duplicated here.');
        const definition=structuredClone(details.definition);
        definition.name=duplicate?details.name+' Copy':details.name;
        definition.id=duplicate?0:details.id;
        openFilterEditor(definition,{id:duplicate?0:details.id,revision:duplicate?'':details.revision,readonly:details.entityType!==0||details.editable===false,readonlyReason:details.compatibilityReason,trigger});
    }
    async function newFilter(trigger=null){
        if(!(await ensureFilterOptions()))return;
        openFilterEditor(emptyFilter(),{trigger});
    }
    async function saveFilter(){
        let definition;
        try{definition=editedFilter();}catch(error){message(error.message,true);return;}
        if(!definition.name||!definition.statements.length)return toast('Enter a filter name and at least one rule.');
        const editor=state.filterEditor;
        const confirm=await modal({title:editor.id?'Update Smart Filter':'Create Smart Filter',body:`${editor.id?'Update':'Create'} ${definition.name} in the connected Kavita account? The saved filter also controls any dashboard/sidebar placements using it.`,confirm:editor.id?'Save Changes':'Create Filter'});
        if(!confirm)return;
        const result=await task(()=>api('/filters/save',{id:editor.id,revision:editor.revision,definition}));
        if(!result)return;
        toast('Smart Filter saved and verified.');await loadFilters();await openSavedFilter(result.id);
    }
    async function previewFilter(){
        let definition;
        try{definition=editedFilter();}catch(error){message(error.message,true);return;}
        const result=await task(()=>api('/filters/preview',{definition}));
        if(!result)return;
        const area=$('filter-preview-results');area.hidden=false;
        area.innerHTML=`<strong>Preview: ${result.items.length} shown</strong>`+(result.items.map(row=>`<div class="curator-definition-row">${html(row.name)}</div>`).join('')||'<p>No matching series in the preview.</p>');
    }
    async function copyFilterJSON(id=0,trigger=null){
        let data;
        if(id){data=await task(()=>api('/filters/'+id+'/share'));if(!data)return;}
        else {let definition;try{definition=editedFilter();}catch(error){message(error.message,true);return;}data=await task(()=>api('/filters/share-draft',{definition}));if(!data)return;}
        const string=JSON.stringify(data,null,2)+'\n';
        state.sharedFilter=data;
        const panel=$('filter-share-area');
        if(id)openWorkspace('filter-share-area',trigger);
        else { $('filter-detail').after(panel); panel.hidden=false; }
        $('filter-share-json').value=string;
        try{
            if(!navigator.clipboard?.writeText)throw new Error('Clipboard unavailable');
            await navigator.clipboard.writeText(string);
            toast('Filter JSON copied.');
        }catch{
            $('filter-share-json').focus({preventScroll:true});$('filter-share-json').select();
            toast('Select and copy the JSON, or use Export JSON.');
        }
        panel.scrollIntoView?.({behavior:'smooth',block:'nearest'});
    }
    async function importFilterJSON(){
        let data;
        try{const raw=$('filter-paste-input').value;if(raw.length>150000)throw new Error('Smart Filter JSON is too large.');data=JSON.parse(raw);}
        catch(error){message('Invalid Smart Filter JSON: '+error.message,true);return;}
        const response=await task(()=>api('/filters/import',{data}));
        if(!response)return;
        state.filterOptions=response.options;
        openFilterEditor(response.definition,{issues:response.issues});
    }
    async function filterAction(action,id,trigger=null){
        const existing=state.filters.find(row=>row.id===id);
        if(!existing)return;
        if(action==='view'){await viewSavedFilter(id,trigger);return;}
        if(action==='edit'){await openSavedFilter(id,false,trigger);return;}
        if(action==='duplicate'){await openSavedFilter(id,true,trigger);return;}
        if(action==='copy'){await copyFilterJSON(id,trigger);return;}
        if(action==='preset'){await captureFilterPreset(id);return;}
        const confirmation=action==='delete'?'Delete Smart Filter':'Rename Filter';
        const answer=await modal({title:confirmation,body:action==='delete'?'Deleting a filter also removes its dashboard and sidebar placements.':'Changes apply to the connected account.',
            fields:[{id:action==='delete'?'confirmName':'name',label:action==='delete'?'Type the filter name':'Filter name',value:action==='delete'?'':existing.name}],confirm:confirmation,danger:action==='delete'});
        if(!answer)return;
        const result=await task(()=>api('/filters/action',{id,action,...answer}));
        if(!result)return;
        toast('Smart Filter updated.');
        if(state.filterEditor?.id===id){closeWorkspace();state.filterEditor=null;}
        await loadFilters();
        if(action==='delete')await loadLayout();
    }
    function streamTitle(item){return item.name||item.streamName||item.smartFilter?.name||`Stream ${item.id}`;}
    function renderLayout(){
        const items=[...state.layout].sort((a,b)=>Number(a.order||0)-Number(b.order||0));
        $('layout-list').innerHTML=items.map((item,index)=>{
            const filterId=Number(item.smartFilterId||item.smartFilter?.id||0);
            return `<div class="curator-item"><div class="curator-item-head"><div><span class="curator-item-title">${html(streamTitle(item))}</span> <span class="curator-pill">${item.visible?'Visible':'Hidden'}</span>
            <div class="curator-item-sub">${filterId?'Smart Filter':'Built-in or external stream'} · Position ${Number(item.order||0)+1}</div></div>
            <div class="curator-actions"><button class="btn small" data-layout="visibility" data-id="${item.id}">${item.visible?'Hide':'Show'}</button><button class="btn small" data-layout="up" data-id="${item.id}" ${index?'':'disabled'} aria-label="Move ${html(streamTitle(item))} up">↑</button><button class="btn small" data-layout="down" data-id="${item.id}" ${index<items.length-1?'':'disabled'} aria-label="Move ${html(streamTitle(item))} down">↓</button>${filterId?`<button class="btn small danger" data-layout="remove" data-id="${item.id}">Remove Placement</button>`:''}</div></div></div>`;
        }).join('') || '<div class="curator-placeholder">No layout streams returned by Kavita.</div>';
        $('layout-list').querySelectorAll('[data-layout]').forEach(button=>button.addEventListener('click',()=>layoutAction(button.dataset.layout,Number(button.dataset.id))));
    }
    async function loadLayout(){
        const result=await task(()=>api('/layout/'+state.layoutType));
        if(result){state.layout=result;renderLayout();}
    }
    async function layoutAction(action,id){
        const item=state.layout.find(row=>row.id===id);
        if(!item)return;
        if(action==='remove'){
            const answer=await modal({title:'Remove Placement',body:`Remove ${streamTitle(item)} from this layout? The Smart Filter itself stays saved.`,confirm:'Remove Placement',danger:true});
            if(!answer)return;
        }
        const value={action:action==='up'||action==='down'?'move':action,id,
            ...(action==='up'||action==='down'?{direction:action}:{visible:!item.visible})};
        const result=await task(()=>api('/layout/'+state.layoutType+'/action',value));
        if(result){state.layout=result.items;renderLayout();toast('Layout updated.');}
    }
    async function layoutAdd(){
        const id=Number($('layout-filter').value);
        if(!id)return toast('Choose a Smart Filter.');
        const answer=await modal({title:'Add Filter Placement',body:`Add this Smart Filter to the ${state.layoutType}?`,confirm:'Add Placement'});
        if(!answer)return;
        const result=await task(()=>api('/layout/'+state.layoutType+'/action',{action:'add',filterId:id}));
        if(result){state.layout=result.items;renderLayout();toast('Placement added.');}
    }
    function importText(raw,format){
        return window.CuratorCollectionImport.parseText(raw,format);
    }
    async function loadImportFile(){
        state.healthKind=null;
        const file=$('import-file').files?.[0];
        if(!file)throw new Error('Choose a collection export file.');
        if(file.size>1500000)throw new Error('The selected file is too large.');
        const ext=file.name.split('.').pop().toLowerCase();
        if(!['json','csv','txt'].includes(ext))throw new Error('Choose JSON, CSV, or TXT.');
        state.imported=importText(await file.text(),ext);state.selections={};$('apply-import').textContent='Apply Selected Matches';
    }
    async function previewImport(preloadedResult=null){
        if(!state.imported){message('Choose a collection export first.',true);return;}
        const result=preloadedResult||await task(()=>state.healthKind?api('/health/preview',{kind:state.healthKind,selections:state.selections}).then(r=>r.preview):api('/import/preview',{data:state.imported,selections:state.selections}));
        if(!result)return;
        state.plan=result;
        $('import-preview').hidden=false;$('import-report').hidden=true;
        const total=result.groups.reduce((count,g)=>count+g.additions.length,0);
        const skipped=result.groups.reduce((count,g)=>count+g.skipped,0);
        const removals=result.groups.reduce((count,g)=>count+(g.removals?.length||0),0);
        const emptyCreates=result.groups.filter(g=>g.createEmpty).length;
        $('apply-import').textContent=result.mode==='health_replace'?(result.groups[0]?.targetId?'Replace Members':'Create Collection'):emptyCreates&&!total?'Create Empty Collections':'Apply Selected Matches';
        $('import-summary').textContent=result.mode==='health_replace'
            ?`${result.groups[0].name} · ${total} to add · ${removals} to remove · ${skipped} need matching.`
            :`${result.groups.length} collection(s) · ${total} new memberships · ${emptyCreates} empty collection(s) to create · ${skipped} unmatched or ambiguous · Preview expires in 10 minutes.`;
        $('import-results').innerHTML=result.groups.map(group=>`<div class="curator-import-group"><h4>${html(group.name)} · ${result.mode==='health_replace'?(group.targetId?'Replace membership':'Create collection'):group.targetId?'Merge with existing':group.createEmpty?'Create empty collection':'Create collection'} · ${group.additions.length} add${result.mode==='health_replace'?' · '+(group.removals?.length||0)+' remove':''}</h4>
          ${group.rows.map(row=>{
              const key=JSON.stringify([group.name,row.key]);
              const choices=row.candidates.map(c=>`<option value="${c.id}" ${row.selectedId===c.id?'selected':''}>${html(c.name)}${c.libraryName?' · '+html(c.libraryName):''}</option>`).join('');
              return `<div class="curator-import-row"><strong>${html(row.title)}</strong><div class="curator-actions"><select data-match="${html(key)}" aria-label="Match for ${html(row.title)}"><option value="0">Skip / unresolved</option>${choices}</select><button class="btn small" type="button" data-search-match="${html(key)}" data-search-title="${html(row.title)}">Search</button></div><span class="status ${row.selectedId?'curator-good':'curator-bad'}">${html(row.match)}</span></div>`;
          }).join('')}</div>`).join('');
        $('import-results').querySelectorAll('[data-match]').forEach(select=>select.addEventListener('change',()=>{
            state.selections[select.dataset.match]={id:Number(select.value)||0,query:state.selections[select.dataset.match]?.query||''};
            state.plan=null;$('apply-import').disabled=true;
            $('import-summary').textContent='Matches changed. Click Recheck Matches before applying.';
        }));
        $('import-results').querySelectorAll('[data-search-match]').forEach(button=>button.addEventListener('click',async()=>{
            const answer=await modal({title:'Search Kavita Series',body:'Search the connected account for the correct edition or alternate title.',fields:[{id:'query',label:'Search title',value:button.dataset.searchTitle}],confirm:'Search'});
            if(!answer?.query?.trim())return;
            const matches=await task(()=>api('/series-search?query='+encodeURIComponent(answer.query.trim())));
            if(!matches)return;
            const key=button.dataset.searchMatch;
            const select=[...$('import-results').querySelectorAll('[data-match]')].find(el=>el.dataset.match===key);
            if(!select)return;
            for(const match of matches){
                if([...select.options].some(opt=>Number(opt.value)===match.id))continue;
                const option=document.createElement('option');option.value=match.id;option.textContent=match.name+(match.libraryName?' · '+match.libraryName:'');select.append(option);
            }
            state.selections[key]={id:Number(select.value)||0,query:answer.query.trim()};
            state.plan=null;$('apply-import').disabled=true;
            $('import-summary').textContent='Choose the correct result, then click Recheck Matches.';
        }));
        $('apply-import').disabled=result.mode==='health_replace'?Boolean(skipped)||!(total+removals):!(total+emptyCreates);
        $('import-preview').scrollIntoView({behavior:'smooth',block:'start'});
    }
    async function reviewLibraryHealth(kind) {
        const result=await task(()=>api('/health/preview',{kind}));
        if(!result)return;
        state.imported=result.data;
        state.healthKind=kind;
        state.selections={};
        state.plan=null;
        showArea('import');
        await previewImport(result.preview);
        if(result.preview)toast(`${result.sourceCount} series identified for ${kind==='gaps'?'gaps':'broken CBZs'}.`);
    }
    async function applyImport(){
        if(!state.plan)return toast('Recheck the matches first.');
        const plan=state.plan;
        const count=plan.groups.reduce((sum,g)=>sum+g.additions.length,0);
        const removes=plan.groups.reduce((sum,g)=>sum+(g.removals?.length||0),0);
        const emptyCreates=plan.groups.filter(g=>g.createEmpty).length;
        if(plan.mode==='health_replace'&&plan.groups.some(g=>g.skipped))return toast('Resolve all unmatched series before replacing collection members.');
        if(!count&&!removes&&!emptyCreates)return toast('Collection memberships are already current.');
        const health=plan.mode==='health_replace';
        const creatingHealth=health&&!plan.groups[0].targetId;
        const clearAll=health&&plan.groups.some(g=>g.existingCount>0&&g.desiredCount===0);
        const answer=await modal({title:health?(creatingHealth?'Create Library Health Collection':'Update Library Health Collection'):'Apply Collection Import',
            body:health?(creatingHealth?`Create ${plan.groups[0].name} for ${plan.account.username} with ${count} members?`:`Replace the membership of ${plan.groups[0].name} for ${plan.account.username}? ${count} additions, ${removes} removals. Only the selected health collection changes.`):
                `Add ${count} series memberships across ${plan.groups.length} collection(s) to ${plan.account.username}?${emptyCreates?' Create '+emptyCreates+' empty collection(s).':''}`,
            fields:clearAll?[{id:'confirmName',label:'Type the collection name to confirm clearing all members'}]:[],confirm:health?(creatingHealth?'Create Collection':'Replace Members'):'Apply Import',danger:health&&removes>0});
        if(clearAll&&answer?.confirmName!==plan.groups[0].name)return toast('Type the exact collection name.');
        if(!answer)return;
        const result=await task(()=>api('/import/apply',{planId:plan.planId}));
        if(!result)return;
        state.plan=null;state.healthKind=null;$('apply-import').disabled=true;
        $('import-preview').hidden=true;$('import-report').hidden=false;
        $('import-report').innerHTML='<h3>Import Results</h3>'+result.results.map(row=>`<div class="curator-definition-row"><strong>${html(row.name)}</strong> · ${html(row.status==='verified'?'Verified':row.status==='unchanged'?'Unchanged':'Needs attention')} · ${row.added} added${row.removed?' · '+row.removed+' removed':''}${row.skipped?' · '+row.skipped+' skipped':''}${row.error?' · '+html(row.error):''}</div>`).join('');
        toast(result.results.some(row=>row.status==='uncertain_or_failed')?'Some collections could not be imported. Review the results.':'Import finished. Review the results.');await loadCollections();
    }
    async function exportData(){
        const result=await task(()=>api('/export'));
        if(!result)return;
        const file=new Blob([JSON.stringify(result,null,2)+'\n'],{type:'application/json'});
        const url=URL.createObjectURL(file),link=document.createElement('a');
        link.href=url;link.download='panelkeeper-curator-collections.json';link.click();setTimeout(()=>URL.revokeObjectURL(url),1500);
    }
    const starterFilters=[
        {name:'New & Unread',description:'Newest additions you have not started.',statements:[{field:20,comparison:0,value:'0'}],sortField:2,ascending:false},
        {name:'Continue Reading',description:'Started but not finished; most recently updated chapters first.',statements:[{field:20,comparison:1,value:'0'},{field:20,comparison:3,value:'100'}],sortField:4,ascending:false},
        {name:'New Chapters To Read',description:'Series not fully read, sorted by the latest chapter added.',statements:[{field:20,comparison:3,value:'100'}],sortField:4,ascending:false},
        {name:'Want To Read (Unread)',description:'Wishlisted series you have not started.',statements:[{field:26,comparison:0,value:'true'},{field:20,comparison:0,value:'0'}]},
        {name:'Top Rated By Me',description:'Series you rated, highest personal rating first.',statements:[{field:5,comparison:1,value:'0'}],sortField:10,ascending:false},
        {name:'Unrated Series',description:'Series without a personal rating.',statements:[{field:5,comparison:0,value:'0'}]},
        {name:'Finished Reading',description:'Series at 100% reading progress.',statements:[{field:20,comparison:0,value:'100'}]},
        {name:'Short Unread List',description:'The 25 newest unread series.',statements:[{field:20,comparison:0,value:'0'}],sortField:2,ascending:false,limitTo:25}
    ];
    function renderStarterFilters(){
        $('preset-starters').innerHTML=starterFilters.map((row,i)=>`<div class="curator-item"><div class="curator-item-head"><div><strong class="curator-item-title">${html(row.name)}</strong><div class="curator-item-sub">${html(row.description)}</div></div><button class="btn small" type="button" data-starter="${i}">Open in Editor</button></div></div>`).join('');
        $('preset-starters').querySelectorAll('[data-starter]').forEach(button=>button.addEventListener('click',()=>openStarterFilter(Number(button.dataset.starter))));
    }
    async function openStarterFilter(index){
        if(!starterFilters[index]||!(await ensureFilterOptions()))return;
        const starter=starterFilters[index];
        const options=state.filterOptions||{};
        const valid=starter.statements.every(rule=>options.fields?.some(f=>f.id===rule.field&&f.operators.includes(rule.comparison)));
        if(!valid)return message('This starter needs a field or operator unavailable in your Kavita version.',true);
        const definition=emptyFilter();definition.name=starter.name;definition.statements=structuredClone(starter.statements);
        if(starter.sortField)definition.sortOptions={sortField:starter.sortField,isAscending:starter.ascending!==false};
        if(starter.limitTo)definition.limitTo=starter.limitTo;
        showArea('filters');openFilterEditor(definition);
    }
    function renderPresets() {
        const search=$('preset-search').value.toLocaleLowerCase();
        const rows=state.presets.filter(item=>item.name.toLocaleLowerCase().includes(search));
        const size=Number($('preset-page-size').value)||5;
        state.presetPage=Math.min(state.presetPage,Math.max(0,Math.ceil(rows.length/size)-1));
        preserveWorkspacesBeforeRender($('preset-list'));
        $('preset-list').innerHTML=rows.slice(state.presetPage*size,(state.presetPage+1)*size).map(row=>`<div class="curator-item"><div class="curator-item-head"><div><div class="curator-item-title">${html(row.name)}</div>
          <div class="curator-item-sub">${row.rules} rule(s) · Updated ${html(new Date(row.updatedAt).toLocaleDateString())}</div></div>
          <div class="curator-actions"><button class="btn small" data-preset="open" data-id="${html(row.id)}">Open in Editor</button><button class="btn small" data-preset="copy" data-id="${html(row.id)}">Copy JSON</button><button class="btn small" data-preset="export" data-id="${html(row.id)}">Export</button><button class="btn small" data-preset="rename" data-id="${html(row.id)}">Rename</button><button class="btn small danger" data-preset="delete" data-id="${html(row.id)}">Delete</button></div></div></div>`).join('') || '<div class="curator-placeholder">No saved Smart Filter presets. Save one existing filter, or paste JSON copied from Smart Filters.</div>';
        pager('preset-pager',state.presetPage,rows.length,size,page=>{state.presetPage=page;renderPresets();});
        $('preset-list').querySelectorAll('[data-preset]').forEach(button=>button.addEventListener('click',()=>presetAction(button.dataset.preset,button.dataset.id,button)));
    }
    async function loadPresets() {
        const list=await task(()=>api('/presets'));
        if(!list)return;
        state.presets=list;renderPresets();
    }
    async function loadLegacyPresets(){
        const rows=await task(()=>api('/presets/legacy'));
        if(!rows)return;
        $('legacy-preset-area').hidden=!rows.length;
        $('legacy-preset-list').innerHTML=rows.map(row=>`<div class="curator-item"><div class="curator-item-head"><strong>${html(row.name)}</strong><div class="curator-actions"><button class="btn small" data-legacy-id="${html(row.id)}">Download Original JSON</button></div></div></div>`).join('');
        $('legacy-preset-list').querySelectorAll('[data-legacy-id]').forEach(button=>button.addEventListener('click',async()=>{
            const saved=await task(()=>api('/presets/legacy/'+encodeURIComponent(button.dataset.legacyId)));
            if(saved)downloadJSON(saved.bundle,'panelkeeper-curator-legacy-bundle-'+saved.name);
        }));
    }
    function showPresetCreate(filterId=0,trigger=null) {
        openWorkspace('preset-create',trigger);
        $('preset-filter-choice').innerHTML='<option value="">Select Smart Filter…</option>'+state.filters.filter(row=>row.entityType===0).map(row=>`<option value="${row.id}">${html(row.name)}</option>`).join('');
        $('preset-filter-choice').value=filterId?String(filterId):'';
        $('preset-filter-choice').focus({preventScroll:true});
    }
    async function captureFilterPreset(id) {
        const result=await task(()=>api('/presets/capture',{filterId:id}));
        if(!result)return;
        showArea('presets');closeWorkspace({restoreFocus:false});
        await loadPresets();
        toast('Individual Smart Filter preset saved.');
    }
    async function capturePreset() {
        const id=Number($('preset-filter-choice').value);
        if(!id)return toast('Choose one Smart Filter.');
        await captureFilterPreset(id);
    }
    async function importPreset() {
        try {
            const file=$('preset-paste-file').files?.[0];
            if(file&&file.size>1000000)throw new Error('Smart Filter JSON exceeds 1 MB.');
            const pasted=$('preset-paste-json').value.trim();
            const raw=pasted||(file?await file.text():'');
            if(!raw)throw new Error('Paste JSON copied from Smart Filters or select a JSON file.');
            if(raw.length>1000000)throw new Error('Smart Filter JSON exceeds 1 MB.');
            let data;
            try {data=JSON.parse(raw);} catch(error){throw new Error('Paste valid Smart Filter JSON. CSV, TXT and collection files belong in Import & Export.');}
            const result=await api('/presets/import',{bundle:data,name:$('preset-import-name').value.trim()});
            closeWorkspace({restoreFocus:false});$('preset-paste-file').value='';$('preset-paste-json').value='';$('preset-import-name').value='';
            await loadPresets();toast('Smart Filter preset imported.');
        }catch(error){message(error.message,true);}
    }
    async function loadPresetFilter(id){
        const saved=await task(()=>api('/presets/'+encodeURIComponent(id)));
        if(!saved)return;
        const row=saved.filter;
        const response=await task(()=>api('/filters/import',{data:row}));
        if(!response)return;
        state.filterOptions=response.options;
        showArea('filters');
        openFilterEditor(response.definition,{issues:response.issues});
        if(state.filters.some(f=>f.name.toLocaleLowerCase()===row.name.toLocaleLowerCase()))toast('This name is already in use. Choose a different name before saving a new Smart Filter.');
    }
    function downloadJSON(data,name){
        const text=JSON.stringify(data,null,2)+'\n';
        const url=URL.createObjectURL(new Blob([text],{type:'application/json'}));
        const link=document.createElement('a');link.href=url;link.download=('panelkeeper-'+name.replace(/^panelkeeper[-_ ]*/i,'')).toLocaleLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,85)+'.json';
        link.click();setTimeout(()=>URL.revokeObjectURL(url),1500);
    }
    async function copyPreset(id){
        const saved=await task(()=>api('/presets/'+encodeURIComponent(id)));
        if(!saved)return;
        const value=JSON.stringify(saved.filter,null,2)+'\n';
        try{
            if(!navigator.clipboard?.writeText)throw new Error('Clipboard unavailable');
            await navigator.clipboard.writeText(value);
            toast('Smart Filter JSON copied.');
        }catch{toast('Clipboard unavailable. Use Export to download the Smart Filter JSON.');}
    }
    async function saveEditorPreset(){
        let data;
        try {data=portableDraft();}catch(error){message(error.message,true);return;}
        const result=await task(()=>api('/presets/import',{bundle:data}));
        if(!result)return;
        toast('Smart Filter preset saved.');await loadPresets();
    }
    async function presetAction(action,id,trigger=null) {
        const row=state.presets.find(item=>item.id===id);
        if(!row)return;
        if(action==='open')return loadPresetFilter(id);
        if(action==='copy')return copyPreset(id);
        if(action==='export'){const details=await task(()=>api('/presets/'+encodeURIComponent(id)));if(details)downloadJSON(details.filter,'smart-filter-'+details.name);return;}
        if(action==='rename') {
            const answer=await modal({title:'Rename Preset',body:'This renames the saved Curator preset only, not Kavita filters or collections.',fields:[{id:'name',label:'Preset Name',value:row.name}],confirm:'Rename Preset'});
            if(!answer)return;
            const result=await task(()=>api('/presets/action',{action:'rename',id,name:answer.name}));
            if(result)await loadPresets();
        } else if(action==='delete') {
            const answer=await modal({title:'Delete Saved Preset',body:`Delete ${row.name} from Curator? Kavita filters and collections will not be changed.`,confirm:'Delete Preset',danger:true});
            if(!answer)return;
            const result=await task(()=>api('/presets/action',{action:'delete',id}));
            if(result)await loadPresets();
        }
    }
    async function refresh(){
        if(!(await connection()))return;
        await loadCollections();await loadFilters();await loadLayout();await loadPresets();await loadLegacyPresets();
    }
    document.querySelectorAll('[data-area]').forEach(button=>button.addEventListener('click',()=>showArea(button.dataset.area)));
    window.addEventListener('hashchange',()=>showArea(location.hash.slice(1)));
    $('collection-merge-open').addEventListener('click',()=>{
        closeWorkspace({restoreFocus:false});state.members=null;$('collection-merge').hidden=false;
        renderMergeOptions();$('merge-source').value='';$('merge-target').value='';$('merge-after').value='keep';invalidateReorganization('merge');
        $('collection-merge').scrollIntoView?.({behavior:'smooth',block:'nearest'});
    });
    $('collection-merge-close').addEventListener('click',()=>{$('collection-merge').hidden=true;invalidateReorganization('merge');});
    for(const id of ['merge-source','merge-target','merge-after'])$(id).addEventListener('change',()=>invalidateReorganization('merge'));
    $('merge-preview').addEventListener('click',()=>previewReorganization('merge'));
    $('merge-apply').addEventListener('click',()=>applyReorganization('merge'));
    $('members-split').addEventListener('click',()=>{
        $('collection-split').hidden=false;$('split-name').value='';$('split-mode').value='move';invalidateReorganization('split');
        $('collection-split').scrollIntoView?.({behavior:'smooth',block:'nearest'});
    });
    $('collection-split-close').addEventListener('click',closeSplit);
    $('split-name').addEventListener('input',()=>invalidateReorganization('split'));
    $('split-mode').addEventListener('change',()=>invalidateReorganization('split'));
    $('split-preview').addEventListener('click',()=>previewReorganization('split'));
    $('split-apply').addEventListener('click',()=>applyReorganization('split'));
    $('collection-refresh').addEventListener('click',loadCollections);
    $('collection-gaps-preview').addEventListener('click',()=>reviewLibraryHealth('gaps'));
    $('collection-broken-preview').addEventListener('click',()=>reviewLibraryHealth('broken'));
    $('collection-new').addEventListener('click',()=>newGroup());
    $('collection-search').addEventListener('input',()=>{state.collectionPage=0;renderCollections();});
    $('collection-size').addEventListener('change',()=>{state.collectionPage=0;renderCollections();});
    $('collection-close').addEventListener('click',()=>{closeMemberAdder();closeWorkspace();state.members=null;});
    $('collection-rename').addEventListener('click',renameCollection);
    $('collection-delete').addEventListener('click',deleteCollection);
    $('member-search').addEventListener('input',()=>{state.memberPage=0;renderMembers();});
    $('member-size').addEventListener('change',()=>{state.memberPage=0;renderMembers();});
    $('members-remove').addEventListener('click',removeMembers);
    $('members-add').addEventListener('click',showMemberAdder);
    $('member-add-close').addEventListener('click',closeMemberAdder);
    $('member-add-search').addEventListener('click',searchMemberAdd);
    $('member-add-query').addEventListener('keydown',event=>{if(event.key==='Enter'){event.preventDefault();searchMemberAdd();}});
    $('member-add-clear').addEventListener('click',()=>{if(state.memberAdder){state.memberAdder.selected.clear();renderMemberAddResults();}});
    $('member-add-confirm').addEventListener('click',addSelectedMembers);
    $('filters-refresh').addEventListener('click',loadFilters);
    $('filters-search').addEventListener('input',renderFilters);
    $('filter-detail-close').addEventListener('click',()=>{closeWorkspace();state.filterEditor=null;});
    $('filters-new').addEventListener('click',event=>newFilter(event.currentTarget));
    $('filters-paste').addEventListener('click',()=>{openWorkspace('filter-paste-panel');$('filter-paste-input').focus({preventScroll:true});});
    $('filter-paste-close').addEventListener('click',()=>closeWorkspace());
    $('filter-paste-load').addEventListener('click',importFilterJSON);
    $('filter-scope').addEventListener('change',event=>{
        const editor=state.filterEditor;
        if(!editor)return;
        if((editor.initialScope==='custom'||(editor.initialScope==='global'&&editor.definition.statements.some(row=>[7,19].includes(Number(row.field)))))&&event.target.value!=='custom'){
            event.target.value='custom';return toast('Edit or remove the native collection/library rules before changing this scope.');
        }
        editor.scopeMode=event.target.value;
        editor.scopeValue='';
        renderFilterScope();
    });
    $('filter-scope-value').addEventListener('change',event=>{if(state.filterEditor)state.filterEditor.scopeValue=event.target.value;});
    $('filter-add-rule').addEventListener('click',()=>{if(!state.filterEditor||state.filterEditor.definition.statements.length>=40)return toast('Maximum 40 rules.');state.filterEditor.definition.statements.push({field:1,comparison:7,value:''});renderFilterRules();});
    $('filter-save').addEventListener('click',saveFilter);
    $('filter-preview').addEventListener('click',previewFilter);
    $('filter-copy').addEventListener('click',()=>copyFilterJSON());
    $('filter-export-json').addEventListener('click',()=>{if(state.sharedFilter)downloadJSON(state.sharedFilter,'smart-filter-'+(state.sharedFilter.name||'untitled'));});
    $('filter-share-close').addEventListener('click',()=>{const panel=$('filter-share-area');panel.hidden=true;if(!state.filterEditor||$('filter-detail').hidden)closeWorkspace();});
    $('layout-refresh').addEventListener('click',loadLayout);
    $('layout-type').addEventListener('change',()=>{state.layoutType=$('layout-type').value;loadLayout();});
    $('layout-add').addEventListener('click',layoutAdd);
    $('preview-import').addEventListener('click',()=>task(async()=>{await loadImportFile();await previewImport();}));
    $('recheck-import').addEventListener('click',()=>previewImport());
    $('apply-import').addEventListener('click',applyImport);
    $('presets-refresh').addEventListener('click',loadPresets);
    $('preset-search').addEventListener('input',()=>{state.presetPage=0;renderPresets();});
    $('preset-page-size').addEventListener('change',()=>{state.presetPage=0;renderPresets();});
    $('presets-new').addEventListener('click',event=>showPresetCreate(0,event.currentTarget));
    $('filter-save-preset').addEventListener('click',saveEditorPreset);
    $('filter-view-close').addEventListener('click',()=>closeWorkspace());
    $('connection-check').addEventListener('click',connection);
    $('preset-create-close').addEventListener('click',()=>closeWorkspace());
    $('preset-create-save').addEventListener('click',capturePreset);
    $('presets-paste').addEventListener('click',()=>{openWorkspace('preset-paste-panel');$('preset-paste-json').focus({preventScroll:true});});
    $('preset-paste-close').addEventListener('click',()=>closeWorkspace());
    $('preset-paste-save').addEventListener('click',importPreset);
    $('export-collections').addEventListener('click',exportData);
    renderStarterFilters();showArea(location.hash.slice(1));refresh();
})();
