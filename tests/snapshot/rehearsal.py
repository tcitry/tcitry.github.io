"""Process boundary for synthetic fixtures only. No user-provided archives."""
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

here = Path(__file__).resolve().parent
sys.path[:0] = [str(here.parents[1] / 'scripts' / 'snapshot'), str(here)]
from archive import Archive, compare, sha
from capture import publish
from protected import run_tool, unseal
from verify import load_manifest
from synthetic import snapshot_bytes


def recovered(data, declared, phase):
    with TemporaryDirectory() as tmp:
        pair = run_tool(['age-keygen'], b'')
        identity, = [line for line in pair.splitlines() if line.startswith(b'AGE-SECRET-KEY-')]
        directory = Path(tmp).resolve()
        stamp = '179000000000000000' + phase[-1]
        batch = phase + '-' + stamp
        publish(data, declared, directory, identity + b'\n', phase, stamp, 'a' * 64)
        receipt = json.loads((directory / (batch + '.receipt')).read_bytes())
        meta = load_manifest(directory / (batch + '.json'), receipt['manifestHash'])
        path, digest = directory / (batch + '.zip.age'), meta['ciphertext']
        portable = directory / (batch + '.jsonl.age')
        raw = unseal(portable, identity + b'\n', (directory / (batch + '.jsonl.sha256')).read_text())
        items = [json.loads(line) for line in raw.splitlines()]
        assert items[0]['counts'] == receipt['summary']
        assert sum(item['kind'] == 'file' for item in items) == receipt['summary']['files']
        assert sum(item['kind'] == 'row' for item in items) == receipt['summary']['rows']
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
    return Archive(recovered(data, declared, 's1' if final else 's0') if encrypted else data, declared, name)


def payload(archive):
    return dict(summary=archive.summary(), snapshot=archive.entries(), objects=archive.objects())


if __name__ == '__main__':
    if sys.argv[1:] not in (['--synthetic'], ['--encrypted-rehearsal']):
        sys.exit(2)
    declared = json.load(sys.stdin)
    s0, s1 = [fixture(declared, final, sys.argv[1] == '--encrypted-rehearsal') for final in (False, True)]
    json.dump(dict(before=payload(s0), after=payload(s1), diff=compare(s0, s1)), sys.stdout)
