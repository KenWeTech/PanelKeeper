 'use strict';
(() => {
    const trigger=document.querySelector('[data-page-switcher]');
    if(trigger){
        const dialog=document.createElement('dialog');dialog.className='pk-pages-dialog';dialog.setAttribute('aria-labelledby','pk-pages-title');
        dialog.innerHTML='<div class="pk-pages-head"><h2 id="pk-pages-title">PanelKeeper Pages</h2></div><nav class="pk-pages-links" aria-label="Choose a page"></nav><button type="button" class="pk-pages-close" aria-label="Close page selection">Close</button>';
        const pages=[{name:'Main App',path:'/'},{name:'Wanted Chapters',path:'/wanted'},{name:'Curator',path:'/curator'}];
        const current=location.pathname.replace(/\/$/,'')||'/';
        for(const page of pages){const link=document.createElement('a');link.href=page.path;link.textContent=page.name;if(page.path===current){link.setAttribute('aria-current','page');const note=document.createElement('small');note.textContent='Current';link.append(note);}dialog.querySelector('nav').append(link);}
        document.body.append(dialog);
        dialog.querySelector('.pk-pages-close').addEventListener('click',()=>dialog.close());
        dialog.addEventListener('click',event=>{if(event.target===dialog)dialog.close();});
        dialog.addEventListener('close',()=>trigger.focus({preventScroll:true}));
        trigger.addEventListener('click',()=>{if(!dialog.open)dialog.showModal();});
    }
    const footer=document.querySelector('[data-page-version]');
    if(footer)fetch('/api/health',{cache:'no-store'}).then(res=>{if(!res.ok)throw new Error('Unavailable');return res.json();}).then(data=>{footer.textContent=typeof data.version==='string'&&data.version.trim()?data.version.replace(/^v(?=\d)/i,''):'Unavailable';}).catch(()=>footer.textContent='Unavailable');
})();
