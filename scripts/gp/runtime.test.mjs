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
import {leases} from './pool.mjs'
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
