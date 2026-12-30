'use strict';
// Offline analysis of a completed --live capture. No provider access.
const fs = require('fs');
const dir = process.argv[2];
const data = fs.readFileSync(dir+'/live.jsonl','utf8').trim().split(/\r?\n/).map(line=>JSON.parse(line));
const models = ['qwen3.6-flash','qwen3-vl-plus'];
const assert=require('assert').strict;
const byModel=models.map(name=>data.filter(r=>r.model===name).sort((a,b)=>a.n-b.n));
assert.equal(data.length,200);
for(const rows of byModel){
  assert.equal(rows.length,100);
  assert.equal(new Set(rows.map(r=>r.hash)).size,100);
  rows.forEach((r,i)=>{
    assert.equal(r.n,i+1);
    for(const key of ['hash','label','wrong','match']) assert.equal(r[key],byModel[0][i][key]);
    if(r.reply) assert.equal(r.model,r.served);
  });
}
function stats(rows){
  const count=fn=>rows.filter(fn).length;
  const times=rows.filter(r=>r.reply).map(r=>r.ms).sort((a,b)=>a-b);
  const verdicts=key=>Object.fromEntries(['clear','ambiguous','uncertain','blocked','unchecked'].map(v=>[v,count(r=>r[key]===v)]));
  return {n:rows.length,answered:times.length,first:count(r=>r.hit),any:count(r=>r.any),raw:count(r=>new RegExp(r.match).test(r.reply||'')),
    target:verdicts('verdict'),contrast:verdicts('negative'),
    median:(times[Math.floor((times.length-1)/2)]+times[Math.floor(times.length/2)])/2,
    p95:times[Math.ceil(times.length*.95)-1],tokens:[0,1].map(i=>rows.reduce((s,r)=>s+(r.tokens?.[i]||0),0))};
}
const pairs=byModel[0].map((r,i)=>[r,byModel[1][i]]);
const groups={all:()=>true,emergency:r=>r.n<=8,added:r=>r.n>12,arrows:r=>[11,12].includes(r.n),
  negated:r=>r.wrong.startsWith('不要'),opposites:r=>[46,47,48,49,50,51,52,53,56,57,77,78,79,80].includes(r.n)};
const result=Object.fromEntries(Object.entries(groups).map(([name,filter])=>[name,byModel.map(rows=>stats(rows.filter(filter)))]));
const paired={};
for(const [a,b] of pairs){
  const key=!a.reply||!b.reply?'missing':a.any?b.any?'both':'flashOnly':b.any?'plusOnly':'neither';
  paired[key]=(paired[key]||0)+1;
}
fs.writeFileSync(dir+'/stats.json',JSON.stringify({models,paired,result},null,2));
const csv=[['序号','文件','目标','对照','预设关键词','模型','原始回答','首项命中','任一命中','目标判断','对照判断','毫秒','错误']];
for(const pair of pairs)for(const r of pair)csv.push([r.n,r.file||r.id,r.label,r.wrong,r.match,r.model,r.reply,r.hit,r.any,r.verdict,r.negative,r.ms,r.error]);
fs.writeFileSync(dir+'/details.csv','\uFEFF'+csv.map(line=>line.map(v=>'"'+String(v??'').replace(/^[=+@-]/,"'$&").replace(/"/g,'""')+'"').join(',')).join('\r\n'));
console.log(paired,JSON.stringify(result.all));
for(const [key,arr] of Object.entries(result))console.log(key,arr.map(r=>[r.n,r.any,r.contrast.blocked,r.contrast.clear]));
