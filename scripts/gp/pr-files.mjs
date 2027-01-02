import assert from 'node:assert/strict'

// GitHub counts files, but a rename can affect two distinct review scopes.
export function reviewPaths(gh,prefix,pr,snapshot){
  const url=prefix+'/pulls/'+pr.number
  const raw=gh('api','--paginate',url+'/files?per_page=100','--jq',
    '.[] | [.filename, .previous_filename] | @json')
  const entries=raw?raw.split('\n').map(JSON.parse):[]
  const check=JSON.parse(gh('api',url))
  assert(check.state==='open' && check.head.sha===pr.headRefOid && check.base.ref===pr.baseRefName &&
    check.base.sha===snapshot.refs[pr.baseRefName] &&
    entries.length===check.changed_files,'PR changed or file list incomplete. Retry maintain.')
  const paths=entries.flatMap(([name,previous])=>previous?[name,previous]:[name])
  return {changedFiles:entries.length,paths:[...new Set(paths)]}
}
