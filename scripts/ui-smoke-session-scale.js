// WKWebView acceptance: real local metadata, no writes. Use an isolated library with two ready sessions.
const $=id=>document.getElementById(id);
const waitFor=async(test,label)=>{const deadline=Date.now()+30000;while(!test()){if(Date.now()>deadline)throw new Error('Timed out: '+label+'; '+$('message')?.textContent);await new Promise(resolve=>setTimeout(resolve,80));}};
const api=async path=>{const response=await fetch('/api/v1/'+path);if(!response.ok)throw new Error(path+': '+response.status);return response.json();};
const errors=[];window.addEventListener('error',event=>errors.push(event.message));
const library=await api('sessions');
const candidates=library.sessions.filter(session=>session.status==='ready'&&session.full_lap_count>0);
if(candidates.length<2)throw new Error('Scale smoke requires two ready sessions with full laps');
const [session,other]=candidates;
const metadata=await api('sessions/'+session.id+'/laps'),sourceSnapshot=JSON.stringify(metadata.laps);
const full=metadata.laps.filter(lap=>lap.type==='full'&&lap.invalid!==true&&Number.isInteger(lap.lap)&&Number.isFinite(lap.duration_ms)&&lap.duration_ms>0);
const best=Math.min(...full.map(lap=>lap.duration_ms))/1000;
const chart=()=>$('progression').querySelector('svg');
const dots=()=>[...$('progression').querySelectorAll('circle.progression-point')];
location.hash='session='+session.id;
await waitFor(()=>!$('sessionScreen').hidden&&chart()&&Number(chart().dataset.scaleLow)===best,'session focus range');
if(Number(chart().dataset.scaleHigh)!==best+2||chart().dataset.scaleMode!=='focus')throw new Error('Default is not best..best+2');
const pressed=()=>['progressionFocus','progressionAll','progressionCustom'].filter(id=>$(id).getAttribute('aria-pressed')==='true');
if(pressed().join()!=='progressionFocus'||!$('progressionControls').hidden)throw new Error('Preset mode shows custom fields or wrong segment');
const hiddenCount=full.filter(lap=>lap.duration_ms/1000<best||lap.duration_ms/1000>best+2).length;
if(($('progressionRangeInfo').textContent!=='')!==(hiddenCount>0)||(hiddenCount&&!$('progressionRangeInfo').textContent.includes(String(hiddenCount))))throw new Error('Outside-range note does not match hidden laps');
if(dots().length!==full.length)throw new Error('Timed source circles were removed');
for(const dot of dots()){
  const original=full.find(lap=>lap.id===dot.dataset.lapId);
  if(!original||Number(dot.dataset.timeMs)!==original.duration_ms)throw new Error('Source point time or identity changed');
  const outside=original.duration_ms/1000<best||original.duration_ms/1000>best+2;
  if(dot.classList.contains('outside-range')!==outside)throw new Error('Outlier visibility does not match bounds');
  if(outside&&(dot.getAttribute('tabindex')!=='-1'||getComputedStyle(dot).visibility!=='hidden'))throw new Error('Offscale point is still interactive');
}
const line=$('progression').querySelector('polyline');
if(line.getAttribute('clip-path')!=='url(#progressionViewport)'||!$('progression').querySelector('clipPath rect'))throw new Error('Line is not clipped at scale boundaries');
const bestDot=dots().find(dot=>Number(dot.dataset.timeMs)===best*1000);
if(bestDot?.closest('[clip-path]'))throw new Error('Best circle stroke is clipped');
$('progressionAll').click();
if(chart().dataset.scaleMode!=='all'||dots().some(dot=>dot.classList.contains('outside-range')))throw new Error('Show all did not recover every full lap');
const eligible=full.find(lap=>lap.eligible),eligibleDot=eligible&&dots().find(dot=>dot.dataset.lapId===eligible.id);
if(eligibleDot){eligibleDot.dispatchEvent(new MouseEvent('click',{bubbles:true}));if($('sessionLaps').querySelector('tr.selected')?.dataset.lapId!==eligible.id||dots().find(dot=>dot.dataset.lapId===eligible.id)?.getAttribute('aria-pressed')!=='true')throw new Error('Selecting a normal lap stopped working');}
const setBounds=(low,high)=>{$('progressionMin').value=String(low);$('progressionMax').value=String(high);$('progressionMin').dispatchEvent(new Event('input',{bubbles:true}));$('progressionControls').requestSubmit();};
const allRange=[chart().dataset.scaleLow,chart().dataset.scaleHigh];
if($('progressionRangeInfo').textContent)throw new Error('All laps still reports hidden laps');
$('progressionCustom').click();
if(pressed().join()!=='progressionCustom'||$('progressionControls').hidden||chart().dataset.scaleMode!=='manual'||chart().dataset.scaleLow!==allRange[0]||chart().dataset.scaleHigh!==allRange[1])throw new Error('Custom did not keep the current range');
if($('progressionMin').value!==Number(allRange[0]).toFixed(3)||$('progressionMax').value!==Number(allRange[1]).toFixed(3))throw new Error('Custom fields are not prefilled with the current range');
setBounds('',best+2);
if(!$('progressionScaleError').textContent||chart().dataset.scaleMode!=='manual'||chart().dataset.scaleLow!==allRange[0])throw new Error('Empty lower bound changed chart');
setBounds(best+2,best);
if(!$('progressionScaleError').textContent||chart().dataset.scaleHigh!==allRange[1])throw new Error('Reversed bounds changed chart');
setBounds(best,best);
if(!$('progressionScaleError').textContent)throw new Error('Equal bounds accepted');
setBounds(best+0.125,best+0.500);
if(chart().dataset.scaleMode!=='manual'||Number(chart().dataset.scaleLow)!==best+0.125||Number(chart().dataset.scaleHigh)!==best+0.500||$('progressionScaleError').textContent)throw new Error('Valid manual bounds failed');
if(dots().length!==full.length||!dots().some(dot=>dot.classList.contains('outside-range')))throw new Error('Narrow range discarded source points');
// A lap-table row opens analysis, so select through the lap-time chart instead.
if(eligible){dots().find(dot=>dot.dataset.lapId===eligible.id).dispatchEvent(new MouseEvent('click',{bubbles:true}));if(chart().dataset.scaleMode!=='manual'||$('progressionControls').hidden)throw new Error('Selecting a lap reset manual bounds');}
$('progressionFocus').click();
if(!$('progressionControls').hidden)throw new Error('Custom fields stay visible after a preset');
if(Number(chart().dataset.scaleLow)!==best||Number(chart().dataset.scaleHigh)!==best+2||$('progressionScaleError').textContent)throw new Error('Focus reset failed');
$('progressionCustom').click();setBounds(best+0.125,best+0.500);
const otherMetadata=await api('sessions/'+other.id+'/laps');
const otherBest=Math.min(...otherMetadata.laps.filter(lap=>lap.type==='full'&&lap.invalid!==true&&Number.isInteger(lap.lap)&&Number.isFinite(lap.duration_ms)&&lap.duration_ms>0).map(lap=>lap.duration_ms))/1000;
location.hash='session='+other.id;
await waitFor(()=>chart()?.dataset.scaleMode==='focus'&&Number(chart().dataset.scaleLow)===otherBest,'different session resets bounds');
if($('progressionMin').getAttribute('aria-invalid')==='true'||$('progressionScaleError').textContent||!$('progressionControls').hidden)throw new Error('Range error leaked into another session');
const fresh=await api('sessions/'+session.id+'/laps');
if(JSON.stringify(fresh.laps)!==sourceSnapshot)throw new Error('Scale controls changed source metadata');
if(errors.length)throw new Error(errors.join('; '));
return {ok:true,kind:'session-scale',session:session.id,fullLaps:full.length,defaultFocus:true,all:true,manual:true,custom:true,invalidBounds:true,reset:true,sessionReset:true,selection:!!eligible,sourceUnchanged:true};
