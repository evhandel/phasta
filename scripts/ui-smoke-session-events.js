// Native WKWebView acceptance check. Run against an isolated real-recording library.
const $=id=>document.getElementById(id);
const waitFor=async(test,label)=>{const deadline=Date.now()+30000;while(!test()){if(Date.now()>deadline)throw new Error(label+': '+$('warning')?.textContent);await new Promise(r=>setTimeout(r,60));}};
const frame=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
const change=(id,value)=>{$(id).value=value;$(id).dispatchEvent(new Event('change',{bubbles:true}));};
const ready=async()=>{await waitFor(()=>!$('workspace').hidden && /km\/h|км\/ч/.test($('cursorLapA').textContent),'loaded selected laps');await frame();};
await waitFor(()=>window.LapScopeApp&&!$('workspace').hidden&&/km\/h|км\/ч/.test($('cursorLapA').textContent),'viewer ready');await frame();
const errors=[];addEventListener('error',e=>errors.push(e.message));
// Lap chips: laps on screen are the chips' data-lap; a chip popover picks the session/lap and makes the lap the reference.
const shown=()=>['A','B','C','D'].map(s=>$('lapChip'+s).dataset.lap).filter(Boolean);
const openChip=s=>{if($('lapPopover').hidden||$('lapPopover').dataset.lane!==s.toLowerCase())$('lapChip'+s).click();};
const pickLap=(s,id)=>{openChip(s);const b=[...$('lapPopoverLaps').children].find(n=>n.dataset.lap===id);if(!b)throw new Error('Lap '+id+' not offered for '+s);b.click();};
const pickSession=(s,id)=>{openChip(s);change('lapPopoverSession',id);};
const data=JSON.parse($('comparison-data').textContent),params=new URLSearchParams(location.search);
if(params.get('lapA') && shown()[0]!==params.get('lapA'))throw new Error('Explicit A was replaced');
if(params.get('lapB') && shown()[1]!==params.get('lapB'))throw new Error('Explicit B was replaced');
const sorted=id=>data.laps.filter(l=>l.session_id===id&&l.eligible).sort((a,b)=>a.duration_ms-b.duration_ms||a.lap-b.lap);
const first=data.sessions.find(s=>sorted(s.session_id).length>=3),other=data.sessions.find(s=>s.session_id!==first?.session_id&&sorted(s.session_id).length>=2);
if(!first||!other)throw new Error('Fixture needs two compatible sessions with multiple eligible laps');
for(const s of data.sessions){
 if(!s.start_time)throw new Error('Fixture session start missing');
 openChip('A');const option=[...$('lapPopoverSession').options].find(o=>o.value===s.session_id);
 // Short label — time without seconds; full (with seconds, track and file) — in the tooltip.
 if(!option.textContent.includes(s.start_time.slice(0,5))||!option.title.includes(s.start_time))throw new Error('Session label missing recorded start '+s.start_time);
}
pickSession('A',first.session_id);await ready();
if(shown()[0]!==sorted(first.session_id)[0].id&&shown()[1]!==sorted(first.session_id)[0].id)throw new Error('A session did not select its best lap');
pickLap('A',sorted(first.session_id)[2].id);await ready();
pickSession('B',other.session_id);await ready();
if(shown()[1]!==sorted(other.session_id)[0].id)throw new Error('Other session did not select its best lap');
// B in session A takes the best lap that is not on screen yet.
pickSession('B',first.session_id);await ready();
if(shown()[1]!==sorted(first.session_id)[0].id)throw new Error('Same session did not select its best unseen lap');
pickLap('A',sorted(first.session_id)[1].id);await ready();
pickSession('B',first.session_id);await ready();
if(shown()[1]!==sorted(first.session_id)[0].id)throw new Error('Default comparison selected A itself instead of best other lap');
// A lap shown as B and picked for A swaps places with B.
pickLap('A',sorted(first.session_id)[0].id);await ready();
if(shown()[0]!==sorted(first.session_id)[0].id||shown()[1]!==sorted(first.session_id)[1].id)throw new Error('Picking B’s lap for A did not swap');
pickSession('B',first.session_id);await ready();$('lapPopoverClose').click();
if($('zonesLegend').hidden||$('zoneCanvas').hidden)throw new Error('Marker setting not applied');
const legend=$('zonesLegend').textContent;
if(!/onset|начал/i.test(legend)||!/acceleration|разгон/i.test(legend))throw new Error('Event semantics missing in legend: '+legend);
const canvas=$('zoneCanvas'),pixels=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;
let red=0,green=0;for(let i=0;i<pixels.length;i+=4){if(pixels[i+3]<100)continue;if(pixels[i]>220&&pixels[i+1]<160)red++;if(pixels[i+1]>180&&pixels[i]<190)green++;}
if(red<10||green<10)throw new Error('Event markers missing: '+red+'/'+green);
$('cursor').value='500';$('cursor').dispatchEvent(new Event('input'));await frame();
if(errors.length)throw new Error(errors.join('; '));
return {ok:true,language:document.documentElement.lang,explicitPairPreserved:true,otherSessionBest:true,sameSessionBestUnseen:true,swapOnPick:true,avoidsDefaultSelfComparison:true,recordedStarts:data.sessions.map(s=>s.start_time),decelerationPixels:red,accelerationPixels:green,markerLegend:legend.trim(),finalA:shown()[0],finalB:shown()[1]};
