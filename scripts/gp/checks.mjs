import {spawnSync} from 'node:child_process'
import {readdirSync,readFileSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import assert from 'node:assert/strict'

export function plans(){
  const node=['node','--test',...readdirSync('scripts/gp').filter(x=>x.endsWith('.test.mjs')).sort().map(x=>'scripts/gp/'+x)]
  const npm=(...args)=>['npm',...args]
  const web=(...args)=>npm('exec','--offline','-w','apps/web','--','vitest','run',...args)
  const offline=[['node','tools/offline-recovery/test.mjs'],['node','tools/payment-journal-reader/test.mjs']]
  const release=[['node','scripts/release/verify-core-privacy-retention.mjs'],['bash','scripts/check-actions-pinned.sh']]
  return {toolkit:[node],changed:[['node','scripts/agent/affected.mjs','--run','--checks','test']],
    all:[node,npm('test')],offline,recovery:[web('src/lib/keyVault.idb.test.ts','src/lib/backupInventory.test.ts'),...offline],
    payments:[web('src/lib/payExec.acceptance.test.ts','src/lib/txGuard.test.ts')],
    browser:[npm('run','test:e2e','-w','apps/web')],mobile:[npm('run','test:e2e','-w','apps/web','--','--project=iphone-se-chromium')],
    coverage:[web('--coverage')],reproduce:[npm('run','release:repro')],release,
    qualify:[...release,...offline,['bash','scripts/beta/acceptance.sh']]}
}
function checks(c){
  const {flags,args,cmd,dir}=c
  assert(cmd==='test'?args.length<=(args[0]==='flaky'?2:1):args.length===0,'unexpected arguments')
  const name=cmd==='test'?args[0]||'toolkit':({'verify-all':'all','release-check':'release'})[cmd]||cmd
  const suites=plans(),file=join(dir,'checks.json')
  const previous=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):{}
  const suite=name==='failed'?previous.suite:name==='flaky'?args[1]||'toolkit':name
  assert(Object.hasOwn(suites,suite),'Unknown suite or no prior run. Use gp test --help')
  let runs=suites[suite]
  if(name==='failed'){
    assert(previous.head===c.head && previous.failed?.length,'No failed local checks at this commit')
    runs=runs.filter(x=>previous.failed.includes(JSON.stringify(x)))
  }
  if(name==='failed')assert(runs.length===previous.failed.length,'Suite changed. Run the full suite again.')
  const rounds=name==='flaky'?3:1
  const plan={suite,head:c.head,rounds,runs,scope:'Local evidence only. No qualification or deployment authorization.'}
  if(!flags.execute)return {...plan,executed:false}
  assert(!flags.offline||suite==='toolkit','Offline execution restricted to toolkit tests')
  const outcomes=[]
  for(let i=1;i<=rounds;i++)for(const row of runs){
    let [bin,...params]=row
    if(bin==='node')bin=process.execPath
    if(bin==='npm'&&process.platform==='win32'){
      assert(process.env.npm_execpath,'On Windows run npm run -s gp -- test ... --execute')
      params.unshift(process.env.npm_execpath);bin=process.execPath
    }
    const r=spawnSync(bin,params,{stdio:['ignore',2,2],shell:false})
    outcomes.push({command:row,round:i,exit:r.status,error:r.error?.message||r.signal})
  }
  const failed=[...new Set(outcomes.filter(x=>x.exit!==0).map(x=>JSON.stringify(x.command)))]
  if(failed.length)process.exitCode=1
  const result={...plan,executed:true,outcomes,failed}
  c.save(file,result)
  return result
}
export const commands=Object.fromEntries(['test','coverage','reproduce','verify-all','release-check','qualify'].map(cmd=>[cmd,{
  usage:cmd+(cmd==='test'?' [toolkit|changed|all|offline|payments|recovery|browser|mobile|flaky|failed]':'')+' [--execute]',
  description:'Preview local checks. --execute runs the listed suite in a trusted checkout.',run:checks}]))
