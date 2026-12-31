"""Offline age seal & dual-volume independent restore for Cloudflare-native snapshots.

Security protocol (matches scripts/snapshot/rehearse.py & target.py):
- First stdin line: JSON parameters object.
- Remaining stdin bytes: native age private identity piped from macOS Keychain.
- Never echoes secrets, raw DB records, PII, or private paths.
- Never writes plaintext bundles to disk.
"""
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
from time import monotonic

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from archive import canonical, sha
from protected import run_tool, unseal
from target import encrypted_mount, exclusive, isolated_runtime, private_directory, require

# Ensure Homebrew/Go-installed age & age-keygen are visible without widening PATH broadly.
if Path('/Users/yindongliang/go/bin/age').is_file() and '/Users/yindongliang/go/bin' not in os.environ.get('PATH', '').split(':'):
    os.environ['PATH'] = '/Users/yindongliang/go/bin:' + os.environ.get('PATH', '')


def load_identity(raw):
    matches = [line + b'\n' for line in raw.splitlines() if line.startswith(b'AGE-SECRET-KEY-')]
    require(len(matches) == 1)
    identity = matches[0]
    require(bool(re.fullmatch(rb'AGE-SECRET-KEY-1[A-Z0-9]{58}\n', identity)))
    return identity


def seal_bundle(params, identity):
    vault = Path(params['vault'])
    batch = params['batch']
    bundle_source = Path(params['bundleSource']) if 'bundleSource' in params else None
    require(bool(re.fullmatch(r'[a-z0-9][a-z0-9-]{0,47}', batch)))
    private_directory(vault)
    if bundle_source is not None:
        encrypted_mount(bundle_source.parent)
        raw = bundle_source.read_bytes()
    else:
        raw = bytes.fromhex(params['bundleHex'])
    bundle = json.loads(raw)
    require(bundle.get('version') == 1 and bundle.get('format') == 'cloudflare-native-snapshot')
    recipient = run_tool(['age-keygen', '-y'], identity).decode('ascii').strip()
    ciphertext = run_tool(['age', '--encrypt', '-r', recipient], raw)
    require(ciphertext.startswith(b'age-encryption.org/v1\n'))
    archive_path = vault / f'{batch}.cf-snapshot.json.age'
    exclusive(archive_path, ciphertext)
    ciphertext_sha = sha(ciphertext)
    # Round-trip decrypt verification before writing manifest.
    decoded = unseal(archive_path, identity, ciphertext_sha)
    require(decoded == raw)
    manifest = {
        'version': 1,
        'format': 'cloudflare-native-snapshot',
        'batch': batch,
        'capturedAt': bundle.get('capturedAt'),
        'stage': bundle.get('stage'),
        'worker': bundle.get('worker'),
        'bundleDigest': bundle.get('digest'),
        'ciphertextSha256': ciphertext_sha,
        'encryptedBytes': len(ciphertext),
        'rowCount': bundle['d1']['rowCount'],
        'tableCount': len(bundle['d1']['tables']),
        'doClassification': bundle['durableObjects']['classification'],
        'r2AttachmentsCount': len(bundle['r2']['attachments']),
        'r2AttachmentsBytes': bundle['r2'].get('attachmentsBytes', 0),
        'r2ReferencesCount': len(bundle['r2']['references']),
        'r2ReferencesBytes': bundle['r2'].get('referencesBytes', 0),
        'converged': bundle['watermarks']['converged'],
    }
    manifest_path = vault / f'{batch}.manifest.json'
    exclusive(manifest_path, (json.dumps(manifest, indent=2, sort_keys=True) + '\n').encode('utf8'))
    return manifest


def run_restore(directory, raw_bundle):
    node, env = isolated_runtime(directory)
    child = subprocess.run(
        [node, str(HERE / 'cloudflare-restore.mjs'), str(directory)],
        input=raw_bundle,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        cwd=HERE.parents[1],
        env=env,
        timeout=600,
    )
    if child.returncode != 0:
        raise RuntimeError(child.stderr.decode('utf8', 'replace').strip()[:200] or 'RESTORE_FAILED')
    lines = [json.loads(line[7:]) for line in child.stdout.splitlines() if line.startswith(b'RESULT ')]
    require(len(lines) == 1)
    return lines[0]


def dual_restore(params, identity):
    archive_path = Path(params['archive'])
    expected_sha = params['ciphertextSha256']
    first = Path(params['directory'])
    second = Path(params['independent'])
    for d in (first, second):
        encrypted_mount(d)
        require(not any(d.iterdir()))
    require(first.stat().st_dev != second.stat().st_dev)
    private_directory(archive_path.parent)
    start = monotonic()
    raw = unseal(archive_path, identity, expected_sha)
    unsealed_at = monotonic()
    res_a = run_restore(first, raw)
    mid = monotonic()
    res_b = run_restore(second, raw)
    done = monotonic()
    require(res_a['ok'] is True and res_b['ok'] is True)
    require(res_a['bundleDigest'] == res_b['bundleDigest'])
    require(res_a['rowCount'] == res_b['rowCount'])
    require(res_a['tableCount'] == res_b['tableCount'])
    require(res_a['foreignKeyViolations'] == 0 and res_b['foreignKeyViolations'] == 0)
    require(res_a['r2'] == res_b['r2'])
    require(res_a['durableObjects'] == res_b['durableObjects'])
    recipient = run_tool(['age-keygen', '-y'], identity).decode('ascii').strip()
    for d, report in ((first, res_a), (second, res_b)):
        sealed_report = run_tool(['age', '--encrypt', '-r', recipient], canonical(report).encode('utf8'))
        exclusive(d / 'report.json.age', sealed_report)
    return {
        'ok': True,
        'bundleDigest': res_a['bundleDigest'],
        'ciphertextSha256': expected_sha,
        'rowCount': res_a['rowCount'],
        'tableCount': res_a['tableCount'],
        'foreignKeyViolations': 0,
        'r2': res_a['r2'],
        'durableObjects': res_a['durableObjects'],
        'social': res_a['social'],
        'outbox': res_a['outbox'],
        'behavioral': res_a['behavioral'],
        'timingsMs': {
            'unseal': round((unsealed_at - start) * 1000),
            'volumeA': round((mid - unsealed_at) * 1000),
            'volumeB': round((done - mid) * 1000),
            'total': round((done - start) * 1000),
        },
        'independentMatch': True,
    }


def main():
    require(len(sys.argv) == 2 and sys.argv[1] in ('seal', 'dual-restore') and not sys.stdin.isatty())
    os.umask(0o077)
    params = json.loads(sys.stdin.buffer.readline(16 * 1024 * 1024))
    identity = load_identity(sys.stdin.buffer.read(4097))
    action = sys.argv[1]
    result = seal_bundle(params, identity) if action == 'seal' else dual_restore(params, identity)
    print(json.dumps(result, sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        sys.exit(f'CLOUDFLARE_SNAPSHOT_FAILED: {type(exc).__name__}')
