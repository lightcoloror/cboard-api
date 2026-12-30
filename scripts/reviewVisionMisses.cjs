'use strict';
// Offline by default. --public retrieves only fixed public dictionary entries.
// Preview only. No writes to the user's board or shared catalogue.
const fs = require('fs');
const sharp = require('sharp');
const axios = require('axios');
const { hints } = require('../api/helpers/pictogramReviewHints');
const { loadArasaacImage } = require('../api/helpers/pictogramSearch');
const { raster } = require('./benchmarkPictogramVision.cjs');
const alternatives = {
  帮帮我:'help_,_to', 轮椅:'wheelchair', 害怕:'afraid_lady',
  伤心:'a:sad', 肚子痛:'stomach', 我很热:'hot', 肚子饿:'eat_,_to', 护士:'nurse_2a',
  关门:'a:toClose', 开灯:'turn_on_,_to', 关灯:'turn_off_,_to', 调亮:'bright',
  拉:'pull_2_,_to', 拿:'receive_,_to', 等待:'a:toWait', 帮忙:'help_,_to',
  装满:'a:full', 空:'a:empty', 冷饮:'cold_drink_2', 过来:'come_,_to',
  关:'close_,_to', 打开:'open_,_to', 喊叫:'shout_,_to', 看电视:'watch_,_to',
  我:'a:I', 你:'point_,_to', 醒来:'wake_up_,_to'
};
const dir = process.argv[2];
async function run() {
  const rows = [], tiles = [];
  const sources = fs.readFileSync(__dirname+'/vision100.txt','utf8').trim().split(/\r?\n/);
  for(const n of [2,3,9,14,17,20,21,23,28,47,48,49,50,51,53,57,61,62,63,65,77,78,80,82,84,85,87,88,92,93,94,100]){
    const [original,label] = sources[n-1].split(' ');
    const query = ({不舒服:'sick',害怕:'scared',调亮:'light',调暗:'dark',拉:'to pull',洗脸:'wash your face',冷饮:'cold'})[label] || hints[label];
    if(!query) throw Error('Missing fixed query');
    const row = { n, label, query, candidates:[] };
    const left = rows.length%4*228, top = Math.floor(rows.length/4)*78;
    async function add(file,buf,slot){
      const input=await sharp(buf).resize(72,72,{fit:'contain',background:'white'}).flatten({background:'white'}).png().toBuffer();
      tiles.push({input,left:left+slot*74,top});
      row.candidates.push({file,slot});
    }
    let alt = n===87?'wait_,_to':alternatives[label];
    if(alt && alt!==original){
      const file=alt.startsWith('a:')?'/symbols/arasaac/'+alt.slice(2)+'.png':'/symbols/mulberry/'+alt+'.svg';
      await add(file,await raster(file),0);
    }
    if(process.argv[3]==='--public' && (query!==hints[label] || label==='下楼' || !process.argv.includes('--retry-only'))){
      try {
        const res=await axios.get('https://api.arasaac.org/v1/pictograms/en/'+(query===hints[label] && label!=='下楼'?'bestsearch':'search')+'/'+encodeURIComponent(query),{timeout:5000});
        for(const item of res.data.filter(x=>Number.isSafeInteger(x._id)&&x._id>0&&x._id!==32528&&x._id!==38481&&x._id!==32648).slice(0,2)){
          const id=String(item._id);
          const image=await loadArasaacImage(id);
          await add('ARASAAC/'+id,image.buffer,1+row.candidates.filter(x=>x.slot>0).length);
        }
      }catch(e){row.lookupError=e.response?.status||e.code||e.name;}
    }
    rows.push(row);
    console.log(n,label,row.candidates.length,row.lookupError||'');
    fs.writeFileSync(dir+'/candidates.json',JSON.stringify(rows,null,2));
  }
  await sharp({create:{width:912,height:624,channels:3,background:'#ccc'}}).composite(tiles).png().toFile(dir+'/candidates.png');
}
run().catch(e=>{console.error(e.name,e.code);process.exitCode=1;});
