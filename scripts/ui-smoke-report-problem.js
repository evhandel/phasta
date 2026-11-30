// Native WKWebView check of "Report a problem" with an isolated library.
// Opens the preview the same way as Help → Report a Problem… and leaves it open for the snapshot.
// The save panel is not opened: that needs a person to choose a destination.
const $=id=>document.getElementById(id);
const until=async(test,label)=>{const end=Date.now()+30000;while(!test()){if(Date.now()>end)throw new Error(label+': '+($('reportStatus')?.textContent||'')+'; '+($('message')?.textContent||''));await new Promise(r=>setTimeout(r,60));}};
await until(()=>!$('saveSettings').disabled,'preferences loaded');
setTimeout(()=>{throw new Error('ui smoke uncaught error');},0);
await new Promise(r=>setTimeout(r,50));
const stored=PhastaDiagnostics.buffer.entries();
if(!stored.some(entry=>entry.message.includes('ui smoke uncaught error')))throw new Error('window.onerror was not captured');
location.hash='settings';await until(()=>!$('settingsScreen').hidden,'settings screen');
const supportText=$('supportContact').textContent;
if(!supportText)throw new Error('Support contact text missing');
if($('reportProblem').hidden)throw new Error('Report button hidden');
// Like the "Help" menu: the shell sends a cancelable event and waits for preventDefault.
const event=new CustomEvent('lapscope-report-problem',{cancelable:true});
const unhandled=window.dispatchEvent(event);
if(unhandled)throw new Error('Report event not handled by the page');
await until(()=>$('reportDialog').open&&!$('reportSave').disabled,'report preview');
const preview=$('reportPreview').textContent;
for(const expected of ['Phasta diagnostic report','App: Phasta ','Shell: ','Architecture: arm64','macOS: ','Active jobs: 0','ui smoke uncaught error','Session details: not included'])if(!preview.includes(expected))throw new Error('Preview lacks '+expected);
for(const forbidden of ['/Users/','lapscope_session=','127.0.0.1:'])if(preview.includes(forbidden))throw new Error('Preview leaks '+forbidden);
// The support contact is set and not wiped by clearing (the header row is added after it).
const contactLine=preview.split('\n').find(line=>line.startsWith('Support contact: '))||'';
if(!/^Support contact: [^\s<>]+@[^\s<>]+\.[^\s<>]+/.test(contactLine))throw new Error('Support contact missing in report header: '+contactLine.replace(/@.*/,'@…'));
if(!$('supportContact').querySelector('a[href^="mailto:"]'))throw new Error('Support e-mail is not a mailto link in settings');
if($('reportIncludeSessions').checked)throw new Error('Session details must be off by default');
const sections=[...$('reportSections').children].map(node=>node.textContent);
if(!sections.some(item=>/not included|не включены/.test(item)))throw new Error('Sessions exclusion is not listed');
const visibleCyrillic=document.documentElement.lang==='en'&&/[Ѐ-ӿ]/.test([$('reportTitle').textContent,$('reportDescription').textContent,...sections,$('reportStatus').textContent].join(' '));
if(visibleCyrillic)throw new Error('Untranslated report dialog');
$('reportIncludeSessions').checked=true;$('reportIncludeSessions').dispatchEvent(new Event('change'));
await until(()=>!$('reportSave').disabled&&$('reportPreview').textContent.includes('Sessions (included by user choice)'),'opt-in preview');
$('reportIncludeSessions').checked=false;$('reportIncludeSessions').dispatchEvent(new Event('change'));
await until(()=>!$('reportSave').disabled&&!$('reportPreview').textContent.includes('Sessions (included'),'opt-out preview');
const bytes=new TextEncoder().encode($('reportPreview').textContent).length;
if(bytes>256*1024)throw new Error('Report too large');
return {ok:true,kind:'report-problem',menuEventHandled:true,previewBytes:bytes,sections,supportShown:Boolean(supportText),supportInReport:true,status:$('reportStatus').textContent,
  shellIncluded:preview.includes('Shell: '),language:document.documentElement.lang};
