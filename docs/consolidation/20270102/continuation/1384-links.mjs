// Run with node --test and this file's path from the root of the inventory checkout.
// Reads tracked metadata and supplies synthetic PRs. No GitHub or network operations.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {test} from 'node:test'
import {pathToFileURL} from 'node:url'

const {inventory,reconcile}=await import(pathToFileURL(resolve('scripts/gp/inventory.mjs')))
const index=inventory(JSON.parse(readFileSync('.project/beta.json','utf8')))
const criteria=index.rows.filter(row=>/^(AC|GATE|FLOW)-/.test(row.id))
function links(rows,path,number=1){
  const snapshot={refs:{},prs:{[number]:{number}}}
  return reconcile({rows},snapshot,[],{[number]:{paths:[path]}}).linked[number]
}

test('payment entry point maps to its acceptance and lifecycle records',()=>{
  const ids=links(index.rows,'apps/web/src/views/Pay.tsx')
  assert(ids.includes('AREA-payment'))
  assert.deepEqual(ids.filter(id=>id==='AC-2'||id==='FLOW-3').sort(),['AC-2','FLOW-3'])
})

for(const field of ['paths','tests']){
  test('each tracker record follows its area '+field,()=>{
    assert.equal(criteria.length,index.counts.criteria+index.counts.gates+index.counts.flows)
    const missing=[]
    for(const criterion of criteria){
      const area=index.rows.find(row=>row.id===criterion.area)
      assert(area,criterion.id)
      const path=area[field][0]
      assert(path,area.id)
      const ids=links(index.rows,path)
      assert(ids.includes(area.id))
      if(!ids.includes(criterion.id))missing.push(criterion.id)
    }
    assert.deepEqual(missing,[])
  })
}

test('unrelated near-prefix path links no payment record',()=>{
  const ids=links(index.rows,'apps/web/src/views/Pay.tsx.other')
  assert(!ids.includes('AREA-payment'))
  assert(!ids.includes('AC-2'))
  assert(!ids.includes('FLOW-3'))
})

test('a direct PR reference still links a record once with an unrelated path',()=>{
  const rows=[{id:'AREA-x',paths:['src/x']},{id:'AC-x',area:'AREA-x',prs:[501]}]
  assert.deepEqual(links(rows,'elsewhere',501),['AC-x'])
})

test('area directories keep descendant matching, even when criteria appear first',()=>{
  const rows=[{id:'AC-x',area:'AREA-x'},{id:'AREA-x',paths:['src/x/']}]
  assert.deepEqual(links(rows,'src/x/file.ts').sort(),['AC-x','AREA-x'])
  assert.deepEqual(links(rows,'src/xy/file.ts'),[])
})

test('matching an area and a PR number never duplicates the criterion',()=>{
  const rows=[{id:'AREA-x',paths:['src/x']},{id:'AC-x',area:'AREA-x',prs:[501]}]
  assert.deepEqual(links(rows,'src/x/a',501).sort(),['AC-x','AREA-x'])
})
