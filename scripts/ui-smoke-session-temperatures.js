// Native session-table acceptance: ranges must come from metadata, not viewer resampling.
const $=id=>document.getElementById(id),frame=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
const wait=async(test,label)=>{const until=Date.now()+30000;while(!test()){if(Date.now()>until)throw new Error(label);await new Promise(r=>setTimeout(r,80));}await frame();};
await wait(()=>$('sessionLaps').children.length>0,'Session table');
const params=new URLSearchParams(location.hash.slice(1)),session=params.get('session');
const metadata=await (await fetch('/api/v1/sessions/'+session+'/laps')).json();
const [channel]=Object.entries(metadata.temperatures).find(([,info])=>info.available);
if(!$('sessionLapTable').querySelector('thead').textContent.match(/Температура воды|Water temp/))throw new Error('Missing water column');
let checked=0,target;
for(const lap of metadata.laps){
 if(!lap.eligible||!lap.temperature_ranges?.[channel])continue;
 const link=[...$('sessionLaps').querySelectorAll('a.temperature-range')].find(a=>new URL(a.href).searchParams.get('lapA')===lap.id);
 if(!link)throw new Error('Missing range link for lap '+lap.lap);
 const range=lap.temperature_ranges[channel];
 const format=value=>value.toLocaleString('ru-RU',{minimumFractionDigits:1,maximumFractionDigits:1});
 const expected=format(range.min_c)+'–'+format(range.max_c)+' °C';
 if(link.textContent!==expected)throw new Error('Wrong extrema for lap '+lap.lap);
 const query=new URL(link.href).searchParams;
 if(query.get('chart')!==channel||query.get('view')!=='single')throw new Error('Range link does not focus sensor');
 checked++;target=link;
}
if(!checked)throw new Error('No checked ranges');
const targetURL=new URL(target.href);targetURL.host='';
$('sessionLapTable').scrollIntoView({block:'center'});await frame();
return {ok:true,channel,checkedLaps:checked,link:target.pathname+target.search,firstRange:$('sessionLaps').querySelector('a.temperature-range').textContent};
