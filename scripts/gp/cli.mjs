#!/usr/bin/env node
import {pool} from './pool.mjs'
import {commands} from './extensions.mjs'
import {parse,usage,emit} from './runtime.mjs'
import {inventory,reconcile,fileCacheKey} from './inventory.mjs'
import {help} from './help.mjs'
import {execFileSync} from 'node:child_process'
import {readFileSync,writeFileSync,renameSync,mkdirSync,existsSync} from 'node:fs'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {globalClaim,validateHandoff,active,validate,delta,classify,conflicts,stages} from './core.mjs'

process.on('uncaughtException',e=>{
  console.error('gp: '+e.message)
  process.exit(1)
})
const parsed=parse(process.argv.slice(2))
const {args,flags}=parsed
const [id,worker,branch]=args
const cmd=parsed.cmd||'brief'
if(cmd==='swarm'&&/^\d+$/.test(id||'')||cmd==='prompt'&&id==='swarm'&&/^\d+$/.test(worker||'')){
  assert(flags.parallel===undefined,'choose a swarm size or --parallel, never both')
}
if(cmd==='help'||flags.help){
  emit(usage(help,commands,cmd==='help'?id:parsed.cmd),flags)
  process.exit(0)
}
if(cmd==='shell')assert(!Object.keys(flags).length&&!args.length,'shell takes no options. Supply options on each command.')
if(flags.poll)assert(['watch','monitor','dashboard'].includes(cmd)&&!flags.offline&&!flags['dry-run']&&!flags.web,'poll is for online terminal monitoring')
const extension=cmd==='budget'&&id==='set'?'allowance':cmd==='dashboard'&&(flags.web||flags.live)?'monitor':cmd
if(flags.execute){
  const opts=['execute','json','quiet','offline']
  if(['swarm','worker','unattended','continue'].includes(cmd))opts.push('provider','login','parallel','until-blocked')
  for(const k of Object.keys(flags))assert(opts.includes(k),'unsupported execution option --'+k)
}
assert(!flags.execute||['worker','swarm','unattended','continue','test','qualify','coverage','release-check','verify-all','reproduce'].includes(cmd),'execution unavailable for this command')
assert(!flags.budget||cmd==='simulate','budget is a simulation input only, no provider spending cap available')
if(['claim','heartbeat','release','handoff'].includes(cmd)){
  assert(!Object.keys(flags).length,'Coordination commands do not accept options. No change made.')
}
if(flags.offline)assert(!['maintain','sync','refresh'].includes(cmd)&&!(cmd==='worker'&&flags.execute),'network disabled')
if(flags['dry-run'])assert(!['maintain','sync','refresh'].includes(cmd),'Use brief to avoid refreshing the cache')
const run=(bin,args,input)=>execFileSync(bin,args,{input,encoding:'utf8',maxBuffer:64*1024*1024}).trim()
const gh=(...args)=>{assert(!flags.offline,'network disabled');return run('gh',args)}
const git=(...args)=>run('git',args)
const read=f=>JSON.parse(readFileSync(f,'utf8'))
const p=read('.project/beta.json')
validate(p)
const print=x=>console.log(JSON.stringify(x,null,2))
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex')
const dir=git('rev-parse','--path-format=absolute','--git-common-dir')+'/gp'
mkdirSync(dir,{recursive:true})
const cache=dir+'/inventory.json'
function save(path,data) {
  const tmp=path+'.'+process.pid
  writeFileSync(tmp,JSON.stringify(data),{flag:'wx',mode:0o600})
  renameSync(tmp,path)
}
const prefix='repos/'+p.repo
function registry() {
  const r=JSON.parse(gh('api',prefix+'/contents/claims.json?ref='+encodeURIComponent(p.registry)))
  const doc=JSON.parse(Buffer.from(r.content,'base64').toString())
  assert(doc.format==='ghostpay-work-claims/1' && Array.isArray(doc.claims))
  return {sha:r.sha,doc}
}
function sync(old) {
  const refs=Object.fromEntries(gh('api','--paginate',prefix+'/branches?per_page=100','--jq',
    '.[] | [.name,.commit.sha] | @tsv').split('\n').map(x=>x.split('\t')))
  const main=refs[p.base]
  assert(/^[a-f0-9]{40}$/.test(main))
  const fields='number,title,headRefName,headRefOid,baseRefName,isDraft,reviewDecision,mergeStateStatus,mergeable,statusCheckRollup,updatedAt'
  const list=JSON.parse(gh('pr','list','--repo',p.repo,'--limit','1000','--state','open','--json',fields))
  assert(list.length<1000,'PR limit reached')
  const prs=Object.fromEntries(list.map(x=>[x.number,{...x,...classify(x,p,main)}]))
  const reg=registry()
  assert(main===gh('api',prefix+'/commits/'+p.base,'--jq','.sha'),'main moved, retry')
  const policy=digest(p)
  const changes={fullReview:old.main!==main||old.policy!==policy||old.registry!==reg.sha,
    prs:delta(old.prs,prs),branches:delta(old.refs,refs)}
  const s={at:Date.now(),repo:p.repo,main,refs,prs,policy,registry:reg.sha,claims:reg.doc.claims.filter(active),changes}
  save(cache,s)
  return s
}
const old=existsSync(cache)?read(cache):{}
const s=['sync','claim','maintain'].includes(cmd)||(cmd==='refresh' && (old.repo!==p.repo||Date.now()<old.at||old.policy!==digest(p)||!old.at||Date.now()-old.at>=900000))?sync(old):old
const head=git('rev-parse','HEAD')
const fresh=s.repo===p.repo && s.policy===digest(p) && Date.now()>=s.at && Date.now()-s.at<900000
const prs=fresh?Object.values(s.prs):[]
const tasks=stages(p,fresh?s.main:null,prs.map(x=>x.headRefOid))
const remaining=tasks.filter(t=>t.stage!=='verified')
const task=tasks.find(t=>t.id===id)
const next=remaining.filter(t=>fresh && t.status==='available' && !t.session && !conflicts(t,s.claims).length &&
  (t.depends||[]).every(d=>!remaining.some(x=>x.id===d)) && !t.prs.some(n=>s.prs[n]||p.holds.some(h=>h.number===n)))
  .sort((a,b)=>a.priority.localeCompare(b.priority))[0]
const summary={scope:p.scope,version:p.version,partial:!p.completeInventory,release:'NO-GO until independent gate review',
  inventory:fresh?new Date(s.at).toISOString():'STALE or absent, run sync',main:fresh?s.main:null,head,
  globalBlockers:fresh?s.claims.filter(globalClaim).map(x=>x.id):null,
  tracked:tasks.length,implementedWithEvidence:tasks.filter(t=>t.stage!=='unverified').length,
  integratedWithEvidence:tasks.filter(t=>['integrated','verified'].includes(t.stage)).length,verifiedWithEvidence:tasks.length-remaining.length,
  needsEvidence:remaining.length,decisions:remaining.filter(t=>t.status==='decision').length,
  open:fresh?prs.length:null,ready:fresh?prs.filter(x=>x.status==='READY').length:null,next:next?.id||'reconcile holds and evidence'}
const compact=x=>[x.number,x.status,x.ci,x.headRefOid,x.title]
function requireFresh(){assert(fresh,'Run sync before using live data')}
function maintain(){
  requireFresh()
  const history=dir+'/branches-'+p.history+'.json'
  if(!existsSync(history)){
    const raw=gh('api',prefix+'/contents/docs/consolidation/20270102/branches.jsonl?ref='+p.history,
      '-H','Accept: application/vnd.github.raw+json')
    const prior=raw.split('\n').map(JSON.parse).map(({branch,latestHead,decision})=>({branch,latestHead,decision}))
    assert.equal(prior.length,Object.values(read('.project/history.json').counts).reduce((a,b)=>a+b,0))
    save(history,prior)
  }
  const file=dir+'/review.json'
  const previous=existsSync(file)?read(file):{}
  const files={}
  for(const pr of prs){
    const key=fileCacheKey(pr,s)
    const cached=previous.files?.[pr.number]
    if(cached?.key===key){ files[pr.number]=cached; continue }
    const paths=gh('api','--paginate',prefix+'/pulls/'+pr.number+'/files?per_page=100','--jq','.[].filename | @json')
    const list=paths?paths.split('\n').map(JSON.parse):[]
    const check=JSON.parse(gh('api',prefix+'/pulls/'+pr.number))
    assert(check.state==='open' && check.head.sha===pr.headRefOid && check.base.ref===pr.baseRefName &&
      check.base.sha===s.refs[pr.baseRefName] &&
      list.length===check.changed_files,'PR changed or file list incomplete. Retry maintain.')
    files[pr.number]={key,paths:list}
  }
  for(const base of new Set([p.base,...prs.map(pr=>pr.baseRefName)])){
    assert(gh('api',prefix+'/commits/'+encodeURIComponent(base),'--jq','.sha')===s.refs[base],
      'base moved during maintenance, retry maintain')
  }
  const source=inventory(p)
  const result=reconcile(source,s,read(history),files)
  save(file,{at:s.at,main:s.main,files,...result})
  print({main:s.main,counts:source.counts,prs:prs.length,unmapped:Object.keys(result.linked).filter(n=>!result.linked[n].length),
    branches:Object.fromEntries(Object.entries(result.branches).map(([k,v])=>[k,v.length])),changes:s.changes.prs})
}
function lease(){
  requireFresh()
  assert(task && /^[A-Za-z0-9_-]{1,64}$/.test(worker||''),'supply ID and worker')
  const {doc,sha}=registry()
  assert(worker===gh('api','user','--jq','.login'),'worker must match authenticated login')
  const key='gp-'+id+'-'+worker
  const row=doc.claims.find(x=>x.id===key && active(x))
  const now=new Date().toISOString()
  if(cmd==='claim'){
    assert(!doc.claims.some(x=>x.id===key),'existing ID, reconcile registry first')
    assert(next?.id===id && !row && branch===git('branch','--show-current') && branch!==p.base)
    assert(!conflicts(task,doc.claims).length && sha===s.registry)
    assert(head===s.main && gh('api',prefix+'/commits/'+p.base,'--jq','.sha')===head)
    doc.claims.push({id:key,task:id,worker,branch,base_sha:head,claimed_at:now,heartbeat_at:now,
      expires_at:new Date(Date.now()+7200000).toISOString(),status:'active',paths:task.paths,scope:task.accept})
  }else{
    assert(row && row.status==='active' && row.task===id && row.worker===worker && row.branch===git('branch','--show-current'))
    if(cmd==='release') {
      const report=validateHandoff(read(dir+'/'+key+'.json'),row,head,git('branch','--show-current'))
      row.status='released'
      row.handoff=report
    }else row.expires_at=new Date(Date.now()+7200000).toISOString()
    row.heartbeat_at=now
  }
  doc.updated_at=now
  const body={branch:p.registry,sha,message:'coordination: '+cmd+' '+key,
    content:Buffer.from(JSON.stringify(doc,null,2)+'\n').toString('base64')}
  run('gh',['api','--method','PUT',prefix+'/contents/claims.json','--input','-'],JSON.stringify(body))
  save(cache,{...s,at:0})
  console.log('Registry updated. Run sync.')
}
if(commands[extension]){
  const ctx={args,flags,cmd:extension,p,tasks,source:inventory(p),s,fresh,dir,head,git,gh,save,summary,policy:digest(p),sync:()=>sync(existsSync(cache)?read(cache):{})}
  const result=flags.execute&&['swarm','unattended','continue'].includes(cmd)
    ?await pool(ctx):await commands[extension].run(ctx)
  if(result!==undefined){
    if(result.prompt&&!flags.json&&!flags.quiet)for(const n of result.notices||[])console.error(n)
    emit(!flags.json&&result.prompt?result.prompt:result,flags)
  }
}else switch(cmd){
  case 'claim': case 'heartbeat': case 'release': lease();break
  case 'handoff': {
    assert(task && /^[A-Za-z0-9_-]{1,64}$/.test(worker||''))
    requireFresh()
    const current=git('branch','--show-current')
    const claim=s.claims.find(x=>x.id==='gp-'+id+'-'+worker && x.task===id && x.worker===worker && x.branch===current && x.status==='active')
    assert(claim,'no matching active claim')
    const record=JSON.parse(readFileSync(0,'utf8'))
    for(const k of ['tests','skips','blockers','next','evidence'])assert(typeof record[k]==='string'&&record[k].trim())
    assert(JSON.stringify(record).length<=1800)
    const data=validateHandoff({...record,id,worker,head,branch:current,claimedAt:claim.claimed_at,at:new Date().toISOString()},claim,head,current)
    save(dir+'/gp-'+id+'-'+worker+'.json',data)
    print(data);break
  }
  case 'refresh': case 'sync': case 'status': case 'brief': print(summary);break
  case 'budget':assert(!id,'Provider limits unavailable. Use simulate --budget N');print({briefBytes:Buffer.byteLength(JSON.stringify(summary,null,2)+'\n'),targetBytes:2000,
    instructionsBytes:readFileSync('AGENTS.md').length,unit:'bytes, not billed tokens'});break
  case 'history': {
    const history=read('.project/history.json')
    if(!id) print({pin:history.pin,counts:history.counts,archived:history.archive.sections})
    else if(['partial','privacy','core'].includes(id)) print(history[id])
    else {
      const sections=readFileSync('docs/ai/ACTIVE_WORK.archive-0102.md','utf8').split(/(?=^## )/m)
      const matches=sections.filter(x=>x.toLowerCase().includes(id.toLowerCase()))
      print({count:matches.length,headings:matches.slice(0,20).map(x=>x.split('\n')[0])})
    }
    break
  }
  case 'maintain':maintain();break
  case 'links': {
    requireFresh()
    assert(existsSync(dir+'/review.json'),'run maintain first')
    const report=read(dir+'/review.json')
    assert(report.at===s.at && report.main===s.main,'run maintain first')
    if(id)print(report.linked[id]||report.branches[id]||[])
    else print(report.linked)
    break
  }
  case 'inventory': {
    const {rows,paths,counts}=inventory(p)
    if(!id)print({counts,uniquePaths:paths.length,coverage:'Overlapping source records. Use inventory list for IDs. No qualification implied.'})
    else if(id==='list')print(rows.map(x=>[x.id,x.title]))
    else {
      const row=rows.find(x=>x.id===id)
      assert(row,'unknown inventory ID')
      print({...row,routing:rows.find(x=>x.id===row.area)})
    }
    break
  }
  case 'verify':inventory(p);console.log('Valid ledger, '+tasks.length+' records. Evidence requires independent review.');break
  case 'remaining':case 'blocked':case 'decisions':
    print(remaining.filter(t=>cmd==='remaining'||(cmd==='blocked'?t.status!=='available':t.status==='decision')).map(t=>[t.id,t.status,t.stage,t.accept]));break
  case 'next':requireFresh();print(next||null);break
  case 'workers':requireFresh();print(s.claims.filter(x=>!id||x.id.includes(id)||x.task===id).map(x=>[x.id,x.worker||x.coordinator,x.status,globalClaim(x)?'unscoped blocker':x.paths,x.expires_at&&Date.parse(x.expires_at)<Date.now()?'expired, recheck':x.expires_at]));break
  case 'task':assert(task);print({...task,prs:task.prs.map(n=>s.prs?.[n]&&fresh?compact(s.prs[n]):n),
    claims:fresh?conflicts(task,s.claims).map(x=>x.id):'unknown',memory:p.memory.filter(x=>x.sha===head&&conflicts(task,[x]).length)});break
  case 'delta':requireFresh();print(id?s.changes:{...s.changes,branches:s.changes.branches.length});break
  case 'ready':case 'failing':case 'prs':requireFresh();print(prs.filter(x=>cmd==='prs'||x.status==='READY'&&cmd==='ready'||x.ci==='FAILING'&&cmd==='failing').map(compact));break
  case 'compare': {
    requireFresh()
    const tip=s.refs[id]
    assert(typeof tip==='string' && /^[0-9a-f]{40}$/.test(tip),'unknown branch')
    const rows=git('cherry',s.main,tip).split('\n').filter(Boolean)
    print({tip,main:s.main,classification:!rows.length?'check ancestry and merges':rows.every(x=>x.startsWith('-'))?'patch-equivalent candidate':'inspect unique patches',unique:rows.filter(x=>x.startsWith('+')).length,equivalent:rows.filter(x=>x.startsWith('-')).length})
    break
  }
  case 'branches':requireFresh();assert(id,'provide branch substring');print(Object.entries(s.refs).filter(([k])=>k.includes(id)).map(([k,v])=>[k,v,v===s.main?'same tip':prs.find(x=>x.headRefOid===v)?.number||'review']));break
  case 'dashboard':
    console.log('# Beta evidence inventory\n\n```json')
    print({...summary,sourceRecords:inventory(p).counts})
    console.log('```\n\n|ID|Feature|Stage|Action|Acceptance|\n|---|---|---|---|---|')
    for(const t of tasks) console.log('|'+[t.id,t.feature,t.stage,t.status,t.accept].join('|')+'|')
    for(const x of prs) console.log('\n- [#'+x.number+'](https://github.com/'+p.repo+'/pull/'+x.number+') '+x.status+' / '+x.ci)
    break
  default:throw Error('Unknown command. See docs/ai/GP.md')
}
