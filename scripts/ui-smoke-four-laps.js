// Native WKWebView acceptance against isolated local-library sessions.
const $=id=>document.getElementById(id),errors=[];window.addEventListener('error',e=>errors.push(e.message));
const waitFor=async(test,label)=>{const end=Date.now()+30000;while(!test()){if(Date.now()>end)throw new Error(label+': '+$('warning')?.textContent);await new Promise(r=>setTimeout(r,80));}};
const frame=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
const ready=async()=>{await waitFor(()=>window.LapScopeApp&&!$('workspace').hidden&&/км\/ч|km\/h/.test($('readingA').textContent),'viewer ready');await frame();};
const change=(id,value)=>{$(id).value=value;$(id).dispatchEvent(new Event('change',{bubbles:true}));};
const input=(id,value)=>{$(id).value=value;$(id).dispatchEvent(new Event('input',{bubbles:true}));};
await ready();const a=$('reference').value;
if($('viewMode').value==='single'){$('compareCTA').click();await ready();}
if($('reference').value!==a)throw new Error('Compare CTA replaced reference A');
const initial=JSON.parse($('comparison-data').textContent);
for(let i=0;i<2;i++){if($('addLap').hidden)throw new Error('Missing Add another lap');$('addLap').click();await ready();}
if($('choiceC').hidden||$('choiceD').hidden||!$('addLap').hidden)throw new Error('Four-lap selection controls incorrect');
const peers=[...$('sessionD').options].filter(o=>!o.disabled&&o.value!==$('sessionA').value);
if(!peers.length)throw new Error('No second session exposed for comparison');change('sessionD',peers[0].value);await ready();
const selected=[$('reference').value,$('comparison').value,$('comparisonC').value,$('comparisonD').value];
if(selected[0].split(':')[0]===selected[3].split(':')[0])throw new Error('D did not use another session');
input('cursor','500');await frame();
if(!/A − B/.test($('delta').textContent)||!/A − C/.test($('delta').textContent)||!/A − D/.test($('delta').textContent))throw new Error('Missing per-lane deltas');
for(const id of ['readingA','readingB','readingC','readingD'])if(!/км\/ч|km\/h|сечения|position/.test($(id).textContent))throw new Error('Missing lane reading '+id);
$('swapC').click();await ready();if($('reference').value!==selected[2]||$('comparisonC').value!==selected[0])throw new Error('C reference swap failed');
change('chartAxis','ghost');await frame();if($('comparisonMode').value!=='ghost'||$('playback').hidden)throw new Error('Axis not synchronized');
input('cursor','500');await frame();
const before=await(await fetch('/api/v1/settings')).json();
const patch={trajectory_colors:['#33aa55','#ee6666','#5588ff','#f4cc44'],trajectory_width:1.5};
for(const [i,side]of ['A','B','C','D'].entries()){input('color'+side,patch.trajectory_colors[i]);$('color'+side).dispatchEvent(new Event('change'));}
input('trajectoryWidth','1.5');$('trajectoryWidth').dispatchEvent(new Event('change'));await frame();
await waitFor(async()=>true,'save');
let saved;await waitFor(()=>window.LapScopeApp.settings.trajectory_width===1.5,'style memory');
for(let tries=0;tries<50;tries++){saved=await(await fetch('/api/v1/settings')).json();if(saved.trajectory_width===1.5&&JSON.stringify(saved.trajectory_colors)===JSON.stringify(patch.trajectory_colors))break;await new Promise(r=>setTimeout(r,60));}
if(saved.trajectory_width!==1.5||JSON.stringify(saved.trajectory_colors)!==JSON.stringify(patch.trajectory_colors))throw new Error('Appearance not persisted');
const returnPath=new URLSearchParams(new URL($('analysisSettings').href).hash.slice(1)).get('return'),returnURL=new URL(returnPath,location.origin);
const current=[$('reference').value,$('comparison').value,$('comparisonC').value,$('comparisonD').value];
for(const [i,side]of ['A','B','C','D'].entries())if(returnURL.searchParams.get('lap'+side)!==current[i])throw new Error('Settings omitted lane '+side);
if(returnURL.searchParams.get('axis')!=='ghost')throw new Error('Settings omitted axis');
const fresh=await fetch(returnURL);if(!fresh.ok)throw new Error('Return URL unavailable');
$('removeC').click();await ready();if(!$('choiceD').hidden||$('choiceC').hidden||$('addLap').hidden)throw new Error('Removing C did not compact D');
$('removeB').click();await ready();if(!$('choiceC').hidden||!$('choiceD').hidden)throw new Error('Removing B did not retain two lanes');
await fetch('/api/v1/settings',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({trajectory_colors:before.trajectory_colors,trajectory_width:before.trajectory_width})});
change('comparisonMode','analysis');await frame();if($('chartAxis').value!=='analysis')throw new Error('Reverse axis sync failed');
if(errors.length)throw new Error(errors.join('; '));
return {ok:true,kind:'four-lap-viewer',acrossSessions:true,initialA:a,selected,current,swapC:true,remove:true,settingsReturn:returnPath,styleSaved:patch,axisSynchronized:true,loadedSessions:initial.sessions.length};
