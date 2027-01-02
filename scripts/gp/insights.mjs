import {readFileSync} from 'node:fs'
import {conflicts,overlaps} from './core.mjs'

// All rankings describe review work. The claim command remains the allocation gate.
export const commands={}
function report(name,description,query){
  commands[name]={usage:name+' [FEATURE|ID]',description,run(ctx){
    const {args=[],p,s,fresh,flags={}}=ctx
    const tasks=fresh?ctx.tasks:ctx.tasks.map(t=>({...t,stage:'unverified'}))
    const filter=args[0]??flags.feature
    const rows=tasks.filter(t=>!filter||[t.id,t.feature].includes(filter))
    if(args.length>1||!rows.length)throw new Error('Expected one tracked feature or task ID. See features.')
    const open=rows.filter(t=>t.stage!=='verified')
    return {partial:!p.completeInventory,main:fresh?s.main:null,
      evidence:fresh?'pinned snapshot':'unknown until sync, all tasks need recheck',
      result:query({...ctx,tasks,rows,open,filter})}
  }}
}
const short=({id,feature,priority,status,stage})=>({id,feature,priority,status,stage})
const count=rows=>Object.fromEntries(['unverified','implemented','integrated','verified']
  .map(stage=>[stage,rows.filter(t=>t.stage===stage).length]))
const unresolved=tasks=>tasks.filter(t=>t.stage!=='verified')
const rank=(a,b)=>a.priority.localeCompare(b.priority,undefined,{numeric:true})||a.id.localeCompare(b.id)
const waiting=(t,tasks)=>(t.depends||[]).filter(id=>tasks.some(x=>x.id===id&&x.stage!=='verified'))
const dependents=(t,tasks)=>unresolved(tasks).filter(x=>x.depends?.includes(t.id)).map(x=>x.id)

report('progress','Count mutually exclusive evidence stages',({rows,fresh})=>({
  tracked:rows.length,stages:fresh?count(rows):null
}))
report('features','Group tracked work by feature',({rows,fresh})=>
  Object.entries(Object.groupBy(rows,t=>t.feature)).map(([feature,list])=>({
    feature,tracked:list.length,stages:fresh?count(list):null,ids:list.map(t=>t.id)
  })))
report('incomplete','List tasks lacking current verification',({open})=>open.map(short))
report('missing','Find tasks without current implementation evidence',({open})=>
  open.filter(t=>t.stage==='unverified').map(t=>({...short(t),accept:t.accept})))
report('gaps','Inspect dated gaps and acceptance criteria',({open})=>
  open.map(t=>({...short(t),recordedGap:t.gap??null,accept:t.accept,source:t.source})))
report('unwired','Find implementation evidence awaiting integration evidence',({open})=>
  open.filter(t=>t.stage==='implemented').map(t=>({...short(t),paths:t.paths})))
report('almost-done','Find integrated tasks awaiting independent verification',({open})=>
  open.filter(t=>t.stage==='integrated').sort(rank).map(t=>({...short(t),verify:t.accept})))
report('priorities','Sort unresolved tasks by ledger priority and ID',({open})=>open.sort(rank).map(short))
report('dependencies','Inspect prerequisites and downstream review impact',({rows,tasks})=>
  rows.map(t=>({id:t.id,depends:t.depends||[],waiting:waiting(t,tasks),downstream:dependents(t,tasks)})))

function blockers({open,tasks,p,s,fresh}){
  return open.map(t=>({
    ...short(t),owner:t.owner,session:t.session,waiting:waiting(t,tasks),
    holds:t.prs.filter(n=>p.holds.some(h=>h.number===n)),
    openPRs:fresh?t.prs.filter(n=>s.prs[n]):null,
    claims:fresh?conflicts(t,s.claims).map(c=>c.id):null
  })).filter(t=>!fresh||t.status!=='available'||t.session||t.waiting.length||t.holds.length||t.openPRs.length||t.claims.length)
}
report('blockers','List allocation obstacles and unknowns',blockers)
report('bottlenecks','Rank unresolved prerequisites by direct dependents',({open,tasks})=>
  open.map(t=>({...short(t),downstream:dependents(t,tasks)})).filter(t=>t.downstream.length)
    .sort((a,b)=>b.downstream.length-a.downstream.length||rank(a,b)))
report('critical-path','Longest unresolved prerequisite chain by task count',({open,tasks})=>{
  const cache=new Map()
  function longest(list){
    return list.reduce((best,id)=>{
      if(!cache.has(id))cache.set(id,[...longest(waiting(tasks.find(t=>t.id===id),tasks)),id])
      const chain=cache.get(id)
      return chain.length>best.length?chain:best
    },[])
  }
  return {prerequisiteFirst:longest(open.map(t=>t.id)),unit:'tasks, durations unknown'}
})
report('best-value','Review first by priority, dependents, evidence and path count',ctx=>{
  const blocked=new Set(blockers(ctx).map(t=>t.id))
  const score={integrated:2,implemented:1,unverified:0}
  return ctx.open.map(t=>({...short(t),downstream:dependents(t,ctx.tasks).length,paths:t.paths.length,
    allocationObstacle:blocked.has(t.id)})).sort((a,b)=>
    a.priority.localeCompare(b.priority,undefined,{numeric:true})||b.downstream-a.downstream||
    score[b.stage]-score[a.stage]||a.paths-b.paths||a.id.localeCompare(b.id))
})
report('eta','Give an explicit capacity scenario when supplied',({open,flags={}})=>{
  const rate=Number(flags['tasks-per-week'])
  if(flags['tasks-per-week']!==undefined&&(typeof flags['tasks-per-week']==='boolean'||!Number.isFinite(rate)||rate<=0))throw new Error('Expected positive --tasks-per-week')
  return {unresolved:open.length,scenarioWeeks:rate?Math.ceil(open.length/rate):null,
    assumption:'Constant verified tasks per week, excluding external delays. No release date inferred.'}
})
function linked(ctx){
  if(!ctx.fresh)throw new Error('Run sync before inspecting linked PRs')
  return ctx.open.flatMap(t=>t.prs.flatMap(n=>{
    const pr=ctx.s.prs[n]
    return pr?[{id:t.id,number:n,status:pr.status,ci:pr.ci,head:pr.headRefOid}]:[]
  }))
}
report('unmerged','Show open PRs explicitly linked to unresolved tasks',linked)
report('regressions','Flag linked failing CI for investigation, cause unknown',ctx=>linked(ctx).filter(x=>x.ci==='FAILING'))
report('forgotten','Flag tasks without evidence, session, claim or open PR',ctx=>{
  const linkedIds=new Set(linked(ctx).map(x=>x.id))
  return ctx.open.filter(t=>t.stage==='unverified'&&!t.session&&!linkedIds.has(t.id)&&
    !conflicts(t,ctx.s.claims).length&&!ctx.p.evidence.some(e=>e.id===t.id)).map(short)
})

function matches(t,source){
  return source.rows.filter(r=>!r.status&&(r.id==='AREA-'+t.feature||
    r.paths?.some(path=>t.paths.some(x=>overlaps(x,path)))))
}
report('reuse','Locate related inventory sources and tests by area or path',({rows,source})=>
  [...new Set(rows.flatMap(t=>matches(t,source)))].map(({id,title,paths,tests,source})=>({id,title,paths,tests,source})))
report('untested','Flag unresolved tasks without inventory test links',({open,source})=>
  open.filter(t=>!matches(t,source).some(r=>r.tests?.length)).map(t=>({...short(t),paths:t.paths})))
report('complexity','Rank by declared path and dependency breadth',({rows})=>
  rows.map(t=>({id:t.id,paths:t.paths.length,dependencies:t.depends?.length||0,prs:t.prs.length}))
    .sort((a,b)=>b.paths+b.dependencies-a.paths-a.dependencies))
report('simplify','Find repeated task path sets to coordinate reviews',({open})=>
  Object.entries(Object.groupBy(open,t=>JSON.stringify([...t.paths].sort())))
    .filter(([,list])=>list.length>1).map(([paths,list])=>({paths:JSON.parse(paths),tasks:list.map(t=>t.id)})))

// Limit workspace suggestions to the recorded lean core, even when other packages
// are present in the checkout. A manifest edge does not establish runtime use.
function packages({rows,filter,source}){
  const read=path=>JSON.parse(readFileSync(path,'utf8'))
  const roots=read('.project/history.json').core
  const manifests=roots.map(root=>({...read(root+'/package.json'),root}))
  const paths=filter?rows.flatMap(t=>[...t.paths,...matches(t,source).flatMap(r=>r.paths||[])]):[]
  return manifests.filter(m=>m.root.startsWith('packages/')&&(!filter||paths.some(x=>overlaps(m.root,x))))
    .map(m=>({workspace:m.root,dependencies:Object.keys(m.dependencies||{}),
      consumers:manifests.filter(n=>Object.hasOwn(n.dependencies||{},m.name)).map(n=>n.root)}))
}
report('portable','Rank lean libraries by fewest declared runtime dependencies',ctx=>
  packages(ctx).sort((a,b)=>a.dependencies.length-b.dependencies.length))
report('modularize','Inspect libraries shared by multiple lean workspaces',ctx=>
  packages(ctx).filter(m=>m.consumers.length>1).sort((a,b)=>b.consumers.length-a.consumers.length))
report('dead-code','Review lean packages without declared lean consumers, never delete automatically',ctx=>
  packages(ctx).filter(m=>!m.consumers.length))
