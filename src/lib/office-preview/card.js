import { responseDownloadName, safeDownloadName, fetchAttachment } from '../utils/attachment-download';
// Upgrade file cards produced by AgentFilePreview. Existing sibling download links remain native.
import {agentFileName, fetchPreview} from '../utils/agent-file-preview';

const mismatch = 'attachment-name-mismatch';
const wrongFile = {
  zh:'附件名称与原件不符，已阻止下载。请让 There 重新发送附件。',
  en:'The original filename differs. Download blocked. Ask There to resend the file.',
  ja:'元のファイル名が異なるためダウンロードを停止しました。再送を依頼してください。'
};
function checkedFetch(name) {
  return async (url, options) => {
    const response = await fetch(url, options);
    if (response.ok) {
      const actual = responseDownloadName(response.headers.get('content-disposition'), '');
      if (actual && actual.normalize() !== safeDownloadName(name).normalize()) {
        await response.body?.cancel().catch(()=>{});
        throw Error(mismatch);
      }
    }
    return response;
  };
}
function guardDownload(link, name, card) {
  let busy = false;
  const url = link.href;
  link.addEventListener('click',async event=>{
    event.preventDefault();
    event.stopImmediatePropagation();
    if (busy || link.href!==url) return;
    busy=true;
    const ctl=new AbortController();
    const timeout=setTimeout(()=>ctl.abort(),60000);
    try {
      const {blob,filename}=await fetchAttachment(url,location.origin,localStorage.token||'',checkedFetch(name),ctl.signal);
      if(!link.isConnected || link.href!==url)return;
      const a=element('a');
      a.href=URL.createObjectURL(blob);
      a.download=filename;
      setTimeout(()=>URL.revokeObjectURL(a.href),60000);
      a.click();
      card.querySelector('.download-error')?.remove();
    } catch(e) {
      const lang=document.documentElement.lang?.slice(0,2);
      const status=card.querySelector('.download-error')||element('span');
      status.className='download-error';
      status.setAttribute('role','status');
      status.textContent=e.message===mismatch ? wrongFile[lang]||wrongFile.en :
        lang==='zh'?'下载失败，请检查登录状态或重新获取附件。':'Download failed. Check access and try again.';
      card.append(status);
    } finally {clearTimeout(timeout);busy=false;}
  },true);
}
const selector='.agent-file-preview';
const maxBytes=6 * 1024 ** 2;
const labels={
  zh:['预览','加载中…','预览不可用，请下载原件。','工作表','此工作表为空','内容较多，仅显示部分内容。','没有正文','没有可见工作表'],
  en:['Preview','Loading…','Preview unavailable. Download the original.','Worksheet','Empty worksheet','Showing part of the content.','No body text','No visible worksheets'],
  ja:['プレビュー','読み込み中…','プレビューできません。原本をダウンロードしてください。','シート','空のシート','一部の内容を表示しています。','本文はありません','表示できるシートはありません']
};
const unavailable = {
  zh:'链接已失效或你没有访问权限，请检查账号或重新获取附件。',
  en:'Link expired or access denied. Check your account or request a new attachment.',
  ja:'リンクが無効か、アクセス権がありません。アカウントを確認するか、添付ファイルを再取得してください。'
};
function element(tag,text) {
  const el=document.createElement(tag);
  if(text!==undefined) el.textContent=text;
  return el;
}
class OfficeCard extends HTMLElement {
  connectedCallback() {
    if(this.firstChild) return;
    const t=labels[document.documentElement.lang?.slice(0,2)] || labels.en;
    const details=element('details'), summary=element('summary',t[0]);
    summary.style.cssText='cursor:pointer;text-decoration:underline;overflow-wrap:anywhere';
    const body=element('div');
    body.style.cssText='max-height:26rem;overflow:auto;max-width:100%;padding:.5rem';
    this.style.cssText='display:block;min-width:0;max-width:100%';
    details.append(summary,body);
    this.append(details);
    details.ontoggle=async()=>{
      this.cancel();
      if(!details.open){body.replaceChildren();return}
      const controller=new AbortController();
      this.controller=controller;
      body.textContent=t[1];
      let timer;
      try {
        const name=this.dataset.name, extension=name.split('.').pop().toLowerCase();
        const {blob}=await fetchPreview(this.dataset.href,location.origin,localStorage.token || '',
          {kind:'text',name,limit:maxBytes,mime:'application/octet-stream'},checkedFetch(name),controller.signal);
        const bytes=await blob.arrayBuffer();
        if(controller.signal.aborted) return;
        const worker=new Worker(new URL(PARSER_ASSET,import.meta.url));
        this.worker=worker;
        const result=await new Promise((resolve,reject)=>{
          controller.signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true});
          worker.onmessage=e=>resolve(e.data);
          worker.onerror=()=>reject(Error('parse'));
          timer=setTimeout(()=>reject(Error('timeout')),15000);
          worker.postMessage({bytes,extension},[bytes]);
        });
        if(controller.signal.aborted) return;
        if(result.error) throw Error('parse');
        body.replaceChildren();
        if(result.sheets) {
          const select=element('select');
          select.setAttribute('aria-label',t[3]);
          select.style.cssText='max-width:100%;min-height:44px;font-size:16px;color:CanvasText;background:Canvas;position:sticky;top:0';
          result.sheets.forEach((sheet,i)=>{const opt=element('option',sheet.name);opt.value=String(i);select.append(opt)});
          if(!result.sheets.length){body.textContent=t[7];return}
          const grid=element('div');
          grid.style.overflowX='auto';
          function show(){
            const sheet=result.sheets[Number(select.value)];
            grid.replaceChildren();
            grid.scrollLeft=0;
            body.scrollTop=0;
            const table=element('table');
            table.setAttribute('aria-label',sheet.name);
            for(const row of sheet.rows){
              const tr=table.insertRow();
              for(const value of row){const td=tr.insertCell();td.textContent=value;td.style.cssText='padding:.18rem .45rem;border:1px solid #8886;white-space:pre-wrap;overflow-wrap:anywhere'}
            }
            grid.append(sheet.rows.length ? table : element('p',t[4]));
            if (sheet.hasFallback) {
              const hint = {
                zh: '部分公式显示原式，请下载后用 Excel 重算。',
                ja: '一部は数式で表示されます。ダウンロードして Excel で再計算してください。'
              };
              grid.append(element('p',hint[document.documentElement.lang?.slice(0,2)] ||
                'Some formulas are shown as written. Download and recalculate in Excel.'));
            }
            if(sheet.truncated)grid.append(element('p',t[5]));
          }
          select.onchange=show;
          body.append(select,grid);
          show();
        } else {
          const doc=element('div',result.text || t[6]);
          doc.style.cssText='white-space:pre-wrap;overflow-wrap:anywhere';
          body.append(doc);
          if(result.truncated) body.append(element('p',t[5]));
        }
       } catch (error) {
        if (!controller.signal.aborted) {
          const lang = document.documentElement.lang?.slice(0,2);
          body.textContent = error.message === mismatch ? (wrongFile[document.documentElement.lang?.slice(0,2)]||wrongFile.en) : error.message === 'Attachment unavailable, expired, or access denied'
            ? unavailable[lang] || unavailable.en : t[2];
        }
      }
      finally {clearTimeout(timer);if(this.controller===controller)this.cancel()}
    };
  }
  cancel(){this.controller?.abort();this.worker?.terminate();this.worker=null;this.controller=null}
  disconnectedCallback(){this.cancel();this.replaceChildren()}
}
customElements.define('there-office-preview',OfficeCard);
function upgrade(card) {
  if(card.querySelector('there-office-preview'))return;
  let link=card.previousElementSibling;
  while(link && link.tagName==='SPAN' && link.getAttribute('role')==='status')link=link.previousElementSibling;
  if(!(link instanceof HTMLAnchorElement))return;
  const name=agentFileName(link.href,location.origin);
  if (!name) return;
  const primary = link.previousElementSibling;
  if (!link.classList.contains('there-download-icon') && link.hasAttribute('download') && primary instanceof HTMLAnchorElement && primary.href === link.href) {
    const caption = primary.textContent.trim();
    const label = element('span', /^(download|下载|ダウンロード)\s/i.test(caption) ? name : caption || name);
    label.style.overflowWrap = 'anywhere';
    primary.before(label);
    primary.style.display = 'none';
    const language = document.documentElement.lang.toLowerCase();
    const action = language.startsWith('zh') ? '下载' : language.startsWith('ja') ? 'ダウンロード' : 'Download';
    link.classList.add('there-download-icon');
    link.setAttribute('aria-label', action + ' ' + name);
    link.title = action + ' ' + name;
  }
  if(card.dataset.kind !== 'other' || !/\.(docx|xlsx)$/i.test(name))return;
  guardDownload(link,name,card);
  const viewer=element('there-office-preview');
  viewer.dataset.href=link.href; viewer.dataset.name=name;
  card.replaceChildren(viewer);
}
function scan(node){
  if(!(node instanceof Element))return;
  if(node.matches(selector))upgrade(node);
  else node.querySelectorAll(selector).forEach(upgrade);
}
scan(document.documentElement);
new MutationObserver(records=>{for(const r of records)for(const n of r.addedNodes)scan(n)})
  .observe(document.body,{childList:true,subtree:true});