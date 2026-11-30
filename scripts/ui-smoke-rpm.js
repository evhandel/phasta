// Native WKWebView acceptance. Use an isolated library with freshly imported recordings.
const $=id=>document.getElementById(id);
const errors=[];window.addEventListener('error',event=>errors.push(event.message));
const waitFor=async(test,label)=>{const deadline=Date.now()+30000;while(!test()){if(Date.now()>deadline)throw Error('Timed out: '+label);await new Promise(resolve=>setTimeout(resolve,80));}};
const api=async path=>{const response=await fetch('/api/v1/'+path);if(!response.ok)throw Error(path+': '+response.status);return response.json();};
if(location.pathname==='/viewer'){
  await waitFor(()=>!$('workspace').hidden&&/км\/ч|km\/h/.test($('cursorLapA').textContent),'viewer samples');
  const samples=await api('laps/'+encodeURIComponent($('lapChipA').dataset.lap)+'/samples');
  const available=Array.isArray(samples.rpm)&&samples.rpm.some(Number.isFinite);
  if($('rpmPanel').hidden===available||$('cursorRpmA').hidden===available)throw Error('RPM visibility disagrees with recorded samples');
  if(available){
    $('rpmPanel').scrollIntoView({block:'center'});
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    const canvas=$('rpmPlot');
    if(canvas.width<100||canvas.height<50||!canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data.some(v=>v))throw Error('RPM plot is blank');
  }
  if(errors.length)throw Error(errors.join('; '));
  return {ok:true,kind:'rpm-viewer',available,lap:$('lapChipA').dataset.lap,status:$('rpmStatus').textContent};
}
const sessions=(await api('sessions')).sessions;
const session=sessions.find(item=>item.status==='ready'&&item.rpm?.available);
if(!session)throw Error('No RPM session in isolated library');
location.hash='session='+session.id;
await waitFor(()=>!$('sessionScreen').hidden&&$('sessionLaps').children.length,'session');
if($('sessionRPM'))throw Error('Obsolete RPM opt-in is still present');
const options=document.querySelector('.analysis-options');options.open=true;
if(!/RPM/.test(options.textContent)||$('reanalyze').disabled)throw Error('Reanalysis controls are unavailable');
options.scrollIntoView({block:'center'});
await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
if(errors.length)throw Error(errors.join('; '));
return {ok:true,kind:'rpm-session',automatic:true,session:session.id,text:options.textContent};
