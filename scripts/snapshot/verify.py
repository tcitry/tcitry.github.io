"""Offline audits and isolated recovery. No remote database, source service or export CLI."""
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys

here = Path(__file__).resolve().parent
sys.path.insert(0, str(here))
from archive import Archive, canonical, compare, sha
from protected import unseal


def require(ok):
    if not ok:
        raise ValueError('INVALID_MANIFEST')


def load_manifest(path, expected):
    info = path.lstat()
    directory = path.parent
    require(path.resolve() == path and stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid()
            and not info.st_mode & 0o077 and info.st_size <= 4096
            and directory.stat().st_uid == os.getuid() and not directory.stat().st_mode & 0o077
            and not any((p / '.git').exists() for p in path.parents))
    raw = path.read_bytes()
    require(sha(raw) == expected)
    meta = json.loads(raw)
    require(set(meta) == {'phase', 'version', 'watermark', 'source', 'ciphertext', 'includeStorage', 'deployment'}
            and meta['phase'] in ('baseline', 's0', 's1') and meta['includeStorage'] is True
            and meta['version'] == '1.51.2' and re.fullmatch(r'[1-9][0-9]{11,23}', meta['watermark'])
            and all(re.fullmatch('[a-f0-9]{64}', meta[k]) for k in ('deployment', 'source', 'ciphertext')))
    require(path.name == meta['phase'] + '-' + meta['watermark'] + '.json')
    return meta


def check_sequence(metadata):
    if len(metadata) == 2:
        first, last = metadata
        require(first['phase'] == 's0' and last['phase'] == 's1'
                and last['deployment'] == first['deployment']
                and int(last['watermark']) > int(first['watermark']))


def read_archive(path, meta, identity, declared):
    data = unseal(path.with_suffix('.zip.age'), identity, meta['ciphertext'])
    require(sha(data) == meta['source'])
    return Archive(data, declared, path.stem)


def node(script, data=b''):
    return subprocess.run(['node', '--input-type=module', '-e', script], input=data, timeout=90, check=True,
                          cwd=here.parents[1], env={'PATH': os.environ['PATH']},
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout


def sql_check(archive):
    objects = {key: dict(object_key='snapshot/' + archive.batch + '/' +
                         sha(canonical([group, key]).encode()), sha256=digest)
               for (group, key), digest in archive.file_hashes.items() if group == 'root'}
    payload = canonical([archive.entries(), list(objects.items())]).encode()
    report = node("""
        import {offlineCheck} from './scripts/snapshot/offline.mjs';
        import {readFileSync} from 'node:fs';
        const [snapshot,objects] = JSON.parse(readFileSync(0,'utf8'));
        console.log(JSON.stringify(await offlineCheck(snapshot, new Map(objects))));
    """, payload)
    return json.loads(report)


def main():
    mode = sys.argv[1]
    require(mode in ('inventory', 'plan', 'verify', 'apply', 'restore') and len(sys.argv) == 2 and not sys.stdin.isatty())
    # Avoid manifest paths or fingerprints in shell history, process lists
    # and npm logs. The local operator passes one JSON line and the identity.
    inputs = json.loads(sys.stdin.buffer.readline(8193))
    target = None
    if isinstance(inputs, dict):
        require(set(inputs) == {'target', 'archives'} and mode in ('apply', 'restore', 'verify'))
        target, inputs = inputs['target'], inputs['archives']
        require(isinstance(target, dict))
    require(target is not None or mode not in ('apply', 'restore'))
    require(isinstance(inputs, list) and len(inputs) == (2 if mode == 'plan' else 1))
    paths = [Path(item['path']) for item in inputs]
    metadata = [load_manifest(path, item['sha256']) for path, item in zip(paths, inputs)]
    check_sequence(metadata)
    declared = json.loads(node("import {declared} from './scripts/cloudflare-source-audit.mjs';"
                               "console.log(JSON.stringify(declared));"))
    material = sys.stdin.buffer.read(4097)
    require(len(material) <= 4096)
    identity, = [line for line in material.splitlines() if line.startswith(b'AGE-SECRET-KEY-')]
    archives = [read_archive(path, meta, identity + b'\n', declared)
                for path, meta in zip(paths, metadata)]
    if mode == 'inventory':
        # No raw IDs, hashes of individual fields or deployment details in stdout.
        summary = archives[0].summary()
        report = {key: summary[key] for key in ('rows', 'files', 'fileBytes', 'references')}
        report['tables'] = {k: v['count'] for k, v in summary['tables'].items()}
    elif mode == 'plan':
        report = compare(*archives)
    elif target is not None:
        from target import recover
        report = recover(archives[0], metadata[0], identity + b'\n', target, mode)
    else:
        report = sql_check(archives[0])
    print(json.dumps(report, sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except Exception:
        sys.exit('Snapshot audit failed. Check private input, age, version, schema and integrity.')
