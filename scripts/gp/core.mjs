import assert from 'node:assert/strict'
const sha = x => typeof x === 'string' && /^[a-f0-9]{40}$/.test(x)
export const active = x => !['released','withdrawn','merged','integrated','superseded'].includes(x.status)
export function overlaps(a,b) {
  const clean = x => {
    const parts=x.replace(/^\.\//,'').replace(/\/$/,'').split('/')
    const index=parts.findIndex(part=>/[*?{[]/.test(part))
    return parts.slice(0,index<0?parts.length:index).join('/')
  }
  const x = clean(a), y = clean(b)
  return !x || !y || (x+'/').startsWith(y+'/') || (y+'/').startsWith(x+'/')
}
export function validate(p) {
  assert(Number.isSafeInteger(p.version) && p.version>=1 && p.tasks.length && sha(p.baseline))
  const ids = new Set()
  for (const t of p.tasks) {
    assert(/^[A-Z0-9-]+$/.test(t.id) && !ids.has(t.id), 'invalid or duplicate ID')
    assert(t.accept && t.paths.length && t.paths.every(x=>typeof x==='string' && x && !x.startsWith('/') && !x.includes('..')))
    assert(['decision','reconcile','available','blocked','review'].includes(t.status))
    ids.add(t.id)
  }
  function visit(id, chain=[]) {
    assert(ids.has(id) && !chain.includes(id),'missing or circular dependency')
    for (const d of p.tasks.find(t=>t.id===id).depends||[]) visit(d,[...chain,id])
  }
  ids.forEach(id=>visit(id))
  for (const e of p.evidence) {
    assert(ids.has(e.id) && sha(e.sha) && e.reviewer && e.url?.startsWith('https://github.com/'+p.repo+'/'))
    assert(['implemented','integrated','verified'].includes(e.stage))
    assert(e.accept===p.tasks.find(t=>t.id===e.id).accept)
    if(e.stage==='verified') assert(e.result==='pass' && e.independent===true)
  }
  for(const c of p.clearances) assert(sha(c.head)&&sha(c.main)&&c.approval&&c.independent&&c.requiredChecks?.length)
}
export function classify(pr,p,main) {
  const checks=pr.statusCheckRollup||[]
  const states=checks.map(x=>x.status==='COMPLETED'?x.conclusion:x.state||x.status)
  const ci=!states.length?'UNKNOWN':states.some(x=>['FAILURE','ERROR','CANCELLED','TIMED_OUT','ACTION_REQUIRED','STARTUP_FAILURE'].includes(x))?'FAILING':
    states.every(x=>x==='SUCCESS')?'GREEN':'RUNNING_OR_INCOMPLETE'
  const clear=p.clearances.find(c=>c.number===pr.number && c.head===pr.headRefOid && c.main===main)
  const hold=p.holds.find(h=>h.number===pr.number)
  const decision=hold&&!clear?(hold.head===pr.headRefOid?hold.decision:'HELD_RECHECK'):null
  const status=decision || (pr.isDraft?'DRAFT':pr.mergeable==='CONFLICTING'?'CONFLICT':
    ci!=='GREEN'?ci:pr.reviewDecision!=='APPROVED'?'REVIEW':
    !clear || pr.baseRefName!==p.base || pr.mergeStateStatus!=='CLEAN' || pr.mergeable!=='MERGEABLE' ||
    !clear.requiredChecks.every(n=>checks.some(x=>(x.name||x.context)===n))?'BLOCKED':'READY')
  return {status,ci}
}
export function delta(a={},b={}) {
  return [...new Set([...Object.keys(a),...Object.keys(b)])].filter(k=>JSON.stringify(a[k])!==JSON.stringify(b[k]))
}
export function conflicts(t,claims) {
  return claims.filter(active).filter(c=>(c.task && c.task===t.id) || !Array.isArray(c.paths) || !c.paths.length ||
    c.paths.some(x=>t.paths.some(y=>overlaps(x,y))))
}
export function stages(p,main,heads) {
  return p.tasks.map(t=>{
    const evidence=p.evidence.filter(e=>e.id===t.id && (e.sha===main || (e.stage==='implemented' && heads.includes(e.sha))))
    return {...t,stage:['verified','integrated','implemented'].find(s=>evidence.some(e=>e.stage===s))||'unverified'}
  })
}

export const globalClaim = row => active(row) && (!Array.isArray(row.paths)||!row.paths.length)

export function validateHandoff(data,row,head,branch){
  assert(row.status==='active' && row.branch===branch && row.task===data.id && row.worker===data.worker)
  assert(data.branch===branch && data.head===head && data.claimedAt===row.claimed_at,'handoff does not match this claim')
  assert(Date.parse(data.at)>=Date.parse(row.claimed_at),'handoff predates claim')
  return data
}
