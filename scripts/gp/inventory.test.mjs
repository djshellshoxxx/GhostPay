import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {globalClaim,validateHandoff} from './core.mjs'
import {inventory,reconcile} from './inventory.mjs'

const root=fileURLToPath(new URL('../../',import.meta.url))
const p=JSON.parse(readFileSync(root+'.project/beta.json'))
test('all help aliases work without Git, credentials or a checkout',()=>{
  for(const arg of ['help','--help','-h']){
    const output=execFileSync(process.execPath,[root+'scripts/gp/cli.mjs',arg],{cwd:root+'scripts',encoding:'utf8'})
    for(const command of readFileSync(root+'scripts/gp/cli.mjs','utf8').matchAll(/case '([a-z]+)'/g))
      assert.ok(output.includes(command[1]),command[1])
  }
})
test('inventory covers the acceptance, gate, lifecycle and privacy tables',()=>{
  const result=inventory(p)
  assert.equal(result.counts.flows,11)
  assert.equal(result.counts.gates,5)
  assert.equal(result.counts.criteria,12)
  assert.ok(result.counts.privacy>=29)
  assert.ok(result.rows.find(x=>x.id==='FLOW-5').title.includes('finality'))
  assert.equal(result.rows.find(x=>x.id==='AC-2').area,'AREA-payment')
})
test('terminal claims do not block, unresolved global claims do',()=>{
  assert.equal(globalClaim({paths:[],status:'queued'}),true)
  assert.equal(globalClaim({paths:[],status:'released'}),false)
})
test('handoff tied to session, branch, worker, task and exact head',()=>{
  const row={task:'TASK',worker:'user',branch:'topic',claimed_at:'2027-01-02T00:00:00Z',status:'active'}
  const data={id:'TASK',worker:'user',branch:'topic',claimedAt:row.claimed_at,at:row.claimed_at,head:'abc'}
  validateHandoff(data,row,'abc','topic')
  for(const k of Object.keys(data)) assert.throws(()=>validateHandoff({...data,[k]:'other'},row,'abc','topic'))
})
test('same-head PRs retain separate links and new tips lose old dispositions',()=>{
  const prior=[{branch:'old',latestHead:'A',decision:'HELD'}]
  const s={refs:{old:'B',new:'A'},prs:[{number:1},{number:2}]}
  const result=reconcile({rows:[{id:'test',paths:['foo']}]},s,prior,{1:{paths:['foo']},2:{paths:['bar']}})
  assert.deepEqual(result,{branches:{changed:['old'],new:['new']},linked:{1:['test'],2:[]}})
})
