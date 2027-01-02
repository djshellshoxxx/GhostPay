import {commands as insights} from './insights.mjs'
import {commands as dispatch} from './dispatch.mjs'
import {commands as triage} from './triage.mjs'
import {commands as checks} from './checks.mjs'
import {commands as monitor} from './monitor.mjs'
import {commands as usage} from './usage.mjs'
import {catalog,shell} from './runtime.mjs'
import assert from 'node:assert/strict'
import {existsSync,readFileSync} from 'node:fs'

function readiness(c){
  const unresolved=c.tasks.filter(x=>x.stage!=='verified')
  return {decision:'NO-GO pending independent qualification',partial:!c.p.completeInventory,
    inventory:c.fresh?c.s.main:'unknown',unverified:unresolved.map(x=>x.id),
    external:c.source.rows.filter(x=>x.id.startsWith('GATE-')).map(x=>[x.title,x.remaining])}
}
function coordination(c){
  assert(c.fresh,'sync before reviewing claims')
  const rows=c.s.claims
  if(c.cmd==='handoffs')return c.tasks.flatMap(t=>{
    const key=c.dir+'/gp-'+t.id+'-'+c.args[0]+'.json'
    if(!existsSync(key))return []
    const {id,at,head,next}=JSON.parse(readFileSync(key,'utf8'))
    return [{id,at,head,next}]
  })
  return {action:'Review with owners. No assignments changed.',
    expired:rows.filter(x=>Date.parse(x.expires_at)<=Date.now()).map(x=>x.id),
    unscoped:rows.filter(x=>!x.paths?.length).map(x=>x.id),
    next:c.summary.next}
}
function ask(c){
  const q=c.args.join(' ').toLowerCase()
  assert(q,'ask QUESTION')
  const routes=[[/duplicat/,'duplicates'],[/fail|checks|\bci\b/,'ci'],
    [/cost|credit/,'cost'],[/bottleneck|block/,'blockers'],[/priorit|next|first/,'priorities'],[/worker|claim/,'rebalance'],
    [/progress|complet/,'progress'],[/merg|pull request/,'consolidate'],[/beta|readiness|release/,'readiness']]
  const match=routes.find(([re])=>re.test(q))?.[1]
  const term=c.tasks.find(t=>q.includes(t.feature.toLowerCase()))?.feature
  const cmd=match||(term?'reuse':null)
  if(!cmd)return {message:'No local match. Try help, progress, blockers, ci or readiness.'}
  const args=term&&insights[cmd]?[term]:[]
  return {route:[cmd,...args],answer:commands[cmd].run({...c,cmd,args})}
}
const helpers={
  shell:{usage:'shell',description:'Open interactive mode. Type exit to leave.',run:shell},
  ask:{usage:'ask QUESTION',description:'Route a plain-language question locally by keyword.',run:ask},
  readiness:{usage:'readiness',description:'Unverified requirements and external gates.',run:readiness},
  beta:{usage:'beta',description:'Inspect outstanding beta gates.',run:readiness},
  reclaim:{usage:'reclaim',description:'Review expired claims without transferring them.',run:coordination},
  rebalance:{usage:'rebalance',description:'Show assignment obstacles and next eligible task.',run:coordination},
  handoffs:{usage:'handoffs LOGIN',description:'List local worker handoffs.',run:c=>{
    assert(/^[A-Za-z0-9_-]+$/.test(c.args[0]||''),'provide login')
    return coordination(c)
  }}
}
export const commands=catalog([helpers,insights,dispatch,triage,checks,monitor,usage])
