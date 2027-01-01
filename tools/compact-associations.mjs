// Optional, version-pinned offline augmentation. Only retain conditional item
// rows with enough pick-share support to affect the evidence screen. No route
// or stage recommendations are reconstructed from this abbreviated table.
import fs from 'node:fs';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import path from 'node:path';
const [input,output,cache]=process.argv.slice(2);
assert(input && output && cache && input!==output && !fs.existsSync(output),'Supply input.gz, new output.gz and cache directory');
const snap=JSON.parse(zlib.gunzipSync(fs.readFileSync(input)));
assert(snap.fullItemRows && /^data\/[0-9A-Za-z._-]+$/.test(snap.dataPath));
const dir=path.join(cache,path.basename(snap.dataPath));
fs.mkdirSync(dir,{recursive:true});
const jobs=Object.entries(snap.details).flatMap(([ds,d])=>Object.entries(d).map(([id,entry])=>({ds,id,entry})));
function compact(data,entry) {
  const baseline=new Map(entry.it.map(([id,,p])=>[id,p]));
  const out=[];
  for(const b of data.items){
    const rows=[];
    for(const i of b.all??[]){
      const base=baseline.get(+i.id);
      if(!base||i.sampleCount<300||i.pickRate-base<0.02||i.pickRate<base*1.25)continue;
      const f=b.slots?.['1']?.find(f=>f.id===i.id);
      const row=[+i.id,i.winRate,i.pickRate,i.sampleCount];
      if(f?.pickRate>=.25 && f.sampleCount>=300)row.push(f.winRate,f.pickRate,f.sampleCount);
      rows.push(row);
    }
    if(rows.length)out.push([+b.augmentId,rows]);
  }
  return out;
}
let done=0,total=0,failures=[];
async function task(){
 while(jobs.length){
  const {ds,id,entry}=jobs.shift(),file=path.join(dir,ds+'-'+id+'.json');
  assert(['high','all'].includes(ds)&&/^\d+$/.test(id));
  for(let attempt=1;attempt<=2;attempt++){
   try{
    if(!fs.existsSync(file)){
      const r=await fetch('https://data.aramkit.cn/'+snap.dataPath+'/stats/'+ds+'/champion-details/'+id+'-single-augments.json',{signal:AbortSignal.timeout(25000)});
      if(r.status===429)throw Error('rate limit');
      assert.equal(r.status,200);
      const data=await r.json();
      assert(Array.isArray(data.items));
      fs.writeFileSync(file,JSON.stringify(compact(data,entry)));
      await new Promise(r=>setTimeout(r,300));
    }
    entry.links=JSON.parse(fs.readFileSync(file));
    total+=entry.links.reduce((n,[,rows])=>n+rows.length,0);
    if(++done%50===0)console.log({done,total});
    break;
   }catch(e){
     if(e.message==='rate limit')throw e;
     if(attempt===2)failures.push([ds,id,e.message.slice(0,80)]);
     await new Promise(r=>setTimeout(r,1800));
   }
  }
 }
}
await Promise.all(Array.from({length:2},task));
console.log({done,total,failures:failures.slice(0,6)});
assert.equal(failures.length,0);
snap.itemLinks=true;
fs.writeFileSync(output,zlib.gzipSync(JSON.stringify(snap),{level:9}),{flag:'wx'});
