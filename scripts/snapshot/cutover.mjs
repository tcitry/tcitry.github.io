// Offline rehearsal. An immutable new generation is built from S0 and the
// exact S1 difference. Neither the old writer nor a live target is patched.
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {isDeepStrictEqual} from 'node:util';

export const digest = value => createHash('sha256').update(value).digest('hex');
const check = value => { if (!value) throw Error('CUTOVER_MISMATCH'); };

function records(rows, objects) {
  const result=new Map();
  for (const item of rows) {
    const {key,body}=item;
    check(typeof key==='string' && typeof body==='string' && !result.has(key));
    if (objects) {
      const bytes=Buffer.from(body,'base64');
      check(/^[a-f0-9]{64}$/.test(key) && bytes.toString('base64')===body && digest(bytes)===item.digest);
    } else {
      const parts=JSON.parse(key);
      check(Array.isArray(parts) && parts.length===3 && JSON.stringify(parts)===key);
    }
    result.set(key,item);
  }
  return result;
}

export function image(entries,objects) {
  const sorted=rows=>[...rows].sort((a,b)=>a.key<b.key?-1:Number(a.key>b.key));
  const rows=sorted([...records(entries,false).values()]);
  const blobs=sorted([...records(objects,true).values()]);
  const revision=digest(JSON.stringify([rows.map(x=>[x.key,digest(x.body)]),blobs.map(x=>[x.key,x.digest])]));
  return {revision,entries:rows,objects:blobs};
}

export function difference(first,last) {
  const patch={base:first.revision,revision:last.revision};
  for(const name of ['entries','objects']) {
    const before=records(first[name],name==='objects'), after=records(last[name],name==='objects');
    const added=[],changed=[],removed=[];
    for(const [k,row] of after) {
      if(!before.has(k)) added.push(row);
      else if(!isDeepStrictEqual(row,before.get(k))) changed.push(row);
    }
    for(const key of before.keys()) if(!after.has(key)) removed.push(key);
    patch[name]={added,changed,removed};
  }
  return patch;
}

export function replay(first,patch) {
  check(first.revision===patch.base && image(first.entries,first.objects).revision===patch.base);
  function apply(name) {
    const rows=records(first[name],name==='objects');
    const {added,changed,removed}=patch[name];
    const seen=new Set();
    for (const key of removed) { check(rows.delete(key)); seen.add(key); }
    for (const [items,existing] of [[added,false],[changed,true]]) {
      for (const item of items) {
        check(!seen.has(item.key) && rows.has(item.key)===existing);
        seen.add(item.key);
        rows.set(item.key,item);
      }
    }
    return [...rows.values()];
  }
  const rebuilt=image(apply('entries'),apply('objects'));
  check(rebuilt.revision===patch.revision);
  return rebuilt;
}

// An in-memory source replica with durable transaction semantics. The old
// tab and the admitted operation use the same gate inside their transaction.
export function sourceReplica(initial) {
  const db=new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE source(k TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE gate(mode TEXT NOT NULL);
    INSERT INTO gate VALUES('open');
    CREATE TABLE admitted(id TEXT PRIMARY KEY);
    CREATE TRIGGER stop_admission BEFORE INSERT ON admitted
      WHEN (SELECT mode FROM gate)<>'open' BEGIN SELECT RAISE(ABORT,'FROZEN'); END;`);
  const insert=db.prepare('INSERT INTO source VALUES(?,?)');
  for(const {key,body} of initial.entries) insert.run(key,body);
  const mode=()=>db.prepare('SELECT mode FROM gate').get().mode;
  const tx=fn=>{
    db.exec('BEGIN IMMEDIATE');
    try { fn(); db.exec('COMMIT'); } catch(error) { db.exec('ROLLBACK'); throw error; }
  };
  const read=()=>image(db.prepare('SELECT k AS key,body FROM source').all().map(({key,body})=>({key,body})),initial.objects);
  return {
    close:()=>db.close(),
    admit:id=>db.prepare('INSERT INTO admitted VALUES(?)').run(id),
    freeze:()=>check(db.prepare("UPDATE gate SET mode='draining' WHERE mode='open'").run().changes===1),
    settle:(id,changes)=>tx(()=>{
      check(mode()!=='sealed' && db.prepare('DELETE FROM admitted WHERE id=?').run(id).changes===1);
      for(const {key,body} of changes) {
        if(body===null) check(db.prepare('DELETE FROM source WHERE k=?').run(key).changes===1);
        else db.prepare('INSERT INTO source VALUES(?,?) ON CONFLICT(k) DO UPDATE SET body=excluded.body').run(key,body);
      }
    }),
    seal:()=>check(db.prepare("UPDATE gate SET mode='sealed' WHERE mode='draining' AND NOT EXISTS(SELECT 1 FROM admitted)").run().changes===1),
    read,
    resume:revision=>tx(()=>{
      check(read().revision===revision);
      check(db.prepare("UPDATE gate SET mode='open' WHERE mode='sealed'").run().changes===1);
    }),
    optOut:(key,token,category)=>tx(()=>{
      check(mode()==='sealed' && category==='commentReply');
      const row=JSON.parse(db.prepare('SELECT body FROM source WHERE k=?').get(key).body);
      check(JSON.parse(key)[1]==='emailPreferences' && row.unsubscribeToken===token);
      row.commentReply=false;
      db.prepare('UPDATE source SET body=? WHERE k=?').run(JSON.stringify(row),key);
    }),
  };
}
