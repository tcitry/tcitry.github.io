"""Archive invariants exercised with in-memory synthetic Convex exports."""

import base64
import hashlib
import io
import json
from pathlib import Path
import sys
import unittest
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts" / "snapshot"))
from archive import Archive, canonical, compare
from synthetic import lines, snapshot_bytes


DECLARED = {
    "root": ["bookmarks", "privateNotes", "comments", "commentImages"],
    "agent": ["threads"],
    "rateLimiter": ["rateLimits"],
}
COMMENT = ("root", "comments", "reply")
NOTE = ("root", "privateNotes", "same")
BOOKMARK = ("root", "bookmarks", "same")
LIMIT = ("rateLimiter", "rateLimits", "same")


def unpack(snapshot):
    with zipfile.ZipFile(io.BytesIO(snapshot)) as archive:
        return {name: archive.read(name) for name in archive.namelist()}


def pack(files):
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w") as archive:
        for name, body in files.items():
            archive.writestr(zipfile.ZipInfo(name), body)
    return output.getvalue()


def documents(files, table):
    return [json.loads(line) for line in files[table + "/documents.jsonl"].splitlines()]


def digest(data):
    return hashlib.sha256(data).hexdigest()


class ArchiveTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.s0 = snapshot_bytes(DECLARED)
        cls.s1 = snapshot_bytes(DECLARED, final=True)

    def test_replay_is_deterministic_and_summary_does_not_include_private_values(self):
        before = Archive(self.s0, DECLARED, "s0")
        replay = Archive(self.s0, DECLARED, "s0")
        self.assertEqual(before.summary(), replay.summary())
        self.assertEqual(before.entries(), replay.entries())
        self.assertEqual(before.objects(), replay.objects())
        summary = before.summary()
        self.assertEqual(summary["sourceHash"], digest(self.s0))
        self.assertEqual(summary["rows"], 10)
        self.assertEqual(summary["files"], 4)
        self.assertEqual(summary["fileBytes"], sum(len(data) for data in before.files.values()))
        for empty in ("agent.threads", "rateLimiter._storage"):
            self.assertEqual(summary["tables"][empty], {"count": 0, "digest": digest(b"")})
        self.assertEqual(len(summary["tables"]), 9)
        for secret in ("https://issuer.invalid|user_a", "Synthetic", "dummy-file", "重", "reply", "/fixture/"):
            self.assertNotIn(secret, canonical(summary))

    def test_single_row_digest_includes_the_qualified_document_key(self):
        archive = Archive(self.s0, DECLARED, "s0")
        record = (b'{"_creationTime":1700000000123.875,"_id":"same","owner":"https://issuer.invalid|user_a",'
                  b'"pathname":"/fixture/","title":"Example","updatedAt":123}')
        row_hash = digest(record)
        self.assertEqual(archive.hashes[BOOKMARK], row_hash)
        qualified = b'[["root","bookmarks","same"],"' + row_hash.encode() + b'"]\n'
        self.assertEqual(archive.summary()["tables"]["root.bookmarks"],
                         {"count": 1, "digest": digest(qualified)})

    def test_logical_digests_ignore_zip_table_row_and_field_order(self):
        files = unpack(self.s0)
        for name, body in files.items():
            if name.endswith("/documents.jsonl"):
                # Change JSON spacing, member order, record order and property order.
                files[name] = b"".join(json.dumps(dict(reversed(list(json.loads(line).items()))),
                                                  separators=(",", ":")).encode() + b"\n"
                                       for line in reversed(body.splitlines()))
        left = Archive(self.s0, DECLARED, "s0")
        right = Archive(pack(dict(reversed(list(files.items())))), DECLARED, "repacked")
        self.assertNotEqual(left.source, right.source)
        self.assertEqual(left.entries()["entries"], right.entries()["entries"])
        self.assertEqual(left.objects(), right.objects())
        for field in ("fieldDigest", "fileDigest", "tables"):
            self.assertEqual(left.summary()[field], right.summary()[field])
        delta = compare(left, right)
        self.assertEqual(delta["unchanged"], len(left.rows))
        self.assertEqual(delta["changed"] + delta["added"] + delta["hardDeleted"], 0)

    def test_absent_null_array_order_and_numeric_types_have_distinct_digests(self):
        def variant(extra):
            files = unpack(self.s0)
            row, = documents(files, "bookmarks")
            files["bookmarks/documents.jsonl"] = lines([{**row, **extra}])
            return Archive(pack(files), DECLARED, "variant")

        variants = [variant(extra) for extra in (
            {}, {"v": None}, {"v": False}, {"v": 0}, {"v": 0.0}, {"v": ""},
            {"v": []}, {"v": [1, 2]}, {"v": [2, 1]},
            {"v": -2**63}, {"v": 2**63 - 1}, {"v": 2**63 - 2},
        )]
        self.assertEqual(len({a.summary()["fieldDigest"] for a in variants}), len(variants))
        self.assertEqual(len({a.summary()["fileDigest"] for a in variants}), 1)
        self.assertNotIn("v", json.loads(variants[0].records[BOOKMARK]))
        self.assertIn('"v":null', variants[1].records[BOOKMARK])
        self.assertIn('"v":0.0', variants[4].records[BOOKMARK])
        self.assertIn('"v":9223372036854775807', variants[-2].records[BOOKMARK])
        self.assertIn('"_creationTime":1700000000123.875', variants[0].records[BOOKMARK])
        self.assertEqual(canonical({"z": 1, "a": {"文": 2, "b": 0.5}}), '{"a":{"b":0.5,"文":2},"z":1}')

    def test_entry_keys_isolate_components_tables_and_metadata(self):
        snapshot = Archive(self.s0, DECLARED, "s0")
        entries = snapshot.entries()["entries"]
        bodies = {tuple(json.loads(item["key"])): item["body"] for item in entries}
        self.assertEqual(len(bodies), len(entries))
        self.assertEqual(len(entries), len(snapshot.rows) + 2 * len(snapshot.tables))
        for key in (NOTE, BOOKMARK, LIMIT):
            self.assertEqual(json.loads(bodies[key]), snapshot.rows[key])
        for (group, table), number in snapshot.tables.items():
            self.assertEqual(json.loads(bodies[group, "_tables", table]), number)
            self.assertEqual(base64.b64decode(bodies[group, "_schema", table]), snapshot.schemas[group, table])
        objects = {obj["key"]: obj for obj in snapshot.objects()}
        self.assertEqual(len(objects), 4)
        for key, content in snapshot.files.items():
            obj = objects[digest(canonical(key).encode())]
            self.assertEqual(base64.b64decode(obj["body"], validate=True), content)
            self.assertEqual(obj["digest"], digest(content))
        self.assertNotEqual(snapshot.files["root", "file"], snapshot.files["agent", "file"])

    def test_full_keyset_diff_includes_tombstones_and_updates_without_changed_timestamps(self):
        before, after = Archive(self.s0, DECLARED, "s0"), Archive(self.s1, DECLARED, "s1")
        original = before.entries(), before.objects()
        delta = compare(before, after)
        self.assertEqual((before.entries(), before.objects()), original)
        self.assertEqual(before.rows[NOTE]["updatedAt"], after.rows[NOTE]["updatedAt"])
        self.assertNotEqual(before.hashes[NOTE], after.hashes[NOTE])
        self.assertEqual(before.rows[COMMENT]["body"], "Synthetic")
        self.assertEqual(after.rows[COMMENT]["body"], "")
        self.assertEqual(after.rows[COMMENT]["deletedAt"], 17)
        self.assertNotIn(BOOKMARK, after.rows)
        self.assertIn(("root", "bookmarks", "new"), after.rows)
        self.assertEqual({k: v for k, v in delta.items() if k != "tables"}, {
            "added": 3, "hardDeleted": 3, "changed": 2, "unchanged": 5,
            "filesAdded": 2, "filesRemoved": 2, "schemasChanged": 0,
        })
        for name, unchanged in (("root.privateNotes", 0), ("root.comments", 1)):
            self.assertEqual(delta["tables"][name], {"added": 0, "hardDeleted": 0, "changed": 1,
                                                      "unchanged": unchanged})
        self.assertEqual(delta["tables"]["root.bookmarks"],
                         {"added": 1, "hardDeleted": 1, "changed": 0, "unchanged": 0})
        for name in ("agent._storage", "root._storage"):
            self.assertEqual(delta["tables"][name], {"added": 1, "hardDeleted": 1, "changed": 0, "unchanged": 1})
        self.assertEqual(delta, compare(before, after))

    def test_schema_only_change_preserves_override_bytes(self):
        before = Archive(self.s0, DECLARED, "s0")
        files = unpack(self.s0)
        override = b'"uniform"\n{"same":{"value":"int64"}}\n'
        files["privateNotes/generated_schema.jsonl"] = override
        after = Archive(pack(files), DECLARED, "s1")
        delta = compare(before, after)
        self.assertEqual(delta["schemasChanged"], 1)
        self.assertEqual(delta["unchanged"], len(after.rows))
        self.assertEqual(after.schemas["root", "privateNotes"], override)
        self.assertNotEqual(before.entries()["entries"], after.entries()["entries"])

    def test_rebuilding_detects_a_corrupt_unchanged_record(self):
        before = Archive(self.s0, DECLARED, "s0")
        after = Archive(self.s1, DECLARED, "s1")
        # Corrupt only the carried-forward body, leaving the old manifest intact.
        before.records[LIMIT] = "{}"
        with self.assertRaisesRegex(ValueError, "^DIFF_MISMATCH$"):
            compare(before, after)

    def test_reused_id_or_resurrected_tombstone_fails(self):
        before = Archive(self.s0, DECLARED, "s0")
        files = unpack(self.s0)
        row, = documents(files, "bookmarks")
        row["_creationTime"] += 0.125
        files["bookmarks/documents.jsonl"] = lines([row])
        with self.assertRaisesRegex(ValueError, "^REUSED_ID$"):
            compare(before, Archive(pack(files), DECLARED, "s1"))
        with self.assertRaisesRegex(ValueError, "^TOMBSTONE_CHANGED$"):
            compare(Archive(self.s1, DECLARED, "s1"), before)
        files = unpack(self.s1)
        rows = documents(files, "comments")
        next(row for row in rows if row["_id"] == "reply")["deletedAt"] += 1
        files["comments/documents.jsonl"] = lines(rows)
        with self.assertRaisesRegex(ValueError, "^TOMBSTONE_CHANGED$"):
            compare(Archive(self.s1, DECLARED, "s1"), Archive(pack(files), DECLARED, "s2"))

    def test_replacing_bytes_at_an_existing_storage_id_is_rejected_even_with_a_valid_new_checksum(self):
        before = Archive(self.s0, DECLARED, "s0")
        files = unpack(self.s0)
        blob = files["_storage/file.bin"][::-1]
        files["_storage/file.bin"] = blob
        rows = documents(files, "_storage")
        item = next(row for row in rows if row["_id"] == "file")
        item["sha256"] = base64.b64encode(hashlib.sha256(blob).digest()).decode()
        files["_storage/documents.jsonl"] = lines(rows)
        after = Archive(pack(files), DECLARED, "s1")
        self.assertNotEqual(before.summary()["fileDigest"], after.summary()["fileDigest"])
        with self.assertRaisesRegex(ValueError, "^REPLACED_STORAGE_OBJECT$"):
            compare(before, after)

    def test_incompatible_batch_table_numbers_or_namespaces_are_not_deletions(self):
        before = Archive(self.s0, DECLARED, "s0")
        files = unpack(self.s0)
        tables = documents(files, "_tables")
        tables[0]["id"] += 500
        files["_tables/documents.jsonl"] = lines(tables)
        extra = {**DECLARED, "emptyComponent": []}
        for other in (
            Archive(self.s1, DECLARED, "s0"),
            Archive(pack(files), DECLARED, "s1"),
            Archive(snapshot_bytes(extra), extra, "s1"),
        ):
            with self.assertRaisesRegex(ValueError, "^INCOMPATIBLE_SNAPSHOT$"):
                compare(before, other)

    def test_batch_is_a_bounded_identifier(self):
        for invalid in (None, True, 123, b"s0", [], "", "../s0", "-initial", "S1", "x" * 49):
            with self.subTest(batch=invalid), self.assertRaisesRegex(ValueError, "^INVALID_BATCH$"):
                Archive(self.s0, DECLARED, invalid)
