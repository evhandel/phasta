// Native check: empty isolated library → "Open demo" → the session screen right away
// with ready sectors S1/S2/S3 and theoretical best, without recalculation or a background job.
// Then the "Laps" block: compare checkboxes, the "Compare …" button, the "Sectors ⚙" menu, a row click.
// The viewer is not opened (the click on the row link is cancelled) so the snapshot stays on the session screen.
const $=id=>document.getElementById(id), I=window.LapScopeI18n;
const fail=message=>{throw new Error(message);};
const statValue=kind=>$('sessionStats').querySelector('.session-stat-'+kind+' .session-stat-value');
const wait=async(test,label,ms=30000)=>{const until=Date.now()+ms;while(!test()){if(Date.now()>until)fail(label);await new Promise(r=>setTimeout(r,50));}};
await wait(()=>$('libraryLoading').hidden,'Empty library did not load');
if($('libraryEmpty').hidden||$('sessions').children.length)fail('Use a new empty isolated library');
$('emptyDemo').click();
await wait(()=>!$('sessionScreen').hidden,'Demo session did not open');
const sessionId=decodeURIComponent(location.hash.replace(/^#session=/,''));
await wait(()=>statValue('theoretical')&&!$('sectorMenuAnchor').hidden&&$('sessionLaps').querySelector('.sector-time'),'Sector results did not render');
const state=await (await fetch('/api/v1/sessions/'+sessionId+'/sectors')).json();
if(state.status!=='ready')fail('Sectors are not ready: '+state.status);
if(state.version.gates.map(gate=>gate.position_m).join()!=='465,890')fail('Unexpected gates: '+state.version.gates.map(gate=>gate.position_m));
// Header: driver "Demo", the demo kart and tire from the reference lists — "RM Senior · LeCont".
const meta=$('sessionMeta').textContent;
if($('sessionMeta').hidden||!meta.split(' · ').includes('Demo')||!meta.includes('RM Senior · LeCont'))fail('Session meta: '+meta);
const jobs=await (await fetch('/api/v1/jobs')).json();
if((jobs.jobs||[]).length)fail('Demo started a background job instead of installing prepared data');
const sectorJobs=(jobs.jobs||[]).filter(job=>/sector/.test(job.kind||''));
if(sectorJobs.length)fail('Demo started a sector job: '+JSON.stringify(sectorJobs));
if($('sectorCalculationProgress'))fail('Sector calculation is in progress');
// Ready sectors do not offer recalculation and do not show a separate panel.
if($('recalculateSectors')||/Нужен пересчёт|needs recalculation|Recalculation needed/i.test($('sessionSectors').textContent))fail('Session asks for recalculation');
if($('sessionSectors').querySelector('h3,details,button,a'))fail('Separate sector panel is back: '+$('sessionSectors').innerHTML);
// Best and theoretical are in the header stats row; the sectors block does not duplicate them.
const theoretical=statValue('theoretical').textContent.trim(),bestLap=statValue('best')?.textContent.trim()||'';
if(theoretical!=='0:54.738')fail('Theoretical best: '+theoretical);
if(bestLap!=='0:54.878')fail('Best lap: '+bestLap);
const disclaimer=I.t('Сумма лучших секторов — не реально проеханный круг и не обещание достижимого времени.');
if(statValue('theoretical').closest('.session-stat').title!==disclaimer)fail('Theoretical tooltip lacks the disclaimer');
if($('sessionSectors').querySelector('.sector-best-pair')||$('sessionSectors').textContent.includes(theoretical)||$('sessionSectors').textContent.includes(bestLap))fail('Sector panel duplicates header best/theoretical');
if($('sectorTheoreticalMissing'))fail('Demo shows missing theoretical best');
const table=$('sessionLapTable'),head=[...table.tHead.rows[0].cells].map(cell=>cell.textContent.trim());
for(const name of ['S1','S2','S3'])if(!head.some(text=>text.startsWith(name)))fail('Column '+name+' missing: '+head.join('|'));
const sectorCells=[...table.querySelectorAll('.sector-time')].filter(cell=>/\d/.test(cell.textContent));
if(sectorCells.length!==30)fail('Expected 10 full laps × 3 sectors, got '+sectorCells.length);
// Formats: sector "17.453" without "0:", gap "+0.638" without " s", "—" for the best; the legend is the header tooltip.
const badSector=sectorCells.find(cell=>!/^\d{1,2}\.\d{3}$/.test(cell.textContent));
if(badSector)fail('Sector format: '+badSector.textContent);
const gapHead=table.tHead.querySelector('th.lap-gap');
if(gapHead?.textContent!==I.t('К лучшему, с')||!gapHead.title)fail('Gap header or legend tooltip missing');
if(document.querySelector('.lap-color-legend')||/BEST/.test(table.textContent))fail('Legend line or BEST badge is back');
const metadata=await (await fetch('/api/v1/sessions/'+sessionId+'/laps')).json();
const laps=metadata.laps.map(lap=>({...lap,id:lap.id||sessionId+':'+lap.lap}));
const eligible=laps.filter(lap=>lap.eligible).sort((a,b)=>a.duration_ms-b.duration_ms||a.lap-b.lap);
const rowOf=lap=>$('sessionLaps').querySelector('tr[data-lap-id="'+CSS.escape(lap.id)+'"]');
const bestRow=rowOf(eligible[0]);
if(!bestRow.classList.contains('lap-best')||getComputedStyle(bestRow.querySelector('.lap-time')).color!=='rgb(186, 167, 255)')fail('Best row is not marked purple');
if(!bestRow.querySelector('.lap-time .visually-hidden'))fail('Best lap is not announced to screen readers');
if(bestRow.querySelector('.lap-gap').textContent!=='—')fail('Best gap is not a dash');
const plain=rowOf(eligible[1]).querySelector('.lap-time');
if(getComputedStyle(plain).color===getComputedStyle(bestRow.querySelector('.lap-time')).color)fail('Non-best lap time is coloured');
if(!/^\+\d+\.\d{3}$/.test(rowOf(eligible[1]).querySelector('.lap-gap').textContent))fail('Gap format: '+rowOf(eligible[1]).querySelector('.lap-gap').textContent);
// Incomplete lap (in-lap): a dimmed row with a label in place of sectors and gap, no checkbox or click.
const partial=laps.filter((lap,index)=>lap.type!=='full'&&!(index===0&&['out','crossing'].includes(lap.type)));
for(const lap of partial){
  const row=rowOf(lap),label=row?.querySelector('.lap-partial-label');
  if(!row||!row.classList.contains('lap-partial')||!label||label.colSpan!==4||row.querySelector('input')||row.tabIndex>=0||!row.title)fail('Incomplete lap row: '+lap.lap);
  if(lap.type==='in'&&label.textContent!==I.t('заезд в боксы'))fail('In-lap label: '+label.textContent);
}
// By default the best and second eligible laps are checked — like the former A and B.
const checked=()=>[...$('sessionLaps').querySelectorAll('input.lap-compare:checked')].map(check=>check.dataset.lapId);
if(checked().sort().join()!==[eligible[0].id,eligible[1].id].sort().join())fail('Default comparison: '+checked());
const label2=$('compareLaps').textContent;
if(label2!==I.t('Сравнить {a} и {b}',{a:eligible[0].lap,b:eligible[1].lap})||$('compareLaps').disabled)fail('Compare label: '+label2);
const href2=new URL($('compareLaps').dataset.href,location.href).searchParams;
if(href2.get('lapA')!==eligible[0].id||href2.get('lapB')!==eligible[1].id||href2.get('view')!=='compare'||href2.get('lapC'))fail('Compare address: '+$('compareLaps').dataset.href);
// The checkbox does not open analysis; a third lap changes the label; order is by lap time (A is the best).
let navigations=[];
const capture=event=>{const link=event.target.closest?.('a[href]');if(link){navigations.push(link.getAttribute('href'));event.preventDefault();}};
window.addEventListener('click',capture);
const third=eligible[2],thirdBox=rowOf(third).querySelector('input.lap-compare');
thirdBox.click();
if(navigations.length)fail('Checkbox click opened analysis');
const rest=[eligible[1],third];
const label3=$('compareLaps').textContent;
if(label3!==I.t('Сравнить {list} и {last}',{list:[eligible[0].lap,rest[0].lap].join(', '),last:rest[1].lap}))fail('Three-lap label: '+label3);
const href3=new URL($('compareLaps').dataset.href,location.href).searchParams;
if([href3.get('lapA'),href3.get('lapB'),href3.get('lapC')].join()!==[eligible[0].id,rest[0].id,rest[1].id].join())fail('Three-lap address: '+$('compareLaps').dataset.href);
// Four checked — the other checkboxes are disabled with a tooltip.
rowOf(eligible[3]).querySelector('input.lap-compare').click();
const locked=[...$('sessionLaps').querySelectorAll('input.lap-compare:not(:checked)')];
if(checked().length!==4||!locked.length||locked.some(box=>!box.disabled||box.closest('td').title!==I.t('Можно сравнить до 4 кругов')))fail('Fourth lap did not lock the rest');
rowOf(eligible[3]).querySelector('input.lap-compare').click();
// Redrawing the table (as after sectors load) keeps the selection.
// A point on the lap time chart redraws the table and marks the row.
const before=checked().join(),dot=$('progression').querySelector('.progression-point:not(.outside-range)');
dot.dispatchEvent(new MouseEvent('click',{bubbles:true}));
if(checked().join()!==before||$('sessionLaps').querySelector('tr.selected')?.dataset.lapId!==dot.dataset.lapId)fail('Table re-render lost the selection');
if(navigations.length)fail('Chart point opened analysis');
// A row click opens analysis of that lap, the same URL as the former "Lap N analysis" button.
const target=rowOf(eligible[1]);
target.querySelector('td.lap-time').click();
const opened=navigations.length&&new URL(navigations[0],location.href);
if(!opened||opened.pathname!=='/viewer'||opened.searchParams.get('lapA')!==eligible[1].id||opened.searchParams.get('view')!=='single'||opened.searchParams.get('session')!==sessionId)fail('Row click: '+navigations);
navigations=[];target.focus();target.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
if(navigations.length!==1||!target.getAttribute('aria-label')?.includes(String(eligible[1].lap)))fail('Enter on a row did not open analysis');
window.removeEventListener('click',capture);
rowOf(third).querySelector('input.lap-compare').click();
// "Sectors ⚙" menu: layout, laps for calculation, version and configuration name.
$('sectorMenuButton').click();
await wait(()=>!$('sectorMenu').hidden,'Sector menu did not open');
const items=[...$('sectorMenu').querySelectorAll('[role=menuitem]')].map(item=>item.textContent);
for(const key of ['Разметка секторов…','Круги для расчёта…','Выбрать версию разметки…'])if(!items.includes(I.t(key)))fail('Menu item missing: '+key+' in '+items);
if(document.activeElement!==$('sectorMenu').querySelector('[role=menuitem]'))fail('Menu did not focus the first item');
$('sectorMenu').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}));
if(document.activeElement!==$('sectorMenu').querySelectorAll('[role=menuitem]')[1])fail('ArrowDown did not move focus');
const info=$('sectorMenuInfo').textContent;
if(!info.includes(state.configuration.name)||!info.includes(I.t('Версия {number}',{number:state.version.number})))fail('Menu info: '+info);
$('sectorMenu').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
if(!$('sectorMenu').hidden||document.activeElement!==$('sectorMenuButton'))fail('Escape did not close the menu');
$('sectorMenuButton').blur();
document.querySelector('.lap-panel').scrollIntoView({block:'start'});
await new Promise(r=>setTimeout(r,600));
return {ok:true,kind:'demo-sectors',session:sessionId,status:state.status,gates:[465,890],meta,theoretical,
  bestLap,columns:head,sectorCells:sectorCells.length,defaultCompare:label2,threeLaps:label3,rowClick:opened.pathname+opened.search,menu:items,menuInfo:info,
  configuration:state.configuration.track_name+' · '+state.configuration.name,noSectorJob:true,viewport:[innerWidth,innerHeight]};
