"""Controlled, explicit source export. Never print a path, key, record or digest."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys

here = Path(__file__).resolve().parent
sys.path.insert(0, str(here))
from archive import Archive, canonical, encoded, sha
from protected import MAX_ZIP, run_tool, seal, unseal
from target import encrypted_mount, exclusive, private_directory, require

VERSION = '1.51.2'


def records(archive, phase):
    yield dict(kind='manifest', phase=phase, version=1, source=archive.source, counts=archive.summary())
    for (group, table), number in sorted(archive.tables.items()):
        yield dict(kind='table', group=group, table=table, number=number,
                   schemaBase64=encoded(archive.schemas[group, table]))
    for (group, table, _), row in sorted(archive.rows.items()):
        yield dict(kind='row', group=group, table=table, row=row)
    for (group, key), body in sorted(archive.files.items()):
        yield dict(kind='file', group=group, id=key, dataBase64=encoded(body))


def publish(data, declared, vault, identity, phase, watermark, deployment):
    private_directory(vault)
    require(phase in ('baseline', 's0', 's1') and re.fullmatch('[1-9][0-9]{11,23}', watermark)
            and re.fullmatch('[a-f0-9]{64}', deployment)
            and re.fullmatch(rb'AGE-SECRET-KEY-1[A-Z0-9]{58}', identity.strip()))
    recipient = run_tool(['age-keygen', '-y'], identity).decode('ascii').strip()
    batch = phase + '-' + watermark
    # Preserve the encrypted original even when validation rejects new source
    # fields. Publish a manifest only after both encodings have round-tripped.
    path, digest = seal(data, recipient, vault, batch)
    require(unseal(path, identity, digest) == data)
    archive = Archive(data, declared, batch)
    raw = b''.join(canonical(item).encode() + b'\n' for item in records(archive, phase))
    encrypted = run_tool(['age', '--encrypt', '-r', recipient], raw)
    require(encrypted.startswith(b'age-encryption.org/v1\n'))
    portable = vault / (batch + '.jsonl.age')
    exclusive(portable, encrypted)
    require(run_tool(['age', '--decrypt', '-i', '-', str(portable)], identity) == raw)
    exclusive(vault / (batch + '.jsonl.sha256'), sha(encrypted).encode())
    meta = canonical(dict(phase=phase, watermark=watermark, deployment=deployment, version=VERSION,
                          includeStorage=True, source=archive.source, ciphertext=digest)).encode()
    report = archive.summary()
    exclusive(vault / (batch + '.receipt'), canonical(dict(captured=phase, manifestHash=sha(meta),
                                                        summary=report)).encode())
    exclusive(vault / (batch + '.json'), meta)
    return {field: report[field] for field in ('rows', 'files', 'fileBytes', 'references')}


def export(directory, deployment):
    # The key and selected URL must agree with the pinned production source.
    # The recovery identity is never part of this child process's stdin.
    script = """
      import { readFileSync } from 'node:fs';
      import { parseEnv } from 'node:util';
      import { createHash } from 'node:crypto';
      import { spawnSync } from 'node:child_process';
      import { declared } from './scripts/cloudflare-source-audit.mjs';
      import { assertProductionDeployKey, readProductionReaderConfig, PRODUCTION_CONVEX_URL }
        from './scripts/reader-config.mjs';
      const { deployment, version } = JSON.parse(readFileSync(0, 'utf8'));
      const file = '.env.production.local';
      const env = parseEnv(readFileSync(file, 'utf8'));
      const config = readProductionReaderConfig(env);
      assertProductionDeployKey(env, config);
      const pkg = name => JSON.parse(readFileSync(name, 'utf8'));
      if (config.convexUrl !== PRODUCTION_CONVEX_URL ||
          createHash('sha256').update(config.convexUrl).digest('hex') !== deployment ||
          pkg('node_modules/convex/package.json').version !== version ||
          pkg('package-lock.json').packages['node_modules/convex'].version !== version) throw Error();
      const result = spawnSync(process.execPath, ['node_modules/convex/bin/main.js', 'export',
        '--env-file', file, '--include-file-storage', '--path', process.env.TMPDIR],
        { stdio: 'pipe', timeout: 180000 });
      if (result.status !== 0) throw Error();
      console.log(JSON.stringify(declared));
    """
    env = {k: v for k, v in os.environ.items() if k.upper() in (
        'PATH', 'HOME', 'LANG', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS',
        'NODE_USE_ENV_PROXY', 'SSL_CERT_FILE')}
    env.update(TMPDIR=str(directory), CI='1', NO_COLOR='1', CONVEX_DISABLE_TELEMETRY='1')
    return json.loads(subprocess.run(['node', '--input-type=module', '-e', script], cwd=here.parents[1], env=env,
                                     input=canonical(dict(deployment=deployment, version=VERSION)).encode(),
                                     timeout=210, check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout)


def main():
    require(sys.argv[1:] == ['--production-read-only'] and not sys.stdin.isatty())
    os.umask(0o077)
    config = json.loads(sys.stdin.buffer.readline(8193))
    require(set(config) == {'directory', 'vault', 'phase', 'deployment'})
    directory, vault = Path(config['directory']), Path(config['vault'])
    encrypted_mount(directory)
    private_directory(vault)
    require(not any(directory.iterdir()) and directory.parent not in [vault, *vault.parents])
    require(config['phase'] in ('baseline', 's0', 's1') and re.fullmatch('[a-f0-9]{64}', config['deployment']))
    identity = sys.stdin.buffer.read(4097).strip() + b'\n'
    require(re.fullmatch(rb'AGE-SECRET-KEY-1[A-Z0-9]{58}\n', identity))
    run_tool(['age-keygen', '-y'], identity)
    declared = export(directory, config['deployment'])
    path, = list(directory.glob('snapshot_*.zip'))
    require(path.is_file() and not path.is_symlink() and 0 < path.stat().st_size <= MAX_ZIP)
    watermark = re.fullmatch(r'snapshot_([1-9][0-9]{11,23})\.zip', path.name).group(1)
    report = publish(path.read_bytes(), declared, vault, identity, config['phase'], watermark, config['deployment'])
    print(json.dumps(report))


if __name__ == '__main__':
    try:
        main()
    except Exception:
        sys.exit('Export stopped. Check the source, private volume, CLI version and archive integrity.')
