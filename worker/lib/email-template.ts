import type { ReplyMail } from './email-provider';
import { readerPath } from './reader-path';

const origin = 'https://yindongliang.com';

function escape(value: string) {
  return value.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function excerpt(body: string) {
  const text = body
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*]\([^)]+\)/g, ' ')
    .replace(/\[([^\]]+)]\([^)]+\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/[*_~>]+/g, '')
    .replace(/\s+/gu, ' ').trim();
  if (!text) return '（无文字内容）';
  const chars = Array.from(text);
  return chars.length <= 200 ? text : chars.slice(0,199).join('') + '…';
}

// Read only the fixed, public title index. Never send a private record,
// pathname, token or address with this lookup or trust a user-supplied title.
async function articleTitle(pathname: string) {
  const clean = (value:string) => value.replace(/[\u0000-\u001f\u007f\s]+/gu,' ').trim().slice(0,160).trim();
  try {
    const response = await fetch(origin + '/search/references.json', {redirect:'error', signal:AbortSignal.timeout(5000)});
    if (response.ok) {
      const listing = await response.json<{documents: {title:string;url:string}[]}>();
      for (const item of listing.documents) {
        if (typeof item?.url !== 'string' || typeof item.title !== 'string') continue;
        const url = new URL(item.url);
        if (url.origin === origin && !url.search && !url.hash && !url.username && !url.password &&
            readerPath(url.pathname) === pathname && clean(item.title)) return clean(item.title);
      }
    }
  } catch { /* The article path is still available if the index is offline. */ }
  return clean(decodeURIComponent(pathname.split('/').filter(Boolean).at(-1) ?? '')) || '文章';
}

type Reply = { address:string; id:string; pathname:string; author:string; body:string };

export async function buildReplyMail(reply: Reply, token: string): Promise<ReplyMail> {
  const {address:to, id, pathname, author, body} = reply;
  if (readerPath(pathname)!==pathname || !/^[a-zA-Z0-9_-]{1,256}$/.test(id) ||
      !token.trim() || token.trim()!==token || token.length>128) throw Error('INVALID_MAIL_TARGET');
  const title = await articleTitle(pathname);
  const content = excerpt(body);
  const comment = origin + pathname + '#comment-' + id;
  const query = 'token=' + encodeURIComponent(token);
  const settings = origin + '/email/unsubscribe/?' + query;
  const category = '&category=commentReply';
  const text = [
    author + ' 回复了你的评论：', '', content, '', '查看回复：' + comment, '',
    '管理邮件通知：' + settings, '退订评论回复邮件：' + settings + category,
  ].join('\n');
  const html = `<!DOCTYPE html><html lang="zh-CN"><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;line-height:1.6;color:#111;">
<p><strong>${escape(author)}</strong> 在「${escape(title)}」回复了你的评论：</p>
<blockquote style="margin:1em 0;padding:.75em 1em;border-left:3px solid #ddd;color:#333;">${escape(content)}</blockquote>
<p><a href="${escape(comment)}">查看回复</a></p>
<hr style="border:none;border-top:1px solid #eee;margin:1.5em 0;">
<p style="font-size:12px;color:#666;">
<a href="${escape(settings)}">管理邮件通知</a> ·
<a href="${escape(settings + category)}">退订评论回复</a>
</p>
</body></html>`;
  return {to, text, html, subject:`「${title}」收到新回复`, headers:{
    'List-Unsubscribe':'<' + origin + '/email/unsubscribe?' + query + category + '>',
    'List-Unsubscribe-Post':'List-Unsubscribe=One-Click',
  }};
}
