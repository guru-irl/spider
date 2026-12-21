import {createHash} from 'node:crypto';
import { lstatSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

export type StreamDigests={changesSha256:string;cursorsSha256:string;originsSha256:string;receiptsSha256:string;historySha256:string};

/** The neutral v14 bundle may not import the successor codec or its database runtime. */
export function streamDigests(machine:string,store:{key:unknown;stream:unknown;head:unknown;
  changes:readonly Record<string,unknown>[];receipts:readonly Record<string,unknown>[];cursors:readonly unknown[]}):StreamDigests {
  const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value,(_,row)=>
    row && typeof row==='object' && !Array.isArray(row)?Object.fromEntries(Object.keys(row).sort().map(key=>[key,row[key]])):row)).digest('hex');
  const {key,stream,head,changes,receipts,cursors}=store;
  const origins=changes.map(row=>[row.change_id,row.origin_machine,row.origin_stream]);
  const hashes={changesSha256:digest(changes),cursorsSha256:digest(cursors),originsSha256:digest(origins),receiptsSha256:digest(receipts)};
  return {...hashes,historySha256:digest({machine,key,stream,head,...hashes})};
}

function stamp(file:string) {
  const dir=lstatSync(dirname(file)), st=lstatSync(file,{bigint:true});
  if (!dir.isDirectory() || (dir.mode & 0o7777)!==0o700 || dir.uid!==process.getuid?.() ||
      !st.isFile() || realpathSync(file)!==file || st.uid!==BigInt(dir.uid) || st.nlink!==1n ||
      (st.mode & 0o7777n)!==0o600n || st.size<100n || st.size>256n*1024n*1024n ||
      ["-wal","-shm","-journal"].some(suffix=>lstatSync(file+suffix,{throwIfNoEntry:false})))
    throw Error("delivery-copy-invalid");
  return `${st.dev}:${st.ino}:${st.size}:${st.ctimeNs}`;
}

/** Called in the neutral helper, on a private copy of a settled database. */
export function readV14Stream(file:string,machine:string):Record<string,unknown>|null {
  const before=stamp(file), uri=pathToFileURL(file);
  uri.searchParams.set("immutable","1");
  const db=new DatabaseSync(uri.href,{readOnly:true});
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN");
    const tables=db.prepare("SELECT name,type FROM sqlite_schema WHERE name IN ('roam_meta','roam_changes','roam_cursors','roam_receipts')").all();
    if (!tables.length) return null;
    if (tables.length!==4 || tables.some(t=>t.type!=="table") || db.prepare("PRAGMA user_version").get()?.user_version!==14)
      throw Error("delivery-schema-invalid");
    const meta=db.prepare("SELECT id,machine_id,stream_id,store_key FROM roam_meta LIMIT 2").all();
    if (meta.length!==1 || meta[0].id!==1 || meta[0].machine_id!==machine) throw Error("delivery-store-invalid");
    const {store_key:key,stream_id:stream}=meta[0];
    if (key===null) return null;
    const changes=db.prepare("SELECT * FROM roam_changes ORDER BY seq LIMIT 1000001").all();
    const receipts=db.prepare("SELECT * FROM roam_receipts ORDER BY peer_machine,peer_stream,after_seq,batch_id LIMIT 1000001").all();
    const cursors=db.prepare("SELECT peer_machine AS sender,peer_stream AS stream,last_seq AS through FROM roam_cursors ORDER BY peer_machine,peer_stream LIMIT 20001").all();
    if (changes.length>1000000 || receipts.length>1000000 || cursors.length>20000) throw Error("delivery-limit");
    const store={key,stream,head:changes.at(-1)?.seq ?? 0,changes,receipts,cursors};
    return {...store,digests:streamDigests(machine,store)};
  } finally {
    db.close();
    if (stamp(file)!==before) throw Error("delivery-copy-changed");
  }
}
