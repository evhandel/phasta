// Native WKWebView acceptance for compact lap diagnostics.
const $=id=>document.getElementById(id),frame=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
const until=Date.now()+30000;
// Also wait for sectors to load: it redraws the table, and previously found elements get detached.
while(!$('sessionLaps')?.children.length||($('sectorMenuAnchor').hidden&&$('sectorSetup').hidden)){if(Date.now()>until)throw new Error('Session table did not load');await new Promise(r=>setTimeout(r,80));}
await frame();
const metadata=await (await fetch('/api/v1/sessions/'+new URLSearchParams(location.hash.slice(1)).get('session')+'/laps')).json();
const visible=metadata.laps.filter((lap,i)=>i!==0||!['out','crossing'].includes(lap.type));
const headings=[...$('sessionLapTable').querySelectorAll('th')].map(th=>th.textContent);
if(headings.some(value=>/^(Статус|Status)$/.test(value)))throw new Error('Status column still present');
const rows=[...$('sessionLaps').children];
let unavailable=0;
visible.forEach((lap,i)=>{
 const info=rows[i].querySelector('.lap-info');
 if(Boolean(info)===Boolean(lap.eligible))throw new Error('Unexpected diagnostic icon on lap '+lap.lap);
 if([...rows[i].children].reduce((sum,cell)=>sum+cell.colSpan,0)!==headings.length)throw new Error('Header/cell mismatch');
 if(Boolean(lap.eligible)!==rows[i].classList.contains('lap-analysable')||Boolean(lap.eligible)!==Boolean(rows[i].querySelector('input.lap-compare')))throw new Error('Only eligible laps open analysis and can be compared: lap '+lap.lap);
 if(!lap.eligible&&!rows[i].title)throw new Error('Unavailable lap has no hover reason: lap '+lap.lap);
 if((lap.type!=='full')!==Boolean(rows[i].querySelector('.lap-partial-label')))throw new Error('Incomplete-lap label mismatch: lap '+lap.lap);
 if(info)unavailable++;
});
if(!unavailable)throw new Error('Fixture must include a partial or invalid lap');
let info=$('sessionLaps').querySelector('.lap-info');
info.scrollIntoView({block:'center'});await frame();
const compared=()=>[...$('sessionLaps').querySelectorAll('input.lap-compare:checked')].map(check=>check.dataset.lapId).join();
const selected=compared(),address=location.href;
info.dispatchEvent(new PointerEvent('pointerenter'));await frame();
const tip=$('lapInfoTooltip');
if(tip.hidden||tip.getAttribute('role')!=='tooltip'||!tip.textContent.match(/недоступен|unavailable/))throw new Error('Hover diagnostic missing');
const hoverText=tip.textContent;
info.focus();await frame();
if(tip.hidden||info.getAttribute('aria-describedby')!==tip.id)throw new Error('Keyboard diagnostic missing');
info.click();await frame();
if(compared()!==selected||location.href!==address)throw new Error('Info click changed the comparison or navigated');
info.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await frame();
if(!tip.hidden)throw new Error('Escape did not dismiss tooltip');
info.blur();info.focus();await frame();
if(tip.hidden)throw new Error('Refocus did not restore tooltip');
const rect=tip.getBoundingClientRect();
if(rect.left<0||rect.right>innerWidth||rect.top<0||rect.bottom>innerHeight)throw new Error('Tooltip clipped by viewport');
return {ok:true,headings,rows:rows.length,indicators:unavailable,hoverText,keyboard:true,escape:true,selectionPreserved:true};
