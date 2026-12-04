// 先完整校验并提取附件，再原子保存；客户端只持有随机标识，不能指定服务程序的文件路径。
import {mkdir,writeFile,rename,rm,open,realpath,lstat} from 'node:fs/promises';
import {constants} from 'node:fs';
import {join,extname} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {Worker} from 'node:worker_threads';
export const ATTACHMENT_LIMITS={maxFiles:4,maxBytes:4*1024*1024,maxTextBytes:96_000,extensions:['.pdf','.md','.txt','.csv','.json']};
export const validId=value=>typeof value==='string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
export class AttachmentError extends Error{constructor(status,message){super(message);this.status=status;}}
const sha=value=>createHash('sha256').update(value).digest('hex');
export const attachmentInfo=value=>({id:value.id,name:value.name,bytes:value.bytes,sha256:value.sha256,pages:value.pages.length,createdAt:value.createdAt});
async function pdfPages(bytes){
  return new Promise((resolve,reject)=>{
    const worker=new Worker(new URL('./runtime/attachment-worker.mjs',import.meta.url),{workerData:{bytes,maxTextBytes:ATTACHMENT_LIMITS.maxTextBytes},resourceLimits:{maxOldGenerationSizeMb:192}});
    let done=false;
    const finish=(error,value)=>{if(done)return;done=true;clearTimeout(timer);void worker.terminate();error?reject(error):resolve(value);};
    const timer=setTimeout(()=>finish(new AttachmentError(422,'PDF 解析超时，请拆分或转成文本后上传。')),15_000);
    worker.once('message',value=>finish(value.error?new AttachmentError(422,value.error):null,value.pages));
    worker.once('error',cause=>finish(Object.assign(new AttachmentError(422,'PDF 解析失败，请换成可读取的文档。'),{cause})));
    worker.once('exit',()=>{if(!done)finish(new AttachmentError(422,'PDF 解析未完成。'));});
  });
}
export async function createAttachmentStore(historyDir){
  const root=join(historyDir,'attachments');await mkdir(root,{recursive:true,mode:0o700});
  if((await lstat(root)).isSymbolicLink())throw new AttachmentError(503,'附件目录不能使用符号链接。');
  const canonical=await realpath(root);
  async function read(id,name,max){
    if(!validId(id))throw new AttachmentError(404,'附件不存在。');
    let file;
    try{
      if(await realpath(join(root,id))!==join(canonical,id))throw new Error();
      file=await open(join(root,id,name),constants.O_RDONLY|constants.O_NOFOLLOW);
      const info=await file.stat();if(!info.isFile()||info.size>max)throw new Error();
      return await file.readFile();
    }catch{throw new AttachmentError(404,'附件不存在或无法读取。');}finally{await file?.close();}
  }
  async function get(id){const value=JSON.parse(await read(id,'metadata.json',768_000));if(value.id!==id)throw new AttachmentError(404,'附件身份不符。');return value;}
  return {
    get,
    async upload(sessionId,input){
      if(!validId(sessionId)||!input || Object.keys(input).some(k=>!['name','base64','sessionId'].includes(k)))throw new AttachmentError(400,'附件请求无效。');
      const {name,base64}=input;
      if(typeof name!=='string'||!name.trim()||name.length>180||/[\x00-\x1f\x7f/\\]/.test(name))throw new AttachmentError(400,'附件名称无效。');
      const ext=extname(name).toLowerCase();
      if(!ATTACHMENT_LIMITS.extensions.includes(ext))throw new AttachmentError(415,'支持 PDF、Markdown、TXT、CSV 和 JSON。');
      if(typeof base64!=='string'||!base64||base64.length>Math.ceil(ATTACHMENT_LIMITS.maxBytes/3)*4||!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64))throw new AttachmentError(413,'附件为空、编码无效或超过 4 MB。');
      const bytes=Buffer.from(base64,'base64');if(!bytes.length||bytes.length>ATTACHMENT_LIMITS.maxBytes)throw new AttachmentError(413,'附件最多 4 MB。');
      let pages;
      if(ext==='.pdf'){
        if(bytes.subarray(0,5).toString()!=='%PDF-')throw new AttachmentError(422,'文件不是有效 PDF。');
        pages=await pdfPages(bytes);
      }else{
        let text;try{text=new TextDecoder('utf-8',{fatal:true}).decode(bytes).replace(/\r\n?/g,'\n');}catch{throw new AttachmentError(422,'文本须使用 UTF-8 编码。');}
        if(!text.trim()||text.includes('\0'))throw new AttachmentError(422,'附件没有可读取的正文。');
        if(Buffer.byteLength(text)>ATTACHMENT_LIMITS.maxTextBytes)throw new AttachmentError(413,'附件文字过多，请拆分后上传。');
        if(ext==='.json')try{JSON.parse(text);}catch{throw new AttachmentError(422,'JSON 格式无效。');}
        pages=[{page:null,text}];
      }
      const id=randomUUID(),temporary=join(root,'.'+id),target=join(root,id);
      const value={id,owner:sessionId,name,bytes:bytes.length,sha256:sha(bytes),createdAt:new Date().toISOString(),pages};
      try{
        await mkdir(temporary,{mode:0o700});
        await writeFile(join(temporary,'original'),bytes,{mode:0o600,flag:'wx'});
        await writeFile(join(temporary,'metadata.json'),JSON.stringify(value),{mode:0o600,flag:'wx'});
        await rename(temporary,target);
      }finally{await rm(temporary,{recursive:true,force:true});}
      return attachmentInfo(value);
    },
    async select(sessionId,ids=[],allowed=[]){
      if(!Array.isArray(ids)||ids.length>ATTACHMENT_LIMITS.maxFiles||new Set(ids).size!==ids.length||ids.some(id=>!validId(id)))throw new AttachmentError(400,'每条问题最多附加 4 个不同文件。');
      const values=[];let bytes=0;
      for(const id of ids){const value=await get(id);if(value.owner!==sessionId&&!allowed.includes(id))throw new AttachmentError(404,'附件不属于这份会话。');
        bytes+=value.pages.reduce((sum,page)=>sum+Buffer.byteLength(page.text),0);values.push(value);}
      if(bytes>ATTACHMENT_LIMITS.maxTextBytes)throw new AttachmentError(413,'本条问题附件的总文字过多，请分次发送。');
      return values;
    },
    async original(id){const value=await get(id),bytes=await read(id,'original',ATTACHMENT_LIMITS.maxBytes);if(sha(bytes)!==value.sha256)throw new AttachmentError(409,'附件摘要不符，不能作为原文件下载。');return {value,bytes};},
  };
}
