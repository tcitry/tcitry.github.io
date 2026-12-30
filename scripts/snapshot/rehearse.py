"""Offline full-size rehearsal on two fresh encrypted volumes. No network client."""
import json
import os
from pathlib import Path
import subprocess
import sys
from time import monotonic

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from archive import canonical, sha
from protected import run_tool, unseal
from target import encrypted_mount, exclusive, isolated_runtime
from verify import load_manifest, node, read_archive, require


def execute(directory, action, data):
    binary, env = isolated_runtime(directory)
    require(action in ('rehearse', 'recoverPoint'))
    # stdin/stdout are private pipes. Neither subprocess receives the archive
    # identity, parent environment, keychain credentials or a public listener.
    child = subprocess.run([binary, '--experimental-strip-types', str(HERE / 'run-rehearsal.mjs'), action],
                           input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                           cwd=HERE.parents[1], env=env, check=True, timeout=720)
    result, = [json.loads(line[7:]) for line in child.stdout.splitlines() if line.startswith(b'RESULT ')]
    return result


def main():
    require(len(sys.argv) == 1 and not sys.stdin.isatty())
    os.umask(0o077)
    params = json.loads(sys.stdin.buffer.readline(8193))
    material = sys.stdin.buffer.read(4097)
    require(len(material) <= 4096)
    identity, = [line+b'\n' for line in material.splitlines() if line.startswith(b'AGE-SECRET-KEY-')]
    first, second = [Path(params[k]) for k in ('directory', 'independent')]
    for directory in (first, second):
        encrypted_mount(directory)
        require(not any(directory.iterdir()))
    require(first.stat().st_dev != second.stat().st_dev)
    start = monotonic()
    path = Path(params['manifest'])
    meta = load_manifest(path, params['sha256'])
    # This is deliberately never an operator's actual S0 or frozen S1.
    require(meta['phase'] == 'baseline' and meta['deployment'] == params['deployment'])
    declared = json.loads(node("import {declared} from './scripts/cloudflare-source-audit.mjs';"
                               "console.log(JSON.stringify(declared));"))
    archive = read_archive(path, meta, identity, declared)
    image = dict(entries=archive.entries()['entries'], objects=archive.objects(), issuer=params['issuer'])
    opened = monotonic()
    result = execute(first, 'rehearse', canonical(image).encode())
    summary = result['result']
    require(summary['tables'] == len(archive.all_tables) and summary['rows'] == len(archive.rows) + 19)
    sealing = monotonic()
    raw = canonical(result['backup']).encode()
    recipient = run_tool(['age-keygen', '-y'], identity).decode('ascii').strip()
    ciphertext = run_tool(['age', '--encrypt', '-r', recipient], raw)
    require(ciphertext.startswith(b'age-encryption.org/v1\n'))
    portable = second / 'rehearsal.json.age'
    exclusive(portable, ciphertext)
    sealed = monotonic()
    decoded = unseal(portable, identity, sha(ciphertext))
    require(decoded == raw)
    restored = execute(second, 'recoverPoint', decoded)
    for name in ('objects', 'turns', 'limits', 'files', 'fileBytes', 'tables', 'rows', 'largestChatBytes'):
        require(restored[name] == summary[name])
    totals = dict(baselineRows=len(archive.rows), references=archive.references, baselineFiles=len(archive.files),
                  openMs=round((opened-start)*1000), sealMs=round((sealed-sealing)*1000),
                  encryptedBytes=len(ciphertext), recoverMs=round((monotonic()-sealed)*1000),
                  elapsedMs=round((monotonic()-start)*1000), result=summary, independent=restored)
    # An implementation accidentally returning a token or record must fail closed.
    def numeric(value):
        return (all(numeric(v) for v in value.values()) if isinstance(value, dict)
                else type(value) in (int, float, bool) and value >= 0)
    require(numeric(totals))
    print(json.dumps(totals, sort_keys=True, allow_nan=False))


if __name__ == '__main__':
    try:
        main()
    except Exception:
        sys.exit('Restricted rehearsal failed. Keep production closed.')
