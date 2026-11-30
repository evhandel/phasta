// Native WKWebView acceptance test. Run only against an isolated QA library.
const $=id=>document.getElementById(id);
const until=async(test,label)=>{const end=Date.now()+30000;while(!test()){if(Date.now()>end)throw new Error(label+': '+$('settingsStatus')?.textContent+'; '+$('message')?.textContent);await new Promise(r=>setTimeout(r,60));}};
const frame=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
const change=(id,value)=>{$(id).value=value;$(id).dispatchEvent(new Event('change',{bubbles:true}));};
const [library,catalogs]=await Promise.all(['sessions','catalogs'].map(async path=>(await fetch('/api/v1/'+path)).json()));
const userStrings=[...library.sessions.flatMap(s=>[s.track,s.track_display,s.source_name,s.configuration,s.error,...Object.values(s.attributes||{})]),...catalogs.karts.map(x=>x.name),...catalogs.tires.filter(x=>x.id!=='rental-default').map(x=>x.name)].filter(x=>typeof x==='string'&&x.length>2);
const visibleCyrillic=()=>{
 const found=[];const walker=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);let node;
 while((node=walker.nextNode())){
  const el=node.parentElement;if(!el || el.closest('script,style,option') || !el.getClientRects().length || getComputedStyle(el).visibility==='hidden')continue;
  const value=node.textContent.trim();const systemText=userStrings.reduce((s,value)=>s.split(value).join(''),value);if(/[\u0400-\u04ff]/.test(systemText))found.push(value);
 }
 return [...new Set(found)];
};
const errors=[];addEventListener('error',event=>errors.push(event.message));
await until(()=>!$('saveSettings').disabled,'preferences loaded');
location.hash='settings';await until(()=>!$('settingsScreen').hidden,'settings screen');
// Braking/acceleration markers are set by checkboxes on the analysis map, not here; saving settings does not touch them.
const initialPrefs=await(await fetch('/api/v1/settings')).json();
if($('drivingZones'))throw new Error('Settings still expose the markers checkbox');
for(const id of ['НА ЭТОМ MAC','Спутниковая подложка'])if($('settingsScreen').querySelector('[data-i18n="'+id+'"]'))throw new Error('Removed settings text is back: '+id);
$('settingsStatus').textContent='';
change('language','en');change('smoothingSetting','3');
$('saveSettings').click();await until(()=>document.documentElement.lang==='en'&&!$('saveSettings').disabled,'English preferences saved');await frame();
if(!$('settingsStatus').textContent.includes('saved'))throw new Error('Save status not English');
let residual=visibleCyrillic();if(residual.length)throw new Error('Untranslated settings: '+residual.join(' | '));
const prefs=await(await fetch('/api/v1/settings')).json();
if(prefs.language!=='en'||prefs.smoothing!==3||prefs.driving_zones!==initialPrefs.driving_zones)throw new Error('Preferences not persisted');
location.hash='library';await until(()=>!$('libraryScreen').hidden&&$('libraryLoading').hidden,'library screen');await frame();
residual=visibleCyrillic();if(residual.length)throw new Error('Untranslated library: '+residual.join(' | '));
const readySession=library.sessions.find(s=>s.status==='ready');
if(readySession){
 location.hash='session='+readySession.id;await until(()=>!$('sessionScreen').hidden&&$('sessionLaps').children.length,'session detail');await frame();
 residual=visibleCyrillic();if(residual.length)throw new Error('Untranslated session: '+residual.join(' | '));
 $('editSession').click();await until(()=>!$('detailsScreen').hidden&&!$('detailsForm').inert,'session form');await frame();
 residual=visibleCyrillic();if(residual.length)throw new Error('Untranslated session form: '+residual.join(' | '));
 change('kartType','rental');
 const tire=$('tireId').selectedOptions[0];if(tire&&/[\u0400-\u04ff]/.test(tire.textContent))throw new Error('Default rental tyre not localized');
 $('cancelDetails').click();await until(()=>!$('sessionScreen').hidden,'cancel session form');
}
location.hash='device';await until(()=>!$('deviceScreen').hidden,'device screen');await frame();
residual=visibleCyrillic();if(residual.length)throw new Error('Untranslated device: '+residual.join(' | '));
$('host').value='not-an-ip';$('listDevice').click();if($('permissionsDialog').open){residual=visibleCyrillic();if(residual.length)throw new Error('Untranslated permissions dialog: '+residual.join(' | '));$('permissionsContinue').click();}await until(()=>!$('listDevice').disabled&&$('message').textContent,'invalid device input feedback');
residual=visibleCyrillic();if(residual.length)throw new Error('Untranslated device validation: '+residual.join(' | '));
location.hash='settings';await until(()=>!$('settingsScreen').hidden,'settings return');
change('language','ru');$('saveSettings').click();await until(()=>document.documentElement.lang==='ru'&&!$('saveSettings').disabled,'Russian preferences saved');
if(!$('settingsStatus').textContent.includes('сохранены'))throw new Error('Russian save status missing');
change('language','en');$('saveSettings').click();await until(()=>document.documentElement.lang==='en'&&!$('saveSettings').disabled,'English restored');await frame();
// "Help → Report a problem" from the viewer: #settings&report=1&return=… opens the report,
// and return stays in the URL and in "← Back to analysis".
{
 const target='/viewer?session=qa&lapA=qa%3A1&view=single';
 location.hash='settings&report=1&return='+encodeURIComponent(target);
 await until(()=>$('reportDialog').open&&!$('settingsReturn').hidden,'report from viewer');
 if($('settingsReturn').dataset.returnPath!==target)throw new Error('Report lost return URL: '+$('settingsReturn').dataset.returnPath);
 if(new URLSearchParams(location.hash.slice(1)).get('return')!==target||location.hash.includes('report=1'))throw new Error('Report hash not cleaned: '+location.hash);
 $('reportCancel').click();await until(()=>!$('reportDialog').open,'report closed');
 location.hash='settings';await until(()=>$('settingsReturn').hidden,'plain settings');
}
let reportReturn=true;
let settingsReturn=false;
if(readySession){
 const laps=await(await fetch('/api/v1/sessions/'+readySession.id+'/laps')).json(),lap=laps.laps.find(l=>l.eligible);
 const target='/viewer?session='+readySession.id+'&lapA='+encodeURIComponent(lap.id)+'&view=single&axis=ghost';
 location.hash='settings&return='+encodeURIComponent(target);await until(()=>!$('settingsReturn').hidden,'return to analysis action');
 if($('settingsReturn').dataset.returnPath!==target)throw new Error('Settings changed return URL');
 const originalFetch=window.fetch;
 try{
   window.fetch=(path,options)=>options?.method==='PUT'&&path==='/api/v1/settings'
     ?Promise.resolve(new Response(JSON.stringify({error:{message:'QA save failed'}}),{status:500}))
     :originalFetch(path,options);
   change('smoothingSetting','2');$('settingsReturn').click();
   await until(()=>$('settingsStatus').textContent==='QA save failed','failed autosave feedback');
   if($('settingsScreen').hidden||$('settingsReturn').disabled||$('smoothingSetting').value!=='2')throw new Error('Back to analysis lost settings draft');
 }finally{window.fetch=originalFetch;}
 settingsReturn=true;
}
if(errors.length)throw new Error(errors.join('; '));
return {ok:true,language:'en',smoothing:3,markersOutsideSettings:true,liveLanguageSwitch:true,visibleEnglishSettings:true,visibleEnglishLibrary:true,visibleEnglishSession:true,visibleEnglishForm:true,visibleEnglishDevice:true,invalidInputFeedback:true,settingsReturn,reportReturn,persisted:true};
