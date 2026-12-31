"""Synthetic ZIPs only. No deployment or credentials are needed."""

import base64
import contextlib
import hashlib
import io
import json
from pathlib import Path
import stat
import struct
import sys
import unittest
from unittest.mock import patch
import warnings
import zipfile
import zlib

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts" / "snapshot"))
from convex_zip import read_snapshot

DECLARED = {"root": ["books"], "agent": ["threads"], "rateLimiter": ["rateLimits"]}
CREATED = 1_700_000_000_000.125
BOOK = {"_id": "same", "_creationTime": CREATED, "title": "合成记录", "optional": None}
SCHEMA = b'"uniform"\n{"same":{"title":"string"}}\n'
BODY = b"\x89PNG\r\nsynthetic-file"
METADATA = {
    "_id": "image", "_creationTime": CREATED, "internalId": "internal-file",
    "size": len(BODY), "sha256": base64.b64encode(hashlib.sha256(BODY).digest()).decode(),
    "contentType": "image/png",
}


def line(obj):
    return (json.dumps(obj, ensure_ascii=False) + "\n").encode()


def fixture():
    files = {"README.md": b"Convex synthetic export\n"}
    for group, names in DECLARED.items():
        prefix = "" if group == "root" else "_components/" + group + "/"
        files[prefix + "_tables/documents.jsonl"] = line({"name": names[0], "id": 10001})
        files[prefix + names[0] + "/documents.jsonl"] = b""
        files[prefix + names[0] + "/generated_schema.jsonl"] = b'"uniform"\n'
        files[prefix + "_storage/documents.jsonl"] = b""
    files["books/documents.jsonl"] = line(BOOK)
    files["books/generated_schema.jsonl"] = SCHEMA
    files["_components/agent/threads/documents.jsonl"] = line(BOOK).rstrip()
    files["_storage/image.png"] = BODY
    files["_storage/documents.jsonl"] = line(METADATA)
    files["_components/agent/_storage/image"] = b""
    files["_components/agent/_storage/documents.jsonl"] = line({
        **METADATA, "size": 0, "contentType": None,
        "sha256": base64.b64encode(hashlib.sha256(b"").digest()).decode(),
    })
    return files


def pack(files, compression=zipfile.ZIP_DEFLATED, extra=()):
    output = io.BytesIO()
    with warnings.catch_warnings(), zipfile.ZipFile(output, "w", compression=compression) as archive:
        warnings.simplefilter("ignore", UserWarning)  # intentional duplicate in a negative fixture
        for name, content in list(files.items()) + list(extra):
            archive.writestr(name, content)
    return output.getvalue()


class SnapshotTest(unittest.TestCase):
    def reject(self, data, code=None, declared=DECLARED):
        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            with self.assertRaises(ValueError) as caught:
                read_snapshot(data, declared)
        self.assertEqual(output.getvalue(), "")
        self.assertIsNone(caught.exception.__context__)
        self.assertRegex(str(caught.exception), r"^[A-Z][A-Z_]+$")
        if code:
            self.assertEqual(str(caught.exception), code)

    def test_storage_components_empty_tables_and_schema_bytes(self):
        for compression in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
            with self.subTest(compression=compression):
                data = pack(dict(reversed(list(fixture().items()))), compression)
                result = read_snapshot(data, DECLARED)
                self.assertEqual(set(result), {"files", "rows", "schemas", "tables"})
                self.assertEqual(result["tables"], {(g, t[0]): 10001 for g, t in DECLARED.items()})
                self.assertEqual(result["files"], {("root", "image"): BODY, ("agent", "image"): b""})
                self.assertEqual(len(result["rows"]), 4)
                self.assertEqual(result["rows"]["root", "books", "same"], BOOK)
                self.assertEqual(result["rows"]["agent", "threads", "same"], BOOK)
                self.assertEqual(result["rows"]["root", "_storage", "image"], METADATA)
                self.assertEqual(result["schemas"]["root", "books"], SCHEMA)
                self.assertEqual(result["schemas"]["rateLimiter", "rateLimits"], b'"uniform"\n')

    def test_missing_and_unexpected_members_including_empty_components(self):
        files = fixture()
        for missing in files:
            with self.subTest(missing=missing):
                self.reject(pack({key: value for key, value in files.items() if key != missing}))
        for extra in ("other/documents.jsonl", "_components/unknown/_tables/documents.jsonl",
                      "_storage/unknown", "_components/agent/_storage/other.bin", "private-note"):
            with self.subTest(extra=extra):
                self.reject(pack({**files, extra: b"synthetic private data"}))

    def test_table_numbers_and_declarations(self):
        data = pack(fixture())
        for declared in ({}, {"root": ["books", "books"]}, {"root": ["../books"]},
                         {"root": ["_storage"]}, {"root": "books"}, {"root": [], "../agent": []}):
            self.reject(data, "INVALID_DECLARATION", declared)
        entry = {"name": "books", "id": 10001}
        for content in (b"", line({"name": "unexpected", "id": 10001}), line(entry) * 2,
                        line({**entry, "id": True}), line({**entry, "id": 0}),
                        line({**entry, "id": 1.25}), line({**entry, "extra": 1})):
            self.reject(pack({**fixture(), "_tables/documents.jsonl": content}))
        declared = {**DECLARED, "root": ["books", "authors"]}
        content = line(entry) + line({**entry, "name": "authors"})
        self.reject(pack({**fixture(), "_tables/documents.jsonl": content}), "DUPLICATE_TABLE", declared)

    def test_ambiguous_names_and_unsafe_entries(self):
        files = fixture()
        self.reject(pack(files, extra=[("README.md", b"again")]), "DUPLICATE_ENTRY")
        self.reject(pack({**files, "_storage/image": BODY}), "DUPLICATE_FILE")
        for name in ("../private", "_storage/../README.md", "books//documents.jsonl",
                     "/README.md", "./README.md", r"books\documents.jsonl", "secret/"):
            self.reject(pack({**files, name: b"secret"}), "INVALID_PATH")
        info = zipfile.ZipInfo("README.md")
        info.external_attr = (stat.S_IFLNK | 0o777) << 16
        self.reject(pack({**{k: v for k, v in files.items() if k != "README.md"}, info: b"private"}))
        self.reject(pack(files).replace(b"README.md", b"README\x00md"), "INVALID_PATH")

    def test_invalid_documents_or_unicode_never_expose_data(self):
        for value in (b"\n", b"not-json-private", b"\xff", b"null\n", b"[]\n", line(BOOK) * 2,
                      line({**BOOK, "_id": ""}), line({**BOOK, "_id": "../secret"}),
                      line({"_id": "missing"}), line({**BOOK, "_creationTime": True}),
                      line({**BOOK, "_creationTime": -1}), line({**BOOK, "_creationTime": "0"}),
                      br'{"_id":"same","_creationTime":0,"nested":{"x":1,"\u0078":2}}',
                      br'{"_id":"same","_creationTime":0,"title":"\ud800"}'):
            self.reject(pack({**fixture(), "books/documents.jsonl": value}))
        for value in (b"", b'"invalid"\n', SCHEMA + b"bad", SCHEMA + b'{"x":1,"x":2}'):
            self.reject(pack({**fixture(), "books/generated_schema.jsonl": value}))

    def test_exact_integers_and_representable_fractional_milliseconds(self):
        doc = {**BOOK, "min": -(2**63), "max": 2**63 - 1, "small": 2.0, "int": 2}
        data = pack({**fixture(), "books/documents.jsonl": line(doc)})
        actual = read_snapshot(data, DECLARED)["rows"]["root", "books", "same"]
        self.assertEqual(actual, doc)
        for name in ("min", "max", "small", "int", "_creationTime"):
            self.assertIs(type(actual[name]), type(doc[name]))
        for value in ("9223372036854775808", "-9223372036854775809", "1700000000000.00001",
                      "1e999", "1e-999", "NaN", "Infinity", "-Infinity"):
            entry = b'{"_id":"a","_creationTime":1,"value":' + value.encode() + b'}'
            self.reject(pack({**fixture(), "books/documents.jsonl": entry}), "INVALID_NUMBER")
        entry = line({**BOOK, "_creationTime": 2**53})
        self.reject(pack({**fixture(), "books/documents.jsonl": entry}), "INVALID_DOCUMENT")

    def test_storage_integrity_and_missing_content_type(self):
        for change in ({"size": -1}, {"size": True}, {"size": len(BODY) + 1},
                       {"contentType": 1}, {"internalId": ""}, {"sha256": "secret"},
                       {"sha256": hashlib.sha256(BODY).hexdigest()}, {"unknown": 1}):
            self.reject(pack({**fixture(), "_storage/documents.jsonl": line({**METADATA, **change})}))
        self.reject(pack({**fixture(), "_storage/image.png": BODY[::-1]}), "FILE_MISMATCH")
        altered = {key: v for key, v in METADATA.items() if key != "contentType"}
        data = pack({**fixture(), "_storage/documents.jsonl": line(altered)})
        self.assertNotIn("contentType", read_snapshot(data, DECLARED)["rows"]["root", "_storage", "image"])

    def test_corrupt_or_truncated_archive(self):
        data = pack(fixture(), zipfile.ZIP_STORED)
        for bad in (b"", b"private", data[:-2], data + b"suffix", b"prefix" + data,
                    data.replace(BODY, BODY[::-1]), data.replace(b"README.md", b"private!!", 1)):
            self.reject(bad)
        for index in (6, 8, 14, 18, 22):
            corrupted = bytearray(data)
            corrupted[index] ^= 1
            self.reject(bytes(corrupted), "INVALID_ZIP")

    def test_streamed_data_descriptors(self):
        class NonSeekable(io.BytesIO):
            def seek(self, *args):
                raise io.UnsupportedOperation()

        for compression in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
            output = NonSeekable()
            with zipfile.ZipFile(output, "w", compression=compression) as archive:
                for name, content in fixture().items():
                    archive.writestr(name, content)
            data = output.getvalue()
            self.assertEqual(read_snapshot(data, DECLARED)["files"]["root", "image"], BODY)
            self.reject(data.replace(b"PK\x07\x08", b"bad!", 1), "INVALID_ZIP")

    def test_streamed_zip64_placeholders_require_valid_directory_crc_and_sizes(self):
        class NonSeekable(io.BytesIO):
            def seek(self, *args):
                raise io.UnsupportedOperation()
        output = NonSeekable()
        with zipfile.ZipFile(output, "w") as z:
            for name, content in fixture().items():
                item = zipfile.ZipInfo(name)
                item.extra = struct.pack("<HHQQ", 1, 16, 0, 0)
                z.writestr(item, content, compress_type=zipfile.ZIP_DEFLATED)
        raw = bytearray(output.getvalue())
        with zipfile.ZipFile(io.BytesIO(raw)) as z:
            for entry in z.infolist():
                struct.pack_into("<II", raw, entry.header_offset + 18, 0xffffffff, 0xffffffff)
                descriptor = entry.header_offset + 30 + len(entry.filename) + 20 + entry.compress_size
                struct.pack_into("<II", raw, descriptor + 8, 0xffffffff, 0xffffffff)
        self.reject(bytes(raw), "INVALID_ZIP")
        count, size, offset = struct.unpack_from("<HII", raw, len(raw) - 12)
        record = struct.pack("<4sQHHIIQQQQ", b"PK\x06\x06", 44, 45, 45, 0, 0, count, count, size, offset)
        locator = struct.pack("<4sIQI", b"PK\x06\x07", 0, len(raw) - 22, 1)
        raw[-22:-22] = record + locator
        self.assertEqual(read_snapshot(bytes(raw), DECLARED)["files"]["root", "image"], BODY)
        for pos in (-43, descriptor + 4, descriptor + 8):
            bad = bytearray(raw)
            bad[pos] ^= 1
            self.reject(bytes(bad), "INVALID_ZIP")

    def test_reserved_zip64_header(self):
        output = io.BytesIO()
        with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            for name, content in fixture().items():
                with archive.open(name, "w", force_zip64=True) as member:
                    member.write(content)
        self.assertEqual(read_snapshot(output.getvalue(), DECLARED)["files"]["root", "image"], BODY)

    def test_deflate_must_not_silently_truncate_to_a_valid_prefix(self):
        data = bytearray(pack(fixture()))
        central = data.index(b"PK\x01\x02")
        # Both headers claim a shorter README and give the CRC of its prefix.
        for crc, size in [(14, 22), (central + 16, central + 24)]:
            struct.pack_into("<I", data, crc, zlib.crc32(b"Convex"))
            struct.pack_into("<I", data, size, 6)
        self.reject(bytes(data), "INVALID_ZIP")

    def test_resource_limits(self):
        data = pack(fixture())
        for limit in ("_MAX_ARCHIVE", "_MAX_EXPANDED", "_MAX_MEMBER", "_MAX_LINE", "_MAX_ENTRIES", "_MAX_ROWS"):
            with self.subTest(limit=limit), patch("convex_zip." + limit, 1):
                self.reject(data, "SNAPSHOT_LIMIT")
        bomb = pack({**fixture(), "README.md": b"x" * 200000})
        with patch("convex_zip._MAX_MEMBER", 10000):
            self.reject(bomb, "SNAPSHOT_LIMIT")

    def test_optional_migration_barrier_control_table(self):
        files = fixture()
        barrier = {"_id": "barrier1", "_creationTime": CREATED, "key": "write_barrier", "mode": "sealed", "updatedAt": 1700000000000}
        files["_tables/documents.jsonl"] += line({"name": "migrationBarrier", "id": 10099})
        files["migrationBarrier/documents.jsonl"] = line(barrier)
        files["migrationBarrier/generated_schema.jsonl"] = b'"uniform"\n'
        parsed = read_snapshot(pack(files), DECLARED)
        self.assertEqual(parsed["rows"]["root", "migrationBarrier", "barrier1"], barrier)
        self.assertEqual(parsed["tables"]["root", "migrationBarrier"], 10099)
        # Missing schema or malformed barrier document must fail closed.
        missing_schema = {k: v for k, v in files.items() if k != "migrationBarrier/generated_schema.jsonl"}
        self.reject(pack(missing_schema), "MISSING_ENTRY")
        bad_mode = {**files, "migrationBarrier/documents.jsonl": line({**barrier, "mode": "invalid"})}
        self.reject(pack(bad_mode), "INVALID_DOCUMENT")
        two_rows = {**files, "migrationBarrier/documents.jsonl": line(barrier) + line({**barrier, "_id": "barrier2"})}
        self.reject(pack(two_rows), "INVALID_DOCUMENT")
