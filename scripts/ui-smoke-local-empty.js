// Native WKWebView check with a newly created, empty isolated library.
const until=Date.now()+30000;
while(!document.getElementById('libraryLoading').hidden){
  if(Date.now()>until)throw new Error('Empty library did not load');
  await new Promise(r=>setTimeout(r,100));
}
if(document.getElementById('libraryEmpty').hidden)throw new Error('Empty state missing');
if(document.getElementById('sessions').children.length)throw new Error('Unexpected sample sessions');
if(!document.getElementById('compare').disabled)throw new Error('Compare enabled without sessions');
if(!document.getElementById('emptyImport'))throw new Error('Import action missing');
if(document.getElementById('message').textContent)throw new Error(document.getElementById('message').textContent);
return {ok:true,kind:'empty-library',noDemoData:true,importAction:true,compareDisabled:true};
