"""Process boundary for synthetic fixtures only. No user-provided archives."""
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

here = Path(__file__).resolve().parent
sys.path[:0] = [str(here.parents[1] / 'scripts' / 'snapshot'), str(here)]
from archive import Archive, compare, sha
from protected import run_tool, seal, unseal
from synthetic import snapshot_bytes


def recovered(data, name):
    with TemporaryDirectory() as tmp:
        pair = run_tool(['age-keygen'], b'')
        recipient = run_tool(['age-keygen', '-y'], pair).decode('ascii').strip()
        identity, = [line for line in pair.splitlines() if line.startswith(b'AGE-SECRET-KEY-')]
        path, digest = seal(data, recipient, Path(tmp).resolve(), name)
        expected = sha(data)
        restored = unseal(path, identity + b'\n', digest)
        if sha(restored) != expected:
            raise ValueError('ARCHIVE_ROUNDTRIP')
        # Damaged archives must not reach the importer even when supplied
        # with a new checksum. age must reject the corrupt ciphertext itself.
        bad = bytearray(path.read_bytes())
        bad[-1] ^= 1
        path.write_bytes(bad)
        try:
            unseal(path, identity + b'\n', sha(bad))
        except ValueError as exc:
            if str(exc) == 'AGE_FAILED':
                return restored
            raise
        raise ValueError('CORRUPT_ARCHIVE_ACCEPTED')


def fixture(declared, final, encrypted):
    data = snapshot_bytes(declared, final)
    name = 'example-s1' if final else 'example-s0'
    return Archive(recovered(data, name) if encrypted else data, declared, name)


def payload(archive):
    return dict(summary=archive.summary(), snapshot=archive.entries(), objects=archive.objects())


if __name__ == '__main__':
    if sys.argv[1:] not in (['--synthetic'], ['--encrypted-rehearsal']):
        sys.exit(2)
    declared = json.load(sys.stdin)
    s0, s1 = [fixture(declared, final, sys.argv[1] == '--encrypted-rehearsal') for final in (False, True)]
    json.dump(dict(before=payload(s0), after=payload(s1), diff=compare(s0, s1)), sys.stdout)
