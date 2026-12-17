import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker, { validateReference } from '../src/worker.mjs';
import { DEMO } from '../src/demo.mjs';
import { BANK } from '../src/bank.mjs';
import { SITE } from '../src/config.mjs';
import { documents, aiLinks } from '../src/docs.mjs';
import { etDate, resetAt, normalize, matchAnswer, TIERS, isStrike, shareEndless } from '../public/rules.mjs';
import { homePage } from '../src/html.mjs';

function database(){
  const db=new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../migrations/0001_initial.sql',import.meta.url),'utf8'));
  db.exec(readFileSync(new URL('../migrations/0002_pause.sql',import.meta.url),'utf8'));
  db.exec(readFileSync(new URL('../migrations/0003_endless.sql',import.meta.url),'utf8'));
  const prepare=sql=>({
    bind(...args){
      const s=db.prepare(sql);
      return {
        async first(){return s.get(...args)||null},
        async all(){return {results:s.all(...args)}},
        async run(){const r=s.run(...args);return {success:true,meta:{changes:Number(r.changes)}}},
      };
    },
    async first(){return db.prepare(sql).get()||null},
  });
  return{prepare,async batch(statements){db.exec('BEGIN');try{const r=[];for(const s of statements)r.push(await s.run());db.exec('COMMIT');return r}catch(e){db.exec('ROLLBACK');throw e}},close:()=>db.close()};
}
function service(){const env={DB:database(),BUCKET:{put:async()=>{},get:async()=>null},LOCAL_DEVELOPMENT:'true',REFERENCE_SYNC:'false',ASSETS:{fetch:async()=>new Response('not found',{status:404})}};let cookie='';return{env,async call(path,data,extra={}){const r=await worker.fetch(new Request('http://localhost:3051'+path,{...(data===undefined?{}:{method:'POST',body:JSON.stringify(data),headers:{'Content-Type':'application/json','Cookie':cookie,...extra}}),...(data===undefined?{headers:{Cookie:cookie,...extra}}:{})}),env,{});if(r.headers.get('Set-Cookie'))cookie=r.headers.get('Set-Cookie').split(';')[0];return{status:r.status,body:await r.json()}},cookie:()=>cookie};}

test('New York reset follows DST rather than device midnight',()=>{
  assert.equal(etDate(Date.parse('2026-10-17T03:59:59Z')),'2026-10-16');
  assert.equal(etDate(Date.parse('2026-10-17T04:00:00Z')),'2026-10-17');
  assert.equal(new Date(resetAt('2026-10-17')).toISOString(),'2026-10-18T04:00:00.000Z');
  assert.equal(new Date(resetAt('2026-12-17')).toISOString(),'2026-12-18T05:00:00.000Z');
});
test('answer matching normalizes accents, uses known aliases and avoids short fuzzy guesses',()=>{
  assert.equal(normalize('São Tomé & Príncipe'),'saotomeandprincipe');
  assert.equal(matchAnswer('mashed',DEMO.prompts[0].answers).answer,'Mashed potatoes');
  assert.equal(matchAnswer('Yttrum',DEMO.prompts[3].answers).correction,true);
  assert.equal(matchAnswer('xyz',DEMO.prompts[3].answers),null);
  assert.equal(matchAnswer('zzzzzzzzzz',DEMO.prompts[0].answers),null);
});
test('reference import validates date, question identity and tier whitelist',()=>{
  const date='2026-10-17';const today={date,dayNumber:94,prompts:DEMO.prompts.map(({id,text})=>({id,text}))},reveal={date,prompts:structuredClone(DEMO.prompts)};
  assert.equal(validateReference(today,reveal,date).prompts.length,7);
  assert.throws(()=>validateReference(today,{...reveal,date:'2026-10-18'},date));
  reveal.prompts[0].text='Different question';assert.throws(()=>validateReference(today,reveal,date));
});
test('seven rounds are scored on server; retries cannot duplicate points; other browsers cannot read the run',async()=>{
  const s=service();let{body:game}=await s.call('/api/start',{});const id=game.runId;
  const correction=await s.call('/api/answer',{runId:id,round:0,answer:'mashed'});assert.equal(correction.body.correction,'Mashed potatoes');
  const rejected=await s.call('/api/answer',{runId:id,round:0,answer:'zzzzzzzzzz'});assert.equal(rejected.body.rejected,true);
  for(let i=0;i<7;i++){
    const answer=DEMO.prompts[i].answers.find(a=>a.tier==='krillion').answer;
    const result=await s.call('/api/answer',{runId:id,round:i,answer,confirm:true,score:99999});assert.equal(result.status,200);assert.equal(result.body.result.score,TIERS.krillion.score);game=result.body.state;
    const duplicate=await s.call('/api/answer',{runId:id,round:i,answer});assert.equal(duplicate.body.alreadyScored,true);assert.equal(duplicate.body.state.results.length,i+1);
    if(i<6){const n=await s.call('/api/next',{runId:id});assert.equal(n.body.round,i+1);}
  }
  assert.equal(game.score,700);assert.equal(game.completed,true);
  const same=await s.call('/api/start',{});assert.equal(same.body.runId,id);
  const review=await s.call('/api/review?run='+id);assert.equal(review.status,200);assert.equal(review.body.betterThan,null);assert.equal(review.body.population,0);
  const other=service();const missing=await other.call('/api/state?run='+id);assert.equal(missing.status,404);
  const csrf=await s.call('/api/start',{}, {Origin:'https://evil.example'});assert.equal(csrf.status,403);
  s.env.DB.close();other.env.DB.close();
});
test('review stays locked, pause is server-side and practice is separate',async()=>{
  const s=service();const{body:g}=await s.call('/api/start',{});
  assert.equal((await s.call('/api/review?run='+g.runId)).status,403);
  const paused=await s.call('/api/pause',{runId:g.runId,paused:true});assert.ok(paused.body.pausedAt);
  const resumed=await s.call('/api/pause',{runId:g.runId,paused:false});assert.equal(resumed.body.pausedAt,null);assert.ok(resumed.body.roundStart>=g.roundStart);
  const practice=await s.call('/api/start',{practice:true});assert.notEqual(practice.body.runId,g.runId);assert.equal(practice.body.mode,'practice');
  s.env.DB.close();
});
test('expired server windows cannot score late answers or be revived by pausing',async()=>{
  const s=service();const{body:g}=await s.call('/api/start',{});
  s.env.LOCAL_DEVELOPMENT='false';
  await s.env.DB.prepare('UPDATE runs SET round_start=? WHERE id=?').bind(Date.now()-30000,g.runId).run();
  const paused=await s.call('/api/pause',{runId:g.runId,paused:true});assert.equal(paused.body.pausedAt,null);
  const late=await s.call('/api/answer',{runId:g.runId,round:0,answer:'Pommes soufflées',confirm:true,timeout:true});
  assert.equal(late.body.result.score,0);assert.equal(late.body.state.round,1);s.env.DB.close();
});
test('four docs share product facts, full composes all three, config mutations propagate without private keys',()=>{
  const a=documents();assert.equal(Object.keys(a).length,4);
  for(const key of ['/llms.txt','/pricing.md','/models.md'])assert.ok(a['/llms-full.txt'].includes(a[key]));
  const changed=structuredClone(SITE);changed.price.amount=7;changed.price.label='Test pricing';changed.features.push('Isolated capability test');changed.secret='DO_NOT_LEAK';
  const b=documents(changed);assert.ok(b['/pricing.md'].includes('7 USD'));assert.ok(b['/models.md'].includes('Isolated capability test'));assert.ok(b['/llms-full.txt'].includes('Test pricing'));assert.ok(!JSON.stringify(b).includes('DO_NOT_LEAK'));
});
test('five AI destinations share one localized prompt, canonical docs and native link safety',()=>{
  for(const lang of SITE.languages){const links=aiLinks(lang);assert.equal(links.length,5);const q=links.map(a=>new URL(a.href).searchParams.get('q'));assert.equal(new Set(q).size,1);assert.ok(q[0].includes(SITE.origin+'/llms-full.txt'));assert.ok(q[0].includes(lang==='zh'?'用中文回答':'answer in English'));assert.equal(new URL(links.find(a=>a.name==='Google AI Mode').href).searchParams.get('udm'),'50');const html=homePage(lang);assert.ok(html.includes('noopener noreferrer nofollow'));assert.ok(html.includes('original-footer'));assert.ok(html.includes('AI &amp; Agent Docs'));}
});
test('SSR SEO exposes an expandable guide, correct canonical and no crawler-specific cloaking',()=>{
  const html=homePage();assert.ok(html.includes('<h1 aria-label="Krillion Game'));assert.ok(html.includes('<details id="guide"'));assert.ok(html.includes('https://openkrillion.com/assets/og.png'));
  const text=html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'').replace(/<[^>]+>/g,' '),words=text.match(/[A-Za-z]+(?:[’'-][A-Za-z]+)*/g),density=words.filter(w=>w.toLowerCase()==='krillion').length/words.length;
  assert.ok(words.length>1500);assert.ok(density>.03);assert.ok(!html.includes('googlebot'));
});
test('public docs GET and HEAD are readable UTF-8 and not SPA HTML',async()=>{
  const s=service();for(const path of Object.keys(documents()))for(const method of ['GET','HEAD']){const r=await worker.fetch(new Request('http://localhost:3051'+path,{method}),s.env,{});assert.equal(r.status,200);assert.match(r.headers.get('Content-Type'),/text\/plain; charset=utf-8/);const body=await r.text();if(method==='HEAD')assert.equal(body,'');else{assert.ok(body.startsWith('# OpenKrillion'));assert.ok(!body.includes('<!doctype html>'));}}s.env.DB.close();
});

const answerFor=(text,tier)=>BANK.find(p=>p.text===text).answers.find(a=>a.tier===tier).answer;
test('endless bank is well formed: unique ids and texts, valid tiers, no ambiguous answers',()=>{
  assert.equal(new Set(BANK.map(p=>p.id)).size,BANK.length);
  assert.equal(new Set(BANK.map(p=>normalize(p.text))).size,BANK.length);
  assert.ok(BANK.length>=30);
  for(const p of BANK){
    assert.ok(p.answers.some(a=>a.tier==='plankton'),p.text+' needs a plankton answer to score strikes against');
    const owner=new Map();// a key shared by two different answers would make matching ambiguous
    for(const a of p.answers)for(const k of [a.answer,...(a.aliases||[])].map(normalize)){assert.ok(!owner.has(k)||owner.get(k)===a.answer,`ambiguous key "${k}" in: ${p.text}`);owner.set(k,a.answer);}
    for(const a of p.answers)assert.ok(TIERS[a.tier],p.text+': '+a.answer);
  }
});
test('strikes are misses and plankton answers',()=>{
  assert.equal(isStrike({tier:null}),true);assert.equal(isStrike({tier:'plankton'}),true);
  for(const t of ['tooclever','schooler','rare','deepcut','krillion'])assert.equal(isStrike({tier:t}),false);
  assert.match(shareEndless([{tier:'rare',score:60},{tier:null,score:0}]),/60 pts · 600m · 2 prompts · 1\/3 strikes/);
});
test('endless dive: server picks each prompt, never repeats, never previews the daily, ends on the third strike',async()=>{
  const s=service();
  const daily=new Set((await s.call('/api/today')).body.prompts.map(p=>p.text));
  const start=await s.call('/api/start',{endless:true});const g=start.body;
  assert.equal(g.endless,true);assert.equal(g.mode,'practice');assert.equal(g.maxStrikes,3);assert.equal(g.strikes,0);assert.equal(g.prompts.length,1);
  assert.equal((await s.call('/api/review?run='+g.runId)).status,403);
  const seen=new Set();let state=g,rounds=0;
  // Good answers never end the dive, even past seven rounds.
  for(;rounds<9;rounds++){
    const q=state.prompts[state.round].text;assert.ok(!daily.has(q),'endless asked a daily prompt');assert.ok(!seen.has(q),'prompt repeated');seen.add(q);
    assert.equal(state.prompts.length,state.round+1);
    const r=await s.call('/api/answer',{runId:g.runId,round:state.round,answer:answerFor(q,'rare'),confirm:true});
    assert.equal(r.body.result.score,60);assert.equal(r.body.state.completed,false);assert.equal(r.body.state.strikes,0);
    state=(await s.call('/api/next',{runId:g.runId})).body;assert.equal(state.round,rounds+1);
  }
  // A plankton answer, a timeout, then another plankton answer: three strikes.
  for(let strike=1;strike<=3;strike++){
    const q=state.prompts[state.round].text;assert.ok(!seen.has(q));seen.add(q);
    const body=strike===2?{runId:g.runId,round:state.round,answer:'',timeout:true}:{runId:g.runId,round:state.round,answer:answerFor(q,'plankton'),confirm:true};
    const r=await s.call('/api/answer',body);
    assert.equal(r.body.state.strikes,strike);assert.equal(r.body.state.completed,strike===3);
    if(strike<3)state=(await s.call('/api/next',{runId:g.runId})).body;else state=r.body.state;
  }
  assert.equal(state.results.length,12);assert.equal(state.score,9*60+10+0+10);
  // After the end nothing more can be scored, and the review covers exactly the answered prompts.
  const after=await s.call('/api/answer',{runId:g.runId,round:12,answer:'x',confirm:true});assert.equal(after.body.alreadyScored,true);assert.equal(after.body.state.results.length,12);
  const review=await s.call('/api/review?run='+g.runId);assert.equal(review.status,200);
  assert.equal(review.body.prompts.length,12);assert.equal(review.body.population,0);assert.equal(review.body.betterThan,null);
  assert.deepEqual(review.body.prompts.map(p=>p.text),state.prompts.slice(0,12).map(p=>p.text));
  // Endless runs never count towards the daily population or the daily slot.
  const pop=s.env.DB.prepare("SELECT COUNT(*) AS n FROM runs WHERE mode='daily'");assert.equal((await pop.bind().first()).n,0);
  const dailyRun=await s.call('/api/start',{});assert.equal(dailyRun.body.endless,undefined);assert.equal(dailyRun.body.prompts.length,7);assert.equal(dailyRun.body.mode,'daily');
  const nobody=service();assert.equal((await nobody.call('/api/state?run='+g.runId)).status,404);
  s.env.DB.close();nobody.env.DB.close();
});
test('endless dive can surface voluntarily; only endless dives can surface; practice is unchanged',async()=>{
  const s=service();
  const e=(await s.call('/api/start',{endless:true})).body;
  const q=e.prompts[0].text;await s.call('/api/answer',{runId:e.runId,round:0,answer:answerFor(q,'deepcut'),confirm:true});
  const out=await s.call('/api/surface',{runId:e.runId});assert.equal(out.status,200);assert.equal(out.body.completed,true);assert.equal(out.body.score,85);assert.equal(out.body.prompts.length,1);
  assert.equal((await s.call('/api/review?run='+e.runId)).body.prompts.length,1);
  const practice=(await s.call('/api/start',{practice:true})).body;
  assert.equal((await s.call('/api/surface',{runId:practice.runId})).status,404);
  assert.equal(practice.endless,undefined);assert.equal(practice.prompts.length,7);
  s.env.DB.close();
});
