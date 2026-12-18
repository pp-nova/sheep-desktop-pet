'use strict';
// 小羊助理的网页技能：搜索 + 抓取。运行在主进程 Node 环境，仅用内置 fetch。
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

function decodeEntities(s) {
  if (!s) return '';
  return String(s)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, d) => { try { return String.fromCodePoint(parseInt(d, 10)); } catch (e) { return ''; } })
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch (e) { return ''; } });
}

function stripTags(html) {
  return decodeEntities(String(html == null ? '' : html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')).trim();
}

async function fetchText(url, timeoutMs, maxBytes) {
  timeoutMs = timeoutMs || 12000;
  maxBytes = maxBytes || 2 * 1024 * 1024;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: ctrl.signal,
      headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' }
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const buf = await res.arrayBuffer();
    if (buf.byteLength > maxBytes) throw new Error('页面内容过大（超过 2MB）');
    const ct = res.headers.get('content-type') || '';
    const head = new TextDecoder('utf-8', { fatal: false }).decode(buf.slice(0, 2048));
    const cm = /charset=["']?([\w-]+)/i.exec(ct) || /charset=["']?([\w-]+)/i.exec(head);
    let text;
    try {
      text = new TextDecoder(cm ? cm[1] : 'utf-8', { fatal: false }).decode(buf);
    } catch (e) {
      text = new TextDecoder('utf-8', { fatal: false }).decode(buf);
    }
    return { text, finalUrl: res.url, contentType: ct };
  } finally {
    clearTimeout(timer);
  }
}

// 搜索：解析 Bing 结果，返回标题 / 链接 / 摘要
async function webSearch(query, limit) {
  limit = Math.min(Math.max(Number(limit) || 8, 1), 12);
  const q = String(query || '').trim();
  if (!q) return '错误：搜索关键词为空';
  const url = 'https://cn.bing.com/search?q=' + encodeURIComponent(q) + '&setlang=zh-cn';
  const { text: html } = await fetchText(url);
  const parts = html.split(/<li class="b_algo"/i).slice(1);
  const items = [];
  for (const part of parts) {
    if (items.length >= limit) break;
    const block = part.split('</li>')[0];
    if (!block) continue;
    const hm = /<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!hm) continue;
    const pm = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block);
    const title = stripTags(hm[2]);
    const link = decodeEntities(hm[1]);
    if (!title || !link) continue;
    items.push({ title, url: link, snippet: pm ? stripTags(pm[1]) : '' });
  }
  if (!items.length) return '没有找到相关搜索结果，试试换个关键词。';
  return items.map((it, i) =>
    `${i + 1}. ${it.title}\n   链接: ${it.url}\n   摘要: ${it.snippet || '(无)'}`
  ).join('\n\n');
}

// 抓取：网页转纯文本正文 + 页面内链接
async function webFetch(url, maxChars) {
  maxChars = Math.min(Math.max(Number(maxChars) || 6000, 1000), 20000);
  const raw = String(url || '').trim();
  if (!raw) return '错误：网址为空';
  let parsed;
  try { parsed = new URL(raw); } catch (e) { return '错误：网址格式不正确'; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '错误：只支持 http/https 网址';

  const { text: html, finalUrl } = await fetchText(raw);
  const tm = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = tm ? stripTags(tm[1]) : '';

  let body = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<header[\s\S]*?<\/header>/gi, ' ')
    .replace(/<footer[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<\/(p|div|h[1-6]|li|tr|section|article)>/gi, '\n')
    .replace(/<br\s*\/?\s*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  body = decodeEntities(body)
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
  let truncated = false;
  if (body.length > maxChars) { body = body.slice(0, maxChars); truncated = true; }

  const links = [];
  const seen = new Set();
  const re = /<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html)) && links.length < 40) {
    let href = decodeEntities(m[1]).trim();
    if (!href || href.startsWith('#') || /^(javascript|mailto|tel):/i.test(href)) continue;
    try { href = new URL(href, finalUrl).href; } catch (e) { continue; }
    if (seen.has(href)) continue;
    seen.add(href);
    const label = stripTags(m[2]).slice(0, 80) || '(无标题)';
    links.push('- ' + label + ' -> ' + href);
  }

  return '标题: ' + (title || '(无)') + '\n网址: ' + finalUrl +
    '\n\n正文:\n' + (body || '(无正文)') + (truncated ? '\n…（正文已截断）' : '') +
    '\n\n页面链接:\n' + (links.join('\n') || '(无)');
}

module.exports = { webSearch, webFetch };
