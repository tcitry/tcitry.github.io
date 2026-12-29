"""Lossless in-memory inspection. No file paths, console output or service clients."""
import base64
import hashlib
import json
import re

from convex_zip import read_snapshot
from relations import validate_relations

VERSION = 1


def canonical(value):
    # Keep JSON integers (including Int64), floats, absent fields and null distinct.
    return json.dumps(value, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(',', ':'))


def sha(data):
    return hashlib.sha256(data).hexdigest()


def encoded(data):
    return base64.b64encode(data).decode('ascii')


def digest_set(values):
    digest = hashlib.sha256()
    for key, value in sorted(values.items()):
        digest.update(canonical([key, value]).encode('utf8') + b'\n')
    return digest.hexdigest()


class Archive:
    def __init__(self, data, declared, batch):
        if not isinstance(batch, str) or not re.fullmatch(r'[a-z0-9][a-z0-9-]{0,47}', batch):
            raise ValueError('INVALID_BATCH')
        self.batch = batch
        self.source = sha(data)
        snapshot = read_snapshot(data, declared)
        self.tables = snapshot['tables']
        self.rows = snapshot['rows']
        self.references = validate_relations(self.rows)
        self.files = snapshot['files']
        self.schemas = snapshot['schemas']
        self.records = {key: canonical(row) for key, row in self.rows.items()}
        self.hashes = {key: sha(body.encode('utf8')) for key, body in self.records.items()}
        self.file_hashes = {key: sha(body) for key, body in self.files.items()}
        self.all_tables = sorted(list(self.tables) + [(group, '_storage') for group in declared])

    def summary(self):
        tables = {}
        for group, table in self.all_tables:
            values = {key: h for key, h in self.hashes.items() if key[:2] == (group, table)}
            tables[group + '.' + table] = {'count': len(values), 'digest': digest_set(values)}
        return dict(batch=self.batch, version=VERSION, sourceHash=self.source,
                    tables=tables, rows=len(self.rows), references=self.references,
                    files=len(self.files), fileBytes=sum(map(len, self.files.values())),
                    fileDigest=digest_set(self.file_hashes), fieldDigest=digest_set(self.hashes))

    def entries(self):
        # Reserved metadata keys cannot collide with user tables. Files are kept
        # separately in private object storage, cross-checked via _storage rows.
        entries = dict(self.records)
        for (group, table), number in self.tables.items():
            entries[group, '_tables', table] = canonical(number)
            entries[group, '_schema', table] = encoded(self.schemas[group, table])
        return dict(batch=self.batch, version=VERSION, sourceHash=self.source,
                    entries=[dict(key=canonical(key), body=value) for key, value in sorted(entries.items())])

    def objects(self):
        return [dict(key=sha(canonical(key).encode('utf8')), digest=self.file_hashes[key],
                     body=encoded(data)) for key, data in sorted(self.files.items())]


def compare(before, after):
    if before.batch == after.batch or before.tables != after.tables or before.all_tables != after.all_tables:
        raise ValueError('INCOMPATIBLE_SNAPSHOT')
    # Both key sets are complete and independently validated. Do not infer
    # deletions from timestamps or use a missing table as a deletion signal.
    old, new = before.hashes, after.hashes
    inserted = new.keys() - old.keys()
    removed = old.keys() - new.keys()
    shared = old.keys() & new.keys()
    if any(before.rows[k]['_creationTime'] != after.rows[k]['_creationTime'] for k in shared):
        raise ValueError('REUSED_ID')
    for key in shared:
        if key[:2] == ('root', 'comments') and 'deletedAt' in before.rows[key]:
            if after.rows[key].get('deletedAt') != before.rows[key]['deletedAt']:
                raise ValueError('TOMBSTONE_CHANGED')
    if any(before.file_hashes[k] != after.file_hashes[k]
           for k in before.files.keys() & after.files.keys()):
        raise ValueError('REPLACED_STORAGE_OBJECT')
    changed = {k for k in shared if old[k] != new[k]}
    buckets = {'added': inserted, 'hardDeleted': removed, 'changed': changed,
               'unchanged': shared - changed}
    by_table = {g + '.' + t: dict.fromkeys(buckets, 0) for g, t in before.all_tables}
    for category, keys in buckets.items():
        for group, table, _ in keys:
            by_table[group + '.' + table][category] += 1
    # Build the new generation separately. A failed or reversed run never
    # deletes the previous generation or mutates an online database.
    rebuilt = {k: v for k, v in before.records.items() if k not in removed}
    rebuilt.update({k: after.records[k] for k in inserted | changed})
    if rebuilt != after.records:
        raise ValueError('DIFF_MISMATCH')
    return dict(tables=by_table, **{category: len(keys) for category, keys in buckets.items()},
                schemasChanged=sum(before.schemas[k] != after.schemas[k] for k in before.schemas),
                filesAdded=len(after.files.keys() - before.files.keys()),
                filesRemoved=len(before.files.keys() - after.files.keys()))
