// Dispatch only existing leases in linked worktrees. Never create a claim implicitly.
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {fileURLToPath} from 'node:url'
import {conflicts} from './core.mjs'

export function leases(c,login){
  const worktrees=c.git('worktree','list','--porcelain','-z').split('\0\0').map(block=>{
    const row=Object.fromEntries(block.split('\0').map(field=>[field.split(' ')[0],field.slice(field.indexOf(' ')+1)]))
    return row
  })
  const jobs=[]
  const assignedPRs=new Set()
  for(const t of c.tasks){
    if(t.status!=='available'||t.session||t.stage==='verified')continue
    if(t.depends?.some(id=>!c.tasks.some(x=>x.id===id&&x.stage==='verified')))continue
    if(t.prs.some(n=>assignedPRs.has(n)||c.s.prs[n]||c.p.holds.some(h=>h.number===n)))continue
    const matches=conflicts(t,c.s.claims)
    if(matches.length!==1)continue
    const claim=matches[0]
    if(claim.worker!==login||claim.id!=='gp-'+t.id+'-'+login||claim.status!=='active'||
      claim.task!==t.id||claim.base_sha!==c.s.main||!(Date.parse(claim.expires_at)>Date.now()+300000))continue
    const wt=worktrees.find(w=>w.HEAD===c.s.main&&w.branch==='refs/heads/'+claim.branch)
    if(wt&&wt.worktree&&!jobs.some(j=>j.cwd===wt.worktree)){
      jobs.push({id:t.id,cwd:wt.worktree})
      for(const n of t.prs)assignedPRs.add(n)
    }
  }
  return jobs
}
export async function pool(c){
  const {flags,cmd,args}=c
  const login=flags.login
  assert(c.fresh&&c.head===c.s.main,'sync and start at pinned main')
  assert(!flags.offline&&!flags.budget&&!flags['merge-green']&&!flags['dry-run'],'unsupported execution options')
  assert(/^[\w-]+$/.test(login||'')&&['codex','claude','antigravity'].includes(flags.provider),'supply --login LOGIN --provider NAME')
  assert(!args.length||cmd==='swarm'&&args.length===1,'execute accepts a wave size only')
  assert(!args.length||flags.parallel===undefined,'choose a swarm size or --parallel, never both')
  const value=args[0]??flags.parallel??'1'
  assert(/^[1-8]$/.test(value),'parallel range 1–8')
  const size=Number(value)
  const queue=leases(c,login)
  assert(queue.length,'No independent, active leases in linked worktrees. Check workers and blocked.')
  const outcomes=[]
  const exec=promisify(execFile)
  while(queue.length){
    const batch=queue.splice(0,size)
    const wave=await Promise.all(batch.map(async job=>{
      try{
        const {stdout}=await exec(process.execPath,[fileURLToPath(new URL('./cli.mjs',import.meta.url)),
          'worker',job.id,login,'--provider',flags.provider,'--execute','--json'],{cwd:job.cwd,maxBuffer:8*1024*1024})
        return {id:job.id,ok:true,report:JSON.parse(stdout)}
      }catch(e){return {id:job.id,ok:false,error:e.stderr?.slice(0,500)||e.message}}
    }))
    outcomes.push(...wave)
    if(wave.some(x=>!x.ok)){process.exitCode=1;break}
    if(cmd!=='unattended'||!flags['until-blocked'])break
  }
  return {outcomes,remaining:queue.map(x=>x.id),next:'Inspect diffs and tests independently. No automatic pushes or merges.'}
}
