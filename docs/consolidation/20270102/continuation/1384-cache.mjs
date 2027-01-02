// Standalone fixture. Run with Node 24 from a fresh, disposable local clone on
// verification/0102b-links-cache-before at the earlier commit. Keep both commits
// locally available. This creates a second local branch and a private .git/gp.
import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {existsSync,readFileSync,writeFileSync,mkdirSync,symlinkSync} from 'node:fs'
import {resolve} from 'node:path'
import {test} from 'node:test'
const before='cb209e24c858b53bf5aad2fe89dfa115fe2be711'
const after='50ba9b32302c34623f9226ff2ac2297119547655'
const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim()
const root=resolve('.git')
const dir=root+'/gp'
const bin=root+'/fixture-bin'
const read=file=>JSON.parse(readFileSync(file,'utf8'))
const argsLog=bin+'/calls.jsonl'
const lists=()=>readFileSync(argsLog,'utf8').trim().split('\n').map(x=>JSON.parse(x))
  .filter(args=>args.some(x=>x.includes('/files?'))).length
const snapshot=()=>read(dir+'/review.json')
let head='b'.repeat(40)
function run(command,...args){
  return spawnSync(process.execPath,['scripts/gp/cli.mjs',command,...args],{
    env:{PATH:bin,HEAD_FIXTURE:head,FIXTURE_CALLS:argsLog},encoding:'utf8'})
}
function cli(...args){
  const result=run(...args)
  assert.equal(result.status,0,result.stderr)
  return JSON.parse(result.stdout)
}
function fixture(){
  const {appendFileSync}=process.getBuiltinModule('node:fs')
  const args=process.argv.slice(2)
  appendFileSync(process.env.FIXTURE_CALLS,JSON.stringify(args)+'\n')
  const main='a'.repeat(40)
  const hash=process.env.HEAD_FIXTURE
  const pr={number:90001,title:'Synthetic checkout',headRefName:'example',headRefOid:hash,baseRefName:'main',isDraft:true}
  const send=value=>console.log(JSON.stringify(value))
  const endpoint=args.find(x=>x.startsWith('repos/'))
  if(args[0]==='pr' && args[1]==='list')return send([pr])
  if(args[0]!=='api'||!endpoint)throw Error('Unsupported fixture call')
  if(endpoint.includes('/branches?'))return console.log('main\t'+main+'\nexample\t'+hash)
  if(endpoint.includes('/contents/claims.json?'))return send({sha:'d'.repeat(40),content:Buffer.from(JSON.stringify({
    format:'ghostpay-work-claims/1',claims:[]
  })).toString('base64')})
  if(endpoint.endsWith('/commits/main'))return console.log(main)
  if(endpoint.includes('/pulls/90001/files?'))return send([hash.startsWith('b')?'apps/web/src/views/Pay.tsx':'unrelated/fixture.txt',null])
  if(endpoint.endsWith('/pulls/90001'))return send({state:'open',head:{sha:hash},base:{ref:'main',sha:main},changed_files:1})
  throw Error('Unexpected fixture endpoint')
}
test('A versioned CLI refreshes old links, reuses matching file lists and invalidates a changed head',()=>{
  assert.equal(git('rev-parse','--path-format=absolute','--git-common-dir'),root)
  assert.equal(git('branch','--show-current'),'verification/0102b-links-cache-before')
  assert.equal(git('rev-parse','HEAD'),before)
  assert.equal(git('rev-parse',after+'^'),before)
  assert.equal(git('status','--porcelain'),'')
  assert(!existsSync(dir)&&!existsSync(bin))
  mkdirSync(bin)
  // Provide the CLI with exactly two tools. All service responses are synthetic.
  const gitBin=process.env.PATH.split(':').map(x=>resolve(x,'git')).find(existsSync)
  symlinkSync(gitBin,bin+'/git')
  writeFileSync(bin+'/gh','#!'+process.execPath+'\n('+fixture.toString()+')()\n',{mode:0o700,flag:'wx'})
  mkdirSync(dir)
  const history=read('.project/beta.json').history
  writeFileSync(dir+'/branches-'+history+'.json','[]',{flag:'wx'})
  cli('maintain')
  const old=snapshot()
  assert.equal(old.linkVersion,undefined)
  const original=cli('links','90001')
  assert(original.includes('AREA-payment')&&!original.includes('AC-2')&&!original.includes('FLOW-3'))
  assert.equal(lists(),1)
  git('switch','--quiet','-c','verification/0102b-links-cache-after',after)
  const stale=run('links','90001')
  assert.equal(stale.status,1)
  assert.match(stale.stderr,/run maintain first/)
  assert.deepEqual(snapshot(),old)
  cli('maintain')
  assert.equal(lists(),1)
  assert.equal(snapshot().linkVersion,2)
  assert.deepEqual(snapshot().files,old.files)
  const fixed=cli('links','90001')
  for(const id of ['AREA-payment','AC-2','FLOW-3'])assert.equal(fixed.filter(x=>x===id).length,1)
  head='c'.repeat(40)
  cli('maintain')
  assert.equal(lists(),2)
  assert.notEqual(snapshot().files[90001].key,old.files[90001].key)
  assert.deepEqual(snapshot().files[90001].paths,['unrelated/fixture.txt'])
  const missing=cli('links','90001')
  for(const id of ['AREA-payment','AC-2','FLOW-3'])assert(!missing.includes(id))
  assert.equal(git('status','--porcelain'),'')
})
