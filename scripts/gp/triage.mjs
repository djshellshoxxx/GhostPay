import {fileCacheKey} from './inventory.mjs'
import assert from 'node:assert/strict'
import {existsSync, readFileSync} from 'node:fs'
import {classify, conflicts, active} from './core.mjs'

const pin = value => {
  assert(typeof value === 'string' && /^[a-f0-9]{40}$/.test(value), 'Invalid commit pin')
  return value
}

function groups(items, key) {
  const buckets = new Map()
  for (const item of items) {
    const id = key(item)
    if (!buckets.has(id)) buckets.set(id, [])
    buckets.get(id).push(item)
  }
  return [...buckets].filter(([,rows]) => rows.length > 1)
}

// Use only file lists collected for these exact heads during maintenance.
function reviewFiles({dir,s}) {
  const path = dir + '/review.json'
  if (!dir || !existsSync(path)) return {}
  const report = JSON.parse(readFileSync(path, 'utf8'))
  return report.at === s.at && report.main === s.main ? report.files || {} : {}
}

function queue(ctx) {
  const {s,p,tasks} = ctx
  const files = reviewFiles(ctx)
  return Object.values(s.prs).map(pr => {
    const {number,headRefName:branch,headRefOid:head,baseRefName:base} = pr
    const {status,ci} = classify(pr,p,s.main)
    const hold = p.holds.find(h => h.number === number)
    const record = files[number]
    const paths = record && s.refs[base] && record.key === fileCacheKey(pr,s) ? record.paths : null
    const links = tasks.filter(t => t.prs.includes(number))
    const depends = [...new Set(links.flatMap(t => t.depends || []))]
      .filter(id => !tasks.some(t => t.id === id && t.stage === 'verified'))
    const owners = new Set(s.claims.filter(c => active(c) && c.branch === branch))
    for (const target of [...links,{paths:paths || []}]) {
      for (const c of conflicts(target,s.claims)) owners.add(c)
    }
    const blockers = []
    if (status !== 'READY') blockers.push(status)
    if (branch.startsWith('archive/') || branch === p.registry || branch === p.base)
      blockers.push('preserve protected ref')
    if (s.refs[branch] !== head) blockers.push('verify source ref')
    if (!paths?.length) blockers.push('run maintain and inspect changed paths')
    if (!links.length) blockers.push('confirm scope and task mapping')
    if (links.some(t => ['decision','reconcile','blocked'].includes(t.status) || t.session))
      blockers.push('resolve task scope or ownership')
    if (depends.length) blockers.push('verify dependencies')
    if (owners.size) blockers.push('coordinate claims')
    return {number,branch,head:pin(head),base,status,ci,blockers,depends,claims:[...owners].map(c=>c.id),
      tasks:links.map(t=>t.id),hold,paths}
  })
}

function select(rows,id) {
  if (id === undefined) return rows
  const result = rows.find(r => String(r.number) === id.replace(/^#/,''))
  assert(result, 'Expected an open PR number')
  return [result]
}

function compact({paths,hold,...row}) {
  return {...row,changedFiles:paths?.length ?? null,holdReason:hold?.reason}
}

function order(rows) {
  // Dependencies must already be verified. Never assume an earlier merge will pass.
  const candidates = rows.filter(r => !r.blockers.length)
    .sort((a,b) => a.paths.length-b.paths.length || a.number-b.number)
  return {
    reviewOrder:candidates.map((r,i) => ({
      number:r.number,head:r.head,changedFiles:r.paths.length,
      overlapsEarlier:candidates.slice(0,i).filter(x => x.paths.some(path => r.paths.includes(path))).map(x=>x.number)
    })),
    blocked:rows.filter(r=>r.blockers.length).map(({number,blockers,depends})=>({number,blockers,depends})),
    next:'Review scope, #1250, locks, threads, owners and exact-composition checks. Refresh after each integration.'
  }
}

function branches({s,p,dir},substring='') {
  const source = dir + '/branches-' + p.history + '.json'
  const history = dir && existsSync(source) ? JSON.parse(readFileSync(source,'utf8')) : []
  const prior = new Map(history.map(r=>[r.branch,r]))
  const prs = Object.values(s.prs)
  return Object.entries(s.refs).filter(([name]) => name.includes(substring)).map(([name,head]) => {
    const old = prior.get(name)
    const historical = old?.latestHead === head ? old.decision : undefined
    const protectedRef = name === p.base || name === p.registry || name.startsWith('archive/')
    return {name,head:pin(head),historical,protectedRef,
      prs:prs.filter(x=>x.headRefName === name || x.headRefOid === head).map(x=>x.number),
      claims:s.claims.filter(c=>active(c) && c.branch === name).map(c=>c.id),
      sameAsMain:head === s.main}
  })
}

function branchReport(ctx,mode) {
  const refs = branches(ctx,ctx.args[0])
  const unlinked = refs.filter(r=>!r.protectedRef && !r.prs.length && !r.claims.length)
  switch (mode) {
    case 'archive': return {preserve:refs.filter(r=>r.name.startsWith('archive/') || ['DEFERRED','HELD'].includes(r.historical))}
    case 'orphaned': return {noNamedClaimOrOpenPR:unlinked, next:'Check global and path claims, history and unpublished work. Preserve refs.'}
    case 'cleanup': return {preserveAll:true,bookkeepingReview:unlinked.filter(r=>r.sameAsMain || ['MERGED','DUPLICATE'].includes(r.historical))}
    case 'duplicates': return {
      identicalTips:groups(refs,r=>r.head).map(([head,items])=>({head,names:items.map(x=>x.name)})),
      historical:refs.filter(r=>r.historical==='DUPLICATE'),
      duplicatePRs:Object.values(ctx.s.prs).filter(pr=>ctx.p.holds.some(h=>
        h.number===pr.number && h.head===pr.headRefOid && h.decision==='DUPLICATE') && pr.headRefName.includes(ctx.args[0] || '')).map(pr=>pr.number)
    }
    case 'superseded': return {review:unlinked.filter(r=>r.sameAsMain || ['MERGED','DUPLICATE','SUPERSEDED'].includes(r.historical)),
      next:'Confirm ancestry and remaining scope with salvage BRANCH. Historical labels alone cannot establish supersession.'}
  }
}

function salvage(ctx) {
  const {s,git,args:[id]} = ctx
  const pr = Object.values(s.prs).find(x=>String(x.number)===id.replace(/^#/,''))
  const name = pr?.headRefName ?? id
  const head = pin(pr?.headRefOid ?? s.refs[name])
  const preserve = {name,head,hold:ctx.p.holds.find(h=>h.number===pr?.number || h.head===head),
    next:'Preserve source. Review unique patches and merge resolutions separately with owners. No port authorized.'}
  if (name.startsWith('archive/') || name===ctx.p.registry || name===ctx.p.base)
    return {...preserve,next:'Protected ref. Preserve intact.'}
  try {
    const ancestor = git('merge-base',s.main,head)
    const patches = git('cherry',s.main,head).split('\n').filter(Boolean)
    const merges = git('rev-list','--merges',s.main+'..'+head).split('\n').filter(Boolean)
    return {...preserve,ancestor,contained:ancestor===head,merges,
      unique:patches.filter(x=>x.startsWith('+ ')).map(x=>x.slice(2)),
      equivalent:patches.filter(x=>x.startsWith('- ')).map(x=>x.slice(2))}
  } catch {
    return {...preserve,unknown:'Cannot compare locally. Check both pinned commits and shared history in a complete clone.'}
  }
}

function diagnostic(ctx,row) {
  const pr = ctx.s.prs[row.number]
  const checks = (pr.statusCheckRollup || []).map(c=>({name:c.name || c.context,
    state:c.status==='COMPLETED'?c.conclusion:c.state || c.status}))
  const clear = ctx.p.clearances.find(c=>c.number===row.number && c.head===row.head && c.main===ctx.s.main)
  return {number:row.number,head:row.head,ci:row.ci,status:row.status,
    missing:clear?.requiredChecks.filter(n=>!checks.some(x=>x.name===n)) ?? null,
    total:checks.length,inspect:checks.filter(x=>x.state!=='SUCCESS'),
    next:!checks.length?'Confirm check visibility and workflow startup.':row.ci==='GREEN'?
      'Confirm required checks, approvals and policy.':'Inspect check details at this head before any separately authorized rerun.'}
}

function command(usage,description,run) {
  return {usage,description,run(ctx) {
    const {fresh,s,args,flags} = ctx
    assert(fresh,'Run sync before triage')
    assert(!flags.apply && !flags.execute && !flags.force,'Read-only triage')
    assert(args.length <= (usage.includes(' ')?1:0) && (usage.includes('[') || !usage.includes(' ') || args.length),usage)
    return {readOnly:true,main:pin(s.main),...run(ctx)}
  }}
}

export const commands = {
  consolidate:command('consolidate [PR]','Review blockers and task links',ctx=>{
    const rows = select(queue(ctx),ctx.args[0])
    return {prs:rows.map(compact), ...order(rows)}
  }),
  merge:command('merge [PR]','Read-only integration preflight',ctx=>order(select(queue(ctx),ctx.args[0]))),
  'merge-order':command('merge-order','Order review by dependency gates and diff size',ctx=>order(queue(ctx))),
  'merge-preview':command('merge-preview PR','Inspect pinned paths, holds and overlaps',ctx=>{
    const rows = queue(ctx)
    const [row] = select(rows,ctx.args[0])
    return {pr:row,checks:diagnostic(ctx,row),overlap:rows.filter(x=>x!==row).map(x=>({
      number:x.number,paths:x.paths && row.paths ? x.paths.filter(path=>row.paths.includes(path)):null
    })).filter(x=>x.paths===null || x.paths.length)}
  }),
  ...Object.fromEntries(['duplicates','superseded','orphaned','cleanup','archive'].map(mode=>
    [mode,command(mode+' [TEXT]','Inspect '+mode+' evidence and preserve source refs',ctx=>branchReport(ctx,mode))])),
  salvage:command('salvage BRANCH|PR','Compare local patches and merge commits',salvage),
  stale:command('stale [DAYS]','Find inactive PRs by updatedAt (default 30 days)',ctx=>{
    assert(!ctx.flags.days || !ctx.args.length,'Specify DAYS only once')
    const days = Number(ctx.flags.days ?? ctx.args[0] ?? 30)
    assert(Number.isSafeInteger(days) && days>0,'Expected positive integer days')
    const rows = queue(ctx).map(r=>({...compact(r),ageDays:Math.floor((ctx.s.at-Date.parse(ctx.s.prs[r.number].updatedAt))/86400000)}))
    return {days,review:rows.filter(r=>r.ageDays>=days),unknown:rows.filter(r=>!Number.isFinite(r.ageDays)||r.ageDays<0).map(r=>r.number)}
  }),
  conflicts:command('conflicts [PR]','Find merge conflicts and overlapping claims',ctx=>{
    const rows = select(queue(ctx),ctx.args[0])
    return {review:rows.map(r=>({...compact(r),mergeable:ctx.s.prs[r.number].mergeable}))
      .filter(r=>r.mergeable!=='MERGEABLE'||r.claims.length||!r.changedFiles)}
  }),
  repetition:command('repetition','Find files changed in multiple open PRs',ctx=>{
    const rows = queue(ctx)
    return {paths:groups(rows.flatMap(r=>(r.paths || []).map(path=>({path,number:r.number}))),x=>x.path)
      .map(([path,items])=>({path,prs:items.map(x=>x.number)})).sort((a,b)=>b.prs.length-a.prs.length),
      missingFiles:rows.filter(x=>!x.paths).map(r=>r.number)}
  }),
  ci:command('ci [PR]','Diagnose reported checks and missing requirements',ctx=>({
    prs:select(queue(ctx),ctx.args[0]).map(r=>diagnostic(ctx,r))
  }))
}
