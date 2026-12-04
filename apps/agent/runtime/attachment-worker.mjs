// 在独立线程中逐页提取文字；限制页数和正文，异常不生成可用附件。
import {parentPort,workerData} from 'node:worker_threads';
import {getDocumentProxy} from 'unpdf';
let pdf,result;
try {
  pdf=await getDocumentProxy(new Uint8Array(workerData.bytes),{isEvalSupported:false,useSystemFonts:false});
  if(pdf.numPages>80)throw new Error('PDF 最多支持 80 页，请拆分后上传。');
  const pages=[];let size=0;
  for(let page=1;page<=pdf.numPages;page++){
    const content=await (await pdf.getPage(page)).getTextContent();
    const text=content.items.filter(item=>typeof item.str==='string').map(item=>item.str+(item.hasEOL?'\n':' ')).join('').trim();
    size+=Buffer.byteLength(text);
    if(size>workerData.maxTextBytes)throw new Error('附件文字过多，请拆分后上传。');
    pages.push({page,text});
  }
  if(!pages.some(page=>page.text.trim()))throw new Error('PDF 没有可提取的文字，扫描件请先转成可搜索的文档。');
  result={pages};
}catch(error){result={error:/最多|文字过多|扫描件/.test(error.message)?error.message:'PDF 无法解析或已加密，请换成可读取的文档。'};}
finally{
  // PDF.js 的释放入口属于 loadingTask；先清理再发唯一结果，避免消息与异常竞速。
  try{await pdf?.loadingTask?.destroy();}catch{/* 父线程收到结果后仍会终止解析线程。 */}
  parentPort.postMessage(result);
}
