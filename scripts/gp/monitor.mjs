import {createServer} from 'node:http'
import {setTimeout as wait} from 'node:timers/promises'
import {readFileSync,existsSync} from 'node:fs'
import assert from 'node:assert/strict'

function commits({git,args,cmd,flags}){
  const range=flags.since||args[0]||(cmd==='report'?'daily':'48h')
  const span=({weekly:'7d',daily:'24h'})[range]||range
  assert(/^\d{1,3}[hd]$/.test(span),'Use 48h, 7d, daily or weekly')
  const since=span.slice(0,-1)+(span.endsWith('d')?' days ago':' hours ago')
  const log=git('log','--since='+since,'-100','--format=%H%x09%aI%x09%s','HEAD')
  return {scope:'local HEAD, newest 100',range,commits:log?log.split('\n'):[]}
}
function view(c){
  const {dir,p,head,tasks,args,cmd}=c
  const path=dir+'/inventory.json'
  const data=existsSync(path)?JSON.parse(readFileSync(path,'utf8')):{}
  const age=Date.now()-data.at
  const fresh=data.repo===p.repo&&data.policy===c.policy&&age>=0&&age<900000
  const result={head,scope:p.scope,tracked:tasks.length,partial:!p.completeInventory,
    snapshot:fresh?new Date(data.at).toISOString():'unavailable or stale, run sync'}
  if(!fresh)return result
  const prs=Object.values(data.prs)
  const filter=args[0]
  const selectable=cmd==='watch'||cmd==='monitor'
  if(selectable&&filter==='workers')return data.claims.map(x=>[x.id,x.status,x.expires_at])
  if(selectable&&filter&&filter!=='ci'){
    assert(/^\d+$/.test(filter),'watch ci, workers or PR number')
    return data.prs[filter]||{message:'PR absent from open snapshot'}
  }
  return {...result,main:data.main,open:prs.length,claims:data.claims.length,
    failing:prs.filter(x=>x.ci==='FAILING').map(x=>x.number),candidates:prs.filter(x=>x.status==='READY').map(x=>x.number),
    changedPRs:data.changes.prs,changedBranches:data.changes.branches.length,fullReview:data.changes.fullReview}
}
export function page(data,live){
  const safe=JSON.stringify(data,null,2).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
  return '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">'+
    (live?'<meta http-equiv="refresh" content="15">':'')+
    '<title>GhostPay engineering</title><style>body{max-width:760px;margin:6vh auto;background:#10252b;color:#fff;padding:24px;font:16px system-ui}small{color:#95e6cc;letter-spacing:.18em}pre{background:#18363c;padding:24px;border-radius:14px;color:#dfefec;white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.65}</style><small>GHOSTPAY / LOCAL</small><h1>Engineering status</h1><pre>'+safe+'</pre>Reads your local cache. Run gp sync in another terminal to update.'
}
async function monitor(c){
  if(c.flags.web){
    const port=Number(c.flags.port??0)
    assert(Number.isInteger(port)&&port>=0&&port<=65535)
    const server=createServer((req,res)=>{
      if(req.headers.host!=='127.0.0.1:'+server.address().port||req.url!=='/'||req.method!=='GET'){
        res.writeHead(404).end();return
      }
      try{
        res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store',
          'Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'"})
        res.end(page(view(c),c.flags.live))
      }catch{res.end('Local cache unavailable')}
    })
    await new Promise((resolve,reject)=>server.on('error',reject).listen(port,'127.0.0.1',resolve))
    console.log('http://127.0.0.1:'+server.address().port+'/  Ctrl+C to stop')
    return
  }
  const count=Number(c.flags.count??(c.flags.live?Infinity:1)),seconds=Number(c.flags.interval??30)
  assert((Number.isSafeInteger(count)||count===Infinity)&&count>0&&Number.isFinite(seconds)&&seconds>=2&&seconds<=3600)
  if(c.flags.poll){
    assert(seconds>=300||count===1,'Allow at least 300 seconds between GitHub polls')
    c.sync()
  }
  if(count===1)return view(c)
  for(let i=0;i<count;i++){
    if(i>0&&c.flags.poll)c.sync()
    console.log(JSON.stringify(view(c),null,2))
    if(i+1<count)await wait(seconds*1000)
  }
}
export const commands={
  ...Object.fromEntries(['report','timeline','events','changes'].map(k=>[k,{usage:k+' [daily|weekly|48h]',description:'Read recent local commits.',run:commits}])),
  ...Object.fromEntries(['watch','monitor'].map(k=>[k,{usage:k+' [ci|workers|PR] [--live] [--web]',description:'Inspect the local sync cache. Use --poll --interval 300 for GitHub refreshes.',run:monitor}])),
  catchup:{usage:'catchup',description:'Latest sync delta and recent local commits.',run:c=>({status:view(c),...commits(c)})}
}
