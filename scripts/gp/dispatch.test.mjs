import {test} from 'node:test'
import assert from 'node:assert/strict'
import {commands} from './dispatch.mjs'

const head='a'.repeat(40)
const task=(id,path)=>({id,paths:[path],priority:'P1',status:'available',prs:[],accept:'test '+id,feature:'recovery'})
function fixture(){
  return {head,flags:{},args:[],fresh:true,source:{rows:[]},p:{base:'main',scope:'test',holds:[{number:8,decision:'HELD'}]},
    s:{main:head,claims:[],prs:{},registry:'reg'},tasks:[task('A','a'),task('B','a/b'),task('C','c')]}
}
test('disjoint plans are stable, provider scoped and read only',()=>{
  const c=fixture()
  c.args=['swarm','4']
  c.flags.provider='claude'
  const r=commands.prompt.run(c)
  assert.deepEqual(r,commands.prompt.run(c))
  assert.deepEqual(r.workers.map(x=>x.id),['A','C'])
  assert.match(r.prompt,/claude .*Read-only/s)
  assert.equal(r.executed,false)
})
test('no merge, spending or unsolicited execution',()=>{
  const c=fixture()
  c.flags={'merge-green':true}
  assert.match(commands.continue.run(c).notices.join(),/merge disabled/)
  for(const flags of [{budget:'500'},{execute:true},{provider:'other'},{parallel:17}])
    assert.throws(()=>commands.unattended.run({...c,flags}))
})
test('holds, global claims, dependencies and stale inventory are visible',()=>{
  const c=fixture()
  c.args=['A']
  c.tasks[0].prs=[8]
  c.tasks[0].depends=['C']
  c.s.claims=[{id:'global'}]
  assert.deepEqual(commands.finish.run(c).workers[0].blockers,['requires C','#8 HELD','claim global'])
  c.fresh=false
  assert.match(commands.finish.run(c).prompt,/stale inventory/)
  c.args=['8']
  assert.match(commands.review.run(c).prompt,/#8 HELD/)
})
test('worker fails closed before invoking the adapter',()=>{
  const c=fixture()
  c.args=['A','owner']
  c.flags={provider:'codex',execute:true}
  c.git=(...args)=>({'branch':'work','rev-parse':args[1],status:''})[args[0]]
  c.s.claims=[{id:'gp-A-owner',worker:'owner',task:'A',branch:'work',status:'active',base_sha:head,scope:'test A',paths:['a'],expires_at:'2000-01-01'}]
  assert.throws(()=>commands.worker.run(c),/matching live claim/)
  c.s.claims[0].expires_at='2099-01-01'
  c.s.claims.push({id:'other',paths:['a/b']})
  assert.throws(()=>commands.worker.run(c),/conflicting/)
  c.fresh=false
  assert.throws(()=>commands.worker.run(c),/sync/)
})
test('verified worker sends one prompt to a local echo fixture only after registry check',{skip:process.platform==='win32'},()=>{
  const c=fixture()
  c.args=['A','owner']
  c.flags={provider:'codex',execute:true}
  c.git=(...args)=>({'branch':'work','rev-parse':args[1],status:''})[args[0]]
  c.s.claims=[{id:'gp-A-owner',worker:'owner',task:'A',branch:'work',status:'active',base_sha:head,scope:'test A',paths:['a'],expires_at:'2099-01-01'}]
  let registry='changed'
  c.gh=(_,url)=>url==='user'?'owner':url.includes('/commits/')?head:registry
  const old=process.env.GP_PROVIDER_CODEX
  try{
    process.env.GP_PROVIDER_CODEX='/bin/cat'
    assert.throws(()=>commands.worker.run(c),/registry changed/)
    registry='reg'
    const result=commands.worker.run(c)
    assert.equal(result.executed,true)
    assert.match(result.output,/Local edits limited to the verified claim/)
  }finally{
    if(old===undefined) delete process.env.GP_PROVIDER_CODEX
    else process.env.GP_PROVIDER_CODEX=old
  }
})
