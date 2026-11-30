// Native WKWebView acceptance against isolated local-library sessions.
const $=id=>document.getElementById(id),errors=[];window.addEventListener('error',e=>errors.push(e.message));
const waitFor=async(test,label)=>{const end=Date.now()+30000;while(!test()){if(Date.now()>end)throw new Error(label+': '+$('warning')?.textContent);await new Promise(r=>setTimeout(r,80));}};
const frame=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
const ready=async()=>{await waitFor(()=>window.LapScopeApp&&!$('workspace').hidden&&/км\/ч|km\/h/.test($('cursorLapA').textContent),'viewer ready');await frame();};
const change=(id,value)=>{$(id).value=value;$(id).dispatchEvent(new Event('change',{bubbles:true}));};
const input=(id,value)=>{$(id).value=value;$(id).dispatchEvent(new Event('input',{bubbles:true}));};
// Lap chips: laps on screen are the chips' data-lap; a chip popover picks the session/lap, color and makes the lap the reference.
const shown=()=>['A','B','C','D'].map(s=>$('lapChip'+s).dataset.lap).filter(Boolean);
const openChip=s=>{if($('lapPopover').hidden||$('lapPopover').dataset.lane!==s.toLowerCase())$('lapChip'+s).click();};
const closeChip=()=>{if(!$('lapPopover').hidden)$('lapPopoverClose').click();};
await ready();const a=shown()[0];
if(shown().length===1){$('addLap').click();await ready();closeChip();}
if(shown()[0]!==a)throw new Error('Adding a lap replaced reference A');
const initial=JSON.parse($('comparison-data').textContent);
// From a library with 3 sessions 3 laps open right away — add up to four, as many as are missing.
while(shown().length<4){if($('addLap').hidden)throw new Error('Missing + Lap');$('addLap').click();await ready();if($('lapPopover').hidden)throw new Error('+ Lap did not open the new chip');closeChip();}
if($('chipC').hidden||$('chipD').hidden||!$('addLap').hidden)throw new Error('Four-lap chips incorrect');
openChip('D');const aSession=shown()[0].split(':')[0],peers=[...$('lapPopoverSession').options].filter(o=>!o.disabled&&o.value!==aSession);
if(!peers.length)throw new Error('No second session exposed for comparison');change('lapPopoverSession',peers[0].value);await ready();closeChip();
const selected=shown();
if(selected[0].split(':')[0]===selected[3].split(':')[0])throw new Error('D did not use another session');
input('cursor','500');await frame();
for(const side of ['B','C','D'])if(!$('cursorLap'+side).hasAttribute('data-unmatched')&&!/^[+−]\d+\.\d{3}$|^—$/.test($('cursorDelta'+side).textContent))throw new Error('Missing per-lane delta '+side);
for(const side of ['A','B','C','D'])if($('cursorLap'+side).hidden||!(/\d/.test($('cursorSpeed'+side).textContent)||$('cursorLap'+side).hasAttribute('data-unmatched')))throw new Error('Missing lane reading '+side);
openChip('C');$('lapPopoverReference').click();await ready();if(shown()[0]!==selected[2]||shown()[2]!==selected[0])throw new Error('C reference swap failed');
$('axisSeconds').click();await frame();if($('axisSeconds').getAttribute('aria-pressed')!=='true'||$('playback').hidden)throw new Error('X-axis toggle did not switch to seconds');
input('cursor','500');await frame();
const before=await(await fetch('/api/v1/settings')).json();
const patch={trajectory_colors:['#33aa55','#ee6666','#5588ff','#f4cc44'],trajectory_width:1.5};
for(const [i,side]of ['A','B','C','D'].entries()){openChip(side);input('lapPopoverColor',patch.trajectory_colors[i]);$('lapPopoverColor').dispatchEvent(new Event('change'));if(getComputedStyle(document.documentElement).getPropertyValue('--'+side.toLowerCase()).trim()!==patch.trajectory_colors[i])throw new Error('Chip colour did not follow '+side);}
input('trajectoryWidth','1.5');$('trajectoryWidth').dispatchEvent(new Event('change'));closeChip();await frame();
await waitFor(async()=>true,'save');
let saved;await waitFor(()=>window.LapScopeApp.settings.trajectory_width===1.5,'style memory');
for(let tries=0;tries<50;tries++){saved=await(await fetch('/api/v1/settings')).json();if(saved.trajectory_width===1.5&&JSON.stringify(saved.trajectory_colors)===JSON.stringify(patch.trajectory_colors))break;await new Promise(r=>setTimeout(r,60));}
if(saved.trajectory_width!==1.5||JSON.stringify(saved.trajectory_colors)!==JSON.stringify(patch.trajectory_colors))throw new Error('Appearance not persisted');
const returnPath=new URLSearchParams(new URL($('analysisSettings').href).hash.slice(1)).get('return'),returnURL=new URL(returnPath,location.origin);
const current=shown();
for(const [i,side]of ['A','B','C','D'].entries())if(returnURL.searchParams.get('lap'+side)!==current[i])throw new Error('Settings omitted lane '+side);
if(returnURL.searchParams.get('axis')!=='ghost')throw new Error('Settings omitted axis');
const fresh=await fetch(returnURL);if(!fresh.ok)throw new Error('Return URL unavailable');
$('removeC').click();await ready();if(!$('chipD').hidden||$('chipC').hidden||$('addLap').hidden)throw new Error('Removing C did not compact D');
$('removeB').click();await ready();if(!$('chipC').hidden||!$('chipD').hidden||shown().length!==2)throw new Error('Removing B did not retain two lanes');
await fetch('/api/v1/settings',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({trajectory_colors:before.trajectory_colors,trajectory_width:before.trajectory_width})});
$('axisMetres').click();await frame();if($('axisMetres').getAttribute('aria-pressed')!=='true')throw new Error('X-axis toggle did not return to metres');
if(errors.length)throw new Error(errors.join('; '));
return {ok:true,kind:'four-lap-viewer',acrossSessions:true,initialA:a,selected,current,swapC:true,remove:true,settingsReturn:returnPath,styleSaved:patch,axisSynchronized:true,loadedSessions:initial.sessions.length};
