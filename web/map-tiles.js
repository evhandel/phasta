/* ArcGIS World Imagery. Requests start only after the user selects satellite. */
(function(global){
  'use strict';
  const SERVICE='https://ibasemaps-api.arcgis.com/arcgis/rest/services/World_Imagery/MapServer';
  function normalizeOffset(value={}) {
    const bound=n=>typeof n==='number'&&Number.isFinite(n)?Math.max(-200,Math.min(200,n)):0;
    return {east:bound(value?.east),north:bound(value?.north)};
  }
  function offsetCamera(camera,offset,latitude) {
    const meters=40075016.686*Math.cos(Math.max(-85,Math.min(85,latitude))*Math.PI/180);
    return {...camera,x:camera.x-offset.east/meters,y:camera.y+offset.north/meters};
  }
  function visibleTiles(camera,width,height) {
    const zoom=Math.max(0,Math.min(19,Math.floor(camera.zoom))),count=2**zoom;
    const size=256*2**(camera.zoom-zoom),left=camera.x*count-width/(2*size),top=camera.y*count-height/(2*size);
    const tiles=[];
    for(let y=Math.max(0,Math.floor(top));y<Math.min(count,Math.ceil(top+height/size));y++)
      for(let x=Math.floor(left);x<Math.ceil(left+width/size);x++) {
        const wrapped=((x%count)+count)%count;
        tiles.push({key:`${zoom}/${x}/${y}`,url:`${SERVICE}/tile/${zoom}/${y}/${wrapped}`,left:(x-left)*size,top:(y-top)*size,size});
      }
    return tiles;
  }
  class Layer {
    constructor(element,onStatus,onAttribution=()=>{},request=(...args)=>global.fetch(...args)) {
      this.element=element;this.onStatus=onStatus;this.onAttribution=onAttribution;this.request=request;
      this.images=new Map();this.visible=false;this.ready=false;this.generation=0;
      this.offset={east:0,north:0};this.latitude=0;
    }
    setOffset(offset,latitude){this.offset=normalizeOffset(offset);this.latitude=latitude;}
    async show(key) {
      this.hide();const generation=this.generation;
      if(typeof key!=='string'||!key.trim())throw Error('missing-key');
      this.key=key;this.visible=true;this.element.hidden=false;this.onStatus('loading');
      const controller=new AbortController();this.controller=controller;
      const timer=setTimeout(()=>controller.abort(),15000);
      try {
        const response=await this.request(SERVICE+'?'+new URLSearchParams({f:'json',token:key}),{signal:controller.signal,referrerPolicy:'no-referrer'});
        if(!response.ok)throw Error('service');
        const metadata=await response.json();
        if(metadata.error||!metadata.copyrightText||metadata.tileInfo?.rows!==256)throw Error('service');
        if(generation!==this.generation)return false;
        this.onAttribution(metadata.copyrightText);this.ready=true;return true;
      } catch(error) {
        if(generation!==this.generation)return false;
        // Never surface request URLs, tokens or remote error bodies in the UI/logs.
        throw Error('service');
      } finally {clearTimeout(timer);}
    }
    hide() {
      this.generation++;this.controller?.abort();this.visible=false;this.ready=false;this.element.hidden=true;
      for(const image of this.images.values())this.remove(image);
      this.images.clear();this.element.replaceChildren();
    }
    remove(image){clearTimeout(image.loadTimer);image.onload=null;image.onerror=null;image.removeAttribute('src');image.remove();}
    render(camera,width,height) {
      if(!this.visible||!this.ready)return;
      const tiles=visibleTiles(offsetCamera(camera,this.offset,this.latitude),width,height),keys=new Set(tiles.map(tile=>tile.key));
      for(const [key,image]of this.images)if(!keys.has(key)){this.remove(image);this.images.delete(key);}
      for(const tile of tiles) {
        let image=this.images.get(tile.key);
        if(!image) {
          image=document.createElement('img');image.alt='';image.draggable=false;image.referrerPolicy='no-referrer';
          const finish=state=>{clearTimeout(image.loadTimer);image.dataset.state=state;this.status();};
          image.onload=()=>finish('loaded');image.onerror=()=>finish('error');
          image.loadTimer=setTimeout(()=>finish('error'),20000);
          this.images.set(tile.key,image);this.element.append(image);
          image.src=tile.url+'?'+new URLSearchParams({token:this.key,blankTile:'false'});
        }
        Object.assign(image.style,{left:tile.left+'px',top:tile.top+'px',width:tile.size+'px',height:tile.size+'px'});
      }
      this.status();
    }
    status() {
      if(!this.visible)return;
      const states=[...this.images.values()].map(image=>image.dataset.state);
      this.onStatus(states.includes('error')?'error':states.length&&states.every(s=>s==='loaded')?'loaded':'loading');
    }
  }
  const api={visibleTiles,Layer,normalizeOffset,offsetCamera};
  if(typeof module!=='undefined'&&module.exports)module.exports=api;else global.MyChronTiles=api;
})(typeof window!=='undefined'?window:globalThis);
