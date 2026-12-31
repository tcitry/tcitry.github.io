"""Bounded, offline reader for one Convex snapshot with file storage.

Layout: get-convex/convex-backend 4a4efc084a6d42b75f43127bdf138a03dc7bb323,
crates/exports/src/{lib,export_storage}.rs. Never extract paths to disk.
Only the "uniform" schema header is supported. Preserve all JSONL overrides
verbatim for downstream decoding. Older schema versions require explicit review.
"""

import base64
import hashlib
import io
import json
import math
import re
import stat
import struct
import zipfile
import zlib
from decimal import Decimal

_MIB = 1 << 20
_MAX_ARCHIVE = 128 * _MIB
_MAX_EXPANDED = 256 * _MIB
_MAX_MEMBER = 64 * _MIB
_MAX_LINE = 4 * _MIB
_MAX_ENTRIES = 10000
_MAX_ROWS = 250000
_MAX_SAFE = 2**53 - 1
_NAME = re.compile(r"[A-Za-z][A-Za-z0-9_]{0,127}")
_ID = re.compile(r"[a-zA-Z0-9_-]{1,256}")
_BLOB = re.compile(r"([a-zA-Z0-9_-]{1,256})(?:\.[a-zA-Z0-9_+-]{1,32})?")


class _Invalid(Exception):
    pass


def _require(ok, code):
    if not ok:
        raise _Invalid(code)


def _pairs(items):
    result = {}
    for key, value in items:
        _require(key not in result, "DUPLICATE_JSON_KEY")
        result[key] = value
    return result


def _integer(raw):
    # Keep exact Int64 values, including those outside the JS safe range.
    _require(len(raw) <= 20, "INVALID_NUMBER")
    number = int(raw)
    _require(-(2**63) <= number < 2**63, "INVALID_NUMBER")
    return number


def _float(raw):
    # Reject rounding, overflow and underflow instead of silently changing an ID,
    # timestamp or value while converting the exported decimal to a double.
    _require(len(raw) <= 64, "INVALID_NUMBER")
    number = float(raw)
    _require(math.isfinite(number) and Decimal(str(number)) == Decimal(raw), "INVALID_NUMBER")
    _require(not number.is_integer() or abs(number) <= _MAX_SAFE, "INVALID_NUMBER")
    return number


def _lines(content):
    source = io.BytesIO(content)
    while True:
        line = source.readline(_MAX_LINE + 1)
        if not line:
            return
        _require(len(line) <= _MAX_LINE, "SNAPSHOT_LIMIT")
        try:
            value = json.loads(line.decode("utf-8"), object_pairs_hook=_pairs,
                               parse_int=_integer, parse_float=_float, parse_constant=_float)
            # json.loads accepts isolated UTF-16 surrogates in escaped strings.
            json.dumps(value, ensure_ascii=False, allow_nan=False).encode("utf-8")
        except (ValueError, RecursionError):
            raise _Invalid("INVALID_JSONL") from None
        yield value


_OPTIONAL_CONTROL = {("root", "migrationBarrier")}


def _layout(declared):
    _require(type(declared) is dict and "root" in declared, "INVALID_DECLARATION")
    paths = {"README.md": ("root", "", "readme")}
    optional = {}
    storage = {}
    for group, tables in declared.items():
        _require(type(group) is str and _NAME.fullmatch(group), "INVALID_DECLARATION")
        _require(type(tables) is list and all(type(t) is str and _NAME.fullmatch(t) for t in tables)
                 and len(set(tables)) == len(tables), "INVALID_DECLARATION")
        prefix = "" if group == "root" else "_components/" + group + "/"
        paths[prefix + "_tables/documents.jsonl"] = (group, "", "tables")
        storage[prefix + "_storage"] = group
        paths[prefix + "_storage/documents.jsonl"] = (group, "_storage", "rows")
        for table in tables:
            folder = prefix + table + "/"
            paths[folder + "documents.jsonl"] = (group, table, "rows")
            paths[folder + "generated_schema.jsonl"] = (group, table, "schema")
        for opt_group, opt_table in _OPTIONAL_CONTROL:
            if opt_group == group and opt_table not in tables:
                folder = prefix + opt_table + "/"
                optional[folder + "documents.jsonl"] = (group, opt_table, "rows")
                optional[folder + "generated_schema.jsonl"] = (group, opt_table, "schema")
    return paths, optional, storage


def _check_member(data, entry, end):
    # Python 3.9 ZipFile reads sizes from the central directory. Check that
    # adjacent entries do not overlap or hide bytes, including streaming ZIPs
    # which write CRC and sizes in a descriptor following the compressed data.
    header = struct.unpack_from("<4s5H3I2H", data, entry.header_offset)
    magic, _, flags, method, _, _, crc, packed, raw, name_len, extra_len = header
    _require(magic == b"PK\x03\x04" and flags == entry.flag_bits and method == entry.compress_type,
             "INVALID_ZIP")
    _require(method != zipfile.ZIP_STORED or entry.compress_size == entry.file_size, "INVALID_ZIP")
    name = entry.header_offset + 30
    _require(data[name:name + name_len] == entry.filename.encode("ascii"), "INVALID_ZIP")
    payload = name + name_len + extra_len
    start = payload + entry.compress_size
    expected = (entry.CRC, entry.compress_size, entry.file_size)
    if flags & 8:
        length = end - start
        if length in (16, 24):
            _require(data[start:start + 4] == b"PK\x07\x08", "INVALID_ZIP")
            start += 4
        _require(end - start in (12, 20), "INVALID_ZIP")
        fmt = "<III" if end - start == 12 else "<IQQ"
        actual = struct.unpack_from(fmt, data, start)
        # The streaming exporter reserves a ZIP64 extra field and leaves both
        # 32-bit sizes as sentinels in the descriptor. The central directory
        # carries the lengths. Still verify the CRC and exact deflate boundary.
        if actual != expected:
            _require(packed == raw == 0xFFFFFFFF and extra_len == 20 and
                     actual == (entry.CRC, 0xFFFFFFFF, 0xFFFFFFFF) and
                     struct.unpack_from("<HHQQ", data, name + name_len) == (1, 16, 0, 0)
                     and data[-42:-38] == b"PK\x06\x07", "INVALID_ZIP")
    else:
        # A writer can reserve ZIP64 sizes even for a small file.
        if packed == raw == 0xFFFFFFFF:
            _require(extra_len >= 20, "INVALID_ZIP")
            tag, length, raw, packed = struct.unpack_from("<HHQQ", data, name + name_len)
            _require(tag == 1 and length == 16, "INVALID_ZIP")
        _require(start == end and (crc, packed, raw) == expected, "INVALID_ZIP")
    return payload


def _inflate(data, entry, payload):
    # ZipExtFile on Python 3.9 truncates to the declared size. Bound expansion
    # one byte beyond it and require the stream to end at exactly that point.
    packed = memoryview(data)[payload:payload + entry.compress_size]
    if entry.compress_type == zipfile.ZIP_DEFLATED:
        decoder = zlib.decompressobj(-zlib.MAX_WBITS)
        body = decoder.decompress(packed, entry.file_size + 1)
        _require(decoder.eof and not decoder.unused_data, "INVALID_ZIP")
    else:
        body = bytes(packed)
    _require(len(body) == entry.file_size and zlib.crc32(body) == entry.CRC, "INVALID_ZIP")
    return body


def _members(data):
    _require(type(data) is bytes and len(data) <= _MAX_ARCHIVE, "SNAPSHOT_LIMIT")
    # Exports have no ZIP comment, prepended payload or trailing bytes. Bound
    # directory size before ZipFile constructs a ZipInfo per entry.
    _require(data.startswith(b"PK\x03\x04") and data[-22:-18] == b"PK\x05\x06", "INVALID_ZIP")
    disk, start, local, count, size, offset, comment = struct.unpack_from("<4H2IH", data, len(data) - 18)
    _require(disk == start == comment == 0 and local == count, "INVALID_ZIP")
    _require(count <= _MAX_ENTRIES and size <= 4 * _MIB, "SNAPSHOT_LIMIT")
    if data[-42:-38] == b"PK\x06\x07":
        locator_disk, record, disks = struct.unpack_from("<IQI", data, len(data) - 38)
        _require((locator_disk, disks) == (0, 1) and offset + size == record == len(data) - 98,
                 "INVALID_ZIP")
        header = struct.unpack_from("<4sQHHIIQQQQ", data, record)
        _require(header[:2] == (b"PK\x06\x06", 44) and header[4:] == (0, 0, count, count, size, offset),
                 "INVALID_ZIP")
    else:
        _require(offset + size == len(data) - 22, "INVALID_ZIP")
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        entries = sorted(archive.infolist(), key=lambda item: item.header_offset)
        _require(len(entries) == count and archive.start_dir == offset, "INVALID_ZIP")
        _require(entries and entries[0].header_offset == 0, "INVALID_ZIP")
        names = set()
        payloads = []
        expanded = 0
        for index, entry in enumerate(entries):
            name = entry.orig_filename
            _require(name == entry.filename and name.isascii() and "\\" not in name and
                     all(part not in ("", ".", "..") for part in name.split("/")), "INVALID_PATH")
            _require(name not in names, "DUPLICATE_ENTRY")
            names.add(name)
            _require(stat.S_IFMT(entry.external_attr >> 16) in (0, stat.S_IFREG)
                     and entry.flag_bits & ~0x80E == 0
                     and entry.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED), "INVALID_ZIP")
            expanded += entry.file_size
            _require(entry.file_size <= _MAX_MEMBER and expanded <= _MAX_EXPANDED, "SNAPSHOT_LIMIT")
            end = entries[index + 1].header_offset if index + 1 < count else archive.start_dir
            payloads.append(_check_member(data, entry, end))
        for entry, payload in zip(entries, payloads):
            yield entry.filename, _inflate(data, entry, payload)


def _table_numbers(result, group, content, declared):
    numbers = set()
    required_seen = 0
    for item in _lines(content):
        _require(type(item) is dict and set(item) == {"name", "id"}, "INVALID_TABLE")
        table, number = item["name"], item["id"]
        is_declared = table in declared[group]
        is_optional = (group, table) in _OPTIONAL_CONTROL
        _require((is_declared or is_optional) and type(number) is int and 0 < number < 2**32, "INVALID_TABLE")
        _require((group, table) not in result and number not in numbers, "DUPLICATE_TABLE")
        numbers.add(number)
        result[group, table] = number
        if is_declared:
            required_seen += 1
    _require(required_seen == len(declared[group]), "MISSING_TABLE")


def _documents(rows, group, table, content):
    for row in _lines(content):
        _require(len(rows) < _MAX_ROWS, "SNAPSHOT_LIMIT")
        _require(type(row) is dict, "INVALID_DOCUMENT")
        doc_id, created = row.get("_id"), row.get("_creationTime")
        _require(type(doc_id) is str and _ID.fullmatch(doc_id)
                 and type(created) in (int, float) and 0 <= created <= _MAX_SAFE, "INVALID_DOCUMENT")
        key = group, table, doc_id
        _require(key not in rows, "DUPLICATE_DOCUMENT")
        rows[key] = row


def _verify_files(rows, files):
    seen = set()
    for (group, table, doc_id), row in rows.items():
        if table != "_storage":
            continue
        key = group, doc_id
        _require(set(row) <= {"_id", "_creationTime", "sha256", "size", "contentType", "internalId"}
                 and type(row.get("internalId")) is str and row["internalId"].strip()
                 and type(row.get("size")) is int and row["size"] >= 0
                 and (row.get("contentType") is None or type(row["contentType"]) is str),
                 "INVALID_STORAGE")
        _require(key in files, "MISSING_FILE")
        blob = files[key]
        digest = base64.b64encode(hashlib.sha256(blob).digest()).decode("ascii")
        _require(len(blob) == row["size"] and digest == row.get("sha256"), "FILE_MISMATCH")
        seen.add(key)
    _require(seen == files.keys(), "UNEXPECTED_FILE")


def _verify_control(rows):
    barriers = [row for (group, table, _), row in rows.items() if (group, table) == ("root", "migrationBarrier")]
    _require(len(barriers) <= 1, "INVALID_DOCUMENT")
    for row in barriers:
        _require(set(row) <= {"_id", "_creationTime", "key", "mode", "updatedAt", "reason"}
                 and row.get("key") == "write_barrier"
                 and row.get("mode") in ("open", "draining", "sealed")
                 and type(row.get("updatedAt")) in (int, float)
                 and (row.get("reason") is None or type(row.get("reason")) is str),
                 "INVALID_DOCUMENT")


def _parse(data, declared):
    paths, optional, storage = _layout(declared)
    rows, files, schemas, tables = {}, {}, {}, {}
    seen_optional = set()
    for name, content in _members(data):
        item = paths.pop(name, None)
        if item is None:
            item = optional.pop(name, None)
            if item is not None:
                seen_optional.add((item[0], item[1], item[2]))
        if item is None:
            folder, _, basename = name.rpartition("/")
            match = _BLOB.fullmatch(basename)
            _require(folder in storage and match, "UNEXPECTED_ENTRY")
            key = storage[folder], match.group(1)
            _require(key not in files, "DUPLICATE_FILE")
            files[key] = content
            continue
        group, table, kind = item
        if kind == "readme":
            _require(content.decode("utf-8").strip(), "INVALID_README")
        elif kind == "tables":
            _table_numbers(tables, group, content, declared)
        elif kind == "schema":
            lines = _lines(content)
            _require(next(lines, None) == "uniform", "INVALID_SCHEMA")
            for _ in lines:
                pass
            schemas[group, table] = content
        else:
            _documents(rows, group, table, content)
    _require(not paths, "MISSING_ENTRY")
    for opt_group, opt_table in _OPTIONAL_CONTROL:
        in_tables = (opt_group, opt_table) in tables
        has_rows = (opt_group, opt_table, "rows") in seen_optional
        has_schema = (opt_group, opt_table, "schema") in seen_optional
        _require(in_tables == has_rows == has_schema, "MISSING_ENTRY")
    _verify_files(rows, files)
    _verify_control(rows)
    return {"rows": rows, "files": files, "schemas": schemas, "tables": tables}


def read_snapshot(data: bytes, declared: dict) -> dict:
    """Return validated records only after the entire archive reconciles."""
    try:
        return _parse(data, declared)
    except _Invalid as exc:
        code = exc.args[0]
    except Exception:
        # ZIP, decompressor and Unicode exceptions can include data or filenames.
        code = "INVALID_ZIP"
    raise ValueError(code)
