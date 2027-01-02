import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {validate,classify,conflicts,delta,stages,active} from './core.mjs'
const p=JSON.parse(readFileSync(new URL('../../.project/beta.json',import.meta.url)))
const main='1'.repeat(40),head='2'.repeat(40)
const pr={number:1249,headRefOid:head,baseRefName:'main',reviewDecision:'APPROVED',mergeStateStatus:'CLEAN',
  mergeable:'MERGEABLE',statusCheckRollup:[{name:'test',status:'COMPLETED',conclusion:'SUCCESS'}]}
const approved={...p,clearances:[{number:1249,head,main,approval:'fixture',independent:true,requiredChecks:['test']}]}
test('ledger',()=>validate(p))
test('duplicate task',()=>assert.throws(()=>validate({...p,tasks:p.tasks.concat(p.tasks[0])})))
test('dependency cycle',()=>assert.throws(()=>validate({...p,tasks:[{...p.tasks[0],depends:[p.tasks[0].id]}]})))
test('held after head moved',()=>assert.equal(classify(pr,p,main).status,'HELD_RECHECK'))
test('exact approval',()=>assert.equal(classify(pr,approved,main).status,'READY'))
test('approval invalid on base change',()=>assert.notEqual(classify(pr,approved,head).status,'READY'))
for(const change of [{isDraft:true},{mergeable:'CONFLICTING'},{statusCheckRollup:[]},{reviewDecision:null},
  {statusCheckRollup:[{name:'test',status:'COMPLETED',conclusion:'SKIPPED'}]},
  {statusCheckRollup:[{name:'other',state:'SUCCESS'}]},{baseRefName:'other'}])
  test('deny '+JSON.stringify(change),()=>assert.notEqual(classify({...pr,...change},approved,main).status,'READY'))
test('failure visible under hold',()=>assert.equal(classify({...pr,statusCheckRollup:[{state:'FAILURE'}]},p,main).ci,'FAILING'))
test('delta includes deletions',()=>assert.deepEqual(delta({a:1,b:2},{b:2,c:3}),['a','c']))
test('expired directory claim still blocks',()=>assert.equal(conflicts({paths:['apps/web/src']},
  [{id:'x',task:'X',paths:['apps/web/'],expires_at:'2001-01-01'}]).length,1))
test('terminal rows archived',()=>assert.equal(active({status:'integrated'}),false))
test('stale evidence',()=>assert.equal(stages({...p,evidence:[{id:p.tasks[0].id,sha:head,stage:'verified'}]},main,[])[0].stage,'unverified'))
