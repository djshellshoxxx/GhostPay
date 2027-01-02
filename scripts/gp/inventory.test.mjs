import test from 'node:test'
import {reviewPaths} from './pr-files.mjs'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {globalClaim,validateHandoff} from './core.mjs'
import {inventory,reconcile,fileCacheKey} from './inventory.mjs'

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

test('descendants link directory scopes without matching sibling prefixes',()=>{
  const snapshot={refs:{},prs:[{number:1},{number:2}]}
  const files={1:{paths:['packages/ux-vault/src/index.ts']},2:{paths:['packages/ux-vault-extra/src/index.ts']}}
  const rows=[{id:'dir',paths:['packages/ux-vault']},{id:'slash',paths:['packages/ux-vault/']},
    {id:'file',tests:['packages/ux-vault/src/index.ts']},{id:'prefix',paths:['packages/ux-vault/src/index']}]
  assert.deepEqual(reconcile({rows},snapshot,[],files).linked,{1:['dir','slash','file'],2:[]})
  assert(reconcile(inventory(p),snapshot,[],files).linked[1].includes('GP-BACKUP-1260'))
})
test('cache invalidates when only a stacked PR base advances',()=>{
  const pr={number:8,headRefOid:'a'.repeat(40),baseRefName:'stack/parent'}
  const snapshot={main:'b'.repeat(40),refs:{'stack/parent':'c'.repeat(40)}}
  const before=fileCacheKey(pr,snapshot)
  assert.equal(fileCacheKey(pr,snapshot),before)
  snapshot.refs['stack/parent']='d'.repeat(40)
  assert.notEqual(fileCacheKey(pr,snapshot),before)
  delete snapshot.refs['stack/parent']
  assert.throws(()=>fileCacheKey(pr,snapshot),/missing PR base/)
})

test('maintenance counts API entries and links both sides of a rename',()=>{
  const pr={number:1,headRefOid:'a'.repeat(40),baseRefName:'main'}
  const main='b'.repeat(40)
  const snapshot={main,refs:{main},prs:[pr]}
  const check={state:'open',head:{sha:pr.headRefOid},base:{ref:'main',sha:main},changed_files:2}
  const gh=(...args)=>{
    if(!args.includes('--paginate'))return JSON.stringify(check)
    assert.match(args.at(-1),/previous_filename/)
    return [['new.ts','old.ts'],['same.ts',null]].map(pair=>JSON.stringify(pair)).join('\n')
  }
  const {paths,changedFiles}=reviewPaths(gh,'repos/example',pr,snapshot)
  assert.equal(changedFiles,2)
  assert.deepEqual(paths,['new.ts','old.ts','same.ts'])
  const rows=['old.ts','new.ts','same.ts'].map(id=>({id,paths:[id]}))
  assert.deepEqual(reconcile({rows},snapshot,[],{1:{paths}}).linked[1],['old.ts','new.ts','same.ts'])
  assert.notEqual(fileCacheKey(pr,snapshot),[1,pr.headRefOid,'main',main,main].join('-'))
  check.changed_files=3
  assert.throws(()=>reviewPaths(gh,'repos/example',pr,snapshot),/incomplete/)
})

test('tracker links follow area sources and tests without crossing into other areas',()=>{
  const source=inventory(p)
  const tracker=source.rows.filter(row=>row.area)
  assert.equal(tracker.length,28)
  const snapshot={refs:{},prs:[{number:1},{number:2},{number:3}]}
  const files={1:{paths:['apps/web/src/views/Pay.tsx']},
    2:{paths:['scripts/pages/verify-pages-site.test.mjs']},3:{paths:['unrelated.txt']}}
  const {linked}=reconcile(source,snapshot,[],files)
  for(const id of ['AREA-payment','AC-2','FLOW-3'])assert.ok(linked[1].includes(id),id)
  assert.ok(!linked[1].includes('GATE-1'))
  assert.ok(linked[2].includes('GATE-1'))
  assert.ok(!linked[2].includes('AC-2'))
  assert.deepEqual(linked[3],[])
  for(const area of source.rows.filter(row=>row.id.startsWith('AREA-'))){
    const expected=tracker.filter(row=>row.area===area.id)
    for(const path of [area.paths[0],area.tests[0]]){
      const links=reconcile(source,{refs:{},prs:[{number:1}]},[],{1:{paths:[path]}}).linked[1]
      for(const row of expected)assert.ok(links.includes(row.id),row.id+' via '+path)
    }
  }
})
