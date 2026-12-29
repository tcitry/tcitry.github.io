"""Offline age archive. Never write a plaintext ZIP, key or decoded row to disk."""
import os
from pathlib import Path
import re
import stat
import subprocess

from archive import sha

MAX_ZIP = 128 << 20


def run_tool(command, data):
    try:
        return subprocess.run(command, input=data, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, check=True, timeout=90,
                              env={'PATH': os.environ['PATH']}).stdout
    except (OSError, subprocess.SubprocessError):
        raise ValueError('AGE_FAILED') from None


def seal(data, recipient, directory, batch):
    if not re.fullmatch(r'age1[a-z0-9]{58}', recipient) or not 0 < len(data) <= MAX_ZIP:
        raise ValueError('INVALID_ENCRYPTION_INPUT')
    if not re.fullmatch(r'[a-z0-9][a-z0-9-]{0,47}', batch):
        raise ValueError('INVALID_BATCH')
    directory = Path(directory)
    info = directory.lstat()
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077
            or directory.resolve() != directory or any((p / '.git').exists() for p in [directory, *directory.parents])):
        raise ValueError('PRIVATE_DIRECTORY_REQUIRED')
    encrypted = run_tool(['age', '--encrypt', '-r', recipient], data)
    if not encrypted.startswith(b'age-encryption.org/v1\n'):
        raise ValueError('INVALID_CIPHERTEXT')
    path = directory / (batch + '.zip.age')
    # Exclusive creation prevents a second attempt from overwriting a prior copy.
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'wb') as out:
        out.write(encrypted)
        out.flush()
        os.fsync(out.fileno())
    return path, sha(encrypted)


def unseal(path, identity, expected):
    # Only native, single-recipient test keys. Never allow plugin identities,
    # interactive pinentry, executable arguments or paths taken from an archive.
    if not re.fullmatch(rb'AGE-SECRET-KEY-1[A-Z0-9]{58}', identity.strip()):
        raise ValueError('INVALID_IDENTITY')
    path = Path(path)
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077
            or info.st_size > MAX_ZIP + (1 << 20) or path.resolve() != path):
        raise ValueError('UNSAFE_ARCHIVE')
    if sha(path.read_bytes()) != expected:
        raise ValueError('ARCHIVE_DIGEST_MISMATCH')
    result = run_tool(['age', '--decrypt', '-i', '-', str(path)], identity)
    if len(result) > MAX_ZIP or sha(path.read_bytes()) != expected:
        raise ValueError('INVALID_RESTORE')
    return result
