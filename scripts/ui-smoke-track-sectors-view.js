// Read-only native screenshot of configured sector results.
const $=id=>document.getElementById(id),wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const response=await fetch('/api/v1/sessions'),data=await response.json();
const session=data.sessions.find(item=>item.status==='ready'&&item.sector_binding?.configuration_id);
if(!session)throw Error('No configured session in QA library');
location.hash='session='+session.id;
const deadline=Date.now()+30000;
while(!$('sessionSectors').querySelector('details')||!$('sessionLaps').querySelector('.sector-time')){if(Date.now()>deadline)throw Error('Sector results did not load');await wait(80);}
await wait(1200); // Allow the initial library poll to settle before expanding details.
$('sessionSectors').querySelector('details').open=true;
$('sessionSectors').scrollIntoView({block:'start'});
await wait(500);
const table=$('sessionLapTable'),rect=table.getBoundingClientRect(),container=table.parentElement;
return {ok:!$('lapContent').hidden,kind:'track-sectors-view',width:innerWidth,rows:table.tBodies[0].rows.length,columns:table.tHead.rows[0].cells.length,tableRect:{x:rect.x,y:rect.y,width:rect.width,height:rect.height},scrollWidth:container.scrollWidth,clientWidth:container.clientWidth};
