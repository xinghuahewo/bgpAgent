import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createAttachmentStore} from './attachments.mjs';
async function fixture(t){const root=await mkdtemp(join(tmpdir(),'domeye-attachments-'));t.after(()=>rm(root,{recursive:true,force:true}));return {root,store:await createAttachmentStore(root),session:randomUUID()};}
const upload=(store,session,name,text)=>store.upload(session,{name,base64:Buffer.from(text).toString('base64')});
// 人工生成两页最小 PDF，验证真正解析与分页，测试不依赖外部文档或网络。
function pdf(){
  const streams=['BT /F1 14 Tf 40 100 Td (Page one: Unknown) Tj ET','BT /F1 14 Tf 40 100 Td (Page two: 12 samples) Tj ET'];
  const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Count 2 /Kids [3 0 R 5 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 7 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${streams[0].length} >>\nstream\n${streams[0]}\nendstream`,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 7 0 R >> >> /Contents 6 0 R >>',
    `<< /Length ${streams[1].length} >>\nstream\n${streams[1]}\nendstream`,'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let text='%PDF-1.4\n';const offsets=[0];objects.forEach((object,i)=>{offsets.push(Buffer.byteLength(text));text+=`${i+1} 0 obj\n${object}\nendobj\n`;});const start=Buffer.byteLength(text);
  text+=`xref\n0 ${objects.length+1}\n0000000000 65535 f \n`+offsets.slice(1).map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('')+`trailer\n<< /Size ${objects.length+1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;return text;
}
test('PDF 真实提取两页并保留原件摘要，文本和 JSON 保留行号基础',async t=>{
  const {store,session}=await fixture(t);const file=await upload(store,session,'测试.pdf',pdf());assert.equal(file.pages,2);
  const value=await store.get(file.id);assert.match(value.pages[0].text,/Page one/);assert.match(value.pages[1].text,/Page two/);
  assert.equal((await store.original(file.id)).bytes.toString(),pdf());
  const txt=await upload(store,session,'数据.csv','a,b\r\n1,Unknown');assert.equal((await store.get(txt.id)).pages[0].text,'a,b\n1,Unknown');
  await assert.rejects(upload(store,session,'坏.json','{bad'),/JSON 格式/);
});
test('附件拒绝路径、伪格式、超限、跨会话与篡改原件',async t=>{
  const {store,session,root}=await fixture(t);
  for(const name of ['../secret.txt','x/y.txt','a\\b.txt','test.html'])await assert.rejects(upload(store,session,name,'data'));
  await assert.rejects(upload(store,session,'伪.pdf','not pdf'),/PDF/);
  await assert.rejects(upload(store,session,'超限.txt','字'.repeat(33_000)),/文字过多/);
  await assert.rejects(store.upload(session,{name:'无效.txt',base64:'/w=='}),/UTF-8/);
  const file=await upload(store,session,'有效.md','事实 Unknown');
  await assert.rejects(store.select(randomUUID(),[file.id]),/不属于/);await assert.rejects(store.select(session,[file.id,file.id]),/不同文件/);
  assert.equal((await store.select(randomUUID(),[file.id],[file.id])).length,1);
  await writeFile(join(root,'attachments',file.id,'original'),'篡改');await assert.rejects(store.original(file.id),/摘要不符/);
  const alias=randomUUID();await symlink(join(root,'attachments',file.id),join(root,'attachments',alias));await assert.rejects(store.get(alias),/不存在/);
});
