import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {commands} from './extensions.mjs'
import {usage,parse,emit} from './runtime.mjs'
import {stats} from './usage.mjs'
import {page} from './monitor.mjs'
import {leases,pool} from './pool.mjs'
import {help} from './help.mjs'
const root=fileURLToPath(new URL('../../',import.meta.url))
const run=(...args)=>spawnSync(process.execPath,['scripts/gp/cli.mjs',...args],{encoding:'utf8',cwd:root})
test('every registered command has discoverable help',()=>{
  for(const name of Object.keys(commands))assert(usage(help,commands,name).startsWith('gp '+name))
  assert.match(run('test','--help').stdout,/--execute/)
})
test('boolean assignments, unsupported budgets and ambiguous writes are refused',()=>{
  for(const x of ['--execute=false','--execute=0','--dry-run=no','--bogus'])assert.throws(()=>parse(['test',x]))
  assert.equal(parse(['eta','--tasks-per-week=2']).flags['tasks-per-week'],'2')
  for(const line of ['shell --offline','shell --dry-run','claim TASK user branch --dry-run','worker TASK user --budget 2 --execute','merge --execute'])
    assert.notEqual(run(...line.split(' ')).status,0)
})
test('local prompts, report, plan, and supported question router',()=>{
  assert.match(run('prompt','recovery','--offline').stdout,/Read-only/)
  assert.equal(JSON.parse(run('ask','beta readiness').stdout).route[0],'readiness')
  assert.equal(JSON.parse(run('test','mobile').stdout).executed,false)
  assert.equal(run('report','daily').status,0)
})
test('exports cannot overwrite existing work',()=>{
  const dir=mkdtempSync(join(tmpdir(),'gp-output-'))
  try{
    const opts={quiet:true,export:join(dir,'plan.txt')}
    emit('a',opts)
    assert.throws(()=>emit('b',opts))
    assert.equal(readFileSync(opts.export,'utf8'),'a\n')
  }finally{rmSync(dir,{recursive:true,force:true})}
})
test('manual cost totals and no fabricated historical rate',()=>{
  assert.equal(stats([]).creditsPerAccepted,null)
  const report=stats([{at:1,worker:'one',credits:2,result:'failed'},{at:1,worker:'one',credits:3,result:'accepted'}])
  assert.equal(report.creditsPerAccepted,5)
  assert.equal(report.unsuccessfulCredits,2)
})
test('web dashboard encodes untrusted fields',()=>{
  assert(!page({title:'</pre><script>'},false).includes('<script>'))
})
test('eligible pool excludes foreign, stale and overlapping worktrees',()=>{
  const head='a'.repeat(40)
  const claim={id:'gp-A-me',status:'active',worker:'me',task:'A',base_sha:head,paths:['one'],branch:'topic',expires_at:'2099-01-01'}
  const c={git:()=>['worktree /tmp/work tree','HEAD '+head,'branch refs/heads/topic'].join('\0'),
    tasks:[{id:'A',paths:['one'],status:'available',prs:[]}],s:{main:head,claims:[claim]}}
  assert.deepEqual(leases(c,'me'),[{id:'A',cwd:'/tmp/work tree'}])
  assert.deepEqual(leases(c,'you'),[])
  c.s.claims.push({...claim,id:'foreign'})
  assert.deepEqual(leases(c,'me'),[])
  c.s.claims=[{...claim,expires_at:'2001-01-01'}]
  assert.deepEqual(leases(c,'me'),[])
})
test('claim pattern prefixes and explicit routing',async()=>{
  const {overlaps}=await import('./core.mjs')
  assert(overlaps('src/pay*.ts','src/payment.ts'))
  assert(!overlaps('src/pay*.ts','tests/payment.ts'))
  assert.equal(JSON.parse(run('ask','what is the cost of beta').stdout).route[0],'cost')
  assert.match(run('worker','TASK','login','--model','bad','--execute').stderr,/unsupported execution/)
})
test('shell consumes queued commands without dropping the exit line',()=>{
  const r=spawnSync(process.execPath,['scripts/gp/cli.mjs','shell'],{input:'help test\nexit\n',cwd:root,encoding:'utf8'})
  assert.equal(r.status,0)
  assert.match(r.stdout,/toolkit/)
})
test('spending target is explicitly advisory',()=>{
  const result=JSON.parse(run('budget','set','500','--dry-run').stdout)
  assert.deepEqual(result,{limit:500,saved:false,enforced:false})
})

test('swarm cannot override an explicit parallel limit',()=>{
  for(const suffix of [[],['--execute','--login','me','--provider','codex']]){
    const r=run('swarm','4','--parallel','1',...suffix)
    assert.notEqual(r.status,0)
    assert.match(r.stderr,/size or --parallel/)
  }
})

test('a worker wave cannot schedule two tasks on the same PR',()=>{
  const main='a'.repeat(40)
  const tasks=['A','B','C'].map(id=>({id,status:'available',paths:[id],prs:[id==='C'?7:42]}))
  const claims=tasks.map(t=>({id:'gp-'+t.id+'-me',task:t.id,branch:t.id,worker:'me',base_sha:main,
    paths:t.paths,status:'active',expires_at:'2099-01-01'}))
  const git=()=>tasks.map(t=>['worktree /tmp/'+t.id,'HEAD '+main,'branch refs/heads/'+t.id].join('\0')).join('\0\0')
  const c={tasks,git,p:{holds:[]},s:{claims,main,prs:{}}}
  assert.deepEqual(leases(c,'me').map(j=>j.id),['A','C'])
})

test('qualify never accepts unimplemented qualification flags',()=>{
  for(const name of ['strict','offline-recovery','testnet']){
    const r=run('qualify','--'+name)
    assert.notEqual(r.status,0)
    assert.match(r.stderr,/unknown option/)
  }
})

test('monitor and watch honor the same worker and PR selectors',async t=>{
  const {writeFileSync}=await import('node:fs')
  const dir=mkdtempSync(join(tmpdir(),'gp-monitor-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const p={repo:'fixture'}
  const pr={number:42}
  writeFileSync(join(dir,'inventory.json'),JSON.stringify({at:Date.now(),repo:p.repo,policy:'current',
    prs:{42:pr},claims:[{id:'one',status:'active'}],changes:{branches:[],prs:[]}}))
  for(const cmd of ['watch','monitor']){
    const get=arg=>commands[cmd].run({cmd,dir,p,policy:'current',args:[arg],tasks:[],flags:{}})
    assert.deepEqual(await get('42'),pr)
    assert.deepEqual(await get('workers'),[['one','active',undefined]])
  }
})

test('execution rejects ambiguous or noncanonical sizes before worktree discovery',async()=>{
  const c={cmd:'swarm',fresh:true,head:'main',s:{main:'main'},flags:{provider:'codex',login:'me'}}
  for(const n of ['4.0','0x4','4e0',' 4','04','0','9']){
    await assert.rejects(pool({...c,args:[n]}),/parallel range/)
    await assert.rejects(pool({...c,args:[n],flags:{...c.flags,parallel:'1'}}),/size or --parallel/)
  }
})
