const test=require('node:test'),assert=require('node:assert/strict');
const {visibleTiles,Layer,normalizeOffset,offsetCamera}=require('../web/map-tiles.js');
const {mercator,screenPoint}=require('../web/comparison.js');
const metadata={copyrightText:'Source: Esri, test provider',tileInfo:{rows:256}};
const response=async()=>({ok:true,json:async()=>metadata});
test('ArcGIS tiles share telemetry projection, wrap longitude and clamp latitude',()=>{
  for(const zoom of [10,17,18.5,20]) {
    const [x,y]=mercator(41.566,44.95),camera={x,y,zoom},w=640,h=480;
    const tiles=visibleTiles(camera,w,h);
    assert.ok(tiles.length>0&&tiles.length<=16);
    const center=tiles.find(t=>t.left<=w/2&&t.top<=h/2&&t.left+t.size>w/2&&t.top+t.size>h/2);
    const [z,tx,ty]=center.key.split('/').map(Number),n=2**z;
    const expected=screenPoint(41.566,44.95,camera,w,h);
    assert.ok(Math.abs(center.left+(x*n-tx)*center.size-expected[0])<1e-7);
    assert.ok(Math.abs(center.top+(y*n-ty)*center.size-expected[1])<1e-7);
    assert.ok(tiles.every(t=>t.left<w&&t.top<h&&t.left+t.size>0&&t.top+t.size>0));
    assert.ok(tiles.every(t=>new URL(t.url).hostname==='ibasemaps-api.arcgis.com'));
    assert.ok(center.url.endsWith(`/tile/${z}/${ty}/${tx}`));
  }
  for(const {url} of visibleTiles({x:0,y:0,zoom:2},600,600)) {
    const coords=url.split('/').slice(-3).map(Number);assert.ok(coords[1]>=0&&coords[1]<4&&coords[2]>=0&&coords[2]<4);
  }
});
test('imagery offsets move the background east/north, independently of telemetry',()=>{
  assert.deepEqual(normalizeOffset(null),{east:0,north:0});
  assert.deepEqual(normalizeOffset({east:Infinity,north:'8'}),{east:0,north:0});
  assert.deepEqual(normalizeOffset({east:900,north:-900}),{east:200,north:-200});
  const c={x:.6,y:.3,zoom:18},shifted=offsetCamera(c,{east:10,north:20},45);
  assert.ok(shifted.x<c.x&&shifted.y>c.y);assert.equal(shifted.zoom,c.zoom);
});
test('requests start on selection; metadata attribution, visible tiles, errors, retry and cleanup',async()=>{
  const old=global.document,images=[],states=[],credits=[],requests=[];
  global.document={createElement:()=>{const image={style:{},dataset:{},remove(){this.removed=true;},removeAttribute(){}};images.push(image);return image;}};
  const element={hidden:true,append(){},replaceChildren(){}};
  const layer=new Layer(element,s=>states.push(s),v=>credits.push(v),async url=>{requests.push(url);return response();}),camera={x:.5,y:.5,zoom:17};
  try {
    layer.render(camera,300,300);assert.equal(images.length,0);assert.equal(requests.length,0);
    await assert.rejects(layer.show(''),/missing-key/);assert.equal(requests.length,0);
    await layer.show('test key');layer.render(camera,300,300);const count=images.length;
    assert.ok(count>0);assert.deepEqual(credits,[metadata.copyrightText]);
    assert.equal(new URL(requests[0]).searchParams.get('token'),'test key');
    layer.render(camera,300,300);assert.equal(images.length,count);
    for(const img of images){assert.equal(new URL(img.src).searchParams.get('token'),'test key');img.onload();}
    assert.equal(states.at(-1),'loaded');images[0].onerror();assert.equal(states.at(-1),'error');
    layer.hide();assert.equal(images[0].onerror,null);assert.equal(element.hidden,true);
    await layer.show('test key');layer.render(camera,300,300);assert.equal(images.length,count*2);
  } finally {layer.hide();global.document=old;}
});
test('rejected credentials and network failure are recoverable, stale metadata cannot restore hidden imagery',async()=>{
  const element={hidden:true,replaceChildren(){}},credits=[];
  let resolve,request=async()=>({ok:true,json:async()=>({error:{code:498,message:'sensitive remote error'}})});
  const layer=new Layer(element,()=>{},v=>credits.push(v),(...args)=>request(...args));
  await assert.rejects(layer.show('test-key'),/^Error: service$/);
  request=async()=>{throw Error('URL with secret');};
  await assert.rejects(layer.show('test-key'),/^Error: service$/);
  request=()=>new Promise(r=>resolve=r);
  const pending=layer.show('test-key');layer.hide();resolve(await response());
  assert.equal(await pending,false);assert.equal(element.hidden,true);assert.equal(credits.length,0);
  request=response;assert.equal(await layer.show('test-key'),true);assert.equal(layer.ready,true);layer.hide();
});
