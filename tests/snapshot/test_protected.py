import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from archive import sha
from protected import seal
from verify import check_sequence, load_manifest
from target import claim, encrypted_mount, exclusive


class ProtectedTest(unittest.TestCase):
    def test_generation_is_not_overwritten_or_repaired_after_sealing(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / '.pending-incomplete').write_bytes(b'x')
            self.assertFalse(claim(root, b's0', 'restore'))
            with self.assertRaises(FileExistsError):
                exclusive(root / 'generation', b's1')
            self.assertFalse(claim(root, b's0', 'apply'))
            for binding, mode in [(b's1', 'apply'), (b's0', 'restore'), (b's0', 'verify')]:
                with self.assertRaises(ValueError):
                    claim(root, binding, mode)
            exclusive(root / 'report.json.age', b'sealed')
            with self.assertRaises(ValueError):
                claim(root, b's0', 'apply')
            (root / 'state').mkdir()
            self.assertTrue(claim(root, b's0', 'apply'))
            self.assertTrue(claim(root, b's0', 'verify'))
            (root / 'state' / 'link').symlink_to(root)
            with self.assertRaises(ValueError):
                claim(root, b's0', 'verify')

    def test_plain_directory_rejected_even_when_private(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve() / 'target'
            root.mkdir(mode=0o700)
            with self.assertRaises(ValueError):
                encrypted_mount(root)

    def test_verified_manifest_requires_private_pinned_input(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            meta = dict(phase='s0', watermark='1234567890123456789', source='a'*64,
                        ciphertext='b'*64, deployment='c'*64, version='1.51.2', includeStorage=True)
            path = root / 's0-1234567890123456789.json'
            raw = json.dumps(meta).encode()
            path.write_bytes(raw)
            path.chmod(0o600)
            self.assertEqual(load_manifest(path, sha(raw)), meta)
            with self.assertRaises(ValueError):
                load_manifest(path, 'd'*64)
            path.chmod(0o640)
            with self.assertRaises(ValueError):
                load_manifest(path, sha(raw))
            path.chmod(0o600)
            swapped = root / 's0-9999999999999999999.json'
            swapped.symlink_to(path)
            with self.assertRaises(ValueError):
                load_manifest(swapped, sha(raw))
            for changed in (dict(version='unverified'), dict(includeStorage=False),
                            dict(watermark='1234567890123456788'), dict(phase='s1')):
                bad = json.dumps({**meta, **changed}).encode()
                path.write_bytes(bad)
                with self.assertRaises(ValueError):
                    load_manifest(path, sha(bad))

    def test_different_deployment_reversed_or_equal_clock_and_wrong_phase_are_rejected(self):
        s0 = dict(phase='s0', deployment='a', watermark='9007199254740992')
        s1 = dict(phase='s1', deployment='a', watermark='9007199254740993')
        check_sequence([s0, s1])
        for changed in (dict(watermark='9007199254740991'), dict(watermark=s0['watermark']),
                        dict(deployment='b'), dict(phase='baseline')):
            with self.assertRaises(ValueError):
                check_sequence([s0, {**s1, **changed}])
        with self.assertRaises(ValueError):
            check_sequence([s1, s0])

    def test_never_seal_inside_a_git_checkout(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / '.git').touch()
            with self.assertRaisesRegex(ValueError, 'PRIVATE_DIRECTORY_REQUIRED'):
                seal(b'synthetic', 'age1' + 'a'*58, root, 'example')
