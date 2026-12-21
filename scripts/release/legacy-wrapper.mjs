import {createHash} from 'node:crypto';
import {lstatSync,readFileSync,realpathSync} from 'node:fs';
import {fileURLToPath,pathToFileURL} from 'node:url';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
function check(value){if(!value) throw Error('legacy-launch-denied');}
function read(path,limit){
  const st=lstatSync(path);
  check(realpathSync(path)===path && st.isFile() && st.nlink===1 && st.uid===process.getuid?.() && !(st.mode&0o7022) && st.size>0 && st.size<=limit);
  return readFileSync(path);
}
export default async function guarded(pi){
  const file=process.env.SPIDER_DEPLOY_LAUNCH_FILE;
  delete process.env.SPIDER_DEPLOY_LAUNCH_FILE;
  check(file);
  const shim=fileURLToPath(import.meta.url),binding=`${shim}.binding.json`;
  const raw=read(binding,4*1024*1024),pin=JSON.parse(raw.toString('utf8'));
  check((lstatSync(binding).mode&0o777)===0o600 && hash(read(shim,256*1024))===pin.wrapper && hash(readFileSync(process.execPath))===pin.node);
  const argv=process.argv.slice(2),index=argv.indexOf('--session');
  check(index>=0 && argv.lastIndexOf('--session')===index && !argv.some(v=>v.startsWith('--session=')));
  const matches=pin.sessions.filter(s=>s.file===argv[index+1] && s.cwd===process.cwd());
  check(matches.length===1 && realpathSync(matches[0].file)===matches[0].file);
  check(hash(read(pin.helper,4*1024*1024))===pin.helperSha256);
  const {bindLegacyFile}=await import(pathToFileURL(pin.helper).href);
  await bindLegacyFile(pin.root,matches[0].id,file,pin.run,pin.generation);
  check(read(binding,4*1024*1024).equals(raw) && hash(read(pin.bundle,128*1024*1024))===pin.sha256);
  const extension=await import(pathToFileURL(pin.bundle).href);
  check(typeof extension.default==='function');
  return extension.default(pi);
}
