import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {commands} from './triage.mjs'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'gp-triage-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const main = 'a'.repeat(40), head = 'b'.repeat(40)
  const p = {base:'main',registry:'registry',holds:[],clearances:[
    {number:1,head,main,independent:true,approval:'review',requiredChecks:['test']}
  ]}
  const pr = {number:1,headRefName:'work',headRefOid:head,baseRefName:'main',isDraft:false,
    reviewDecision:'APPROVED',mergeable:'MERGEABLE',mergeStateStatus:'CLEAN',updatedAt:'2025-01-01',
    statusCheckRollup:[{name:'test',status:'COMPLETED',conclusion:'SUCCESS'}]}
  const s = {at:Date.parse('2025-02-01'),main,prs:{1:pr},claims:[],refs:{main,work:head,'archive/frozen':head,old:main}}
  const tasks = [{id:'A',paths:['a'],prs:[1],status:'review'}]
  const ctx = {p,s,dir,tasks,fresh:true,flags:{}}
  const run = (name,...args) => commands[name].run({...ctx,args})
  const files = {1:{key:[1,head,'main',main,main].join('-'),paths:['a']}}
  const save = () => writeFileSync(dir+'/review.json',JSON.stringify({main,at:s.at,files}))
  return {ctx,run,pr,files,save}
}

test('all triage commands reject stale evidence and execute flags',t=>{
  const {ctx,run} = fixture(t)
  for (const name of Object.keys(commands)) {
    ctx.fresh = false
    assert.throws(()=>run(name),/sync/)
    ctx.fresh = true
    ctx.flags.execute = true
    assert.throws(()=>run(name),/Read-only/)
  }
})

test('review order requires exact files, approved checks, unclaimed scope and verified dependencies',t=>{
  const {run,ctx,files,save,pr} = fixture(t)
  const order = ()=>run('merge-order').reviewOrder.map(x=>x.number)
  assert.deepEqual(order(),[])
  save()
  assert.deepEqual(order(),[1])
  ctx.tasks[0].depends = ['B']
  assert.deepEqual(order(),[])
  ctx.tasks.push({id:'B',prs:[],stage:'verified'})
  assert.deepEqual(order(),[1])
  ctx.s.claims.push({id:'busy',paths:['a']})
  assert.deepEqual(order(),[])
  ctx.s.claims = []
  pr.reviewDecision = 'REVIEW_REQUIRED'
  assert.deepEqual(order(),[])
  pr.reviewDecision = 'APPROVED'
  files[1].key += 'stale'
  save()
  assert.deepEqual(order(),[])
})

test('held PRs retain CI and conflict diagnostics even when their heads change',t=>{
  const {run,ctx,pr} = fixture(t)
  ctx.p.clearances = []
  ctx.p.holds.push({number:1,head:ctx.s.main,decision:'HELD'})
  pr.mergeable = 'CONFLICTING'
  pr.statusCheckRollup[0].conclusion = 'FAILURE'
  assert.equal(run('conflicts').review[0].status,'HELD_RECHECK')
  assert.equal(run('ci','1').prs[0].inspect[0].state,'FAILURE')
  assert.equal(run('stale').review[0].ageDays,31)
  ctx.flags.days = "32"
  assert.deepEqual(run("stale").review,[])
  assert.throws(()=>run('merge','2'),/open PR/)
  assert.throws(()=>run('merge-preview'),/merge-preview/)
})

test('path repetition and preview distinguish overlap from missing evidence',t=>{
  const {ctx,pr,run,files,save} = fixture(t)
  ctx.s.prs[2] = {...pr,number:2}
  save()
  assert.equal(run('merge-preview','1').overlap[0].paths,null)
  files[2] = {key:'2'+files[1].key.slice(1),paths:['a','b']}
  save()
  assert.deepEqual(run('repetition').paths,[{path:'a',prs:[1,2]}])
  assert.deepEqual(run('merge-preview','1').overlap[0].paths,['a'])
})

test('frozen refs stay protected and duplicate tips remain review evidence',t=>{
  const {run} = fixture(t)
  assert.equal(run('archive').preserve[0].name,'archive/frozen')
  assert.equal(run('duplicates').identicalTips.length,2)
  assert.deepEqual(run('orphaned').noNamedClaimOrOpenPR.map(x=>x.name),['old'])
  assert.deepEqual(run('cleanup').bookkeepingReview.map(x=>x.name),['old'])
  assert.match(run('salvage','archive/frozen').next,/Protected/)
  assert.throws(()=>run('salvage','--help'),/pin/)
})

test('salvage compares local pinned commits without changing refs',t=>{
  const {ctx,run} = fixture(t)
  const git = ctx.git = (...args)=>execFileSync('git',['-c','user.name=Tester','-c','user.email=test@example.invalid',...args],{cwd:ctx.dir,encoding:'utf8'}).trim()
  git('init','-q','-b','main')
  git('commit','-qm','base','--allow-empty')
  ctx.s.main = git('rev-parse','HEAD')
  writeFileSync(ctx.dir+'/a','example')
  git('add','a')
  git('commit','-qm','change')
  const head = ctx.s.refs.patch = git('rev-parse','HEAD')
  assert.deepEqual(run('salvage','patch').unique,[head])
  assert.equal(git('rev-parse','HEAD'),head)
  assert.equal(git('status','--porcelain'),'')
})
