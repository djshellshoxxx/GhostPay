import {execFileSync,spawnSync} from 'node:child_process'
import {writeFileSync} from 'node:fs'
import {createInterface} from 'node:readline/promises'
import {fileURLToPath} from 'node:url'
import assert from 'node:assert/strict'

export function parse(argv){
  const flags=Object.create(null),positionals=[]
  const values=new Set(['feature','tasks-per-week','budget','parallel','provider','model','reasoning','export','login','limit','interval','count','workers','since','base','days','strategy','port'])
  for(let i=0;i<argv.length;i++){
    const a=argv[i]
    if(!a.startsWith('--')&&a!=='-h'){positionals.push(a);continue}
    const eq=a.indexOf('=')
    const k=a==='-h'?'help':a.slice(2,eq===-1?undefined:eq)
    assert(eq===-1||values.has(k),'boolean options do not take values: '+k)
    assert(!Object.hasOwn(flags,k),'duplicate option '+k)
    if(values.has(k)){
      const v=eq===-1?argv[++i]:a.slice(eq+1)
      assert(v&&!v.startsWith('-'),'missing value for '+a)
      flags[k]=v
    }else{
      assert(['help','offline','json','quiet','verbose','dry-run','copy','execute','live','poll','web','merge-green','until-blocked','economy','all','preserve-unique','strict','testnet','offline-recovery','resume'].includes(k),'unknown option '+a)
      flags[k]=true
    }
  }
  assert(!(flags.execute&&flags['dry-run']),'choose execution or dry run')
  return {cmd:positionals.shift(),args:positionals,flags}
}
export function emit(value,flags){
  const result=typeof value==='string'&&!flags.json?value:JSON.stringify(value,null,flags.quiet?0:2)
  if(flags.export)writeFileSync(flags.export,result+'\n',{flag:'wx',mode:0o600})
  if(flags.copy){
    const bin=process.platform==='win32'?'clip.exe':process.platform==='darwin'?'pbcopy':'wl-copy'
    execFileSync(bin,[],{input:process.platform==='win32'?Buffer.from(result,'utf16le'):result})
  }
  if(!flags.quiet)console.log(result)
}
export function catalog(groups){
  const result=Object.create(null)
  for(const group of groups)for(const [name,spec] of Object.entries(group)){
    assert(!result[name]&&typeof spec.run==='function'&&spec.usage&&spec.description,'bad command '+name)
    result[name]=spec
  }
  return result
}
export function usage(legacy,commands,name){
  if(name){
    if(Object.hasOwn(commands,name)){
      const c=commands[name]
      return 'gp '+c.usage+'\n'+c.description+'\nSee docs/ai/GP.md for options and safeguards.'
    }
    const line=legacy.split('\n').find(l=>l.trim().split(/\s{2,}/)[0].split(' | ').some(a=>a.split(' ')[0]===name))
    assert(line,'unknown command '+name)
    return line.trim()
  }
  return legacy+'\n\nExtensions • gp help COMMAND\n'+Object.values(commands).map(c=>'  '+c.usage.padEnd(31)+' '+c.description).join('\n')+
    '\nUse gp shell for interactive mode. --json, --quiet, --copy and --export FILE apply to extensions.\nNo implicit provider spending, deployment or merge.'
}
export async function shell(){
  const rl=createInterface({input:process.stdin,output:process.stdout})
  console.log('GhostPay • help for commands, exit to leave. No shell expansion.')
  try{
    rl.setPrompt('gp> ')
    if(process.stdin.isTTY)rl.prompt()
    for await(const line of rl){
      if(['quit','exit'].includes(line.trim()))break
      const args=line.match(/"[^"]*"|'[^']*'|[^\s"']+/g)?.map(x=>x.replace(/^(["'])(.*)\1$/,'$2'))
      if(!args?.length||args[0]==='shell'){if(process.stdin.isTTY)rl.prompt();continue}
      const r=spawnSync(process.execPath,[fileURLToPath(new URL('./cli.mjs',import.meta.url)),...args],{stdio:'inherit'})
      if(r.error)console.error(r.error.message)
      if(process.stdin.isTTY)rl.prompt()
    }
  }finally{rl.close()}
}
