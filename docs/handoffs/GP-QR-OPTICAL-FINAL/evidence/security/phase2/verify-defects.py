#!/usr/bin/env python3
"""Lane D phase 2: verify each defect repro FAILS on base sources and PASSES with the proposed fix, and that the fix
keeps every existing package test file green. All work on packages/_mut-D (deleted after each defect).
Repro tests and diffs are extracted verbatim from defects/*.md (see defs/ next to this script)."""
import os, re, subprocess, json, sys, glob
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '../../../../../..'))
DEFS = os.path.join(HERE, 'defs')
D = f'{ROOT}/packages/_mut-D'
def mkmut():
    subprocess.run(['rm', '-rf', D], check=True); os.makedirs(D)
    subprocess.run(f"tar -C {ROOT}/packages/qr-exchange --exclude=./node_modules --exclude=./dist --exclude=./coverage -cf - . | tar -C {D} -xf -", shell=True, check=True)
    subprocess.run(['sed', '-i', 's#"@ghostpay/qr-exchange"#"@ghostpay/mut-d"#', f'{D}/package.json'], check=True)
def vitest(files):
    r = subprocess.run(['../../node_modules/.bin/vitest', 'run', *files, '--coverage=false'], cwd=D, capture_output=True, text=True)
    out = r.stdout + r.stderr
    t = re.findall(r'(?m)^\s*Tests\s+(.*)', out)
    tf = re.findall(r'(?m)^\s*Test Files\s+(.*)', out)
    return r.returncode, (tf[-1] if tf else '?') + ' / ' + (t[-1] if t else '?'), out
CASES = {
  'DEF-A-1': {'fix': ('diff', 'DEF-A-1__fix1.diff')},
  'DEF-A-2': {'fix': ('diff', 'DEF-A-2__fix1.diff')},
  'DEF-A-3': {'fix': ('diff', 'DEF-A-3__fix1.diff')},
  'DEF-B-1': {'fix': ('diff', 'DEF-B-1__fix1.diff')},
  'DEF-C-1': {'fix': ('diff', 'DEF-C-1__fix1.diff')},
  'DEF-D-1': {'fix': ('none', None)},
  'FD':      {'fix': ('pr890', ['assembler', 'readers'])},
}
only = sys.argv[1:]
results = []
for name, c in CASES.items():
    if only and name not in only: continue
    mkmut()
    repros = []
    for p in sorted(glob.glob(f'{DEFS}/{name}__*.test.ts')):
        dst = 'src/' + os.path.basename(p).split('__', 1)[1]
        open(f'{D}/{dst}', 'w').write(open(p).read()); repros.append(dst)
    base_rc, base_sum, base_out = vitest(repros)
    kind, arg = c['fix']
    applied = 'n/a'
    if kind == 'diff':
        r = subprocess.run(['patch', '-p3', '-i', f'{DEFS}/{arg}'], cwd=D, capture_output=True, text=True)
        applied = 'patched' if r.returncode == 0 else 'PATCH FAILED: ' + (r.stdout + r.stderr)[-300:]
    elif kind == 'pr890':
        for f in arg:
            open(f'{D}/src/{f}.ts', 'w').write(subprocess.run(['git', 'show', f'pr/890:packages/qr-exchange/src/{f}.ts'], cwd=ROOT, capture_output=True, text=True, check=True).stdout)
        applied = 'pr/890 ' + ','.join(arg)
    fix_rc = fix_sum = suite_rc = suite_sum = None
    if kind != 'none':
        fix_rc, fix_sum, _ = vitest(repros)
        existing = sorted(os.path.relpath(p, D) for p in glob.glob(f'{D}/src/*.test.ts') if os.path.relpath(p, D) not in repros)
        suite_rc, suite_sum, suite_out = vitest(existing)
        open(f'{HERE}/logs/defect-{name}-suite.log', 'w').write(suite_out[-20000:])
    open(f'{HERE}/logs/defect-{name}-base.log', 'w').write(base_out[-20000:])
    res = {'defect': name, 'repros': repros, 'baseFails': base_rc != 0, 'base': base_sum, 'fix': applied,
           'reproPassesWithFix': None if fix_rc is None else fix_rc == 0, 'withFix': fix_sum,
           'existingSuitePassesWithFix': None if suite_rc is None else suite_rc == 0, 'suite': suite_sum}
    print(json.dumps(res), flush=True)
    subprocess.run(['rm', '-rf', D])
