// Native WKWebView check with a newly created, empty isolated library.
const $=id=>document.getElementById(id);
const fail=message=>{throw new Error(message);};
const wait=async(test,label)=>{const until=Date.now()+15000;while(!test()){if(Date.now()>until)fail(label);await new Promise(r=>setTimeout(r,50));}};
const until=Date.now()+30000;
while(!$('libraryLoading').hidden){
  if(Date.now()>until)throw new Error('Empty library did not load');
  await new Promise(r=>setTimeout(r,100));
}
if($('libraryEmpty').hidden)throw new Error('Empty state missing');
if($('sessions').children.length)throw new Error('Unexpected sample sessions');
if(!$('emptyImport'))throw new Error('Import action missing');
// Top to bottom: demo row, the main card "Download from MyChron over Wi-Fi", compact import row —
// the same width, centered. The empty screen says nothing about macOS permissions: the "Device" screen does that.
const T=key=>window.LapScopeI18n.t(key);
const visible=node=>!!node&&!!node.offsetParent;
if(!$('main').classList.contains('library-empty'))fail('Empty library flag missing on <main>');
if(document.querySelectorAll('#libraryEmpty .start-path').length!==1)fail('Empty state must have exactly one card (device)');
for(const id of ['emptyDevice','emptyImport','emptyDemo','libraryEmptyTitle','startDeviceTitle','startImportTitle','startDemoTitle','startImportInfoIcon'])if(!visible($(id)))fail(id+' is not visible');
const rows=['.start-demo','.start-path','.start-import'].map(selector=>document.querySelector('#libraryEmpty '+selector));
const boxes=rows.map(node=>node.getBoundingClientRect());
for(let i=1;i<rows.length;i++){
  if(boxes[i-1].bottom>boxes[i].top+0.5)fail('Order must be demo → device card → import: '+rows[i].className);
  if(Math.abs(boxes[i].left-boxes[0].left)>1||Math.abs(boxes[i].width-boxes[0].width)>1)fail(rows[i].className+' is not as wide as the demo row: '+boxes[i].width+' vs '+boxes[0].width);
}
const content=$('libraryEmpty').getBoundingClientRect();
if(Math.abs((boxes[0].left-content.left)-(content.right-boxes[0].right))>2)fail('Rows are not centred');
if(boxes[2].height>boxes[1].height)fail('Import row must be more compact than the device card');
if(document.documentElement.scrollWidth>innerWidth+1)fail('Empty state scrolls horizontally: '+document.documentElement.scrollWidth+' > '+innerWidth);
const subtitle=$('libraryEmptyTitle').nextElementSibling;if(subtitle!==rows[0])fail('Subtitle must be gone: '+subtitle?.textContent);
// Import hint: focusable, text linked by aria-describedby, visible on keyboard focus and within the window.
const infoIcon=$('startImportInfoIcon'),tip=$(infoIcon.getAttribute('aria-describedby')||'');
const tipText=T('Оригиналы копируются в библиотеку. Можно выбрать папку с записями или перетащить файлы в окно Phasta.');
if(!tip||tip.textContent!==tipText||infoIcon.tabIndex!==0)fail('Import info tooltip is not wired: '+tip?.textContent);
if(getComputedStyle(tip).visibility!=='hidden')fail('Import tooltip must be hidden until hover/focus');
infoIcon.focus();await new Promise(r=>setTimeout(r,200));
if(getComputedStyle(tip).visibility!=='visible')fail('Import tooltip does not show on keyboard focus');
const tipBox=tip.getBoundingClientRect();if(tipBox.left<0||tipBox.right>innerWidth||tipBox.top<0)fail('Import tooltip leaves the window: '+JSON.stringify(tipBox));
infoIcon.blur();
// Demo track outline: the build package contains the outline — a thumbnail and caption appear in the demo row on the left.
await wait(()=>!$('emptyDemoTrack').hidden,'Demo track outline did not render');
const thumb=$('emptyDemoTrack').querySelector('.track-thumb svg polyline');
if(!thumb||thumb.getAttribute('points').split(' ').length<2)fail('Demo thumbnail has no outline');
if($('emptyDemoTrack').getBoundingClientRect().left>$('startDemoTitle').getBoundingClientRect().left)fail('Demo thumbnail must be left of the text');
if(!/RIM Kart/.test($('emptyDemoCaption').textContent)||!/0:54\.878/.test($('emptyDemoCaption').textContent))fail('Demo caption: '+$('emptyDemoCaption').textContent);
// One accent: only "Connect device" is green.
const primaries=[...$('libraryEmpty').querySelectorAll('.primary')].filter(visible);
if(primaries.length!==1||primaries[0].id!=='emptyDevice')fail('Only Connect device may be primary: '+primaries.map(node=>node.id).join());
// The normal library view is hidden: heading with import buttons, tracks, search, selection row, "Jobs" without jobs.
for(const [label,node] of [['title',document.querySelector('#libraryScreen>.app-header h1')],['header import',$('import')],['header device',document.querySelector('#libraryScreen>.app-header a[href="#device"]')],['track panel',document.querySelector('.track-panel')],['search',$('search')],['panel head',$('libraryHeading')],['compare',$('compare')],['selection hint',$('selectionCount')],['local indicator',document.querySelector('.local-indicator')]])
  if(visible(node))fail(label+' must be hidden in an empty library');
const layout=document.querySelector('.library-layout'),sessionsPanel=document.querySelector('.sessions-panel');
if(Math.abs(sessionsPanel.getBoundingClientRect().width-layout.getBoundingClientRect().width)>1)fail('Empty state must use the full width');
if(document.activeElement===$('search'))fail('Hidden search must not keep focus');
const jobsVisible=visible(document.querySelector('.jobs-panel'));
if(jobsVisible!==!$('main').classList.contains('jobs-none'))fail('Tasks block must be hidden only while there are no jobs');
if(!visible($('communityAccountEntry')))fail('Account must stay available');
const permissions=T('macOS может спросить разрешения');
if($('libraryEmpty').textContent.includes(permissions)||/геолокац|Location/i.test($('libraryEmpty').textContent))fail('Permissions must not be explained on the empty screen');
if(!$('emptyImportError').hidden)fail('Import error shown without a failed import: '+$('emptyImportError').textContent);
// "Compare" in an empty library is hidden, but its check (requireSelection) still leads to import.
$('compare').click();
if(!$('emptyImport').classList.contains('needs-attention'))throw new Error('Compare without sessions must point to import');
if($('message').textContent)throw new Error($('message').textContent);
// Import opens the shell file picker: the bridge command is intercepted, the real panel does not open.
const bridgeHandlers=window.webkit.messageHandlers,originalNative=bridgeHandlers.native,commands=[];
Object.defineProperty(bridgeHandlers,'native',{configurable:true,value:{postMessage(message){commands.push(message?.command);}}});
try{$('emptyImport').click();}finally{Object.defineProperty(bridgeHandlers,'native',{configurable:true,value:originalNative});}
if(commands.join()!=='import')fail('Import did not ask the shell for a file chooser: '+commands.join());
if($('message').textContent)fail($('message').textContent);
// "Connect device" leads to the "Device" screen with a hint about the same permissions.
$('emptyDevice').click();
await wait(()=>location.hash==='#device'&&!$('deviceScreen').hidden&&$('libraryScreen').hidden,'Device action did not open the device screen');
// Permissions are explained by a one-time dialog before the first Wi-Fi/device action, not by screen text.
if($('devicePermissions')||$('permissionsDialog').open)fail('Device screen explains permissions before any action');
location.hash='#library';
await wait(()=>!$('libraryScreen').hidden,'Library did not return');
// The first session (demo in the isolated smoke library) restores the normal library view.
$('emptyDemo').click();
await wait(()=>!$('sessionScreen').hidden,'Demo session did not open');
location.hash='#library';
await wait(()=>!$('libraryScreen').hidden&&!$('main').classList.contains('library-empty')&&$('sessions').children.length>0,'Library with the demo session did not return');
for(const [label,node] of [['title',document.querySelector('#libraryScreen>.app-header h1')],['header import',$('import')],['track panel',document.querySelector('.track-panel')],['search',$('search')],['compare',$('compare')],['tasks',document.querySelector('.jobs-panel')]])
  if(!visible(node))fail(label+' must be visible once the library has a session');
if(visible($('libraryEmpty')))fail('Empty state must disappear with the first session');
return {ok:true,kind:'empty-library',noDemoData:true,importAction:true,compareGuidesToImport:true,
  orderDemoDeviceImport:true,sameWidthCentred:true,noPermissionsOnEmptyScreen:true,permissionsDialogNotOnOpen:true,
  importTooltipOnFocus:true,demoOutline:true,deviceActionOpensDevice:true,importOpensChooser:true,
  singleAccent:true,chromeHiddenWhenEmpty:true,chromeBackWithSession:true,viewport:[innerWidth,innerHeight]};
