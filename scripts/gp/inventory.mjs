import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'

const tracker='docs/beta/CORE_BETA_COMPLETION_TRACKER.md'
const nav='docs/ai/NAV_INDEX.json'
const privacy='docs/privacy/core-privacy-retention.json'
const read=path=>readFileSync(path,'utf8')
const json=path=>JSON.parse(read(path))

// Rebuild on demand from tracked records. Historical checks never confer release credit.
export function inventory(p){
  const lines=read(tracker).split(/\r?\n/)
  const groups=json(nav).subsystems.filter(x=>x.status==='active-lean-beta')
  const mechanisms=json(privacy).mechanisms
  const rows=[]
  function table(prefix,columns){
    const start=lines.findIndex(l=>l.startsWith('| '+prefix+' |'))
    assert(start>=0,'missing tracker table '+prefix)
    const result=[]
    for(let i=start+2;lines[i]?.startsWith('|');i++){
      const cells=lines[i].split('|').slice(1,-1).map(x=>x.trim())
      assert.equal(cells.length,columns,'tracker row changed '+(i+1))
      result.push({cells,source:tracker+'#L'+(i+1)})
    }
    return result
  }
  for(const g of groups)rows.push({id:'AREA-'+g.id,title:g.title,source:nav,paths:g.entryPoints,tests:g.tests})
  for(const m of mechanisms)rows.push({id:'PRIV-'+m.id,title:m.agentsPhrase,source:privacy,
    historical:m.status,paths:m.sources,tests:[...m.tests,...m.browserSpecs].map(t=>t.file),remaining:m.followUp||m.limits})
  const tables=[
    ['AC','Acceptance criterion',4,['release-gates','payment','payment','payment','scanning','sweep','recovery','recovery','rpc','ui','invoices','release-gates']],
    ['GATE','Gate',3,Array(5).fill('release-gates')],
    ['FLOW','#',7,['recovery','invoices','payment','payment','payment','scanning','scanning','scanning','sweep','recovery','payment']]
  ]
  for(const [name,header,width,areas] of tables){
    const records=table(header,width)
    assert.equal(records.length,areas.length,'review tracker mapping for '+name)
    records.forEach(({cells,source},i)=>{
      const flow=name==='FLOW'
      if(flow)assert.equal(Number(cells[0]),i+1)
      const area='AREA-'+areas[i]
      assert(rows.some(x=>x.id===area))
      rows.push({id:name+'-'+(i+1),title:cells[flow?1:0],source,area,
        historical:cells.slice(flow?2:1,flow?5:-1),remaining:cells[flow?5:width-1]})
    })
  }
  for(const t of p.tasks)rows.push({id:t.id,title:t.accept,source:t.source,paths:t.paths,prs:t.prs,status:t.status})
  assert.equal(new Set(rows.map(r=>r.id)).size,rows.length)
  const paths=[...new Set(rows.flatMap(x=>[...x.paths||[],...x.tests||[]]))]
  assert(paths.every(x=>typeof x==='string'&&x.length>0))
  return {rows,paths,counts:{areas:groups.length,privacy:mechanisms.length,criteria:tables[0][3].length,
    gates:tables[1][3].length,flows:tables[2][3].length,tasks:p.tasks.length}}
}

export function fileCacheKey(pr,snapshot){
  const base=snapshot.refs[pr.baseRefName]
  assert(typeof base==='string' && /^[a-f0-9]{40}$/.test(base),'missing PR base tip, retry sync')
  return [pr.number,pr.headRefOid,pr.baseRefName,snapshot.main,base,'renames-v2'].join('-')
}

// A path match directs review. It does not mean that a PR satisfies a criterion.
export function reconcile({rows},snapshot,prior,files){
  const branches={}
  const historical=new Map(prior.map(r=>[r.branch,r]))
  for(const [name,sha] of Object.entries(snapshot.refs)){
    const record=historical.get(name)
    const label=record?.latestHead===sha?'historical '+record.decision:record?'changed':'new'
    ;(branches[label]??=[]).push(name)
  }
  const linked={}
  for(const pr of Object.values(snapshot.prs)){
    const paths=new Set()
    for(const file of files[pr.number]?.paths||[]){
      paths.add(file)
      for(let slash=file.indexOf('/');slash!==-1;slash=file.indexOf('/',slash+1)){
        paths.add(file.slice(0,slash))
        paths.add(file.slice(0,slash+1))
      }
    }
    const matched=new Set(rows.filter(row=>
      [...row.paths||[],...row.tests||[]].some(path=>paths.has(path))).map(row=>row.id))
    linked[pr.number]=rows.filter(row=>row.prs?.includes(pr.number) ||
      matched.has(row.id) || matched.has(row.area)).map(row=>row.id)
  }
  return {branches,linked}
}
