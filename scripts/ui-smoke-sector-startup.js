// Native startup guidance: use an isolated QA library whose latest session is unbound.
const $=id=>document.getElementById(id), wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const waitFor=async(test,label)=>{const deadline=Date.now()+30000;while(!test()){if(Date.now()>deadline)throw Error(label+': '+$('tracksStatus')?.textContent);await wait(80);}};
const assert=(value,label)=>{if(!value)throw Error(label);};
const mode=new URLSearchParams(location.search).get('snapshot')||'setup';
const library=await (await fetch('/api/v1/sessions')).json(),latest=library.sessions[0];
assert(latest&&!latest.sector_binding?.configuration_id,'Use an unconfigured latest session');
await waitFor(()=>!$('sectorStartupPrompt').hidden,'startup prompt');
const target=new URL($('sectorStartupSetup').href),params=new URLSearchParams(target.hash.slice(1));
assert(params.get('source')===latest.id&&params.get('setup')==='1','Prompt targets a different session');
assert($('sectorStartupPrompt').textContent.includes(latest.track_display||latest.track),'Prompt lost the recorded track');
await wait(1800);
assert(!$('sectorStartupPrompt').hidden,'Prompt disappeared during initial polling');
if(mode==='toast')return {ok:true,kind:'sector-startup-toast',session:latest.id,width:innerWidth};
if(mode==='dismiss'){
 $('sectorStartupDismiss').click();await wait(1800);
 assert($('sectorStartupPrompt').hidden,'Dismissed prompt was repeated by polling');
 return {ok:true,kind:'sector-startup-dismiss',oncePerLaunch:true};
}
$('sectorStartupSetup').click();
await waitFor(()=>!$('tracksScreen').hidden&&$('trackDraftName')&&$('sectorMap')?.querySelector('svg'),'prefilled track editor');
assert($('sectorStartupPrompt').hidden,'Prompt remains over editor');
// The draft opens right away, without a settings form: track, reference session and name are filled in.
assert(!$('trackCreateDraft'),'Settings form shown before the draft');
assert($('trackDraftName').value===(latest.track_display||latest.track),'Wrong prefilled track');
assert($('trackSourceSession').value===latest.id,'Wrong prefilled reference session');
assert($('trackDraftConfiguration').value.trim(),'Configuration name not prefilled');
assert($('tracksReturn').hash==='#session='+latest.id,'Return points to a different session');
const state=await (await fetch('/api/v1/sessions/'+latest.id+'/sectors')).json();
assert(state.status==='unconfigured','Opening a draft saved a layout');
// Cancelling an unsaved draft goes back to the source session, with no new draft and no setup=1.
$('trackCancelDraft').click();
await waitFor(()=>!$('sessionScreen').hidden&&location.hash==='#session='+latest.id,'cancel draft');
assert($('tracksScreen').hidden&&!$('unsavedDialog').open,'Cancel kept the draft open or asked about unsaved changes');
location.hash='library';await wait(1800);
assert($('sectorStartupPrompt').hidden,'Prompt repeated after returning from setup');
return {ok:true,kind:'sector-startup-setup',session:latest.id,trackPrefilled:true,referencePrefilled:true,draftOnly:true,oncePerLaunch:true};
