// Native WKWebView: reference-sector labels and dashed boundaries on real charts.
let target=window;
const exported=new URLSearchParams(location.search).has('sectorExport');
const $=id=>target.document.getElementById(id);
const wait=async(test,label)=>{const until=Date.now()+30000;while(!test()){if(Date.now()>until)throw Error(label);await new Promise(r=>setTimeout(r,60));}};
const frame=()=>new Promise(r=>target.requestAnimationFrame(()=>target.requestAnimationFrame(r)));
await wait(()=>window.LapScopeApp&&!$('workspace').hidden&&$('cursorLapA').textContent.includes('km/h'),'viewer');
if(exported){
 const session=new URLSearchParams(location.search).get('session');
 const response=await fetch('/api/v1/export',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({session_ids:[session]})});
 if(!response.ok)throw Error('Export failed');
 const iframe=document.createElement('iframe');iframe.style.cssText='position:fixed;inset:0;width:100%;height:100%;border:0;z-index:10000';document.body.append(iframe);iframe.srcdoc=await response.text();target=iframe.contentWindow;
 await wait(()=>$('workspace')&&!$('workspace').hidden&&/km\/h|км\/ч/.test($('cursorLapA')?.textContent),'export viewer');
}
const data=JSON.parse($('comparison-data').textContent),lapA=()=>data.laps.find(l=>l.id===$('lapChipA').dataset.lap);
if(!lapA()?.sector_boundaries_ms)throw Error('Reference has no cached sectors');
const texts=[],dashes=[],proto=target.CanvasRenderingContext2D.prototype,fillText=proto.fillText,setLineDash=proto.setLineDash;
proto.fillText=function(text,x,y,...rest){texts.push({chart:this.canvas.id,text,x,y});return fillText.call(this,text,x,y,...rest);};
proto.setLineDash=function(value){dashes.push({chart:this.canvas.id,value:[...value]});return setLineDash.call(this,value);};
const visible=()=>[...$('chartStack').children].filter(panel=>!panel.hidden).map(panel=>panel.id.replace(/Panel$/,''));
const clear=()=>{texts.length=0;dashes.length=0;};
const check=()=>{
 const ids=visible(),first=ids[0];
 for(const name of lapA().sector_names)if(!texts.some(t=>t.chart===first+'Plot'&&t.text===name))throw Error('Missing '+name+' on first chart '+first);
 const labels=texts.filter(t=>lapA().sector_names.includes(t.text));
 if(labels.some(t=>t.chart!==first+'Plot'))throw Error('Sector labels repeated below first chart');
 if(labels.some(t=>t.x<52||t.x>$(first+'Plot').clientWidth-16))throw Error('Sector label outside chart');
 for(const id of ids.filter(id=>['speed','delta','rpm'].includes(id)))
  if(!dashes.some(d=>d.chart===id+'Plot'&&d.value.join()==='4,4'))throw Error('No dashed boundaries on '+id);
};
try{
 for(const axis of ['axisSeconds','axisMetres']){clear();$(axis).click();await frame();check();}
 const first=visible()[0];clear();$(first+'Down').click();await frame();
 if(visible()[0]===first)throw Error('Chart did not move');check();
 const movedFirst=visible()[0];clear();$(movedFirst+'Visible').click();await frame();
 if(visible()[0]===movedFirst)throw Error('Chart did not hide');check();
 clear();$(movedFirst+'Visible').click();$(first+'Up').click();await frame();check();
 const previous=$('lapChipA').dataset.lap;clear();
 $('lapChipB').click();$('lapPopoverReference').click();await wait(()=>$('lapChipA').dataset.lap!==previous&&!$('workspace').hidden,'swapped reference');await frame();check();
}finally{proto.fillText=fillText;proto.setLineDash=setLineDash;}
await new Promise(r=>setTimeout(r,600));
return {ok:true,exported,reference:$('lapChipA').dataset.lap,axes:['seconds','metres'],labels:lapA().sector_names,dashed:true,labelsOnlyOnFirstVisible:true,reordered:true,hiddenFirst:true};
