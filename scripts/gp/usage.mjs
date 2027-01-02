import {appendFileSync,existsSync,readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
export function stats(entries,mode,now=Date.now()){
  const start=mode==='today'?new Date(now).setUTCHours(0,0,0,0):mode==='week'?now-7*86400000:0
  const rows=entries.filter(x=>x.at>=start)
  const credits=rows.reduce((n,r)=>n+r.credits,0)
  const done=rows.filter(x=>x.result==='accepted').length
  const byWorker=Object.create(null)
  for(const x of rows)byWorker[x.worker]=(byWorker[x.worker]||0)+x.credits
  return {basis:'Manual local entries only. No billing API.',entries:rows.length,credits,byWorker,accepted:done,
    creditsPerAccepted:done?credits/done:null,unsuccessfulCredits:rows.filter(x=>x.result==='failed').reduce((n,x)=>n+x.credits,0)}
}
function usage({args,flags,dir,tasks,cmd}){
  const [mode='all',worker,amount,result]=args
  const file=dir+'/usage.jsonl'
  const rows=existsSync(file)?readFileSync(file,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[]
  if(mode==='add'&&cmd==='cost'){
    assert(/^[\w-]{1,64}$/.test(worker||'')&&Number.isFinite(Number(amount))&&Number(amount)>0&&['accepted','failed','other'].includes(result),'cost add WORKER CREDITS accepted|failed|other')
    const entry={at:Date.now(),worker,credits:Number(amount),result}
    if(flags['dry-run'])return entry
    appendFileSync(file,JSON.stringify(entry)+'\n',{mode:0o600})
    rows.push(entry)
  }
  const report=stats(rows,mode)
  const settings=dir+'/allowance.json'
  if(existsSync(settings)){
    const {limit}=JSON.parse(readFileSync(settings,'utf8'))
    report.advisoryBalance=limit-stats(rows,'all').credits
  }
  const count=tasks.filter(t=>t.stage!=='verified').length
  if(cmd==='estimate'||cmd==='simulate'||mode==='remaining'){
    const workers=Number(flags.workers||1),budget=flags.budget===undefined?null:Number(flags.budget)
    assert(Number.isSafeInteger(workers)&&workers>0&&Number.isFinite(budget??0)&&(budget??0)>=0)
    if(cmd==='estimate')assert(tasks.some(x=>x.id===mode),'estimate TASK-ID')
    const unit=report.creditsPerAccepted,n=cmd==='estimate'?1:count
    return {...report,items:n,workers,estimatedCredits:unit===null?null:n*unit,
      affordable:unit&&budget!==null?Math.min(n,Math.floor(budget/unit)):null,
      assumption:'Each item costs the historical mean per manually accepted result. No concurrency speedup assumed. Null means insufficient data.'}
  }
  return report
}
const spec=(usageText,description)=>({usage:usageText,description,run:usage})
export const commands={
  allowance:{usage:'allowance [set CREDITS]',description:'Advisory spending target across all manual records.',run:({args,dir,save,flags})=>{
    const path=dir+'/allowance.json'
    if(args.length){
      const limit=Number(args[1])
      assert(args.length===2&&args[0]==='set'&&Number.isFinite(limit)&&limit>=0,'allowance set CREDITS')
      if(!flags['dry-run'])save(path,{limit})
      return {limit,saved:!flags['dry-run'],enforced:false}
    }
    return {limit:existsSync(path)?JSON.parse(readFileSync(path,'utf8')).limit:null,enforced:false}
  }},
  cost:spec('cost [today|week|workers|waste|remaining|add WORKER CREDITS RESULT]','Record or summarize local credit usage.'),
  roi:spec('roi','Measured manual credits per accepted result.'),
  estimate:spec('estimate TASK-ID','Estimate average credits per task from local usage.'),
  simulate:spec('simulate --workers N --budget N','Estimate how many average items fit a budget.'),
  models:{usage:'models',description:'Show configured provider adapter names without paths.',run:()=>Object.keys(process.env).filter(x=>/^GP_PROVIDER_[A-Z0-9_]+$/.test(x)&&process.env[x]).map(x=>x.slice(12))},
  economy:{usage:'economy',description:'Show the local-first engineering policy.',run:()=>({default:'local deterministic commands',provider:'Only by explicit execution',priority:['maintain once','catchup','best-value','prompt inexpensive']})}
}
