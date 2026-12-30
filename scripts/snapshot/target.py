"""Local recovery to a private, mounted encrypted image, without network credentials."""
import json
import os
from pathlib import Path
import plistlib
import stat
import subprocess
import tempfile

from archive import canonical, sha
from protected import run_tool, unseal

HERE = Path(__file__).resolve().parent


def require(allowed):
    if not allowed:
        raise ValueError('INVALID_RECOVERY_TARGET')


def private_directory(path):
    info = path.lstat()
    require(path.is_absolute() and path.resolve() == path and stat.S_ISDIR(info.st_mode)
            and info.st_uid == os.getuid() and not info.st_mode & 0o077
            and not any((p / '.git').exists() for p in [path, *path.parents]))


def encrypted_mount(directory):
    private_directory(directory)
    private_directory(directory.parent)
    require(os.path.ismount(directory.parent) and not os.path.ismount(directory))
    images = plistlib.loads(run_tool(['/usr/bin/hdiutil', 'info', '-plist'], b''))['images']
    require(any(img.get('image-encrypted') is True and
                any(entity.get('mount-point') == str(directory.parent) for entity in img['system-entities'])
                for img in images))


def exclusive(path, data):
    fd, temporary = tempfile.mkstemp(prefix='.pending-', dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as out:
            out.write(data)
            out.flush()
            os.fsync(out.fileno())
        os.link(temporary, path)
    finally:
        os.unlink(temporary)


def checked_tree(directory):
    def fail(exc):
        raise exc
    device = directory.stat().st_dev
    for parent, dirs, files in os.walk(directory, onerror=fail):
        for name in dirs + files:
            item = Path(parent) / name
            info = item.lstat()
            require(info.st_uid == os.getuid() and info.st_dev == device
                    and (stat.S_ISREG(info.st_mode) or (stat.S_ISDIR(info.st_mode) and not os.path.ismount(item))))


def claim(directory, binding, mode):
    """One immutable source per destination. No writes to a prior generation."""
    marker = directory / 'generation'
    checked_tree(directory)
    if not any(not p.name.startswith('.pending-') for p in directory.iterdir()):
        require(mode in ('apply', 'restore'))
        exclusive(marker, binding)
    else:
        require(mode in ('apply', 'verify') and not marker.is_symlink() and marker.is_file()
                and marker.read_bytes() == binding)
    sealed = (directory / 'report.json.age').is_file()
    require(sealed or mode != 'verify')
    require(not sealed or (directory / 'state').is_dir())
    return sealed


def isolated_runtime(directory):
    # Resolve version-manager shims before isolating HOME. Enable type stripping
    # for the shared quota codec on Node 22.12.
    node = run_tool(['node', '-p', 'process.execPath'], b'').decode().strip()
    require(Path(node).is_absolute())
    env = dict(HOME=str(directory), TMPDIR=str(directory), XDG_CONFIG_HOME=str(directory),
               PATH=str(Path(node).parent) + ':/usr/bin:/bin', WRANGLER_LOG_PATH=str(directory / 'runtime.log'),
               CLOUDFLARE_DEV_REGISTRY_PATH=str(directory / 'registry'), WRANGLER_SEND_METRICS='false',
               CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV='false', CI='1')
    return node, env


def run_local(directory, payload, sealed):
    node, env = isolated_runtime(directory)
    raw = subprocess.run([node, '--experimental-strip-types', str(HERE / 'run-local.mjs')],
                         input=canonical([payload, sealed]).encode(), env=env, cwd=HERE.parents[1],
                         timeout=900, check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout
    result, = [json.loads(line[9:]) for line in raw.splitlines() if line.startswith(b'VERIFIED ')]
    return result


def restore_chat(inputs, identity):
    """Only the portable ciphertext and a separately retained digest, no source export."""
    require(set(inputs) == {'directory', 'archive', 'sha256'})
    os.umask(0o077)
    directory, path = Path(inputs['directory']), Path(inputs['archive'])
    encrypted_mount(directory)
    require(not any(directory.iterdir()))
    private_directory(path.parent)
    require(path.stat().st_nlink == 1)
    archive = json.loads(unseal(path, identity, inputs['sha256']))
    result = run_local(directory, dict(rebuildChat=dict(archive=archive, checksum=archive['checksum'])), False)
    require(set(result) == {'objects', 'verifiedTurns'} and all(type(n) is int for n in result.values()))
    return result


def recover(archive, meta, identity, target, mode):
    require(set(target) == {'directory', 'issuer', 'deployment'} and target['deployment'] == meta['deployment'])
    directory = Path(target['directory'])
    encrypted_mount(directory)
    os.umask(0o077)
    binding = sha(canonical([archive.batch, archive.source, target['issuer'], target['deployment'], 1]).encode())
    sealed_target = claim(directory, binding.encode(), mode)
    payload = dict(snapshot=archive.entries(), objects=archive.objects(), issuer=target['issuer'])
    # Each isolated recovery gets an independent random key. Keep only an
    # age-encrypted copy on this volume. Pass plaintext via the private pipe.
    # Earlier sealed generations have no envelope key and are read-only.
    wrapped = directory / 'email-key.age'
    if not sealed_target and not wrapped.exists():
        recipient = run_tool(['age-keygen', '-y'], identity).decode('ascii').strip()
        exclusive(wrapped, run_tool(['age', '--encrypt', '-r', recipient], os.urandom(32)))
    if wrapped.exists():
        require(not wrapped.is_symlink() and wrapped.is_file() and wrapped.stat().st_nlink == 1)
        secret = run_tool(['age', '--decrypt', '-i', '-', str(wrapped)], identity)
        require(len(secret) == 32)
        payload['emailKey'] = secret.hex()
    result = run_local(directory, payload, sealed_target)
    portable = directory / 'chat-history.json.age'
    if 'privateChats' in result:
        data = canonical(result.pop('privateChats')).encode()
        require(all(type(n) is int for n in result['chat'].values()))
        if not sealed_target and not portable.exists():
            recipient = run_tool(['age-keygen', '-y'], identity).decode('ascii').strip()
            exclusive(portable, run_tool(['age', '--encrypt', '-r', recipient], data))
        require(not portable.is_symlink() and portable.is_file() and portable.stat().st_nlink == 1)
        checksum = sha(portable.read_bytes())
        require(unseal(portable, identity, checksum) == data)
        result['chat']['ciphertext'] = checksum
    else:
        require(sealed_target and not portable.exists())
    summary = archive.summary()
    require(result['files'] == dict(files=summary['files'], bytes=summary['fileBytes'])
            and result['quarantined'] == 0 and summary['tables'].keys() == result['tables'].keys())
    for name, expected in summary['tables'].items():
        count = expected['count']
        require(result['tables'][name] == dict(source=count, restored=count, missing=0, extra=0, changed=0))
    report = canonical(dict(source=summary, target=result, generation=binding)).encode()
    path = directory / 'report.json.age'
    if sealed_target:
        require(run_tool(['age', '--decrypt', '-i', '-', str(path)], identity) == report)
    else:
        recipient = run_tool(['age-keygen', '-y'], identity).decode('ascii').strip()
        sealed = run_tool(['age', '--encrypt', '-r', recipient], report)
        require(sealed.startswith(b'age-encryption.org/v1\n'))
        exclusive(path, sealed)
        require(run_tool(['age', '--decrypt', '-i', '-', str(path)], identity) == report)
    if 'chat' in result:
        del result['chat']['ciphertext']
    return dict(result, rows=summary['rows'], references=summary['references'])
