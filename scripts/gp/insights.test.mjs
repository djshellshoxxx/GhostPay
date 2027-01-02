import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {commands} from './insights.mjs'
import {inventory} from './inventory.mjs'
import {stages} from './core.mjs'

const tasks=['A','B','C','D'].map((id,i)=>({
  id,feature:i?'recovery':'payment',priority:i?'P1':'P0',status:'available',
  stage:['unverified','implemented','integrated','verified'][i],
  paths:['src/'+id],depends:i?[String.fromCharCode(64+i)]:[],prs:i===1?[7]:[]
}))
const ctx={p:{holds:[],evidence:[]},tasks,fresh:true,s:{claims:[],main:'pin',prs:{7:{ci:'FAILING'}}},
  source:{rows:[{id:'PRIV-A',paths:['src/A'],tests:['test/A']}]}}
const run=(name,args=[],other={})=>commands[name].run({...ctx,args,...other}).result

test('stages are exclusive, filtered and unknown on stale snapshots',()=>{
  assert.deepEqual(run('progress',['recovery']).stages,{unverified:0,implemented:1,integrated:1,verified:1})
  assert.equal(run('progress',[],{fresh:false}).stages,null)
  assert.throws(()=>run('unmerged',[],{fresh:false}),/sync/)
  assert.throws(()=>run('features',['typo']),/tracked/)
  assert.deepEqual(run('almost-done').map(t=>t.id),['C'])
  assert.deepEqual(run('unwired').map(t=>t.id),['B'])
  assert.deepEqual(run('regressions').map(t=>t.number),[7])
})
test('dependency chains include upstream tasks outside the feature',()=>{
  assert.deepEqual(run('critical-path',['recovery']).prerequisiteFirst,['A','B','C'])
  assert.deepEqual(run('blockers').map(t=>t.id),['B','C'])
  assert.deepEqual(run('bottlenecks').map(t=>t.id),['A','B'])
  assert.equal(run('best-value')[0].allocationObstacle,false)
  assert.equal(run('eta').scenarioWeeks,null)
  assert.equal(run('eta',[],{flags:{'tasks-per-week':2}}).scenarioWeeks,2)
  assert.throws(()=>run('eta',[],{flags:{'tasks-per-week':0}}),/positive/)
})
test('inventory links, PRs and claims narrow review candidates',()=>{
  assert.deepEqual(run('untested').map(t=>t.id),['B','C'])
  assert.deepEqual(run('reuse',['payment']).map(t=>t.id),['PRIV-A'])
  assert.deepEqual(run('forgotten').map(t=>t.id),['A'])
  assert.deepEqual(run('forgotten',[],{s:{...ctx.s,claims:[{paths:['src']}]}}),[])
})
test('all commands serialize against the checked-in ledger and inventory',()=>{
  const p=JSON.parse(readFileSync('.project/beta.json','utf8'))
  const real={p,source:inventory(p),tasks:stages(p,p.baseline,[])}
  for(const name of Object.keys(commands))assert.ok(JSON.stringify(run(name,[],real)),name)
  assert.ok(run('reuse',['recovery'],real).length)
})
