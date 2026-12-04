// SDK 自带的 shrinkwrap 忽略项目的 override；安装后用项目锁定的修复包替换唯一已知旧副本。
// 不改 SDK 代码、其他依赖或运行状态；版本不符合预期时拒绝安装，避免静默扩大修补范围。
import {readFile,cp,rename,rm,lstat} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
const root=fileURLToPath(new URL('../node_modules/',import.meta.url));
const source=join(root,'brace-expansion'),sdk=join(root,'@earendil-works/pi-coding-agent');
const target=join(sdk,'node_modules/brace-expansion');
const metadata=async path=>JSON.parse(await readFile(join(path,'package.json'),'utf8'));
if((await metadata(sdk)).version!=='0.87.0')throw new Error('SDK 版本已改变，请重新评估定向依赖修补。');
if((await metadata(source)).version!=='5.0.12')throw new Error("项目未安装锁定的括号展开修复版本。");
const current=await metadata(target);
if(!['5.0.9','5.0.12'].includes(current.version))throw new Error('SDK 内部依赖版本不符，拒绝覆盖。');
if((await lstat(source)).isSymbolicLink()||(await lstat(target)).isSymbolicLink())throw new Error('依赖目录不能使用符号链接。');
const temporary=target+'.'+randomUUID(),backup=temporary+'.original';let moved=false;
try{
  await cp(source,temporary,{recursive:true,errorOnExist:true,force:false});
  await rename(target,backup);moved=true;
  await rename(temporary,target);moved=false;
  await rm(backup,{recursive:true});
}catch(error){if(moved)await rename(backup,target);throw error;}
finally{await rm(temporary,{recursive:true,force:true});}
console.log('已核验 SDK 使用 brace-expansion 5.0.12；未修改 SDK 代码。');
