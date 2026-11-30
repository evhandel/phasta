// Native viewer check after ui-smoke-settings.js, using its persisted EN/3/zones preferences.
const $=id=>document.getElementById(id);
const until=async(test,label)=>{const end=Date.now()+30000;while(!test()){if(Date.now()>end)throw new Error(label+': '+$('warning')?.textContent);await new Promise(r=>setTimeout(r,60));}};
const frame=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
await until(()=>window.LapScopeApp&&!$('workspace').hidden&&$('cursorLapA').textContent.includes('km/h'),'viewer ready');await frame();
if(document.documentElement.lang!=='en')throw new Error('Saved language not applied');
if(window.LapScopeApp.settings.smoothing!==3 || !$('smoothingStatus').textContent.includes('3-point'))throw new Error('Saved smoothing not applied');
if($('smoothing') || $('standaloneSettings'))throw new Error('App viewer still exposes standalone smoothing control');
if($('zonesLegend').hidden || $('zoneCanvas').hidden)throw new Error('Marker legend or overlay hidden');
// При открытии все флажки A–D стоят так же, как сохранённый флажок A (driving_zones).
if(['A','B','C','D'].some(side=>$('markers'+side).checked!==(window.LapScopeApp.settings.driving_zones!==false)))throw new Error('Marker checkboxes do not follow the saved A state');
const canvas=$('zoneCanvas'),pixels=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;
let red=0,green=0;for(let i=0;i<pixels.length;i+=4){if(pixels[i+3]<100)continue;if(pixels[i]>220&&pixels[i+1]<160)red++;if(pixels[i+1]>180&&pixels[i]<190)green++;}
if(red<10||green<10)throw new Error('GPS speed-change overlay not drawn: '+red+'/'+green);
const markerPixels=()=>{
  const bytes=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;
  let count=0;for(let i=3;i<bytes.length;i+=4)if(bytes[i])count++;
  return count;
};
const both=markerPixels();
$('markersB').click(); await frame(); const onlyA=markerPixels();
$('markersA').click(); await frame();
if(markerPixels()!==0)throw new Error('Markers remain with both laps hidden');
await until(()=>window.LapScopeApp.settings.driving_zones===false,'A marker choice saved');
$('markersB').click(); await frame(); const onlyB=markerPixels();
$('markersA').click(); await frame();
if(Math.min(onlyA,onlyB)<=0 || Math.max(onlyA,onlyB)>=Math.min(both,markerPixels()))
  throw new Error('Independent A/B marker filters did not restore the map');
const shown=['A','B','C','D'].map(s=>$('lapChip'+s).dataset.lap).filter(Boolean),params=new URLSearchParams(location.search),selectedA=shown[0],selectedB=shown[1]||null;
$('axisSeconds').click();await frame();
const target=new URL($('analysisSettings').href),hash=new URLSearchParams(target.hash.slice(1)),returnPath=hash.get('return'),returned=new URL(returnPath,location.origin);
if(!hash.has('settings')||returned.pathname!=='/viewer'||returned.searchParams.get('lapA')!==selectedA||returned.searchParams.get('lapB')!==selectedB||returned.searchParams.get('axis')!=='ghost'||returned.searchParams.get('view')!==(shown.length>1?'compare':'single')||location.pathname+location.search!==returnPath)throw new Error('Settings return does not preserve viewer selection');
const data=JSON.parse($('comparison-data').textContent),userStrings=data.sessions.flatMap(s=>[s.track,s.track_display,s.source_name,s.configuration,...Object.values(s.attributes||{})]).filter(x=>typeof x==='string'&&x.length>2);
const residual=[],walker=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);let node;
while((node=walker.nextNode())){const el=node.parentElement;if(!el||el.closest('script,style,option')||!el.getClientRects().length||getComputedStyle(el).visibility==='hidden')continue;const value=node.textContent.trim(),systemText=userStrings.reduce((s,v)=>s.split(v).join(''),value);if(/[\u0400-\u04ff]/.test(systemText))residual.push(value);}
if(residual.length)throw new Error('Untranslated viewer: '+[...new Set(residual)].join(' | '));
$('axisMetres').click();$('cursor').value='500';$('cursor').dispatchEvent(new Event('input'));await frame();
return {ok:true,language:'en',smoothing:3,noToolbarSmoothing:true,drivingZones:true,decelerationPixels:red,accelerationPixels:green,legend:$('zonesCount').textContent,returnPath,visibleEnglish:true};
