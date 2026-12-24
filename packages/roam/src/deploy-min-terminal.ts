import { createConnection } from 'node:net';
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { strictFleetJson } from './strict-json';

type Values = Record<string, string>;
const exactKeys = (value: object, keys: readonly string[]) => Object.keys(value).sort().join(',') === [...keys].sort().join(',');
function check(ok: unknown): asserts ok { if (!ok) throw Error('terminal-unverified'); }
function privateDirectory(path: string): void {
  const st = lstatSync(path);
  if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o7777) !== 0o700 || realpathSync(path) !== path) throw Error('core-unverified');
}
export type TerminalDefinition = { keep: boolean; argv: string[]; cwd: string; restart_env: Values; labels: Values };

export function registryId(address:string):number {
  check(typeof address === "string" && /^t[1-9][0-9bcdfghjkmnpqrstvwxyz]{0,6}$/.test(address));
  let index = Number(address[1])-1, before = 0, width = 9;
  for (const symbol of address.slice(2)) {
    index = 30*index+"0123456789bcdfghjkmnpqrstvwxyz".indexOf(symbol);
    before += width; width *= 30;
  }
  const id = before+index+1;
  check(id<=0xffffffff);
  return id;
}

export function canonicalJson(value:unknown):string {
  if (Array.isArray(value)) return `[${Array.from(value,canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(k =>
    `${JSON.stringify(k)}:${canonicalJson((value as Record<string,unknown>)[k])}`).join(",")}}`;
  check(value === null || typeof value === "boolean" || typeof value === "string" || (Number.isSafeInteger(value) && !Object.is(value,-0)));
  return JSON.stringify(value);
}

const encode = (x: unknown) => Buffer.from(canonicalJson(x));
export function terminalKeep(socket:string,coreId:string,terminal:string,keep:boolean):Promise<unknown> {
  return coreRequest(socket,coreId,'terminal.keep',{terminal,keep});
}

export function replayTerminal(socket:string,coreId:string,record:TerminalDefinition):Promise<unknown> {
  const {argv,cwd,labels,keep,restart_env:env}=record;
  return coreRequest(socket,coreId,'terminal.run',{argv,cwd,labels,keep,env,no_parent:true,no_notify:true,outlive_parent:true});
}

async function coreRequest(socket:string, coreId:string, method:"events.subscribe"|"server.status"|"terminal.keep"|"terminal.run", params:Record<string,unknown>, beforeSend?:()=>void):Promise<unknown> {
  const terminal = method === "terminal.keep";
  if (!isAbsolute(socket) || resolve(socket) !== socket || realpathSync(socket) !== socket || typeof coreId !== 'string' || !coreId || coreId.length > 4096 || /[\u0000-\u001f\u007f]/.test(coreId) || !params || typeof params !== "object" || Array.isArray(params) ||
      terminal && (!exactKeys(params,["terminal","keep"]) || typeof params.terminal !== "string" || !registryId(params.terminal) || typeof params.keep !== "boolean") ||
      !terminal && method!=="terminal.run" && Object.keys(params).length !== 0) throw Error("core-unverified");
  privateDirectory(dirname(socket));
  const before = lstatSync(socket);
  if (!before.isSocket() || before.isSymbolicLink() || before.uid !== process.getuid?.()) throw Error("core-unverified");
  const sameSocket = () => {
    privateDirectory(dirname(socket));
    const after = lstatSync(socket);
    return after.isSocket() && after.uid === before.uid && after.dev === before.dev && after.ino === before.ino && realpathSync(socket) === socket;
  };
  return new Promise((resolveResult,reject) => {
    const connection = createConnection({path:socket});
    let completed = false, stage = 0;
    let pending:Buffer = Buffer.alloc(0);
    let deadline:ReturnType<typeof setTimeout>;
    const finish = (error?:Error, result?:unknown) => {
      if (completed) return;
      completed = true; clearTimeout(deadline); connection.destroy();
      if (error) reject(error); else resolveResult(result);
    };
    deadline = setTimeout(() => finish(Error("core-unavailable")),5000);
    connection.on("error",() => finish(Error("core-unavailable")));
    connection.on("end",() => finish(Error("core-unavailable")));
    connection.on("connect",() => {
      try {
        if (!sameSocket()) return finish(Error("core-drift"));
        connection.write(JSON.stringify({jsonrpc:"2.0",id:1,method:"hello",params:{generation:1,framed:false,features:[]}})+"\n");
      } catch { finish(Error("core-unavailable")); }
    });
    connection.on("data",(chunk:Buffer) => {
      try {
        pending = Buffer.concat([pending,chunk]);
        if (pending.length > 1024*1024) return finish(Error("core-reply-too-large"));
        while (!completed) {
          const end = pending.indexOf(10);
          if (end < 0) return;
          const bytes = pending.subarray(0,end); pending = pending.subarray(end+1);
          const reply = strictFleetJson(bytes) as {jsonrpc?:unknown;id?:unknown;result?:unknown;error?:unknown};
          if (!reply || reply.jsonrpc !== "2.0" || reply.id !== stage+1 || Object.hasOwn(reply,"error") || !Object.hasOwn(reply,"result")) return finish(Error("core-reply-invalid" + (reply && Object.hasOwn(reply,"error") ? `: ${JSON.stringify(reply.error).slice(0,300)}` : "")));
          if (stage === 0) {
            const hello = reply.result as {generation?:unknown;core?:{id?:unknown};methods?:unknown;framed?:unknown};
            if (!hello || hello.generation !== 1 || hello.core?.id !== coreId || !Array.isArray(hello.methods) || !hello.methods.includes(method) || hello.framed !== false || !sameSocket()) return finish(Error("core-drift"));
            stage = 1;
            beforeSend?.();
            connection.write(JSON.stringify({jsonrpc:"2.0",id:2,method,params})+"\n");
          } else {
            if (!sameSocket()) return finish(Error("core-drift"));
            return finish(undefined,reply.result);
          }
        }
      } catch { finish(Error("core-reply-invalid")); }
    });
  });
}

export function definition(raw:unknown):TerminalDefinition {
  const t=raw as TerminalDefinition & {state:string;line?:unknown};
  check(t && t.state==='live' && typeof t.keep==='boolean' && t.line==null && Array.isArray(t.argv) && t.argv.length>0 && t.argv.length<=1024 &&
    t.argv.every(arg=>typeof arg==='string' && !arg.includes('\0')) && typeof t.cwd==='string' && isAbsolute(t.cwd) && values(t.labels));
  // Herdr omits an empty restart_env on the wire.
  const env=Object.hasOwn(t,'restart_env')?t.restart_env:{};
  check(values(env) && Object.keys(env).every(k=>!k.includes('=')));
  const record={keep:t.keep,argv:t.argv,cwd:t.cwd,labels:t.labels,restart_env:env};
  check(encode(record).length<=65536);
  return structuredClone(record);
}

function values(v:unknown):v is Values {
  return !!v && typeof v==='object' && !Array.isArray(v) && Object.entries(v).every(([k,x])=>k && !k.includes('\0') && typeof x==='string' && !x.includes('\0'));
}

