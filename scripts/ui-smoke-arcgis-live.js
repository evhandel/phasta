// Explicit online acceptance: one visible viewport, then one zoom. No bulk download.
const $=id=>document.getElementById(id),assert=(ok,label)=>{if(!ok)throw Error(label);};
const wait=async(f,label)=>{const end=Date.now()+35000;while(!f()){if(Date.now()>end)throw Error(label+': '+$('mapStatus')?.textContent);await new Promise(r=>setTimeout(r,80));}};
await wait(()=>window.LapScopeApp&&!$('workspace').hidden&&$('lapChipA').dataset.lap,'viewer ready');
assert([...$('mapMode').options].map(o=>o.value).join(',')==='tracks,satellite','Legacy provider');
assert(!$('mapTiles').children.length,'Unexpected automatic requests');
$('mapMode').value='satellite';$('mapMode').dispatchEvent(new Event('change'));
const loaded=()=>!$('mapAttribution').hidden&&$('mapTiles').children.length>0&&[...$('mapTiles').children].every(img=>img.dataset.state==='loaded'&&img.naturalWidth===256);
await wait(loaded,'World Imagery load');
assert($('mapCredits').textContent.includes('Esri'),'Missing data attribution');
assert(!$('mapCanvas').hidden,'Hidden telemetry');
const initialTileCount=$('mapTiles').children.length;
$('mapPlus').click();await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));await wait(loaded,'zoom imagery');
const pixels=$('mapCanvas').getContext('2d').getImageData(0,0,$('mapCanvas').width,$('mapCanvas').height).data;
assert(pixels.some((v,i)=>i%4===3&&v>0),'Telemetry canvas empty');
$('map').closest('.panel').scrollIntoView({block:'start'});
await new Promise(r=>setTimeout(r,250));
return {ok:true,realArcGIS:true,arcgisOnly:true,attribution:true,telemetryOverlay:true,zoom:true,initialTileCount,finalTileCount:$('mapTiles').children.length};
