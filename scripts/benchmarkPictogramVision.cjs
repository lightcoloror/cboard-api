'use strict';

// Opt-in live smoke test. Only bundled public pictograms, no board or user input.
const fs = require('fs');
const sharp = require('sharp');
const OpenAI = require('openai');
const { createVisualReview } = require('../api/helpers/pictogramVisualReview');
const cards = require('../../cboard/src/common/communicationSupport/emergencyPictograms.json');
const labels = {quiet:'请安静', uncomfortable:'不舒服', help:'帮帮我', pain:'我很痛',
  doctor:'叫医生', scared:'我害怕', water:'要喝水', toilet:'上厕所'};
async function raster(file) {
  if (!/^\/symbols\/[a-zA-Z0-9_,/-]+\.(png|svg)$/.test(file)) throw Error('Invalid fixture');
  return sharp(__dirname + '/../../cboard/public' + file).png().toBuffer();
}
async function transfer(out) {
  const icons = await Promise.all(['me','water','you'].map(async (id,i) => ({
    input: await sharp(await raster('/symbols/arasaac/'+id+'.png')).resize(64,64).png().toBuffer(),
    left: i*80, top: i===1 ? 0 : 16
  })));
  const arrow = '<svg width="64" height="32" xmlns="http://www.w3.org/2000/svg"><path transform="'+
    (out?'translate(0 0)':'translate(64 0) scale(-1 1)')+'" d="M1 13H47V4L63 16 47 28V19H1Z"/></svg>';
  return sharp({create:{width:224,height:96,channels:3,background:'white'}})
    .composite([...icons,{input:Buffer.from(arrow),left:80,top:64}]).png().toBuffer();
}
async function main() {
  if (process.argv[2]!=='--live' || !process.env.DASHSCOPE_API_KEY) throw Error('Requires --live and DASHSCOPE_API_KEY');
  const fixtures = [];
  for (const [id,label] of Object.entries(labels)) fixtures.push([id,label,await raster(cards[id])]);
  fixtures.push(['wheelchair','不舒服',await raster('/symbols/arasaac/picinterpreter-care/32528.png')],
    ['glasses','眼镜盒',await raster('/symbols/mulberry/glasses.svg')],
    ['incoming','给我水',await transfer(false)],['outgoing','我给你水',await transfer(true)]);
  const api = new OpenAI({apiKey:process.env.DASHSCOPE_API_KEY,baseURL:'https://dashscope.aliyuncs.com/compatible-mode/v1'});
  for (const model of ['qwen3.6-flash','qwen3-vl-plus']) {
    let row;
    const client = {chat:{completions:{async create(body,options) {
      try {
        const r = await api.chat.completions.create(body,options);
        row.reply = r.choices[0].message.content;
        row.served = r.model;
        row.input = r.usage?.prompt_tokens;
        row.output = r.usage?.completion_tokens;
        return r;
      } catch (e) {
        row.error = e.status || e.name;
        throw e;
      }
    }}}};
    const review = createVisualReview({model,client,limit:fixtures.length});
    let failures = 0;
    for (const [id,label,image] of fixtures) {
      row = {model,id,label};
      const start = Date.now();
      row.verdict = await review(label,image);
      row.ms = Date.now()-start;
      console.log(JSON.stringify(row));
      failures = row.error ? failures+1 : 0;
      if (!row.reply) process.exitCode = 1;
      if (failures>=2 || [400,401,403,404,429].includes(row.error)) break;
    }
  }
}
module.exports = { raster, transfer, cards };
if (require.main === module) main().catch(e=>{console.error(e.name,e.code || 'Check public fixtures, --live and DASHSCOPE_API_KEY');process.exitCode=1;});
