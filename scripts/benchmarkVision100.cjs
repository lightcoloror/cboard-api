'use strict';
const fs=require('fs'), sharp=require('sharp'), crypto=require('crypto');
const {raster,transfer,cards}=require('./benchmarkPictogramVision.cjs');
const {createVisualReview,scoreReply}=require('../api/helpers/pictogramVisualReview');
const {parseObservation}=require('../api/helpers/pictogramObservation');
const {parseBlindGuesses}=require('../api/helpers/pictogramIconicityGate');
const OpenAI=require('openai');
const rows=fs.readFileSync(__dirname+'/vision100.txt','utf8').trim().split(/\r?\n/).map((line,i)=>{
  const [id,label,match,wrong]=line.split(' ');
  const file=cards[id] || (id==='wheelchair'?'/symbols/arasaac/picinterpreter-care/32528.png':
    id.startsWith('a:')?'/symbols/arasaac/'+id.slice(2)+'.png':'/symbols/mulberry/'+id.replace(/\.svg$/,'')+'.svg');
  return {n:i+1,id,label,match,wrong,file:['incoming','outgoing'].includes(id)?null:file};
});
const dir=process.argv[3];
async function main(){
  const images=[], tiles=[];
  for(const row of rows){
    const buf=row.file?await raster(row.file):await transfer(row.id==='outgoing');
    const input=await sharp(buf).resize(72,72,{fit:'contain',background:'white'}).flatten({background:'white'}).png().toBuffer();
    row.hash=crypto.createHash('sha256').update(input).digest('hex');
    images.push(buf);
    tiles.push({input,left:((row.n-1)%10)*76,top:Math.floor((row.n-1)/10)*76});
  }
  if(process.argv[2]==='--sheet'){
    console.log(rows.length,new Set(rows.map(r=>r.hash)).size);
    await sharp({create:{width:760,height:Math.ceil(rows.length/10)*76,channels:3,background:'#ccc'}}).composite(tiles).png().toFile(dir+'/sheet.png');
    return;
  }
  if(process.argv[2]!=='--live'||!process.env.DASHSCOPE_API_KEY||rows.length!==100||new Set(rows.map(r=>r.hash)).size!==100)throw Error('check inputs');
  const api=new OpenAI({apiKey:process.env.DASHSCOPE_API_KEY,baseURL:'https://dashscope.aliyuncs.com/compatible-mode/v1'});
  const log=dir+'/live.jsonl';
  fs.writeFileSync(log,'',{flag:'wx'});
  let count=0;
  for(let i=0;i<rows.length;i++){
    const models=['qwen3.6-flash','qwen3-vl-plus'];
    if(i%2)models.reverse();
    for(const model of models){
      const row={...rows[i],model};
      const client={chat:{completions:{async create(body,opts){
        try{
          const r=await api.chat.completions.create(body,opts);
          row.reply=r.choices[0].message.content;
          row.served=r.model;
          row.tokens=[r.usage.prompt_tokens,r.usage.completion_tokens];
          return r;
        }catch(e){row.error=e.status||e.name;throw e;}
      }}}};
      const review=createVisualReview({client,model,limit:1});
      const start=Date.now();
      const context={speakerOnLeft:['incoming','outgoing'].includes(row.id)};
      row.verdict=await review(row.label,images[i],context);
      row.ms=Date.now()-start;
      const observation=parseObservation(row.reply);
      const guesses=parseBlindGuesses(observation.descriptions.join('，'));
      if(observation.arrow) guesses.push('箭头朝'+observation.arrow);
      row.negative=scoreReply(row.wrong,row.reply,context);
      row.hit=new RegExp(row.match).test(guesses[0]||'');
      row.any=guesses.some(g=>new RegExp(row.match).test(g));
      fs.appendFileSync(log,JSON.stringify(row)+'\n');
      if(++count%10===0||row.error)console.log(count,row.error||'done');
      if([400,401,403,404,429].includes(row.error))throw Error('provider failure');
    }
  }
}
main().catch(e=>{console.error(e.name,e.code||'check inputs or provider');process.exitCode=1;});
