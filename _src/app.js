/* DeepSeek Chat — single-file web app for iOS Safari */
(function () {
  'use strict';

  var API_URL = 'https://api.deepseek.com/chat/completions';
  var STORE_KEY = 'dschat.v1';
  var PREV_KEY = 'dschat.v1.prev';
  var CONTEXT_BUDGET = 800000;
  var CTX_LIMIT = 1000000;
  var MEM_TRIGGER = 64000; // 默认到 64K token 就自动压缩记忆，可在设置里改
  var MEM_KEEP = 6; // 压缩后保留最近几条原文
  var MEM_LEVELS = {
    brief: { past: 5, pastLen: 30, recent: 8, recentLen: 30, desc: '只留骨架' },
    normal: { past: 10, pastLen: 45, recent: 12, recentLen: 45, desc: '够用' },
    rich: { past: 20, pastLen: 80, recent: 24, recentLen: 80, desc: '尽量留住细节' }
  };

  var MODELS = [
    {
      id: 'deepseek-flash',
      name: 'V4.1 Flash',
      desc: '1M 上下文，原生支持识图，速度与效果最均衡',
      vision: true
    },
    { id: 'deepseek-v4-pro', name: 'V4 Pro', desc: '复杂推理更强，暂不支持识图', vision: false }
  ];
  var LEGACY_MODEL = { 'deepseek-chat': 'deepseek-flash', 'deepseek-reasoner': 'deepseek-flash' };

  /* ==================================================================
     1. 纯函数（可在 Node 中单独测试）
     ================================================================== */

  function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function toApiContent(m) {
    if (!m.images || !m.images.length) return m.content || '';
    var blocks = [];
    if (m.content) blocks.push({ type: 'text', text: m.content });
    for (var i = 0; i < m.images.length; i++) {
      // 新图片在 IndexedDB 里，发请求前会被换成 data URL；这里只接受字符串
      if (typeof m.images[i] === 'string' && m.images[i]) {
        blocks.push({ type: 'image_url', image_url: { url: m.images[i] } });
      }
    }
    return blocks.length ? blocks : m.content || '';
  }

  function isImgRef(x) {
    return !!(x && typeof x === 'object' && x.id);
  }

  // data URL → Blob，用于把旧备份/旧消息里的图片搬进 IndexedDB
  function dataURLToBlob(url) {
    var m = /^data:([^;,]+)?(;base64)?,/.exec(String(url || ''));
    if (!m) return null;
    try {
      var body = String(url).slice(m[0].length);
      var bin = m[2] ? atob(body) : decodeURIComponent(body);
      var arr = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      return new Blob([arr], { type: m[1] || 'image/jpeg' });
    } catch (e) {
      return null;
    }
  }

  // localStorage 里字符串按 UTF-16 计，1 字符约 2 字节；用来和 5MB 配额对齐
  function storageBytes(text) {
    return String(text || '').length * 2;
  }

  function daysSince(ts, now) {
    var n = Number(ts);
    if (!n || !isFinite(n)) return null;
    var diff = (now || Date.now()) - n;
    if (diff < 0) return 0;
    return Math.floor(diff / 86400000);
  }

  function stripThink(text) {
    var s = String(text || '');
    s = s.replace(/<(?:think|thinking)\b[^>]*>[\s\S]*?(?:<\/(?:think|thinking)>|$)/gi, '');
    s = s.replace(/<\/(?:think|thinking)>/gi, '');
    return s;
  }

  function stripLegacyReasoning(convs) {
    var changed = 0;
    (convs || []).forEach(function (c) {
      (c.messages || []).forEach(function (m) {
        if (!m) return;
        if (Object.prototype.hasOwnProperty.call(m, 'reasoning')) {
          delete m.reasoning;
          changed++;
        }
        if (Object.prototype.hasOwnProperty.call(m, 'thinking')) {
          delete m.thinking;
          changed++;
        }
        if (typeof m.content === 'string') {
          var clean = stripThink(m.content);
          if (clean !== m.content) {
            m.content = clean;
            changed++;
          }
        }
      });
    });
    return changed;
  }

  function memTriggerOf(settings) {
    var n = Number(settings && settings.memTrigger);
    return isFinite(n) && n >= 16000 && n <= 800000 ? n : MEM_TRIGGER;
  }

  function isAvatarData(url) {
    return (
      typeof url === 'string' &&
      url.length <= 400000 &&
      /^data:image\/[a-zA-Z0-9.+-]+;base64,/.test(url)
    );
  }

  function avatarOf(settings) {
    return settings && isAvatarData(settings.avatar) ? settings.avatar : 'avatar.jpg';
  }

  function heroOf(settings) {
    return settings && isAvatarData(settings.avatar) ? settings.avatar : 'icon-180.png';
  }

  function estTokens(msgs) {
    var n = 0;
    for (var i = 0; i < msgs.length; i++) {
      var c = msgs[i].content || '';
      var han = 0;
      for (var j = 0; j < c.length; j++) {
        var code = c.charCodeAt(j);
        if (code >= 0x4e00 && code <= 0x9fff) han++;
      }
      n +=
        4 +
        ((msgs[i].images && msgs[i].images.length) || 0) * 1000 +
        Math.ceil(han * 0.8 + (c.length - han) * 0.28);
    }
    return n;
  }

  function effectiveNow(settings) {
    var st = settings || (typeof state !== 'undefined' && state ? state.settings : null);
    try {
      if (st && st.timeMode === 'manual' && st.timeValue) {
        var d = new Date(st.timeValue);
        if (!isNaN(d.getTime())) return d;
      }
    } catch (e) {}
    return new Date();
  }

  function formatNow(d) {
    var w = ['日', '一', '二', '三', '四', '五', '六'][d.getDay()];
    var p = function (n) {
      return ('0' + n).slice(-2);
    };
    var tz = 'Asia/Shanghai';
    try {
      tz = Intl.DateTimeFormat().resolvedOptions().timeZone || tz;
    } catch (e) {}
    return (
      d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日 星期' + w +
      ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + '（' + tz + '）'
    );
  }

  function nowLine(settings) {
    return formatNow(effectiveNow(settings));
  }

  function shortDate() {
    var d = new Date();
    var w = ['日', '一', '二', '三', '四', '五', '六'][d.getDay()];
    return d.getMonth() + 1 + '月' + d.getDate() + '日 周' + w;
  }

  function stripForSpeech(md) {
    var s = String(md || '');
    s = s.replace(/```[\s\S]*?```/g, '（这里是一段代码）');
    s = s.replace(/`([^`]+)`/g, '$1');
    s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, '');
    s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
    s = s.replace(/^[#>*\-\s]+/gm, '');
    s = s.replace(/[*_~]/g, '');
    s = s.replace(/\n{2,}/g, '。');
    s = s.replace(/\s*\n\s*/g, '，');
    s = s.replace(/[ \t]{2,}/g, ' ');
    s = s.replace(/^，+/, '');
    return s.trim();
  }

  function normalizeKeepTurns(v) {
    if (v === '' || v === null || v === undefined) return 60;
    var kt = Number(v);
    if (!isFinite(kt) || kt < 0) return 60;
    if (kt === 0 || kt === 20 || kt === 60) return kt; // 0 = 长记忆，必须原样保留
    return kt <= 30 ? 20 : kt <= 80 ? 60 : 0;
  }

  function sortConvs(list) {
    return list.slice().sort(function (a, b) {
      return (b.starred ? 1 : 0) - (a.starred ? 1 : 0);
    });
  }

  function fmtTokens(n) {
    n = Number(n) || 0;
    if (n < 1000) return String(n);
    if (n < 100000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
    if (n < 1000000) return Math.round(n / 1000) + 'K';
    var m = n / 1000000;
    return (m < 10 ? m.toFixed(2) : m.toFixed(1)).replace(/\.?0+$/, '') + 'M';
  }

  function convTokens(conv) {
    if (!conv) return 0;
    if (typeof conv.ctx === 'number') return conv.ctx;
    return estTokens(conv.messages);
  }

  function isContextError(err) {
    if (!err) return false;
    var s = (err.message || '') + ' ' + (err.detail || '');
    return /context length|context_length|too long|maximum context|exceed/i.test(s);
  }

  /* ---------- markdown ---------- */

  function inlineMD(s) {
    var spans = [];
    s = s.replace(/`([^`\n]+)`/g, function (m, c) {
      spans.push(c);
      return '\u0000S' + (spans.length - 1) + '\u0000';
    });
    s = s.replace(/\*\*([^*]+?)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/__([^_]+?)__/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*\w])\*([^*\n]+?)\*(?!\*)/g, '$1<em>$2</em>');
    s = s.replace(/~~([^~]+?)~~/g, '<del>$1</del>');
    s = s.replace(
      /\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>'
    );
    s = s.replace(
      /(^|[\s(（])(https?:\/\/[^\s<>"'）)]+)/g,
      '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>'
    );
    s = s.replace(/\u0000S(\d+)\u0000/g, function (m, i) {
      return '<code>' + spans[+i] + '</code>';
    });
    return s;
  }

  function codeBlockHTML(c) {
    var lang = (c.lang || '').toLowerCase();
    return (
      '<div class="code"><div class="code-hd"><span class="lang">' +
      esc(lang || 'text') +
      '</span><button class="cp" type="button" data-cp>复制</button></div>' +
      '<pre><code>' +
      c.body.replace(/\n+$/, '') +
      '</code></pre></div>'
    );
  }

  function splitRow(line) {
    return line
      .replace(/^\s*\|/, '')
      .replace(/\|\s*$/, '')
      .split('|')
      .map(function (c) {
        return c.trim();
      });
  }

  function startsBlock(line) {
    return /^(#{1,6}\s|&gt;\s?|&gt;$|```|\u0000C\d+\u0000|(?:---|\*\*\*|___)\s*$|\s*[-*+]\s+|\s*\d+[.)]\s+|\|.*\|)/.test(
      line
    );
  }

  function renderMD(src) {
    if (src == null) return '';
    var s = esc(String(src));
    var codes = [];

    // 流式输出时可能有未闭合的代码块
    if ((s.match(/```/g) || []).length % 2 === 1) s += '\n```';
    s = s.replace(/```([A-Za-z0-9_+#.-]*)[^\n]*\n([\s\S]*?)```/g, function (m, lang, body) {
      codes.push({ lang: lang, body: body });
      return '\u0000C' + (codes.length - 1) + '\u0000';
    });

    var lines = s.split('\n');
    var out = [];
    var i = 0;

    while (i < lines.length) {
      var line = lines[i];

      if (/^\s*$/.test(line)) {
        i++;
        continue;
      }

      var ph = line.match(/^\u0000C(\d+)\u0000\s*$/);
      if (ph) {
        out.push(codeBlockHTML(codes[+ph[1]]));
        i++;
        continue;
      }

      var h = line.match(/^(#{1,6})\s+(.*)$/);
      if (h) {
        var lv = h[1].length;
        out.push('<h' + lv + '>' + inlineMD(h[2].replace(/\s+#+\s*$/, '')) + '</h' + lv + '>');
        i++;
        continue;
      }

      if (/^\s*(?:---|\*\*\*|___)\s*$/.test(line)) {
        out.push('<hr>');
        i++;
        continue;
      }

      if (/^&gt;\s?/.test(line) || line === '&gt;') {
        var q = [];
        while (i < lines.length && (/^&gt;\s?/.test(lines[i]) || lines[i] === '&gt;')) {
          q.push(lines[i].replace(/^&gt;\s?/, ''));
          i++;
        }
        out.push(
          '<blockquote>' +
            q
              .map(function (t) {
                return '<p>' + inlineMD(t) + '</p>';
              })
              .join('') +
            '</blockquote>'
        );
        continue;
      }

      // table
      if (
        /^\s*\|.*\|\s*$/.test(line) &&
        i + 1 < lines.length &&
        /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])
      ) {
        var head = splitRow(line);
        i += 2;
        var rows = [];
        while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
          rows.push(splitRow(lines[i]));
          i++;
        }
        var th =
          '<tr>' +
          head
            .map(function (c) {
              return '<th>' + inlineMD(c) + '</th>';
            })
            .join('') +
          '</tr>';
        var tb = rows
          .map(function (r) {
            return (
              '<tr>' +
              r
                .map(function (c) {
                  return '<td>' + inlineMD(c) + '</td>';
                })
                .join('') +
              '</tr>'
            );
          })
          .join('');
        out.push(
          '<div class="tbl"><table><thead>' + th + '</thead><tbody>' + tb + '</tbody></table></div>'
        );
        continue;
      }

      // list
      var lm = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
      if (lm) {
        var ordered = /\d/.test(lm[2]);
        var items = [];
        while (i < lines.length) {
          var m2 = lines[i].match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
          if (!m2) break;
          if (m2[1].length >= 2 && items.length) {
            items[items.length - 1].sub = items[items.length - 1].sub || [];
            items[items.length - 1].sub.push(m2[3]);
          } else {
            items.push({ t: m2[3] });
          }
          i++;
        }
        var tag = ordered ? 'ol' : 'ul';
        var li = items
          .map(function (it) {
            var sub =
              it.sub && it.sub.length
                ? '<' +
                  tag +
                  '>' +
                  it.sub
                    .map(function (x) {
                      return '<li>' + inlineMD(x) + '</li>';
                    })
                    .join('') +
                  '</' +
                  tag +
                  '>'
                : '';
            return '<li>' + inlineMD(it.t) + sub + '</li>';
          })
          .join('');
        out.push('<' + tag + '>' + li + '</' + tag + '>');
        continue;
      }

      // paragraph
      var buf = [line];
      i++;
      while (i < lines.length && !/^\s*$/.test(lines[i]) && !startsBlock(lines[i])) {
        buf.push(lines[i]);
        i++;
      }
      out.push('<p>' + inlineMD(buf.join('\n')).replace(/\n/g, '<br>') + '</p>');
    }

    return out.join('');
  }

  /* ---------- SSE ---------- */

  function createSSEParser(onEvent) {
    var buf = '';
    function handleLine(line) {
      if (line.charAt(line.length - 1) === '\r') line = line.slice(0, -1);
      if (line.slice(0, 5) !== 'data:') return;
      var data = line.slice(5).trim();
      if (!data) return;
      if (data === '[DONE]') {
        onEvent({ done: true });
        return;
      }
      var json;
      try {
        json = JSON.parse(data);
      } catch (e) {
        return;
      }
      onEvent({ json: json });
    }
    return {
      push: function (chunk) {
        if (!chunk) return;
        buf += chunk;
        var idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          var line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          handleLine(line);
        }
      },
      end: function () {
        if (buf.trim()) handleLine(buf);
        buf = '';
      }
    };
  }

  /* ---------- api ---------- */

  function apiError(status, detail) {
    // 输入被内容安全策略拦截（文档：400 Content Exists Risk）
    if (
      status === 400 &&
      /content exists risk|content_filter|content moderation/i.test(String(detail || ''))
    ) {
      var blocked = new Error('这条内容被安全策略拦截了，换个说法或换个角度试试');
      blocked.status = status;
      blocked.detail = detail || '';
      blocked.code = 'BLOCKED';
      return blocked;
    }
    var map = {
      400: '请求格式有误（可能上下文过长，或该模型不支持所传参数）',
      401: 'API Key 无效或已过期，请在设置中重新填写',
      402: '账户余额不足，请到 DeepSeek 开放平台充值',
      403: '没有访问权限，请确认 API Key 是否正确',
      404: '接口地址不存在，请检查网络或代理设置',
      422: '请求参数错误',
      429: '请求过于频繁，请稍后再试',
      500: 'DeepSeek 服务内部错误，请稍后重试',
      502: '网关错误，请稍后重试',
      503: 'DeepSeek 服务繁忙，请稍后重试'
    };
    var e = new Error(map[status] || '请求失败（HTTP ' + status + '）');
    e.status = status;
    e.detail = detail || '';
    return e;
  }

  function readErrorBody(res) {
    return res
      .text()
      .then(function (t) {
        if (!t) return '';
        try {
          var j = JSON.parse(t);
          if (j && j.error) return j.error.message || j.error.code || t;
        } catch (e) {
          /* not json */
        }
        return t;
      })
      .catch(function () {
        return '';
      });
  }

  function streamChat(o) {
    var body = {
      model: o.model,
      messages: o.messages.map(function (m) {
        return { role: m.role, content: toApiContent(m) };
      }),
      stream: true,
      stream_options: { include_usage: true }
    };
    if (o.thinking === false) {
      body.thinking = { type: 'disabled' };
      if (typeof o.temperature === 'number' && !isNaN(o.temperature))
        body.temperature = o.temperature;
    } else {
      body.thinking = { type: 'enabled' };
      if (o.effort) body.reasoning_effort = o.effort;
    }

    // 联网搜索：服务端工具，模型自行决定是否调用
    if (o.web) {
      body.tools = [{ type: 'deepseek_web_search' }, { type: 'deepseek_read_url' }];
    }

    var url = o.endpoint || API_URL;

    function doFetch() {
      return fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + o.apiKey
        },
        body: JSON.stringify(body),
        signal: o.signal
      }).catch(function (e) {
        if (e && e.name === 'AbortError') throw e;
        var err = new Error('网络连接失败，请检查 Wi-Fi 或网络设置');
        err.code = 'NETWORK';
        throw err;
      });
    }

    var content = '';
    var reasoning = '';
    var usage = null;
    var citations = [];
    var searched = false;
    var finishReason = '';
    var refusal = '';

    var parser = createSSEParser(function (ev) {
      if (ev.done) return;
      var j = ev.json;
      if (j.usage) {
        usage = j.usage;
        if (o.onUsage) o.onUsage(usage);
      }
      var ch = j.choices && j.choices[0];
      if (!ch) return;
      if (ch.finish_reason) finishReason = ch.finish_reason;
      var d = ch.delta || {};
      if (d.refusal) refusal = String(d.refusal);

      // 联网：来源引用与工具调用（流式时在最后一个 chunk 一次性下发）
      if (d.annotations && d.annotations.length) {
        d.annotations.forEach(function (a) {
          var c = a && a.url_citation;
          if (
            c &&
            c.url &&
            !citations.some(function (x) {
              return x.url === c.url;
            })
          ) {
            citations.push({ url: c.url, title: c.title || c.url });
          }
        });
        if (o.onCitations) o.onCitations(citations.slice());
      }
      if (d.server_tool_calls && d.server_tool_calls.length) {
        d.server_tool_calls.forEach(function (step) {
          (step.calls || []).forEach(function (call) {
            if (
              call &&
              (call.kind === 'search' || call.kind === 'deep_search' || call.kind === 'read_link')
            ) {
              searched = true;
            }
            // read_link 的来源也计入
            if (
              call &&
              call.page &&
              call.page.url &&
              !citations.some(function (x) {
                return x.url === call.page.url;
              })
            ) {
              citations.push({ url: call.page.url, title: call.page.title || call.page.url });
            }
          });
        });
      }
      if (typeof d.reasoning_content === 'string' && d.reasoning_content) {
        reasoning += d.reasoning_content;
        if (o.onReasoning) o.onReasoning(reasoning);
      }
      if (typeof d.content === 'string' && d.content) {
        content += d.content;
        if (o.onContent) o.onContent(content);
      }
    });

    return doFetch().then(function (res) {
      if (!res.ok) {
        return readErrorBody(res).then(function (detail) {
          // 个别情况下服务端不接受 stream_options，退一步重试一次
          if (
            res.status === 400 &&
            body.stream_options &&
            /stream_options|unrecognized|unknown/i.test(detail)
          ) {
            delete body.stream_options;
            return doFetch().then(function (res2) {
              if (!res2.ok)
                return readErrorBody(res2).then(function (d2) {
                  throw apiError(res2.status, d2);
                });
              return consume(res2);
            });
          }
          throw apiError(res.status, detail);
        });
      }
      return consume(res);
    });

    function consume(res) {
      if (!res.body || typeof res.body.getReader !== 'function') {
        return res.text().then(function (txt) {
          parser.push(txt);
          parser.end();
          return finish();
        });
      }
      var reader = res.body.getReader();
      var dec = new TextDecoder('utf-8');
      function pump() {
        return reader.read().then(function (r) {
          if (r.done) {
            parser.push(dec.decode());
            parser.end();
            return finish();
          }
          parser.push(dec.decode(r.value, { stream: true }));
          return pump();
        });
      }
      return pump();
    }

    function finish() {
      // 输出被内容安全策略拦截：文档要求清掉已流式显示的内容
      if (finishReason === 'content_filter' || refusal) {
        var be = new Error('这条内容被安全策略拦截了，换个说法或换个角度试试');
        be.code = 'BLOCKED';
        be.refusal = refusal;
        throw be;
      }
      if (!content) {
        var e = new Error('模型没有生成回答，请重试');
        e.code = 'EMPTY';
        throw e;
      }
      return {
        content: content,
        reasoning: reasoning,
        usage: usage,
        citations: citations,
        searched: searched
      };
    }
  }

  /* ---------- 上下文裁剪 ---------- */

  function sendableMessages(conv) {
    return conv.messages.filter(function (m) {
      if (m.role !== 'user' && m.role !== 'assistant') return false;
      if (m.error || m.streaming) return false;
      return !!(m.content || (m.images && m.images.length));
    });
  }

  function buildCompactPrompt(prev, msgs, level) {
    var L = MEM_LEVELS[level] || MEM_LEVELS.normal;
    var lines = [];
    msgs.forEach(function (m) {
      var c = String(m.content || '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!c) return;
      if (c.length > 1200) c = c.slice(0, 1200) + '…';
      lines.push((m.role === 'user' ? '用户：' : '助手：') + c);
    });

    var head =
      '现在是 ' +
      nowLine() +
      '。整理往事时请据此把「昨天」「上周」换算成具体日期。\n\n' +
      '你是长期记忆整理助手。请把下面的对话记录整理成一份中文的「长期记忆档案」，' +
      '供以后继续陪伴聊天时使用。\n\n' +
      '总原则：\n' +
      '1. 宁可具体，不要笼统。保留时间、地点、人名、数字、事件经过，以及用户的原话措辞。\n' +
      '2. 不要复述对话过程，不要写助手说过什么，不要写客套话、不要写总结性评价。\n' +
      '3. 正文用「用户」指代对方，写事实、不要写成第三人称的文件档案腔——这份记忆之后会被助手当作自己的亲身经历来读。\n' +
      '4. 不确定的信息不要编造。与已有记忆冲突时，以新对话为准。\n' +
      '5. 已有记忆里的内容，只要这次对话没有推翻，就必须保留，不能因为没提到就删掉。\n' +
      '6. 不要出现「这是 AI 和用户」「之前的助手」「新的对话窗口」这类描述——这段关系是连续的，没有断过。\n\n' +
      '严格按下面四段输出，每段用【】小标题，不要加任何其他内容：\n\n' +
      '【用户信息】\n' +
      '关于用户本人的稳定事实，尽量写全、分条列出：称呼或昵称、年龄、职业与具体工作、所在地、' +
      '家庭成员、宠物、健康与作息、性格、喜好与厌恶、雷区、长期目标。每条一句话，没有提到的不要编。\n\n' +
      '【重要往事】\n' +
      '值得长期记住的事：约定、承诺、人生转折、重要情绪时刻、反复提起的人或事。' +
      '最多 ' +
      L.past +
      ' 条，每条不超过 ' +
      L.pastLen +
      ' 字，按时间先后排列。\n\n' +
      '【最近发生的事】\n' +
      '最近这段时间发生的事、情绪状态、正在进行的计划。' +
      '最多 ' +
      L.recent +
      ' 条，每条不超过 ' +
      L.recentLen +
      ' 字，带日期或「昨天/上周」这类相对时间，新的信息覆盖旧的。\n\n' +
      '【相处方式】\n' +
      '用户希望被怎么对待：称呼习惯、说话风格偏好、不喜欢的话题、需要安慰时的反应。没有明确表达就写「暂无」。\n';

    if (prev) {
      head +=
        '\n===== 已有长期记忆（在此基础上合并更新，不要丢失其中仍然有效的内容）=====\n' +
        prev +
        '\n';
    }
    return head + '\n===== 需要整理的对话记录 =====\n' + lines.join('\n');
  }

  function compactMemory(conv, opts) {
    conv = conv || currentConv();
    opts = opts || {};
    if (!conv) return Promise.resolve(false);
    if (conv.compacting) return Promise.resolve(false);
    if (ui.streaming) {
      if (opts.manual) toast('等这轮回复结束再整理');
      return Promise.resolve(false);
    }
    var s = state.settings;
    if (!(s.apiKey || '').trim()) {
      if (opts.manual) {
        openSettings();
        toast('先填入 API Key');
      }
      return Promise.resolve(false);
    }

    var list = sendableMessages(conv);
    if (list.length <= MEM_KEEP + 1) {
      if (opts.manual) toast('对话还不够长，暂时不用整理');
      return Promise.resolve(false);
    }
    var old = list.slice(0, list.length - MEM_KEEP);
    var recent = list.slice(list.length - MEM_KEEP);

    conv.compacting = true;
    toast('正在整理长期记忆…');

    return streamChat({
      apiKey: s.apiKey.trim(),
      model: 'deepseek-flash',
      messages: [
        {
          role: 'user',
          content: buildCompactPrompt(conv.memory && conv.memory.text, old, s.memLevel)
        }
      ],
      thinking: false,
      temperature: 0.3
    })
      .then(function (r) {
        var text = String(stripThink((r && r.content) || '')).trim();
        if (!text) throw new Error('模型没有返回内容');
        conv.memory = { text: text, at: Date.now() };
        conv.cutoff = recent[0] && recent[0].ts ? recent[0].ts : Date.now();
        conv.ctx = null;
        conv.trimmed = 0;
        toast('长期记忆已更新');
        return true;
      })
      .catch(function (e) {
        toast('记忆整理失败：' + ((e && e.message) || '未知错误'));
        return false;
      })
      .then(function (ok) {
        conv.compacting = false;
        renderChat();
        updateBar();
        flushSave();
        return ok;
      });
  }

  function countableMessages(conv) {
    var n = 0;
    for (var i = 0; i < conv.messages.length; i++) {
      var m = conv.messages[i];
      if (m.role !== 'user' && m.role !== 'assistant') continue;
      if (m.error || m.streaming) continue;
      if (!m.content && !(m.images && m.images.length)) continue;
      n++;
    }
    return n;
  }

  // 旧数据迁移：角色设定 / 用户人设 / 关系原本是全局的，升级时给每个对话各存一份，
  // 之后互不影响；显式写过的（包括空串）保持不动。
  function adoptConvProfile(convs, defaults) {
    var d = defaults || {};
    (convs || []).forEach(function (c) {
      if (!c) return;
      if (typeof c.system !== 'string') c.system = d.system || '';
      if (typeof c.userPersona !== 'string') c.userPersona = d.userPersona || '';
      if (typeof c.relationship !== 'string') c.relationship = d.relationship || '';
      if (typeof c.useSystem !== 'boolean') c.useSystem = true;
      if (typeof c.useUserPersona !== 'boolean') c.useUserPersona = true;
      if (typeof c.useRelationship !== 'boolean') c.useRelationship = true;
    });
    return convs;
  }

  /* ---------- 自动整理角色设定：每 N 条消息一次 ---------- */

  function profileDue(conv, settings) {
    if (!conv || !settings) return false;
    if (settings.autoProfile === false) return false;
    if (conv.useSystem === false && conv.useUserPersona === false && conv.useRelationship === false) {
      return false;
    }
    var every = Number(settings.profileEvery) || 4;
    if (every < 2) every = 4;
    var since = Number(conv.profileAt) || 0;
    var n = 0;
    for (var i = 0; i < conv.messages.length; i++) {
      var m = conv.messages[i];
      if (m.role !== 'user' && m.role !== 'assistant') continue;
      if (m.error || m.streaming) continue;
      if (!m.content && !(m.images && m.images.length)) continue;
      if (since && !((m.ts || 0) > since)) continue;
      n++;
    }
    return n >= every;
  }

  function buildProfilePrompt(fields, msgs) {
    fields = fields || {};
    var lines = [];
    (msgs || []).forEach(function (m) {
      var c = String(m.content || '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!c) return;
      if (c.length > 900) c = c.slice(0, 900) + '…';
      lines.push((m.role === 'user' ? '用户：' : '助手：') + c);
    });
    return (
      '你是角色设定整理助手。根据下面的对话，更新这个对话的三项设定。\n\n' +
      '总原则：\n' +
      '1. 只写对话里明确出现过的信息，不要编造、不要推测、不要写没发生的事。\n' +
      '2. 已有设定里仍然有效的内容必须保留；只有被新对话明确推翻时才修改。\n' +
      '3. 角色设定描述助手是谁、什么性格、怎么说话；不要写用户信息，也不要写具体剧情。\n' +
      '4. 我的人设描述用户本人的稳定信息：称呼、年龄、职业、所在地、喜好、雷区等。\n' +
      '5. 我们的关系用一两句话描述你们的关系和相处方式。\n' +
      '6. 三项都用中文，尽量简洁分条；没有新信息就原样返回，不要为了更新而更新。\n' +
      '7. 只输出一个 JSON 对象，不要 Markdown 代码块，不要解释。键名固定为 system / userPersona / relationship。\n\n' +
      '===== 当前设定 =====\n' +
      '【角色设定】\n' +
      (fields.system || '（空）') +
      '\n\n【我的人设】\n' +
      (fields.userPersona || '（空）') +
      '\n\n【我们的关系】\n' +
      (fields.relationship || '（空）') +
      '\n\n===== 最近的对话 =====\n' +
      lines.join('\n') +
      '\n\n===== 输出 =====\n' +
      '{"system":"...","userPersona":"...","relationship":"..."}'
    );
  }

  function parseProfileJSON(text) {
    var t = String(text || '').trim();
    t = t
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/```\s*$/, '')
      .trim();
    var a = t.indexOf('{');
    var b = t.lastIndexOf('}');
    if (a < 0 || b <= a) return null;
    var j;
    try {
      j = JSON.parse(t.slice(a, b + 1));
    } catch (e) {
      return null;
    }
    if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
    var out = {};
    ['system', 'userPersona', 'relationship'].forEach(function (k) {
      var v = j[k];
      if (typeof v !== 'string') {
        var alias =
          k === 'system' ? j['角色设定'] : k === 'userPersona' ? j['我的人设'] : j['我们的关系'];
        if (typeof alias === 'string') v = alias;
      }
      if (typeof v === 'string') out[k] = v.trim().slice(0, 4000);
    });
    return Object.keys(out).length ? out : null;
  }

  // 用户在请求期间手动改过任何一项，就放弃这次自动结果，避免覆盖
  function applyProfileFields(conv, before, data) {
    if (!conv || !data) return false;
    before = before || {};
    if ((conv.system || '') !== (before.system || '')) return false;
    if ((conv.userPersona || '') !== (before.userPersona || '')) return false;
    if ((conv.relationship || '') !== (before.relationship || '')) return false;
    var toggle = {
      system: 'useSystem',
      userPersona: 'useUserPersona',
      relationship: 'useRelationship'
    };
    ['system', 'userPersona', 'relationship'].forEach(function (k) {
      if (conv[toggle[k]] === false) return;
      if (typeof data[k] === 'string' && data[k].trim()) conv[k] = data[k].trim();
    });
    return true;
  }

  function buildApiMessages(conv, settings, keepTurns, budget) {
    var raw = [];
    for (var i = 0; i < conv.messages.length; i++) {
      var m = conv.messages[i];
      if (m.role !== 'user' && m.role !== 'assistant') continue;
      if (m.error || m.streaming) continue;
      var hasImg = m.images && m.images.length;
      if (!m.content && !hasImg) continue;
      raw.push({
        role: m.role,
        content: m.content || '',
        images: hasImg ? m.images : null,
        ts: m.ts
      });
    }
    var all = raw;
    if (conv.cutoff) {
      var after = raw.filter(function (x) {
        return !x.ts || x.ts >= conv.cutoff;
      });
      if (after.length) all = after;
    }
    if (keepTurns > 0) {
      var keep = Math.max(2, keepTurns * 2);
      if (all.length > keep) all = all.slice(all.length - keep);
    }
    while (all.length && all[0].role !== 'user') all.shift();

    // 三项设定只认当前对话；开关关闭时不注入，但内容仍保留在对话里
    var sys = conv.useSystem === false ? '' : (conv.system || '').trim();
    var aboutUser =
      conv.useUserPersona === false ? '' : (conv.userPersona || '').trim();
    var relation =
      conv.useRelationship === false ? '' : (conv.relationship || '').trim();
    var mem = conv.memory && conv.memory.text ? String(conv.memory.text).trim() : '';
    var sysParts = [];
    // 每次请求现算，保证时间永远是最新的
    sysParts.push(
      '【当前时间】' +
      nowLine(settings) +
      '\n说到「今天/昨天/明天」时以这个时间为准，不要凭训练数据猜测。'
    );
    var g = settings.geo;
    if (g && g.on && g.city) {
      sysParts.push(
        '【用户位置】' +
          g.city +
          (g.district && g.district !== g.city ? ' ' + g.district : '') +
          '\n聊到本地话题（天气、出行、附近的东西）时可以直接参考这个位置。'
      );
    }
    if (sys) sysParts.push(sys);
    if (aboutUser) {
      sysParts.push(
        '【用户人设】\n' +
          aboutUser +
          '\n以上是用户对自己的设定。把它当作你对用户的了解，自然地用在对话里，' +
          '不要逐条复述，也不要反问确认。'
      );
    }
    if (relation) {
      sysParts.push(
        '【你和用户的关系】\n用户设定你们的关系是：' +
          relation +
          '\n按这个关系相处；不要自称 AI 助手，也不要重新自我介绍。'
      );
    }
    if (mem) {
      sysParts.push(
        '【你和这位用户的过往 · 这是你自己的记忆】\n' +
          '下面这些，是你和这位用户之间真实发生过的事，是你亲身经历的，不是别人转述的资料。\n' +
          '你一直在和同一个人聊天。中间只是因为上下文变长做过一次整理，' +
          '你、对方、你们之间的关系都没有变，接着之前的样子继续就行。\n' +
          '因此：不要说自己刚认识对方，不要说「根据记忆」「之前的对话」「上一个窗口」这类话，' +
          '也不要把它当成某份第三人称的档案来转述。直接像平时那样聊。\n\n' +
          mem
      );
    }
    var head = sysParts.length ? [{ role: 'system', content: sysParts.join('\n\n') }] : [];
    var guard = 0;
    while (
      estTokens(head.concat(all)) > (budget || CONTEXT_BUDGET) &&
      all.length > 2 &&
      guard++ < 1000
    ) {
      all.shift();
      while (all.length && all[0].role !== 'user') all.shift();
    }
    return head.concat(all);
  }

  var PROACTIVE_PROMPT =
    '（系统指令，不要在回复里复述它）现在轮到你主动开口，和用户说一句话。\n' +
    '要求：\n' +
    '1. 只输出这一句话本身，不要加引号、不要解释、不要自称 AI。\n' +
    '2. 结合你记得的细节或最近发生的事，具体一点，别泛泛问候。\n' +
    '3. 不超过 40 字，最多一个问句。\n' +
    '4. 不要说「在吗」「好久不见」「最近怎么样」这类空话。\n' +
    '5. 如果实在没有可用的记忆，就问一件具体的、你好奇的小事。';

  var PURE = {
    uid: uid,
    effectiveNow: effectiveNow,
    formatNow: formatNow,
    sortConvs: sortConvs,
    esc: esc,
    estTokens: estTokens,
    isContextError: isContextError,
    renderMD: renderMD,
    createSSEParser: createSSEParser,
    streamChat: streamChat,
    fmtTokens: fmtTokens,
    toApiContent: toApiContent,
    isImgRef: isImgRef,
    dataURLToBlob: dataURLToBlob,
    storageBytes: storageBytes,
    daysSince: daysSince,
    isAvatarData: isAvatarData,
    avatarOf: avatarOf,
    heroOf: heroOf,
    stripThink: stripThink,
    stripLegacyReasoning: stripLegacyReasoning,
    memTriggerOf: memTriggerOf,
    buildCompactPrompt: buildCompactPrompt,
    stripForSpeech: stripForSpeech,
    nowLine: nowLine,
    normalizeKeepTurns: normalizeKeepTurns,
    adoptConvProfile: adoptConvProfile,
    profileDue: profileDue,
    buildProfilePrompt: buildProfilePrompt,
    parseProfileJSON: parseProfileJSON,
    applyProfileFields: applyProfileFields,
    pruneImages: pruneImages,
    buildApiMessages: buildApiMessages,
    apiError: apiError
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = PURE;

  /* ==================================================================
     2. UI（浏览器环境）
     ================================================================== */
  if (typeof document === 'undefined' || !document.getElementById('app')) return;

  /* ==================================================================
     2. 图片存储（IndexedDB）
     新图片只存 Blob，localStorage 里只留 { id, w, h } 引用；
     旧消息里的 data URL 继续兼容，不做自动迁移。
     ================================================================== */
  var IMG_DB = 'dschat-images';
  var IMG_STORE = 'images';
  var IMG_SOFT_LIMIT = 200 * 1024 * 1024; // IDB 图片软上限，超过就清理旧图
  var idbPromise = null;
  var imgURLCache = {};
  var imgStatsState = { count: 0, bytes: 0 };
  var lightboxURL = '';

  function imgDB() {
    if (idbPromise) return idbPromise;
    idbPromise = new Promise(function (resolve, reject) {
      if (!window.indexedDB) {
        reject(new Error('这个浏览器不支持 IndexedDB'));
        return;
      }
      var req;
      try {
        req = indexedDB.open(IMG_DB, 1);
      } catch (e) {
        reject(e);
        return;
      }
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(IMG_STORE)) {
          db.createObjectStore(IMG_STORE, { keyPath: 'id' });
        }
      };
      req.onsuccess = function () {
        resolve(req.result);
      };
      req.onerror = function () {
        reject(req.error || new Error('IndexedDB 打开失败'));
      };
      req.onblocked = function () {
        reject(new Error('IndexedDB 被其他标签页占用'));
      };
    });
    return idbPromise;
  }

  function imgPut(rec) {
    return imgDB().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(IMG_STORE, 'readwrite');
        tx.objectStore(IMG_STORE).put(rec);
        tx.oncomplete = function () {
          resolve(rec);
        };
        tx.onerror = function () {
          reject(tx.error || new Error('图片写入失败'));
        };
        tx.onabort = function () {
          reject(tx.error || new Error('图片写入被中止'));
        };
      });
    });
  }

  function imgGet(id) {
    return imgDB().then(function (db) {
      return new Promise(function (resolve, reject) {
        var req = db.transaction(IMG_STORE, 'readonly').objectStore(IMG_STORE).get(id);
        req.onsuccess = function () {
          resolve(req.result || null);
        };
        req.onerror = function () {
          reject(req.error || new Error('图片读取失败'));
        };
      });
    });
  }

  function imgDelete(ids) {
    ids = (ids || []).filter(Boolean);
    if (!ids.length) return Promise.resolve(0);
    return imgDB()
      .then(function (db) {
        return new Promise(function (resolve, reject) {
          var tx = db.transaction(IMG_STORE, 'readwrite');
          var store = tx.objectStore(IMG_STORE);
          ids.forEach(function (id) {
            store.delete(id);
          });
          tx.oncomplete = function () {
            resolve(ids.length);
          };
          tx.onerror = function () {
            reject(tx.error || new Error('图片删除失败'));
          };
        });
      })
      .catch(function () {
        return 0;
      });
  }

  function imgStats() {
    return imgDB()
      .then(function (db) {
        return new Promise(function (resolve, reject) {
          var count = 0;
          var bytes = 0;
          var tx = db.transaction(IMG_STORE, 'readonly');
          var req = tx.objectStore(IMG_STORE).openCursor();
          req.onsuccess = function () {
            var cur = req.result;
            if (!cur) return;
            count++;
            bytes += Number(cur.value && cur.value.size) || 0;
            cur.continue();
          };
          tx.oncomplete = function () {
            resolve({ count: count, bytes: bytes });
          };
          tx.onerror = function () {
            reject(tx.error || new Error('图片统计失败'));
          };
        });
      })
      .catch(function () {
        return { count: 0, bytes: 0 };
      });
  }

  function imgClear() {
    return imgDB()
      .then(function (db) {
        return new Promise(function (resolve, reject) {
          var tx = db.transaction(IMG_STORE, 'readwrite');
          tx.objectStore(IMG_STORE).clear();
          tx.oncomplete = function () {
            resolve(true);
          };
          tx.onerror = function () {
            reject(tx.error || new Error('图片清空失败'));
          };
        });
      })
      .catch(function () {
        return false;
      });
  }

  function blobToDataURL(blob) {
    return new Promise(function (resolve) {
      var fr = new FileReader();
      fr.onload = function () {
        resolve(String(fr.result || ''));
      };
      fr.onerror = function () {
        resolve('');
      };
      fr.readAsDataURL(blob);
    });
  }

  // 发请求前把图片引用换成 data URL；旧消息里的字符串原样保留
  function hydrateApiMessages(msgs) {
    return (msgs || []).reduce(function (chain, m) {
      return chain.then(function (list) {
        if (!m.images || !m.images.length) {
          list.push(m);
          return list;
        }
        return Promise.all(
          m.images.map(function (img) {
            if (typeof img === 'string') return img;
            if (!isImgRef(img)) return '';
            return imgGet(img.id)
              .then(function (rec) {
                return rec && rec.blob ? blobToDataURL(rec.blob) : '';
              })
              .catch(function () {
                return '';
              });
          })
        ).then(function (urls) {
          var clean = urls.filter(Boolean);
          var copy = Object.assign({}, m);
          if (clean.length) copy.images = clean;
          else delete copy.images;
          list.push(copy);
          return list;
        });
      });
    }, Promise.resolve([]));
  }

  // 导出/电脑备份前把 IDB 图片回填成 data URL，保证 JSON 备份仍然完整
  function hydrateConvsForExport(convs) {
    var copy = JSON.parse(JSON.stringify(convs || []));
    stripLegacyReasoning(copy);
    return copy
      .reduce(function (chain, conv) {
        return chain.then(function () {
          return (conv.messages || [])
            .reduce(function (chain2, m) {
              return chain2.then(function () {
                if (!m.images || !m.images.length) return;
                return Promise.all(
                  m.images.map(function (img) {
                    if (typeof img === 'string') return img;
                    if (!isImgRef(img)) return '';
                    return imgGet(img.id)
                      .then(function (rec) {
                        return rec && rec.blob ? blobToDataURL(rec.blob) : '';
                      })
                      .catch(function () {
                        return '';
                      });
                  })
                ).then(function (urls) {
                  var clean = urls.filter(Boolean);
                  if (clean.length) m.images = clean;
                  else delete m.images;
                });
              });
            }, Promise.resolve());
        });
      }, Promise.resolve())
      .then(function () {
        return copy;
      });
  }

  function storePendingImage(p) {
    var id = uid();
    var rec = {
      id: id,
      blob: p.blob,
      w: p.w || 0,
      h: p.h || 0,
      size: p.blob.size || 0,
      at: Date.now()
    };
    return imgPut(rec)
      .then(function () {
        return { id: id, w: rec.w, h: rec.h, type: p.blob.type || 'image/jpeg' };
      })
      .catch(function () {
        // IDB 不可用时退回旧方案，至少这条消息还能发出去
        return blobToDataURL(p.blob);
      });
  }

  function refreshImageStats() {
    return imgStats().then(function (s) {
      imgStatsState = s;
      return s;
    });
  }

  function refreshQuota() {
    if (!navigator.storage || !navigator.storage.estimate) return Promise.resolve();
    return navigator.storage
      .estimate()
      .then(function (e) {
        if (e && e.quota) {
          ui.quota = e.quota;
          ui.usage = e.usage || 0;
          updateGuardNote();
        }
      })
      .catch(function () {});
  }

  // 申请持久存储，降低 iOS 7 天无访问被回收的概率；必须在用户手势里调用
  function requestPersistence() {
    try {
      if (!navigator.storage || !navigator.storage.persist) return;
      var p = navigator.storage.persisted
        ? navigator.storage.persisted()
        : Promise.resolve(false);
      p.then(function (granted) {
        if (!granted) return navigator.storage.persist();
      }).catch(function () {});
    } catch (e) {}
  }

  function hydrateRenderedImages() {
    var nodes = chatEl.querySelectorAll('img[data-img-id]');
    for (var i = 0; i < nodes.length; i++) {
      (function (el) {
        var id = el.getAttribute('data-img-id');
        if (!id) return;
        if (imgURLCache[id]) {
          el.src = imgURLCache[id];
          return;
        }
        imgGet(id)
          .then(function (rec) {
            if (!rec || !rec.blob) {
              el.classList.add('missing');
              return;
            }
            if (!document.contains(el)) return;
            var url = imgURLCache[id] || URL.createObjectURL(rec.blob);
            imgURLCache[id] = url;
            el.src = url;
          })
          .catch(function () {
            el.classList.add('missing');
          });
      })(nodes[i]);
    }
  }

  function releaseImageCache() {
    Object.keys(imgURLCache).forEach(function (id) {
      try {
        URL.revokeObjectURL(imgURLCache[id]);
      } catch (e) {}
    });
    imgURLCache = {};
  }

  function convImageIds(conv) {
    var ids = [];
    ((conv && conv.messages) || []).forEach(function (m) {
      (m.images || []).forEach(function (img) {
        if (isImgRef(img)) ids.push(img.id);
      });
    });
    return ids;
  }

  function dropMessageImages(m, legacyOnly) {
    if (!m || !m.images || !m.images.length) return 0;
    var n = 0;
    var ids = [];
    var keep = [];
    m.images.forEach(function (img) {
      // legacyOnly：只清旧版 data URL，保留 IndexedDB 引用
      if (legacyOnly && typeof img !== 'string') {
        keep.push(img);
        return;
      }
      n++;
      if (!isImgRef(img)) return;
      ids.push(img.id);
      if (typeof window !== 'undefined' && imgURLCache && imgURLCache[img.id]) {
        try {
          URL.revokeObjectURL(imgURLCache[img.id]);
        } catch (e) {}
        delete imgURLCache[img.id];
      }
    });
    if (ids.length && typeof window !== 'undefined') imgDelete(ids);
    if (keep.length) m.images = keep;
    else delete m.images;
    return n;
  }

  var ICON = {
    star: '<svg viewBox="0 0 24 24"><path d="M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.9-5.2-2.8-5.2 2.8 1-5.9L3.5 9.7l5.9-.8z"/></svg>',
    send: '<svg viewBox="0 0 24 24"><path d="M12 19V5M5 12l7-7 7 7"/></svg>',
    stop: '<svg viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>',
    copy: '<svg viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/></svg>',
    regen:
      '<svg viewBox="0 0 24 24"><path d="M3 12a9 9 0 0 1 15.5-6.2L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-15.5 6.2L3 16"/><path d="M3 21v-5h5"/></svg>',
    trash: '<svg viewBox="0 0 24 24"><path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13"/></svg>',
    gear: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1A1.7 1.7 0 0 0 9 19.4a1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
    menu: '<svg viewBox="0 0 24 24"><path d="M4 7h16M4 12h16M4 17h16"/></svg>',
    plus: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
    bubble:
      '<svg viewBox="0 0 24 24"><path d="M21 11.5a8.4 8.4 0 0 1-9 8.4 8.9 8.9 0 0 1-3.9-.9L3 21l1.9-4.9A8.4 8.4 0 1 1 21 11.5z"/><path d="M8.5 12h.01M12 12h.01M15.5 12h.01"/></svg>',
    chat: '<svg viewBox="0 0 24 24"><path d="M20 12a7 7 0 0 1-7 7 7.4 7.4 0 0 1-3.2-.7L5 20l1.4-4A7 7 0 1 1 20 12z"/></svg>',
    code: '<svg viewBox="0 0 24 24"><path d="M9 8l-4 4 4 4M15 8l4 4-4 4"/></svg>',
    pen: '<svg viewBox="0 0 24 24"><path d="M17 3l4 4L8 20l-5 1 1-5z"/></svg>',
    speak:
      '<svg viewBox="0 0 24 24"><path d="M11 5L6 9H3v6h3l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/></svg>',
    map: '<svg viewBox="0 0 24 24"><path d="M9 4l6 2 6-2v14l-6 2-6-2-6 2V6z"/><path d="M9 4v14M15 6v14"/></svg>'
  };

  var $ = function (s, r) {
    return (r || document).querySelector(s);
  };
  var chatEl = $('#chat');
  var inputEl = $('#input');
  var sendEl = $('#send');

  var state = { settings: {}, convs: [], currentId: null };
  var ui = {
    streaming: false,
    sending: false,
    abort: null,
    msg: null,
    idx: -1,
    pending: [],
    dirty: false,
    backupAt: 0,
    backupBusy: false,
    backupErr: '',
    backupLocs: 0,
    balanceAt: 0,
    proactiveBusy: false,
    profileBusy: {},
    renderLimit: 60,
    quota: 0,
    usage: 0
  };
  var backupTimer = 0;
  var MAX_IMAGES = 4;
  var MAX_SIDE = 1200;
  var SHADOW_MAX = 800 * 1024;
  // 旧版图片/文字仍可能留在 localStorage；1.8M 字符 ≈ 3.5MB（UTF-16）
  var AUTO_CLEAN_AT = 1.8 * 1024 * 1024;
  var atBottom = true;
  var paintTimer = 0;
  var saveTimer = 0;
  var toastTimer = 0;
  var themeMQ = window.matchMedia('(prefers-color-scheme: light)');
  var desktopMQ = window.matchMedia('(min-width: 960px)');
  var fineMQ = window.matchMedia('(hover: hover) and (pointer: fine)');

  /* ---------- storage ---------- */

  function defaultSettings() {
    return {
      apiKey: '',
      model: 'deepseek-flash',
      system: '',
      userPersona: '',
      relationship: '',
      temperature: 1.0,
      keepTurns: 60,
      theme: 'auto',
      thinking: true,
      effort: 'high',
      memLevel: 'rich',
      ttsAuto: 'off',
      ttsVoice: 'system',
      ttsRate: 1,
      sidebar: true,
      autoProfile: true,
      profileEvery: 4,
      skeuo: true,
      autoClean: true,
      memTrigger: 64000,
      avatar: '',
      lastExportAt: 0,
      lastExportNagAt: 0
    };
  }
  function freshState() {
    return { settings: defaultSettings(), convs: [], currentId: null };
  }
  function loadState() {
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (!raw) {
        // 主副本没了，试试本地留底
        var shadow = localStorage.getItem(PREV_KEY);
        if (shadow) {
          try {
            var sh = JSON.parse(shadow);
            if (sh && Array.isArray(sh.convs) && sh.convs.length) {
              setTimeout(function () {
                toast('主存档损坏，已从本地留底恢复');
              }, 800);
              var st0 = freshState();
              st0.settings = Object.assign(defaultSettings(), sh.settings || {});
              st0.settings.memTrigger = memTriggerOf(st0.settings);
              if (!isAvatarData(st0.settings.avatar)) st0.settings.avatar = '';
              st0.convs = sh.convs;
              adoptConvProfile(st0.convs, st0.settings);
              st0.currentId = sh.currentId || (sh.convs[0] && sh.convs[0].id) || null;
              return st0;
            }
          } catch (e2) {}
        }
        return freshState();
      }
      var s;
      try {
        s = JSON.parse(raw);
      } catch (e) {
        s = null;
      }
      if (!s) {
        localStorage.removeItem(STORE_KEY);
        return loadState();
      }
      var st = freshState();
      st.settings = Object.assign(defaultSettings(), s.settings || {});
      st.convs = (Array.isArray(s.convs) ? s.convs : []).filter(function (c) {
        return c && c.id && Array.isArray(c.messages);
      });
      adoptConvProfile(st.convs, st.settings);
      st.settings.model = LEGACY_MODEL[st.settings.model] || st.settings.model;
      if (
        !MODELS.some(function (m) {
          return m.id === st.settings.model;
        })
      ) {
        st.settings.model = 'deepseek-flash';
      }
      st.settings.keepTurns = normalizeKeepTurns(st.settings.keepTurns);
      st.settings.memTrigger = memTriggerOf(st.settings);
      if (!isAvatarData(st.settings.avatar)) st.settings.avatar = '';
      if (typeof st.settings.thinking !== 'boolean') st.settings.thinking = true;
      if (!st.settings.effort) st.settings.effort = 'high';
      if (!MEM_LEVELS[st.settings.memLevel]) st.settings.memLevel = 'rich';
      if (st.settings.ttsAuto !== 'on') st.settings.ttsAuto = 'off';
      if (['system', 'stella', 'tide'].indexOf(st.settings.ttsVoice) === -1)
        st.settings.ttsVoice = 'system';
      if (!isFinite(Number(st.settings.ttsRate))) st.settings.ttsRate = 1;
      st.currentId = s.currentId || null;
      if (
        !st.convs.some(function (c) {
          return c.id === st.currentId;
        })
      ) {
        st.currentId = st.convs.length ? st.convs[0].id : null;
      }
      // 主副本有效时，顺手释放旧版本留下的大影子副本，避免白占一半配额
      try {
        var pv = localStorage.getItem(PREV_KEY);
        if (pv && pv.length > SHADOW_MAX) localStorage.removeItem(PREV_KEY);
      } catch (e4) {}
      return st;
    } catch (e) {
      return freshState();
    }
  }
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flushSave, 200);
  }
  function stripOldImages(limit) {
    // 只清旧版留在 localStorage 里的 data URL；IndexedDB 的图片引用不占这个配额
    var arr = [];
    state.convs.forEach(function (c) {
      (c.messages || []).forEach(function (m) {
        if (
          m.images &&
          m.images.some(function (img) {
            return typeof img === 'string';
          })
        ) {
          arr.push(m);
        }
      });
    });
    if (!arr.length) return [];
    arr.sort(function (a, b) {
      return (a.ts || 0) - (b.ts || 0);
    });
    var removed = [];
    for (var i = 0; i < arr.length && removed.length < limit; i++) {
      var m = arr[i];
      var legacy = m.images.filter(function (img) {
        return typeof img === 'string';
      });
      var keep = m.images.filter(function (img) {
        return typeof img !== 'string';
      });
      removed.push({ m: m, imgs: legacy });
      if (keep.length) m.images = keep;
      else delete m.images;
    }
    return removed;
  }

  function writeShadow(json) {
    // 影子副本只在小数据时写；大状态下它会白占一半配额
    if (json.length <= SHADOW_MAX) {
      try {
        localStorage.setItem(PREV_KEY, json);
      } catch (e) {}
    } else {
      try {
        localStorage.removeItem(PREV_KEY);
      } catch (e) {}
    }
  }

  function persist(json) {
    localStorage.setItem(STORE_KEY, json);
    writeShadow(json);
  }

  function flushSave() {
    clearTimeout(saveTimer);
    var next;
    try {
      next = JSON.stringify(state);
    } catch (e0) {
      toast('保存失败：数据无法序列化');
      return false;
    }

    try {
      persist(next);
      ui.dirty = true;
      scheduleBackup();
      maybeAutoCleanLocal();
      return true;
    } catch (e) {
      /* 先试试释放旧版本的影子副本 */
      var shadow = null;
      try {
        shadow = localStorage.getItem(PREV_KEY);
        localStorage.removeItem(PREV_KEY);
      } catch (e1) {}
      try {
        persist(next);
        ui.dirty = true;
        scheduleBackup();
        toast('本地空间紧张，已释放旧备份副本');
        maybeAutoCleanLocal();
        return true;
      } catch (e2) {
        /* 还不够，开始清图片 */
        if (shadow) {
          try {
            localStorage.setItem(PREV_KEY, shadow);
          } catch (e3) {}
        }
      }
    }

    var removed = [];
    var saved = false;
    var imgCount = 0;
    for (var round = 0; round < 80; round++) {
      var batch = stripOldImages(4);
      if (!batch.length) break;
      removed = removed.concat(batch);
      batch.forEach(function (x) {
        imgCount += (x.imgs || []).length;
      });
      try {
        persist(JSON.stringify(state));
        saved = true;
        break;
      } catch (e4) {
        /* 继续清下一批 */
      }
    }

    if (saved) {
      ui.dirty = true;
      scheduleBackup();
      toast('本地空间不足，已清理最早的 ' + imgCount + ' 张图片，文字保留');
      updateGuardNote();
      maybeAutoCleanLocal();
      return true;
    }

    // 全清完还存不下：恢复图片，让用户先导出/清理对话
    removed.forEach(function (x) {
      x.m.images = (x.m.images || []).concat(x.imgs);
    });
    toast('本地存储已满：文字内容过多，请先导出备份再清理旧对话');
    updateGuardNote();
    return false;
  }

  /* ---------- theme / viewport ---------- */

  function applyTheme() {
    var t = state.settings.theme || 'auto';
    var resolved = t === 'auto' ? (themeMQ.matches ? 'light' : 'dark') : t;
    document.documentElement.setAttribute('data-theme', t);
    document.documentElement.setAttribute('data-resolved', resolved);
    document.documentElement.classList.toggle('skeuo', state.settings.skeuo !== false);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', resolved === 'light' ? '#f2f4f9' : '#0b0d13');
  }

  function syncHint() {
    var h = document.querySelector('.hint');
    if (!h) return;
    h.textContent = fineMQ.matches
      ? 'Enter 发送 · Shift + Enter 换行 · 支持发图'
      : '⌘/Ctrl + Enter 发送 · 支持发图';
  }

  function fitViewport() {
    var vv = window.visualViewport;
    if (!vv) return;
    // 独立 App 模式下偶尔会先报 0，直接用会让整个界面高度变 0（白屏）
    if (!vv.height || vv.height < 80) return;
    document.documentElement.style.setProperty('--vv-h', vv.height + 'px');
    document.documentElement.style.setProperty('--vv-t', vv.offsetTop + 'px');
    if (atBottom) scrollToBottom();
  }

  /* ---------- helpers ---------- */

  function currentConv() {
    for (var i = 0; i < state.convs.length; i++) {
      if (state.convs[i].id === state.currentId) return state.convs[i];
    }
    return null;
  }

  function avatarSrc() {
    return avatarOf(state.settings);
  }

  function heroSrc() {
    return heroOf(state.settings);
  }

  function syncAvatarUI() {
    var p = document.getElementById('avatarPreview');
    if (p) p.src = avatarSrc();
    var r = document.getElementById('btnAvatarReset');
    if (r) r.style.display = state.settings.avatar ? '' : 'none';
  }
  function titleFrom(conv) {
    for (var i = 0; i < conv.messages.length; i++) {
      if (conv.messages[i].role === 'user') {
        var raw = (conv.messages[i].content || '').replace(/\s+/g, ' ').trim();
        if (!raw)
          return conv.messages[i].images && conv.messages[i].images.length ? '图片' : '新对话';
        return raw.length > 22 ? raw.slice(0, 22) + '…' : raw;
      }
    }
    return '新对话';
  }
  function fmtWhen(ts) {
    if (!ts) return '';
    var d = Date.now() - ts;
    if (d < 60e3) return '刚刚';
    if (d < 3600e3) return Math.floor(d / 60e3) + ' 分钟前';
    if (d < 86400e3) return Math.floor(d / 3600e3) + ' 小时前';
    var dt = new Date(ts),
      now = new Date();
    if (dt.getFullYear() === now.getFullYear())
      return dt.getMonth() + 1 + '月' + dt.getDate() + '日';
    return dt.getFullYear() + '/' + (dt.getMonth() + 1) + '/' + dt.getDate();
  }
  function scrollToBottom(force) {
    if (force) atBottom = true;
    if (!atBottom) return;
    chatEl.scrollTop = chatEl.scrollHeight;
    updateScrollState();
  }

  function updateScrollState() {
    var far = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight > 260;
    var fab = document.getElementById('fab');
    if (fab) fab.classList.toggle('on', far);
    var bar = document.getElementById('bar');
    if (bar) bar.classList.toggle('scrolled', chatEl.scrollTop > 4);
  }
  function openLightbox(src, owned) {
    var lb = document.getElementById('lightbox');
    var img = document.getElementById('lightboxImg');
    if (!lb || !img) return;
    if (lightboxURL && lightboxURL !== src) {
      try {
        URL.revokeObjectURL(lightboxURL);
      } catch (e) {}
      lightboxURL = '';
    }
    if (owned) lightboxURL = src;
    img.src = src;
    lb.classList.add('on');
  }

  function closeLightbox() {
    var lb = document.getElementById('lightbox');
    var img = document.getElementById('lightboxImg');
    if (lb) lb.classList.remove('on');
    if (img) img.removeAttribute('src');
    if (lightboxURL) {
      try {
        URL.revokeObjectURL(lightboxURL);
      } catch (e) {}
      lightboxURL = '';
    }
  }

  function toast(msg) {
    var el = $('#toast');
    el.textContent = msg;
    el.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      el.classList.remove('on');
    }, 2000);
  }

  function compressImage(file) {
    return new Promise(function (resolve) {
      if (!/^image\//.test(file.type) && !/\.(jpe?g|png|gif|webp|heic|heif)$/i.test(file.name)) {
        resolve(null);
        return;
      }
      var fr = new FileReader();
      fr.onerror = function () {
        resolve(null);
      };
      fr.onload = function () {
        var img = new Image();
        img.onerror = function () {
          resolve(null);
        };
        img.onload = function () {
          try {
            var w = img.naturalWidth || img.width;
            var h = img.naturalHeight || img.height;
            var scale = Math.min(1, MAX_SIDE / Math.max(w, h));
            var cv = document.createElement('canvas');
            cv.width = Math.max(1, Math.round(w * scale));
            cv.height = Math.max(1, Math.round(h * scale));
            var ctx = cv.getContext('2d');
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, cv.width, cv.height);
            ctx.drawImage(img, 0, 0, cv.width, cv.height);
            var done = function (blob) {
              if (!blob) {
                resolve(null);
                return;
              }
              resolve({ blob: blob, w: cv.width, h: cv.height, url: URL.createObjectURL(blob) });
            };
            if (cv.toBlob) {
              cv.toBlob(done, 'image/jpeg', 0.8);
            } else {
              done(dataURLToBlob(cv.toDataURL('image/jpeg', 0.8)));
            }
          } catch (e) {
            resolve(null);
          }
        };
        img.src = fr.result;
      };
      fr.readAsDataURL(file);
    });
  }

  function compressAvatar(file) {
    return new Promise(function (resolve) {
      if (!/^image\//.test(file.type) && !/\.(jpe?g|png|gif|webp|heic|heif)$/i.test(file.name)) {
        resolve('');
        return;
      }
      var fr = new FileReader();
      fr.onerror = function () {
        resolve('');
      };
      fr.onload = function () {
        var img = new Image();
        img.onerror = function () {
          resolve('');
        };
        img.onload = function () {
          try {
            var w = img.naturalWidth || img.width;
            var h = img.naturalHeight || img.height;
            var side = Math.min(w, h);
            var size = 256;
            var cv = document.createElement('canvas');
            cv.width = size;
            cv.height = size;
            var ctx = cv.getContext('2d');
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, size, size);
            ctx.drawImage(img, (w - side) / 2, (h - side) / 2, side, side, 0, 0, size, size);
            resolve(cv.toDataURL('image/jpeg', 0.85));
          } catch (e) {
            resolve('');
          }
        };
        img.src = fr.result;
      };
      fr.readAsDataURL(file);
    });
  }

  function setAvatar(file) {
    compressAvatar(file).then(function (url) {
      if (!isAvatarData(url)) {
        toast('这张图片读不出来，换 JPG/PNG 试试');
        return;
      }
      state.settings.avatar = url;
      save();
      syncAvatarUI();
      renderChat();
      toast('头像已更新');
    });
  }

  function resetAvatar() {
    if (!state.settings.avatar) return;
    state.settings.avatar = '';
    save();
    syncAvatarUI();
    renderChat();
    toast('已恢复默认头像');
  }

  function renderPreview() {
    var box = document.getElementById('preview');
    var attach = document.getElementById('attach');
    if (!box) return;
    if (!ui.pending.length) {
      box.hidden = true;
      box.innerHTML = '';
      if (attach) attach.classList.remove('has');
      return;
    }
    box.hidden = false;
    box.innerHTML = ui.pending
      .map(function (p, i) {
        return (
          '<div class="thumb"><img src="' +
          p.url +
          '" alt="">' +
          '<button data-rm="' +
          i +
          '" aria-label="移除">×</button></div>'
        );
      })
      .join('');
    if (attach) attach.classList.add('has');
  }

  function addFiles(files) {
    var list = Array.prototype.slice.call(files || []);
    if (!list.length) return;
    var room = MAX_IMAGES - ui.pending.length;
    if (room <= 0) {
      toast('一次最多 ' + MAX_IMAGES + ' 张图');
      return;
    }
    list = list.slice(0, room);
    Promise.all(list.map(compressImage)).then(function (items) {
      var ok = 0;
      items.forEach(function (p) {
        if (p) {
          ui.pending.push(p);
          ok++;
        }
      });
      if (!ok) toast('这些图片读不出来，换 JPG/PNG 试试');
      else if (list.length < files.length) toast('最多 ' + MAX_IMAGES + ' 张，多余的已忽略');
      renderPreview();
      syncSend();
    });
  }

  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard
        .writeText(text)
        .then(function () {
          return true;
        })
        .catch(fallback);
    }
    return Promise.resolve(fallback());
    function fallback() {
      try {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;';
        document.body.appendChild(ta);
        ta.select();
        ta.setSelectionRange(0, ta.value.length);
        var ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
      } catch (e) {
        return false;
      }
    }
  }

  /* ---------- 语音朗读 ---------- */
  var tts = { idx: -1, spoken: 0, active: false, engine: 'system', audio: null };

  function markSpeaking(idx) {
    var nodes = chatEl.querySelectorAll('.msg.ai');
    for (var i = 0; i < nodes.length; i++) {
      nodes[i].classList.toggle('speaking', Number(nodes[i].getAttribute('data-i')) === idx);
    }
  }

  function stopSpeech() {
    var was = tts.active;
    tts.active = false;
    tts.idx = -1;
    tts.spoken = 0;
    if (window.speechSynthesis) {
      try {
        speechSynthesis.cancel();
      } catch (e) {}
    }
    if (tts.audio) {
      try {
        tts.audio.pause();
      } catch (e) {}
      tts.audio = null;
    }
    if (was) markSpeaking(-1);
  }

  function pickVoice() {
    if (!window.speechSynthesis) return null;
    var vs = speechSynthesis.getVoices() || [];
    var zh = vs.filter(function (v) {
      return /^zh/i.test(v.lang);
    });
    if (!zh.length) return null;
    var prefer = ['Ting-Ting', 'Tingting', '婷婷', 'Mei-Jia', 'Sin-ji', 'Yu-shu', 'Li-mu'];
    for (var i = 0; i < prefer.length; i++) {
      for (var j = 0; j < zh.length; j++) {
        if (zh[j].name.indexOf(prefer[i]) !== -1) return zh[j];
      }
    }
    return zh[0];
  }

  function systemSay(text) {
    if (!window.speechSynthesis || !text.trim()) return;
    var u = new SpeechSynthesisUtterance(text);
    var v = pickVoice();
    if (v) {
      u.voice = v;
      u.lang = v.lang;
    } else {
      u.lang = 'zh-CN';
    }
    u.rate = Number(state.settings.ttsRate) || 1;
    u.onend = function () {
      if (!speechSynthesis.pending && !speechSynthesis.speaking) {
        tts.active = false;
        markSpeaking(-1);
      }
    };
    speechSynthesis.speak(u);
  }

  function speakSystemText(text) {
    if (!window.speechSynthesis) {
      toast('这个浏览器不支持系统语音');
      return;
    }
    var parts = text.replace(/([。！？!?；;\n])/g, '$1|').split('|');
    var any = false;
    for (var i = 0; i < parts.length; i++) {
      var t = parts[i].trim();
      if (!t) continue;
      any = true;
      systemSay(t);
    }
    if (!any) stopSpeech();
  }

  function deepseekSay(text, voiceId) {
    var key = (state.settings.apiKey || '').trim();
    if (!key) {
      toast('先填入 API Key');
      stopSpeech();
      return;
    }
    var clip = text.slice(0, 3000);
    fetch('https://api.deepseek.com/v1/tools/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({ text: clip, voice_id: voiceId, format: 'wav', filter_markdown: true })
    })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.blob();
      })
      .then(function (blob) {
        if (!tts.active || tts.engine !== 'deepseek') return;
        var audio = new Audio(URL.createObjectURL(blob));
        tts.audio = audio;
        audio.onended = function () {
          tts.active = false;
          markSpeaking(-1);
        };
        audio.onerror = function () {
          toast('播放失败');
          stopSpeech();
        };
        var pr = audio.play();
        if (pr && pr.catch) {
          pr.catch(function () {
            toast('浏览器拦住了播放，点一下喇叭重试');
            stopSpeech();
          });
        }
      })
      .catch(function (e) {
        toast('语音合成失败：' + (e && e.message ? e.message : '未知错误'));
        stopSpeech();
      });
  }

  function beginRead(idx) {
    var conv = currentConv();
    if (!conv) return;
    var m = conv.messages[idx];
    if (!m || m.role !== 'assistant') return;
    stopSpeech();
    tts.idx = idx;
    tts.active = true;
    tts.spoken = 0;
    tts.engine = state.settings.ttsVoice === 'system' ? 'system' : 'deepseek';
    tts.speakingText = stripForSpeech(m.content || '');
    markSpeaking(idx);
    return m;
  }

  function startSpeak(idx) {
    var m = beginRead(idx);
    if (!m || !m.content) return;
    var text = stripForSpeech(m.content);
    if (tts.engine === 'system') speakSystemText(text);
    else deepseekSay(text, state.settings.ttsVoice);
  }

  function pumpSpeech(fullText) {
    if (!tts.active || tts.engine !== 'system') return;
    var rest = fullText.slice(tts.spoken);
    if (!rest) return;
    var cut = -1;
    for (var i = rest.length - 1; i >= 0; i--) {
      if ('。！？!?；;\n'.indexOf(rest.charAt(i)) !== -1) {
        cut = i;
        break;
      }
    }
    if (cut < 0) return;
    var chunk = stripForSpeech(rest.slice(0, cut + 1));
    tts.spoken += cut + 1;
    if (chunk) systemSay(chunk);
  }

  function flushSpeech(fullText) {
    if (!tts.active || tts.engine !== 'system') return;
    var rest = stripForSpeech(fullText.slice(tts.spoken));
    tts.spoken = fullText.length;
    if (rest) systemSay(rest);
  }

  /* ---------- 语音聊天（本机识别 + 自动朗读 + 打断） ---------- */
  var voice = { on: false, rec: null, restarting: false, finalText: '', sendTimer: 0 };

  function SpeechRec() {
    return window.SpeechRecognition || window.webkitSpeechRecognition || null;
  }

  function voiceBlockReason() {
    if (!window.isSecureContext) return '语音输入需要 HTTPS 页面，当前是 http 局域网地址';
    if (!SpeechRec()) return '这个浏览器不支持语音识别';
    return '';
  }

  function setMicState(on) {
    var mic = document.getElementById('mic');
    if (mic) mic.classList.toggle('on', on);
  }

  function stopVoice() {
    voice.on = false;
    voice.finalText = '';
    clearTimeout(voice.sendTimer);
    setMicState(false);
    if (voice.rec) {
      try {
        voice.rec.onend = null;
        voice.rec.stop();
      } catch (e) {}
      voice.rec = null;
    }
  }

  function startVoice() {
    var why = voiceBlockReason();
    if (why) {
      toast(why);
      return false;
    }
    var SR = SpeechRec();
    var rec = new SR();
    rec.lang = 'zh-CN';
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;

    rec.onresult = function (ev) {
      var interim = '';
      var finalTxt = '';
      for (var i = ev.resultIndex; i < ev.results.length; i++) {
        var r = ev.results[i];
        var t = r[0] && r[0].transcript ? r[0].transcript : '';
        if (r.isFinal) finalTxt += t;
        else interim += t;
      }

      // 打断：正在朗读时听到人声
      if (interim && tts.active && !isEcho(interim)) stopSpeech();

      if (interim) {
        inputEl.value = (voice.finalText + interim).trim();
        autosize();
        syncSend();
      }
      if (finalTxt) {
        voice.finalText = (voice.finalText + finalTxt).trim();
        inputEl.value = voice.finalText;
        autosize();
        syncSend();
        clearTimeout(voice.sendTimer);
        voice.sendTimer = setTimeout(voiceFlush, 700);
      }
    };

    rec.onerror = function (ev) {
      var e = ev && ev.error;
      if (e === 'no-speech' || e === 'aborted') return;
      if (e === 'not-allowed' || e === 'service-not-allowed') {
        toast('麦克风权限被拒绝，请在 Safari 设置里允许');
        stopVoice();
        return;
      }
      if (e === 'network') toast('语音识别不可用（需要联网）');
      else toast('语音识别出错：' + e);
    };

    rec.onend = function () {
      // iOS 上 continuous 常常被系统提前结束，这里自动续上
      if (!voice.on) return;
      voice.restarting = true;
      setTimeout(function () {
        voice.restarting = false;
        if (!voice.on || !voice.rec) return;
        try {
          voice.rec.start();
        } catch (err) {}
      }, 300);
    };

    voice.rec = rec;
    voice.on = true;
    voice.finalText = '';
    setMicState(true);
    try {
      rec.start();
    } catch (e) {
      toast('启动语音识别失败');
      stopVoice();
      return false;
    }
    return true;
  }

  function toggleVoice() {
    if (voice.on) {
      stopVoice();
      return;
    }
    var ok = startVoice();
    if (ok) {
      if (state.settings.ttsAuto !== 'on') {
        state.settings.ttsAuto = 'on';
        save();
        toast('语音模式：自动朗读已开启');
      } else {
        toast('语音模式已开启，说完会自动发送');
      }
    }
  }

  function voiceFlush() {
    clearTimeout(voice.sendTimer);
    var text = (voice.finalText || '').trim();
    voice.finalText = '';
    if (!text) return;
    inputEl.value = text;
    autosize();
    syncSend();
    if (!ui.streaming) send();
  }

  // 判断识别结果是不是把朗读的声音又听了回去
  function isEcho(txt) {
    var said = (tts.speakingText || '').replace(/\s+/g, '');
    var t = String(txt || '').replace(/\s+/g, '');
    if (!said || t.length < 2) return false;
    var head = t.slice(0, Math.min(t.length, 8));
    return said.indexOf(head) !== -1;
  }

  /* ---------- 实验：主动搭话 ---------- */
  function proactiveOpen() {
    if (ui.streaming) {
      toast('等这轮回复结束');
      return;
    }
    if (ui.proactiveBusy) return;
    var s = state.settings;
    if (!(s.apiKey || '').trim()) {
      openSettings();
      toast('先填入 API Key');
      return;
    }
    var conv = ensureConv();

    var base = buildApiMessages(conv, s, s.keepTurns, CONTEXT_BUDGET);
    var msgs = base.concat([{ role: 'user', content: PROACTIVE_PROMPT }]);

    ui.proactiveBusy = true;
    closeDrawer();
    toast('正在想一个话题…');

    return streamChat({
      apiKey: s.apiKey.trim(),
      model: s.model,
      messages: msgs,
      thinking: false
    })
      .then(function (r) {
        var text = String(stripThink((r && r.content) || ''))
          .trim()
          .replace(/^["'“「]+|["'”」]+$/g, '');
        if (!text) throw new Error('没有生成内容');
        if (text.length > 80) text = text.slice(0, 80);
        conv.messages.push({ role: 'assistant', content: text, ts: Date.now(), proactive: true });
        if (!conv.title || conv.title === '新对话') conv.title = '它先开口';
        conv.updatedAt = Date.now();
        atBottom = true;
        renderChat();
        scrollToBottom(true);
        renderDrawer();
        flushSave();
        if (state.settings.ttsAuto === 'on') startSpeak(conv.messages.length - 1);
      })
      .catch(function (e) {
        toast('搭话失败：' + ((e && e.message) || '未知错误'));
      })
      .then(function () {
        ui.proactiveBusy = false;
      });
  }

  /* ---------- rendering ---------- */

  var CHIPS = [
    { t: '三句话解释量子纠缠', i: 'chat' },
    { t: '把这段话改正式些', i: 'pen' },
    { t: '写个批量重命名脚本', i: 'code' },
    { t: '杭州两日游怎么安排', i: 'map' }
  ];

  function greeting() {
    var h = new Date().getHours();
    if (h < 5) return '夜深了';
    if (h < 11) return '早上好';
    if (h < 14) return '中午好';
    if (h < 18) return '下午好';
    return '晚上好';
  }

  function emptyHTML() {
    if (ui.foundBackup) {
      return (
        '<div class="empty">' +
        '<img class="logo" src="' + esc(heroSrc()) + '" alt="" width="74" height="74">' +
        '<div class="greet">检测到备份</div>' +
        '<h1>这里还没有对话</h1>' +
        '<p>电脑上存着 <b>' +
        ui.foundBackup +
        '</b> 个有内容的会话，可能是你换了个地址打开。' +
        '点下面就能取回来。</p>' +
        '<button class="cta" data-act="recover">恢复 ' +
        ui.foundBackup +
        ' 个会话</button>' +
        '<p class="fine">数据没丢，只是换个地址等于换了个空保险箱。</p>' +
        '</div>'
      );
    }
    var hasKey = !!(state.settings.apiKey || '').trim();
    if (!hasKey) {
      return (
        '<div class="empty">' +
        '<img class="logo" src="' + esc(heroSrc()) + '" alt="" width="74" height="74">' +
        '<div class="greet">' +
        esc(greeting()) +
        ' · ' +
        esc(shortDate()) +
        '</div>' +
        '<h1>填入 API Key 开始</h1>' +
        '<p>去 DeepSeek 开放平台创建一个 Key，粘贴进来即可。它只保存在这台设备本地。</p>' +
        '<button class="cta" data-act="settings">填入 API Key</button>' +
        '<p class="fine">还没有账号？<a href="https://platform.deepseek.com/api_keys" target="_blank" rel="noopener">去开放平台创建 →</a></p>' +
        '</div>'
      );
    }
    return (
      '<div class="empty">' +
      '<img class="logo" src="' + esc(heroSrc()) + '" alt="" width="74" height="74">' +
      '<div class="greet">' +
      esc(greeting()) +
      ' · ' +
      esc(shortDate()) +
      '</div>' +
      '<h1>今天想聊点什么？</h1>' +
      '<p>对话只存在这台设备上。直接输入，或从下面挑一个开始。</p>' +
      '<div class="chips">' +
      CHIPS.map(function (c) {
        return (
          '<button class="chip" data-chip="' +
          esc(c.t) +
          '">' +
          '<span class="chip-ico">' +
          (ICON[c.i] || ICON.chat) +
          '</span>' +
          '<span>' +
          esc(c.t) +
          '</span></button>'
        );
      }).join('') +
      '</div></div>'
    );
  }

  function bodyHTML(m, i) {
    var h = '';
    var inner;
    if (m.content) inner = renderMD(m.content) + (m.streaming ? '<span class="caret"></span>' : '');
    else if (m.streaming && m.web) inner = '<div class="searchhint">正在联网搜索…</div>';
    else if (m.streaming) {
      inner = '<div class="loading"><span class="typing"><i></i><i></i><i></i></span></div>';
    } else inner = '';
    h += '<div class="md">' + inner + '</div>';

    if (m.citations && m.citations.length) {
      h +=
        '<div class="sources"><div class="sh">来源</div>' +
        m.citations
          .map(function (c) {
            var host = '';
            try {
              host = new URL(c.url).hostname.replace(/^www\./, '');
            } catch (e) {
              host = '';
            }
            return (
              '<a href="' +
              esc(c.url) +
              '" target="_blank" rel="noopener noreferrer">' +
              esc(c.title) +
              (host ? '<span class="host">' + esc(host) + '</span>' : '') +
              '</a>'
            );
          })
          .join('') +
        '</div>';
    }
    if (m.error) {
      h +=
        '<div class="err"><div class="err-t">' +
        esc(m.error) +
        '</div>' +
        '<button class="err-b" data-act="retry" data-i="' +
        i +
        '">重试</button></div>';
    }
    if (m.stopped) h += '<div class="notice">已停止生成</div>';
    return h;
  }

  function actionsHTML(m, i, isLast) {
    var p = [];
    if (m.content)
      p.push(
        '<button class="act" data-act="copy" data-i="' + i + '">' + ICON.copy + '复制</button>'
      );
    if (m.role === 'assistant' && m.content) {
      p.push(
        '<button class="act act-speak" data-act="speak" data-i="' +
          i +
          '">' +
          ICON.speak +
          '朗读</button>'
      );
    }
    if (m.role === 'assistant' && isLast && !m.streaming && !m.error) {
      p.push(
        '<button class="act" data-act="regen" data-i="' +
          i +
          '">' +
          ICON.regen +
          '重新生成</button>'
      );
    }
    if (!ui.streaming)
      p.push(
        '<button class="act" data-act="del" data-i="' + i + '">' + ICON.trash + '删除</button>'
      );
    return p.length ? '<div class="acts">' + p.join('') + '</div>' : '';
  }

  function renderChat() {
    var conv = currentConv();
    if (!conv || !conv.messages.length) {
      chatEl.innerHTML = '<div class="wrap">' + emptyHTML() + '</div>';
      updateBar();
      updateScrollState();
      return;
    }
    var last = conv.messages.length - 1;
    var head = '';
    if (conv.trimmed > 0) {
      head =
        '<div class="trimnote">更早的 ' +
        conv.trimmed +
        ' 条消息没有发送给模型' +
        (conv.trimmed >= 2 ? '，可在设置里选「长记忆」' : '') +
        '</div>';
    }
    var cut = conv.cutoff || 0;
    var cutDone = !cut;
    // 窗口化：长对话只渲染最近 N 条，避免每次全量重建卡顿
    var start = Math.max(0, conv.messages.length - ui.renderLimit);
    if (start > 0) {
      head =
        '<div class="trimnote loadmore" data-act="more">更早的 ' +
        start +
        ' 条已折叠 · 点这里展开</div>' +
        head;
      cutDone = true;
    }
    var html =
      head +
      conv.messages
        .slice(start)
        .map(function (m, k) {
          var i = k + start;
          var isLast = i === last;
          var div = '';
          if (!cutDone && m.ts && m.ts >= cut) {
            cutDone = true;
            if (i > 0) div = '<div class="memline"><b>长期记忆</b>·以上内容已压缩</div>';
          }
          if (m.role === 'user') {
            var atts = (m.images || [])
              .map(function (img) {
                if (typeof img === 'string') {
                  return '<img class="att" src="' + esc(img) + '" alt="">';
                }
                if (isImgRef(img)) {
                  return '<img class="att" data-img-id="' + esc(img.id) + '" alt="">';
                }
                return '';
              })
              .join('');
            return (
              div +
              '<div class="msg user" data-i="' +
              i +
              '"><div class="ub">' +
              '<div class="bubble">' +
              (atts ? '<div class="atts">' + atts + '</div>' : '') +
              (m.content ? '<div class="txt">' + esc(m.content) + '</div>' : '') +
              '</div>' +
              actionsHTML(m, i, isLast) +
              '</div></div>'
            );
          }
          return (
            div +
            '<div class="msg ai' +
            (isLast ? ' last' : '') +
            '" data-i="' +
            i +
            '">' +
            '<div class="head"><img class="avatar" src="' + esc(avatarSrc()) + '" alt="" width="31" height="31">' +
            '<div class="who">DeepSeek' +
            (m.proactive ? '<span class="tag">主动</span>' : '') +
            '</div></div>' +
            '<div class="body">' +
            bodyHTML(m, i) +
            '</div>' +
            actionsHTML(m, i, isLast) +
            '</div>'
          );
        })
        .join('');
    chatEl.innerHTML = '<div class="wrap">' + html + '</div>';
    hydrateRenderedImages();
    updateBar();
    updateScrollState();
  }

  function syncWebToggle() {
    var b = document.getElementById('webToggle');
    if (b) b.classList.toggle('on', !!state.settings.webSearch);
  }

  function updateBar() {
    var conv = currentConv();
    $('#barTitle').textContent = conv ? conv.title || '新对话' : '新对话';
    var model = (
      MODELS.filter(function (m) {
        return m.id === state.settings.model;
      })[0] || MODELS[0]
    ).name;
    var hasKey = !!(state.settings.apiKey || '').trim();
    var used = conv ? convTokens(conv) : 0;
    // 进度按"程序实际会发送的上限"算，否则永远到不了满
    var pct = Math.min(100, (used / CONTEXT_BUDGET) * 100);
    var lvl = pct >= 85 ? 'hot' : pct >= 60 ? 'warm' : '';

    var html =
      '<span class="dot ' +
      (hasKey ? 'ok' : 'bad') +
      '"></span>' +
      '<span class="mname">' +
      esc(model) +
      '</span>';
    if (used > 0) {
      html +=
        '<span class="csep"></span>' +
        '<span class="ctx ' +
        lvl +
        '">' +
        fmtTokens(used) +
        '/' +
        fmtTokens(CTX_LIMIT) +
        '</span>';
    }
    $('#barSub').innerHTML = html;

    var fill = document.getElementById('ctxfill');
    if (fill) {
      fill.style.width = pct + '%';
      fill.className = lvl;
    }
  }

  function renderDrawer() {
    var list = document.getElementById('convList');
    if (!list) return;
    if (!state.convs.length) {
      list.innerHTML =
        '<div style="padding:26px 10px;text-align:center;color:var(--dim2);font-size:13px">还没有会话</div>';
      return;
    }
    list.innerHTML = sortConvs(state.convs)
      .map(function (c) {
        var n = c.messages.length;
        return (
          '<div class="conv' +
          (c.id === state.currentId ? ' on' : '') +
          (c.starred ? ' starred' : '') +
          '" data-id="' +
          c.id +
          '">' +
          '<div class="meta"><div class="t">' +
          esc(c.title || '新对话') +
          '</div>' +
          '<div class="d">' +
          fmtWhen(c.updatedAt || c.createdAt) +
          (n ? ' · ' + n + ' 条' : ' · 空') +
          '</div></div>' +
          '<button class="conv-btn star' +
          (c.starred ? ' on' : '') +
          '" data-star="' +
          c.id +
          '" aria-label="星标">' +
          ICON.star +
          '</button>' +
          '<button class="conv-del" data-del="' +
          c.id +
          '" aria-label="删除会话">' +
          ICON.trash +
          '</button></div>'
        );
      })
      .join('');
  }

  /* ---------- streaming paint ---------- */

  function schedulePaint() {
    if (paintTimer) return;
    paintTimer = setTimeout(function () {
      paintTimer = 0;
      paintStream();
    }, 70);
  }

  function paintStream() {
    if (!ui.msg) return;
    var node = chatEl.querySelector('.msg.ai[data-i="' + ui.idx + '"]');
    if (!node) return;
    var md = node.querySelector('.md');
    if (!md) return;

    if (ui.msg.content) md.innerHTML = renderMD(ui.msg.content) + '<span class="caret"></span>';
    if (tts.active && tts.idx === ui.idx) pumpSpeech(ui.msg.content);
    scrollToBottom();
    updateScrollState();
  }

  /* ---------- conversation ops ---------- */

  function ensureConv() {
    var c = currentConv();
    if (c) return c;
    c = {
      id: uid(),
      title: '新对话',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: [],
      system: '',
      userPersona: '',
      relationship: '',
      useSystem: true,
      useUserPersona: true,
      useRelationship: true
    };
    state.convs.unshift(c);
    state.currentId = c.id;
    return c;
  }

  function clearPending() {
    if (!ui.pending.length) return;
    ui.pending.forEach(function (p) {
      if (p && p.url) {
        try {
          URL.revokeObjectURL(p.url);
        } catch (e) {}
      }
    });
    ui.pending = [];
    renderPreview();
    syncSend();
  }

  function newConv() {
    ui.renderLimit = 60;
    releaseImageCache();
    stopSpeech();
    clearPending();
    var cur = currentConv();
    var curHasProfile =
      cur &&
      ((cur.system || '').trim() ||
        (cur.userPersona || '').trim() ||
        (cur.relationship || '').trim());
    // 空白且没设过任何角色信息的对话不重复新建；设过人设的空对话允许再开一个
    if (cur && cur.messages.length === 0 && !curHasProfile) {
      closeDrawer();
      return cur;
    }
    var c = {
      id: uid(),
      title: '新对话',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: [],
      // 新对话从空白开始：三项设定都不继承，避免跨对话串味
      system: '',
      userPersona: '',
      relationship: '',
      useSystem: true,
      useUserPersona: true,
      useRelationship: true
    };
    state.convs.unshift(c);
    state.currentId = c.id;
    save();
    renderChat();
    renderDrawer();
    closeDrawer();
    setTimeout(function () {
      inputEl.focus();
    }, 60);
    return c;
  }

  function switchConv(id) {
    if (ui.streaming) {
      toast('请先停止当前生成');
      return;
    }
    ui.renderLimit = 60;
    releaseImageCache();
    stopSpeech();
    clearPending();
    state.currentId = id;
    save();
    renderChat();
    renderDrawer();
    atBottom = true;
    scrollToBottom(true);
    closeDrawer();
  }

  function toggleStar(id) {
    var c = null;
    for (var i = 0; i < state.convs.length; i++) if (state.convs[i].id === id) c = state.convs[i];
    if (!c) return;
    c.starred = !c.starred;
    save();
    renderDrawer();
    toast(c.starred ? '已置顶' : '已取消置顶');
  }

  function deleteConv(id) {
    if (ui.streaming) {
      toast('请先停止当前生成');
      return;
    }
    var i = -1;
    for (var k = 0; k < state.convs.length; k++) if (state.convs[k].id === id) i = k;
    if (i < 0) return;
    var gone = state.convs[i];
    imgDelete(convImageIds(gone));
    if (state.currentId === id) releaseImageCache();
    state.convs.splice(i, 1);
    if (state.currentId === id) state.currentId = state.convs.length ? state.convs[0].id : null;
    save();
    renderChat();
    renderDrawer();
    refreshImageStats().then(updateGuardNote);
  }

  function deleteMessage(i) {
    var conv = currentConv();
    if (!conv || !conv.messages[i] || ui.streaming) return;
    if (tts.active) stopSpeech();
    dropMessageImages(conv.messages[i]);
    conv.messages.splice(i, 1);
    conv.ctx = null;
    conv.updatedAt = Date.now();
    save();
    renderChat();
    refreshImageStats().then(updateGuardNote);
  }

  function regenerate(i) {
    var conv = currentConv();
    if (!conv || ui.streaming) return;
    while (conv.messages.length && conv.messages[conv.messages.length - 1].role === 'assistant') {
      conv.messages.pop();
    }
    if (!conv.messages.length) return;
    save();
    renderChat();
    runAssistant(true);
  }

  function send() {
    if (ui.streaming) {
      if (ui.abort) ui.abort.abort();
      return;
    }
    if (ui.sending) return;
    stopSpeech();
    var text = inputEl.value.trim();
    var pending = ui.pending.slice();
    if (!text && !pending.length) return;
    var conv = ensureConv();
    if (!(state.settings.apiKey || '').trim()) {
      openSettings();
      toast('请先填写 API Key');
      return;
    }
    requestPersistence();
    if (pending.length && state.settings.model !== 'deepseek-flash') {
      state.settings.model = 'deepseek-flash';
      syncSeg('#segModel', state.settings.model);
      syncModelNote();
      updateBar();
      toast('识图需要 V4.1 Flash，已自动切换');
    }

    ui.sending = true;
    inputEl.value = '';
    voice.finalText = '';
    clearPending();
    autosize();
    syncSend();

    // 图片先落 IndexedDB，成功后再把引用写进消息，避免消息指向不存在的图
    Promise.all(pending.map(storePendingImage))
      .then(function (items) {
        ui.sending = false;
        if (state.convs.indexOf(conv) < 0) return;
        var imgs = items.filter(Boolean);
        if (pending.length && imgs.length < pending.length) {
          toast('有图片没能保存，已跳过');
        }
        var userMsg = { role: 'user', content: text, ts: Date.now() };
        if (imgs.length) userMsg.images = imgs;
        conv.messages.push(userMsg);
        if (!conv.title || conv.title === '新对话') conv.title = titleFrom(conv);
        conv.updatedAt = Date.now();
        save();
        atBottom = true;
        renderChat();
        scrollToBottom(true);
        renderDrawer();
        refreshImageStats().then(updateGuardNote);
        maybeAutoCleanImages();
        runAssistant(true);
      })
      .catch(function () {
        ui.sending = false;
        if (!inputEl.value.trim()) {
          inputEl.value = text;
          autosize();
        }
        syncSend();
        toast('图片保存失败，先发文字');
      });
  }

  function describeErr(err) {
    if (!err) return '发生未知错误';
    var m = err.message || '请求失败';
    if (err.status && err.detail) {
      var d = String(err.detail).slice(0, 160);
      if (d && m.indexOf(d) === -1) m += '：' + d;
    }
    return m;
  }

  function runAssistant(allowRetry, keepOverride) {
    var conv = currentConv();
    if (!conv) return;
    var s = state.settings;
    if (!(s.apiKey || '').trim()) {
      openSettings();
      toast('请先填写 API Key');
      return;
    }

    var apiMessages = buildApiMessages(conv, s, keepOverride || s.keepTurns, CONTEXT_BUDGET);
    if (!apiMessages.length) return;
    // 系统消息（时间/位置/角色/记忆）不占对话条数，按实际发出去的对话消息算
    var sentCount = apiMessages.filter(function (m) {
      return m.role !== 'system';
    }).length;
    conv.trimmed = Math.max(0, countableMessages(conv) - sentCount);

    var useWeb = !!state.settings.webSearch;
    if (useWeb && s.model !== 'deepseek-flash') {
      s.model = 'deepseek-flash';
      syncSeg('#segModel', s.model);
      syncModelNote();
      updateBar();
      toast('联网搜索需要 V4.1 Flash，已自动切换');
    }
    var msg = {
      role: 'assistant',
      content: '',
      ts: Date.now(),
      streaming: true,
      web: useWeb
    };
    conv.messages.push(msg);
    var idx = conv.messages.length - 1;

    ui.streaming = true;
    ui.msg = msg;
    ui.idx = idx;
    ui.abort = window.AbortController ? new AbortController() : null;

    renderChat();
    syncSend();
    scrollToBottom(true);
    if (state.settings.ttsAuto === 'on' || voice.on) beginRead(idx);

    var t0 = Date.now();
    var removed = false;
    var retry = false;
    var retryKeep = 0;

    return hydrateApiMessages(apiMessages)
      .then(function (hydrated) {
        return streamChat({
          apiKey: s.apiKey.trim(),
          model: s.model,
          messages: hydrated,
          thinking: !!s.thinking,
          effort: s.effort,
          temperature: Number(s.temperature),
          signal: ui.abort ? ui.abort.signal : undefined,
          onContent: function (c) {
            msg.content = stripThink(c);
            schedulePaint();
          },
          onUsage: function (u) {
            msg.usage = u;
          },
          web: useWeb,
          onCitations: function (list) {
            msg.citations = list;
          }
        });
      })
      .then(function (r) {
        msg.streaming = false;
        if (!msg.content) msg.error = '模型没有生成回答，请重试';
        msg.usage = r.usage || msg.usage;
        msg.ms = Date.now() - t0;
        if (r.citations && r.citations.length) msg.citations = r.citations;
        if (r.searched) msg.searched = true;
        if (msg.usage && typeof msg.usage.prompt_tokens === 'number') {
          conv.ctx = (msg.usage.prompt_tokens || 0) + (msg.usage.completion_tokens || 0);
        }
        if (tts.active && tts.idx === idx) {
          if (tts.engine === 'system') flushSpeech(msg.content);
          else if (msg.content) deepseekSay(stripForSpeech(msg.content), state.settings.ttsVoice);
          else stopSpeech();
        }
      })
      .catch(function (err) {
        msg.streaming = false;
        if (err && err.name === 'AbortError') {
          if (!msg.content) {
            conv.messages.splice(idx, 1);
            removed = true;
          } else msg.stopped = true;
        } else if (err && err.code === 'BLOCKED') {
          // 单用户场景：已生成的部分保留，不撤回，只标注被截断
          msg.blocked = true;
          msg.error = msg.content
            ? '后面这段被安全策略截断了，前面已生成的内容保留在上面。'
            : '这条内容被安全策略拦截了，换个说法或换个角度试试。';
        } else if (allowRetry && isContextError(err)) {
          conv.messages.splice(idx, 1);
          removed = true;
          retry = true;
          var baseKeep = keepOverride || s.keepTurns;
          retryKeep = baseKeep > 0 ? Math.max(2, Math.floor(baseKeep / 2)) : 40;
        } else {
          msg.error = describeErr(err);
          if (tts.active && tts.idx === idx) stopSpeech();
        }
      })
      .then(function () {
        ui.streaming = false;
        ui.abort = null;
        ui.msg = null;
        if (!removed && (!conv.title || conv.title === '新对话')) conv.title = titleFrom(conv);
        conv.updatedAt = Date.now();
        renderChat();
        syncSend();
        scrollToBottom();
        renderDrawer();
        flushSave();
        if (retry) {
          toast('上下文过长，已临时精简历史后重试');
          return runAssistant(false, retryKeep);
        }
        if (convTokens(conv) > memTriggerOf(state.settings)) {
          setTimeout(function () {
            compactMemory(conv);
          }, 600);
        } else if (!msg.error && !removed && profileDue(conv, state.settings)) {
          setTimeout(function () {
            updateProfile(conv);
          }, 1600);
        }
      });
  }

  /* ---------- composer ---------- */

  function autosize() {
    inputEl.style.height = 'auto';
    inputEl.style.height = Math.min(inputEl.scrollHeight, 132) + 'px';
  }
  function syncSend() {
    if (ui.streaming) {
      sendEl.classList.add('stop');
      sendEl.disabled = false;
      sendEl.innerHTML = ICON.stop;
    } else {
      sendEl.classList.remove('stop');
      sendEl.innerHTML = ICON.send;
      sendEl.disabled = ui.sending || (!inputEl.value.trim() && !ui.pending.length);
    }
  }

  /* ---------- drawer / sheet ---------- */

  function openDrawer() {
    if (desktopMQ.matches) {
      // 桌面端：会话栏常驻，按钮变成收起 / 展开
      var collapsed = document.body.classList.toggle('sb-collapsed');
      state.settings.sidebar = !collapsed;
      save();
      return;
    }
    renderDrawer();
    $('#drawer').classList.add('on');
    $('#backdrop').classList.add('on');
  }
  function closeDrawer() {
    $('#drawer').classList.remove('on');
    $('#backdrop').classList.remove('on');
  }

  function openSettings() {
    var s = state.settings;
    var c0 = currentConv();
    $('#inpKey').value = s.apiKey || '';
    $('#inpSystem').value = c0 && typeof c0.system === 'string' ? c0.system : '';
    $('#inpUserPersona').value =
      c0 && typeof c0.userPersona === 'string' ? c0.userPersona : '';
    $('#inpRelationship').value =
      c0 && typeof c0.relationship === 'string' ? c0.relationship : '';
    syncPersonaUI(c0);
    syncSeg('#segAutoProfile', s.autoProfile === false ? 'off' : 'on');
    updateProfileNote(c0);
    $('#inpMemory').value = (c0 && c0.memory && c0.memory.text) || '';
    updateMemNote(c0);
    $('#inpTemp').value = s.temperature;
    $('#tempVal').textContent = Number(s.temperature).toFixed(1);
    paintRange($('#inpTemp'));
    syncSeg('#segMemory', String(s.keepTurns));
    syncSeg('#segModel', s.model);
    syncSeg('#segThink', s.thinking ? 'on' : 'off');
    syncSeg('#segEffort', s.effort || 'high');
    syncSeg('#segMemLevel', s.memLevel || 'rich');
    syncSeg('#segMemTrigger', String(memTriggerOf(s)));
    syncSeg('#segTtsAuto', s.ttsAuto === 'on' ? 'on' : 'off');
    syncSeg('#segTtsVoice', s.ttsVoice || 'system');
    $('#inpTtsRate').value = s.ttsRate || 1;
    $('#ttsRateVal').textContent =
      Number(s.ttsRate || 1)
        .toFixed(2)
        .replace(/0$/, '') + '×';
    paintRange($('#inpTtsRate'));
    syncTtsNote();
    syncSeg('#segTheme', s.theme);
    syncSeg('#segSkeuo', s.skeuo === false ? 'off' : 'on');
    syncAvatarUI();
    syncSeg('#segAutoClean', s.autoClean === false ? 'off' : 'on');
    syncModelNote();
    syncKeyNote();
    syncGeoUI();
    syncTimeUI();
    updateBackupNote();
    refreshImageStats().then(updateGuardNote);
    refreshQuota();
    updateGuardNote();
    fetchBalance(false);
    closeDrawer();
    $('#settings').classList.add('on');
    $('#backdrop').classList.add('on');
  }
  function closeSettings() {
    $('#settings').classList.remove('on');
    $('#backdrop').classList.remove('on');
    flushSave();
  }
  function paintRange(el) {
    if (!el) return;
    var min = Number(el.min),
      max = Number(el.max),
      v = Number(el.value);
    var p = max > min ? ((v - min) / (max - min)) * 100 : 0;
    el.style.setProperty('--p', p + '%');
  }

  function syncSeg(sel, val) {
    var btns = document.querySelectorAll(sel + ' button');
    for (var i = 0; i < btns.length; i++) {
      btns[i].classList.toggle('on', btns[i].getAttribute('data-v') === val);
    }
  }
  function syncModelNote() {
    var s = state.settings;
    var m =
      MODELS.filter(function (x) {
        return x.id === s.model;
      })[0] || MODELS[0];
    $('#modelDesc').textContent = m.desc + (m.vision ? ' · 可以发图片' : ' · 不支持图片');
    var thinking = !!s.thinking;
    $('#inpTemp').disabled = thinking;
    $('#tempField').style.opacity = thinking ? 0.42 : 1;
    $('#tempTip').textContent = thinking
      ? '思考模式下温度不生效，关掉思考才可调'
      : '值越低回答越稳定，越高越发散';
    var ef = $('#effortField');
    if (ef) ef.style.display = thinking ? '' : 'none';
  }
  function syncTtsNote() {
    var deep = state.settings.ttsVoice !== 'system';
    var note = document.getElementById('ttsNote');
    if (note) {
      note.textContent = deep
        ? 'Stella / Tide 由 DeepSeek 合成，更自然，按字符计费（中文约 ¥0.03/百字）'
        : '系统语音使用手机自带中文发音，免费、离线、零延迟';
    }
    var rf = document.getElementById('rateField');
    if (rf) rf.style.display = deep ? 'none' : '';
  }

  function syncPersonaUI(conv) {
    var labels = [
      ['sysLabel', '本对话的角色设定'],
      ['userLabel', '我的人设'],
      ['relationLabel', '我们的关系']
    ];
    labels.forEach(function (x) {
      var el = document.getElementById(x[0]);
      if (el) el.textContent = x[1];
    });
    var notes = [
      ['sysNote', '只对当前对话生效；新建对话默认为空，不会继承。'],
      ['userNote', '告诉它你是谁：称呼、年龄、职业、性格、偏好。只对当前对话生效。'],
      ['relationNote', '你们之间的关系，比如「认识十年的朋友」「刚认识」「恋人」。只对当前对话生效。']
    ];
    notes.forEach(function (x) {
      var el = document.getElementById(x[0]);
      if (el) el.textContent = conv ? x[1] : '先新建一个对话，再设置。';
    });
    ['inpSystem', 'inpUserPersona', 'inpRelationship'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.disabled = !conv;
    });
    [
      ['swSystem', 'useSystem'],
      ['swUserPersona', 'useUserPersona'],
      ['swRelationship', 'useRelationship']
    ].forEach(function (x) {
      var el = document.getElementById(x[0]);
      if (!el) return;
      var on = conv ? conv[x[1]] !== false : true;
      el.classList.toggle('on', on);
      el.setAttribute('aria-checked', on ? 'true' : 'false');
      el.disabled = !conv;
    });
  }

  function updateProfileNote(conv) {
    // 自动更新可能在别的对话里跑；不要把 A 的状态写进 B 的面板
    if (conv && currentConv() !== conv) return;
    var el = document.getElementById('profileNote');
    if (!el) return;
    if (!conv) {
      el.textContent = '先打开一个对话。';
      return;
    }
    if (ui.profileBusy[conv.id]) {
      el.textContent = '正在根据对话更新…';
      return;
    }
    var every = Number(state.settings.profileEvery) || 4;
    var rounds = Math.max(1, Math.round(every / 2));
    var base =
      state.settings.autoProfile === false
        ? '自动更新已关闭，可以手动点「立即更新」。'
        : '每 ' + rounds + ' 轮对话后自动更新；只改当前对话。';
    if (conv.profileAt) {
      var d = new Date(conv.profileAt);
      var hh = ('0' + d.getHours()).slice(-2);
      var mm = ('0' + d.getMinutes()).slice(-2);
      el.textContent =
        '上次更新 ' + (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hh + ':' + mm + ' · ' + base;
    } else {
      el.textContent = base + ' 还没有更新过。';
    }
  }

  function refreshProfileFields(conv) {
    if (!conv || currentConv() !== conv) return;
    var panel = document.getElementById('settings');
    if (!panel || !panel.classList.contains('on')) return;
    [
      ['inpSystem', 'system'],
      ['inpUserPersona', 'userPersona'],
      ['inpRelationship', 'relationship']
    ].forEach(function (pair) {
      var el = document.getElementById(pair[0]);
      if (!el || document.activeElement === el) return;
      el.value = conv[pair[1]] || '';
    });
    updateProfileNote(conv);
  }

  function updateProfile(conv, opts) {
    conv = conv || currentConv();
    opts = opts || {};
    if (!conv) {
      if (opts.manual) toast('先打开一个对话');
      return Promise.resolve(false);
    }
    if (ui.profileBusy[conv.id]) {
      if (opts.manual) toast('正在更新，稍等一下');
      return Promise.resolve(false);
    }
    if (ui.streaming) {
      if (opts.manual) toast('等这轮回复结束再更新');
      return Promise.resolve(false);
    }
    if (conv.compacting) {
      if (opts.manual) toast('等长期记忆整理完再更新');
      return Promise.resolve(false);
    }
    if (conv.useSystem === false && conv.useUserPersona === false && conv.useRelationship === false) {
      if (opts.manual) toast('三项设定都已关闭');
      return Promise.resolve(false);
    }
    var s = state.settings;
    if (!(s.apiKey || '').trim()) {
      if (opts.manual) toast('先填入 API Key');
      return Promise.resolve(false);
    }
    var list = sendableMessages(conv);
    if (list.length < 2) {
      if (opts.manual) toast('先聊两句再更新');
      return Promise.resolve(false);
    }

    var before = {
      system: conv.system || '',
      userPersona: conv.userPersona || '',
      relationship: conv.relationship || ''
    };
    ui.profileBusy[conv.id] = true;
    updateProfileNote(conv);
    if (opts.manual) toast('正在更新角色设定…');

    return streamChat({
      apiKey: s.apiKey.trim(),
      model: 'deepseek-flash',
      messages: [
        {
          role: 'user',
          content: buildProfilePrompt(before, list.slice(-24))
        }
      ],
      thinking: false,
      temperature: 0.2
    })
      .then(function (r) {
        var data = parseProfileJSON(stripThink(r && r.content));
        if (!data) throw new Error('模型返回格式不对');
        if (!opts.manual && state.settings.autoProfile === false) return false;
        var applied = applyProfileFields(conv, before, data);
        if (!applied) {
          // 用户刚刚手动改过，保留手动内容，不写入这次结果
          if (opts.manual) toast('设定刚被手动改过，这次没有覆盖');
          return false;
        }
        var changed =
          before.system !== (conv.system || '') ||
          before.userPersona !== (conv.userPersona || '') ||
          before.relationship !== (conv.relationship || '');
        conv.profileAt = Date.now();
        refreshProfileFields(conv);
        flushSave();
        if (opts.manual) toast(changed ? '角色设定已更新' : '没有需要更新的内容');
        return true;
      })
      .catch(function (e) {
        if (opts.manual) toast('更新失败：' + ((e && e.message) || '未知错误'));
        return false;
      })
      .then(function (ok) {
        delete ui.profileBusy[conv.id];
        updateProfileNote(conv);
        return ok;
      });
  }

  function updateMemNote(conv) {
    var el = document.getElementById('memNote');
    if (!el) return;
    if (!conv || !conv.memory || !conv.memory.text) {
      el.textContent =
        '还没有记忆。聊到约 ' +
        fmtTokens(memTriggerOf(state.settings)) +
        ' token 后会自动整理，也可以点「立即整理」。';
      return;
    }
    var d = new Date(conv.memory.at || Date.now());
    var hh = ('0' + d.getHours()).slice(-2);
    var mm = ('0' + d.getMinutes()).slice(-2);
    var covered = conv.cutoff
      ? conv.messages.filter(function (m) {
          return m.ts && m.ts < conv.cutoff;
        }).length
      : 0;
    el.textContent =
      '更新于 ' +
      (d.getMonth() + 1) +
      '/' +
      d.getDate() +
      ' ' +
      hh +
      ':' +
      mm +
      (covered ? ' · 已压缩 ' + covered + ' 条消息' : '') +
      ' · 可手动修改';
  }

  function syncKeyNote() {
    var v = ($('#inpKey').value || '').trim();
    $('#keyNote').textContent = v
      ? v.slice(0, 6) + '••••' + v.slice(-4) + ' · 仅保存在本机'
      : '格式类似 sk-xxxxxxxx，创建于 platform.deepseek.com';
  }

  /* ---------- setup ---------- */

  function bind() {
    $('#openDrawer').addEventListener('click', openDrawer);
    $('#backdrop').addEventListener('click', function () {
      closeDrawer();
      closeSettings();
    });
    $('#newChat').addEventListener('click', newConv);
    $('#drawerNew').addEventListener('click', newConv);
    $('#btnProactive').addEventListener('click', proactiveOpen);
    $('#openSettings').addEventListener('click', openSettings);
    $('#closeSettings').addEventListener('click', closeSettings);
    sendEl.addEventListener('click', send);

    inputEl.addEventListener('input', function () {
      autosize();
      syncSend();
    });
    inputEl.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter') return;
      if (e.isComposing || e.keyCode === 229) return;
      if (e.metaKey || e.ctrlKey) {
        e.preventDefault();
        send();
        return;
      }
      // 桌面端：Enter 直接发送，Shift + Enter 换行；手机保持 Enter 换行
      if (fineMQ.matches && !e.shiftKey) {
        e.preventDefault();
        send();
      }
    });
    inputEl.addEventListener('focus', function () {
      setTimeout(function () {
        atBottom = true;
        scrollToBottom(true);
      }, 250);
    });

    $('#barSub').addEventListener('click', function () {
      var conv = currentConv();
      if (!conv) return;
      var used = convTokens(conv);
      var pct = (used / CONTEXT_BUDGET) * 100;
      var src = typeof conv.ctx === 'number' ? '实际用量' : '本地估算';
      toast(
        '已用 ' +
          used.toLocaleString() +
          ' tokens（' +
          src +
          '）\n' +
          '发送上限 ' +
          fmtTokens(CONTEXT_BUDGET) +
          '，模型上限 ' +
          fmtTokens(CTX_LIMIT) +
          '\n' +
          (pct >= 85 ? '即将开始省略较早的消息' : '还剩 ' + fmtTokens(CONTEXT_BUDGET - used))
      );
    });

    chatEl.addEventListener(
      'scroll',
      function () {
        atBottom = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 90;
        updateScrollState();
      },
      { passive: true }
    );

    $('#fab').addEventListener('click', function () {
      scrollToBottom(true);
    });

    document.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.closest) return;

      var cp = t.closest('[data-cp]');
      if (cp) {
        var pre = cp.closest('.code');
        var code = pre ? pre.querySelector('code') : null;
        var txt = code ? code.innerText : '';
        copyText(txt).then(function (ok) {
          if (ok) {
            cp.textContent = '已复制';
            cp.classList.add('done');
            setTimeout(function () {
              cp.textContent = '复制';
              cp.classList.remove('done');
            }, 1400);
          } else toast('复制失败，请长按选择文本');
        });
        return;
      }

      var chip = t.closest('[data-chip]');
      if (chip) {
        inputEl.value = chip.getAttribute('data-chip');
        autosize();
        syncSend();
        inputEl.focus();
        return;
      }

      var att = t.closest('.att');
      if (att) {
        var src = att.getAttribute('src');
        if (src) {
          openLightbox(src);
          return;
        }
        var imgId = att.getAttribute('data-img-id');
        if (imgId) {
          imgGet(imgId)
            .then(function (rec) {
              if (rec && rec.blob) openLightbox(URL.createObjectURL(rec.blob), true);
            })
            .catch(function () {});
        }
        return;
      }

      var act = t.closest('[data-act]');
      if (act) {
        var a = act.getAttribute('data-act');
        var conv = currentConv();
        if (a === 'settings') {
          openSettings();
          return;
        }
        if (a === 'recover') {
          restoreBackup();
          return;
        }
        if (a === 'more') {
          ui.renderLimit += 60;
          renderChat();
          return;
        }
        if (!conv) return;
        if (a === 'copy') {
          var m = conv.messages[+act.getAttribute('data-i')];
          if (!m) return;
          copyText(m.content || '').then(function (ok) {
            toast(ok ? '已复制' : '复制失败，请长按选择文本');
          });
          return;
        }
        if (a === 'speak') {
          var si = Number(act.getAttribute('data-i'));
          if (tts.active && tts.idx === si) stopSpeech();
          else startSpeak(si);
          return;
        }
        if (a === 'del') {
          deleteMessage(+act.getAttribute('data-i'));
          return;
        }
        if (a === 'regen' || a === 'retry') {
          regenerate(+act.getAttribute('data-i'));
          return;
        }
      }

      var starBtn = t.closest('[data-star]');
      if (starBtn) {
        e.stopPropagation();
        toggleStar(starBtn.getAttribute('data-star'));
        return;
      }

      var convRow = t.closest('.conv');
      if (convRow) {
        var del = t.closest('.conv-del');
        if (del) {
          e.stopPropagation();
          var id = del.getAttribute('data-del');
          if (del.classList.contains('arm')) {
            deleteConv(id);
          } else {
            var all = document.querySelectorAll('.conv-del.arm');
            for (var k = 0; k < all.length; k++) all[k].classList.remove('arm');
            del.classList.add('arm');
            del.title = '再点一次删除';
            setTimeout(function () {
              del.classList.remove('arm');
            }, 2500);
            toast('再点一次删除该会话');
          }
          return;
        }
        switchConv(convRow.getAttribute('data-id'));
      }
    });

    // settings inputs
    $('#inpKey').addEventListener('input', function () {
      state.settings.apiKey = $('#inpKey').value;
      syncKeyNote();
      updateBar();
      save();
    });
    var keyEye = $('#keyEye');
    keyEye.addEventListener('click', function () {
      var el = $('#inpKey');
      var show = el.type === 'password';
      el.type = show ? 'text' : 'password';
      keyEye.textContent = show ? '隐藏' : '显示';
    });
    $('#inpSystem').addEventListener('input', function () {
      var v = $('#inpSystem').value;
      var c = currentConv();
      if (c) c.system = v;
      save();
    });
    $('#inpUserPersona').addEventListener('input', function () {
      var v = $('#inpUserPersona').value;
      var c = currentConv();
      if (c) c.userPersona = v;
      save();
    });
    $('#inpRelationship').addEventListener('input', function () {
      var v = $('#inpRelationship').value;
      var c = currentConv();
      if (c) c.relationship = v;
      save();
    });
    $('#inpTemp').addEventListener('input', function () {
      state.settings.temperature = Number($('#inpTemp').value);
      $('#tempVal').textContent = Number(state.settings.temperature).toFixed(1);
      paintRange($('#inpTemp'));
      save();
    });
    document.querySelectorAll('#segMemory button').forEach(function (b) {
      b.addEventListener('click', function () {
        state.settings.keepTurns = Number(b.getAttribute('data-v'));
        syncSeg('#segMemory', b.getAttribute('data-v'));
        save();
      });
    });
    $('#webToggle').addEventListener('click', function () {
      state.settings.webSearch = !state.settings.webSearch;
      syncWebToggle();
      save();
      toast(state.settings.webSearch ? '联网搜索已开启，这条问题允许联网' : '联网搜索已关闭');
    });

    $('#mic').addEventListener('click', toggleVoice);

    $('#attach').addEventListener('click', function () {
      $('#fileInput').click();
    });
    $('#fileInput').addEventListener('change', function (e) {
      addFiles(e.target.files);
      e.target.value = '';
    });
    $('#preview').addEventListener('click', function (e) {
      var b = e.target.closest('[data-rm]');
      if (!b) return;
      var gone = ui.pending.splice(Number(b.getAttribute('data-rm')), 1)[0];
      if (gone && gone.url) {
        try {
          URL.revokeObjectURL(gone.url);
        } catch (err) {}
      }
      renderPreview();
      syncSend();
    });
    $('#lightbox').addEventListener('click', function () {
      closeLightbox();
    });

    document.querySelectorAll('#segTtsAuto button').forEach(function (b) {
      b.addEventListener('click', function () {
        state.settings.ttsAuto = b.getAttribute('data-v');
        syncSeg('#segTtsAuto', state.settings.ttsAuto);
        save();
        if (state.settings.ttsAuto === 'on') {
          // 借这次点击解锁 iOS 的自动播放
          try {
            if (window.speechSynthesis) speechSynthesis.speak(new SpeechSynthesisUtterance(' '));
          } catch (e) {}
          toast('已开启自动朗读');
        }
      });
    });

    document.querySelectorAll('#segTtsVoice button').forEach(function (b) {
      b.addEventListener('click', function () {
        state.settings.ttsVoice = b.getAttribute('data-v');
        syncSeg('#segTtsVoice', state.settings.ttsVoice);
        syncTtsNote();
        stopSpeech();
        save();
      });
    });

    $('#inpTtsRate').addEventListener('input', function () {
      state.settings.ttsRate = Number($('#inpTtsRate').value);
      $('#ttsRateVal').textContent = state.settings.ttsRate.toFixed(2).replace(/0$/, '') + '×';
      paintRange($('#inpTtsRate'));
      save();
    });

    document.querySelectorAll('#segMemLevel button').forEach(function (b) {
      b.addEventListener('click', function () {
        state.settings.memLevel = b.getAttribute('data-v');
        syncSeg('#segMemLevel', state.settings.memLevel);
        save();
      });
    });
    document.querySelectorAll('#segMemTrigger button').forEach(function (b) {
      b.addEventListener('click', function () {
        state.settings.memTrigger = memTriggerOf({
          memTrigger: Number(b.getAttribute('data-v'))
        });
        syncSeg('#segMemTrigger', String(state.settings.memTrigger));
        save();
        updateMemNote(currentConv());
      });
    });

    document.querySelectorAll('#segThink button').forEach(function (b) {
      b.addEventListener('click', function () {
        state.settings.thinking = b.getAttribute('data-v') === 'on';
        syncSeg('#segThink', state.settings.thinking ? 'on' : 'off');
        syncModelNote();
        save();
      });
    });
    document.querySelectorAll('#segEffort button').forEach(function (b) {
      b.addEventListener('click', function () {
        state.settings.effort = b.getAttribute('data-v');
        syncSeg('#segEffort', state.settings.effort);
        save();
      });
    });

    document.querySelectorAll('#segModel button').forEach(function (b) {
      b.addEventListener('click', function () {
        state.settings.model = b.getAttribute('data-v');
        syncSeg('#segModel', state.settings.model);
        syncModelNote();
        updateBar();
        save();
      });
    });
    document.querySelectorAll('.persona-switch').forEach(function (b) {
      b.addEventListener('click', function () {
        var conv = currentConv();
        if (!conv) return;
        var key = b.getAttribute('data-key');
        conv[key] = conv[key] === false;
        save();
        syncPersonaUI(conv);
        toast(b.getAttribute('data-label') + (conv[key] ? '已启用' : '已关闭'));
      });
    });
    document.querySelectorAll('#segAutoProfile button').forEach(function (b) {
      b.addEventListener('click', function () {
        state.settings.autoProfile = b.getAttribute('data-v') !== 'off';
        syncSeg('#segAutoProfile', state.settings.autoProfile ? 'on' : 'off');
        updateProfileNote(currentConv());
        save();
      });
    });
    $('#btnProfileNow').addEventListener('click', function () {
      updateProfile(currentConv(), { manual: true });
    });

    document.querySelectorAll('#segAutoClean button').forEach(function (b) {
      b.addEventListener('click', function () {
        state.settings.autoClean = b.getAttribute('data-v') !== 'off';
        syncSeg('#segAutoClean', state.settings.autoClean ? 'on' : 'off');
        save();
        if (state.settings.autoClean) {
          maybeAutoCleanLocal();
          maybeAutoCleanImages();
        }
      });
    });
    document.querySelectorAll('#segSkeuo button').forEach(function (b) {
      b.addEventListener('click', function () {
        state.settings.skeuo = b.getAttribute('data-v') !== 'off';
        syncSeg('#segSkeuo', state.settings.skeuo ? 'on' : 'off');
        applyTheme();
        save();
      });
    });
    document.querySelectorAll('#segTheme button').forEach(function (b) {
      b.addEventListener('click', function () {
        state.settings.theme = b.getAttribute('data-v');
        syncSeg('#segTheme', state.settings.theme);
        applyTheme();
        save();
      });
    });
    $('#btnAvatar').addEventListener('click', function () {
      $('#fileAvatar').click();
    });
    $('#fileAvatar').addEventListener('change', function (e) {
      var f = e.target.files && e.target.files[0];
      if (f) setAvatar(f);
      e.target.value = '';
    });
    $('#btnAvatarReset').addEventListener('click', resetAvatar);

    // data ops
    $('#inpMemory').addEventListener('input', function () {
      var conv = currentConv();
      if (!conv) return;
      var v = $('#inpMemory').value;
      if (!v.trim()) {
        conv.memory = null;
      } else {
        conv.memory = conv.memory || {};
        conv.memory.text = v;
        conv.memory.at = Date.now();
      }
      save();
      renderChat();
    });

    $('#btnCompact').addEventListener('click', function () {
      compactMemory(null, { manual: true }).then(function () {
        var conv = currentConv();
        $('#inpMemory').value = (conv && conv.memory && conv.memory.text) || '';
        updateMemNote(conv);
      });
    });

    $('#btnForget').addEventListener('click', function () {
      var b = $('#btnForget');
      if (!b.classList.contains('arm')) {
        b.setAttribute('data-orig', b.textContent);
        b.classList.add('arm');
        b.textContent = '再点一次';
        setTimeout(function () {
          b.classList.remove('arm');
          b.textContent = b.getAttribute('data-orig') || '清空记忆';
        }, 3000);
        return;
      }
      var conv = currentConv();
      if (conv) {
        conv.memory = null;
        conv.cutoff = 0;
        conv.ctx = null;
      }
      $('#inpMemory').value = '';
      updateMemNote(conv);
      b.classList.remove('arm');
      b.textContent = b.getAttribute('data-orig') || '清空记忆';
      save();
      renderChat();
      updateBar();
      toast('记忆已清空');
    });

    $('#btnBalance').addEventListener('click', function () {
      fetchBalance(true);
    });
    $('#btnGeo').addEventListener('click', requestGeo);
    document.querySelectorAll('#segTime button').forEach(function (b) {
      b.addEventListener('click', function () {
        var mode = b.getAttribute('data-v');
        state.settings.timeMode = mode;
        if (mode === 'manual' && !state.settings.timeValue) {
          state.settings.timeValue = localInputValue(new Date());
        }
        save();
        syncTimeUI();
      });
    });
    $('#inpTime').addEventListener('change', function () {
      var v = this.value;
      if (!v) return;
      state.settings.timeValue = v;
      state.settings.timeMode = 'manual';
      save();
      syncTimeUI();
      toast('模型看到的时间已改为 ' + v.replace('T', ' '));
    });
    $('#btnTimeNow').addEventListener('click', function () {
      state.settings.timeValue = localInputValue(new Date());
      state.settings.timeMode = 'manual';
      save();
      syncTimeUI();
    });
    document.querySelectorAll('#segGeo button').forEach(function (b) {
      b.addEventListener('click', function () {
        state.settings.geo = state.settings.geo || {};
        state.settings.geo.on = b.getAttribute('data-v') === 'on';
        save();
        syncGeoUI();
      });
    });
    $('#btnRestore').addEventListener('click', restoreBackup);
    $('#btnSnapshots').addEventListener('click', loadSnapshots);
    $('#snapList').addEventListener('click', function (e) {
      var b = e.target.closest('[data-snap]');
      if (b) restoreSnapshot(b.getAttribute('data-snap'));
    });
    $('#btnExport').addEventListener('click', exportData);
    $('#btnImport').addEventListener('click', function () {
      $('#fileImport').click();
    });
    $('#fileImport').addEventListener('change', importData);
    $('#btnPruneImages').addEventListener('click', function () {
      if (ui.streaming) {
        toast('等这轮回复结束再清理');
        return;
      }
      var b = $('#btnPruneImages');
      if (!b.classList.contains('arm')) {
        b.classList.add('arm');
        b.textContent = '再点一次，删除旧图片';
        setTimeout(function () {
          b.classList.remove('arm');
          b.textContent = '清理旧图片';
        }, 3000);
        return;
      }
      b.classList.remove('arm');
      b.textContent = '清理旧图片';
      var n = pruneOldImages(8);
      var ok = flushSave();
      renderChat();
      updateGuardNote();
      setTimeout(function () {
        refreshImageStats().then(updateGuardNote);
      }, 300);
      if (ok === false) toast('已清理 ' + n + ' 张图片，但文字仍然过多，请先导出备份');
      else toast(n ? '已清理 ' + n + ' 张旧图片，文字保留' : '没有可清理的旧图片');
    });

    $('#btnClearAll').addEventListener('click', function () {
      var b = $('#btnClearAll');
      if (!b.classList.contains('arm')) {
        b.classList.add('arm');
        b.textContent = '再点一次，确认清空全部对话';
        setTimeout(function () {
          b.classList.remove('arm');
          b.textContent = '清空全部对话';
        }, 3000);
        return;
      }
      state.convs = [];
      state.currentId = null;
      releaseImageCache();
      clearPending();
      imgClear();
      save();
      renderChat();
      renderDrawer();
      b.classList.remove('arm');
      b.textContent = '清空全部对话';
      refreshImageStats().then(updateGuardNote);
      toast('已清空');
    });

    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      var lb = $('#lightbox');
      if (lb && lb.classList.contains('on')) {
        closeLightbox();
        return;
      }
      if ($('#settings').classList.contains('on')) {
        closeSettings();
        return;
      }
      if ($('#drawer').classList.contains('on')) closeDrawer();
    });

    // 桌面端：粘贴图片、拖拽图片进来
    document.addEventListener('paste', function (e) {
      var cd = e.clipboardData;
      if (!cd) return;
      var files = [];
      for (var i = 0; i < cd.items.length; i++) {
        var it = cd.items[i];
        if (it.kind === 'file' && /^image\//.test(it.type)) {
          var f = it.getAsFile();
          if (f) files.push(f);
        }
      }
      if (files.length) {
        e.preventDefault();
        addFiles(files);
      }
    });
    function hasFileDrag(e) {
      var dt = e.dataTransfer;
      if (!dt) return false;
      for (var i = 0; i < dt.types.length; i++) if (dt.types[i] === 'Files') return true;
      return false;
    }
    ['dragenter', 'dragover'].forEach(function (ev) {
      window.addEventListener(ev, function (e) {
        if (!hasFileDrag(e)) return;
        e.preventDefault();
        document.body.classList.add('dragging');
      });
    });
    window.addEventListener('dragleave', function (e) {
      if (!e.relatedTarget) document.body.classList.remove('dragging');
    });
    window.addEventListener('drop', function (e) {
      if (!hasFileDrag(e)) return;
      e.preventDefault();
      document.body.classList.remove('dragging');
      addFiles(e.dataTransfer.files);
    });

    themeMQ.addEventListener('change', applyTheme);
    if (fineMQ.addEventListener) fineMQ.addEventListener('change', syncHint);
    window.addEventListener('resize', fitViewport);
    window.addEventListener('orientationchange', function () {
      setTimeout(fitViewport, 250);
    });
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', fitViewport);
      window.visualViewport.addEventListener('scroll', fitViewport);
    }
    setInterval(function () {
      if (ui.dirty && !ui.streaming && ui.serverMode !== false) pushBackup(true);
    }, 45000);
    probeServer().then(function (online) {
      if (online) {
        setTimeout(function () {
          if (hasAnyMessages()) pushBackup(true);
          else probeServerBackup();
        }, 2500);
      }
    });

    // 离线可打开：只在 HTTPS（或 localhost）下注册
    if ('serviceWorker' in navigator && window.isSecureContext) {
      navigator.serviceWorker.register('sw.js').catch(function () {});
    }
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden' && ui.dirty && navigator.sendBeacon) {
        try {
          navigator.sendBeacon(
            '/api/backup',
            new Blob([backupPayload()], { type: 'application/json' })
          );
          ui.dirty = false;
        } catch (e) {}
      }
    });
    window.addEventListener('pagehide', flushSave);
    window.addEventListener('beforeunload', flushSave);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') flushSave();
    });
    window.addEventListener('offline', function () {
      toast('网络已断开');
    });
  }

  /* ---------- 自动备份到电脑 ---------- */
  function backupHeader(convs) {
    var s = state.settings;
    return {
      app: 'deepseek-chat',
      version: 2,
      savedAt: new Date().toISOString(),
      settings: {
        model: s.model,
        system: s.system,
        userPersona: s.userPersona,
        relationship: s.relationship,
        temperature: s.temperature,
        keepTurns: s.keepTurns,
        theme: s.theme,
        thinking: s.thinking,
        effort: s.effort,
        memLevel: s.memLevel,
        ttsAuto: s.ttsAuto,
        ttsVoice: s.ttsVoice,
        ttsRate: s.ttsRate,
        avatar: isAvatarData(s.avatar) ? s.avatar : ''
      },
      currentId: state.currentId,
      convs: convs
    };
  }

  // 同步版本给 sendBeacon 用：图片只带引用，不带 data URL
  function backupPayload() {
    return JSON.stringify(backupHeader(state.convs));
  }

  // 异步版本给正常备份用：把 IDB 图片回填成 data URL，电脑上的快照才是完整可恢复的
  function backupPayloadAsync() {
    return hydrateConvsForExport(state.convs).then(function (convs) {
      return JSON.stringify(backupHeader(convs));
    });
  }

  function geoText() {
    var g = state.settings.geo || {};
    if (!g.city) return '未获取';
    return g.city + (g.district && g.district !== g.city ? ' ' + g.district : '');
  }

  function localInputValue(d) {
    var p = function (n) { return ('0' + n).slice(-2); };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
      'T' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function syncTimeUI() {
    var seg = document.querySelectorAll('#segTime button');
    var manual = state.settings.timeMode === 'manual';
    for (var i = 0; i < seg.length; i++) {
      seg[i].classList.toggle('on', seg[i].getAttribute('data-v') === (manual ? 'manual' : 'auto'));
    }
    var box = document.getElementById('timeManual');
    var inp = document.getElementById('inpTime');
    if (box) box.style.display = manual ? '' : 'none';
    if (inp) inp.value = state.settings.timeValue || localInputValue(new Date());
  }

  function syncGeoUI() {
    var v = document.getElementById('geoVal');
    var n = document.getElementById('geoNote');
    var g = state.settings.geo || {};
    if (v) v.textContent = geoText();
    if (n) {
      if (!g.city) {
        n.textContent = '点一下获取大致位置。只保留城市级别，不保存精确坐标。';
      } else {
        var d = new Date(g.at || Date.now());
        var p2 = function (x) {
          return ('0' + x).slice(-2);
        };
        n.textContent =
          '更新于 ' +
          (d.getMonth() + 1) +
          '/' +
          d.getDate() +
          ' ' +
          p2(d.getHours()) +
          ':' +
          p2(d.getMinutes()) +
          ' · 仅城市级别，不发送精确坐标';
      }
    }
    var seg = document.querySelectorAll('#segGeo button');
    for (var i = 0; i < seg.length; i++) {
      seg[i].classList.toggle('on', seg[i].getAttribute('data-v') === (g.on ? 'on' : 'off'));
    }
  }

  function requestGeo() {
    var prev = geoText();
    var set = function (txt) {
      var v = document.getElementById('geoVal');
      if (v) v.textContent = txt;
    };
    if (!navigator.geolocation) {
      toast('这个浏览器不支持定位');
      return;
    }
    if (!window.isSecureContext) {
      toast('定位需要 HTTPS 页面');
      return;
    }
    set('定位中…');
    navigator.geolocation.getCurrentPosition(
      function (pos) {
        var lat = Math.round(pos.coords.latitude * 100) / 100;
        var lon = Math.round(pos.coords.longitude * 100) / 100;
        var done = function (city, district) {
          state.settings.geo = { city: city, district: district || '', at: Date.now(), on: true };
          save();
          syncGeoUI();
          toast(city ? '位置已更新：' + city : '位置已更新');
        };
        fetch(
          'https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=' +
            lat +
            '&longitude=' +
            lon +
            '&localityLanguage=zh'
        )
          .then(function (r) {
            return r.ok ? r.json() : null;
          })
          .then(function (j) {
            if (j && (j.city || j.locality || j.principalSubdivision)) {
              done(j.city || j.locality || j.principalSubdivision, j.locality || '');
            } else {
              done('约 ' + lat + ', ' + lon, '');
            }
          })
          .catch(function () {
            done('约 ' + lat + ', ' + lon, '');
          });
      },
      function (err) {
        set(prev);
        var m = '定位失败';
        if (err && err.code === 1) m = '定位权限被拒绝，去 设置 → Safari → 位置 里允许';
        else if (err && err.code === 2) m = '拿不到位置（信号弱或系统定位关闭）';
        else if (err && err.code === 3) m = '定位超时，再试一次';
        toast(m);
      },
      { timeout: 12000, maximumAge: 300000, enableHighAccuracy: false }
    );
  }

  function setBalance(text, cls) {
    var el = document.getElementById('balanceVal');
    if (!el) return;
    el.textContent = text;
    el.className = 'balance' + (cls ? ' ' + cls : '');
  }

  function fetchBalance(force) {
    var key = (state.settings.apiKey || '').trim();
    if (!key) {
      setBalance('先填 API Key');
      return;
    }
    if (!force && ui.balanceAt && Date.now() - ui.balanceAt < 60000) return;
    setBalance('查询中…');
    fetch('https://api.deepseek.com/user/balance', {
      headers: { Authorization: 'Bearer ' + key }
    })
      .then(function (r) {
        return r.json().then(function (j) {
          return { ok: r.ok, j: j };
        });
      })
      .then(function (res) {
        if (!res.ok) throw new Error((res.j && res.j.error && res.j.error.message) || '查询失败');
        var infos = (res.j && res.j.balance_infos) || [];
        var b = infos[0] || {};
        var total = b.total_balance != null ? Number(b.total_balance) : 0;
        var cur = b.currency || 'CNY';
        ui.balanceAt = Date.now();
        var shown =
          (cur === 'CNY' ? '¥' : cur + ' ') + (isFinite(total) ? total.toFixed(2) : '0.00');
        setBalance(shown, total <= 0 ? 'zero' : total < 5 ? 'low' : '');
      })
      .catch(function (e) {
        setBalance('查询失败');
      });
  }

  function pruneImages(convs, keep, legacyOnly) {
    keep = Math.max(0, Number(keep) || 0);
    var n = 0;
    (convs || []).forEach(function (c) {
      var msgs = c.messages || [];
      var cut = Math.max(0, msgs.length - keep);
      for (var i = 0; i < cut; i++) {
        n += dropMessageImages(msgs[i], legacyOnly);
      }
    });
    return n;
  }

  function pruneOldImages(keep, legacyOnly) {
    return pruneImages(state.convs, Math.max(2, Number(keep) || 8), legacyOnly);
  }

  function maybeAutoCleanLocal() {
    if (state.settings.autoClean === false) return;
    var json;
    try {
      json = JSON.stringify(state);
    } catch (e) {
      return;
    }
    if (json.length <= AUTO_CLEAN_AT) return;
    // localStorage 只受旧版 data URL 影响，别误删 IndexedDB 里的新图片
    var n = pruneOldImages(8, true);
    if (!n) return;
    try {
      persist(JSON.stringify(state));
      ui.dirty = true;
      scheduleBackup();
      updateGuardNote();
      toast('本地文字偏满，已自动清理 ' + n + ' 张旧图片（保留最近 8 条）');
    } catch (e2) {
      toast('自动清理后仍然存不下，请先导出备份');
    }
  }

  function maybeAutoCleanImages() {
    if (state.settings.autoClean === false) return;
    refreshImageStats()
      .then(function (s) {
        if (!s.count) return false;
        if (s.bytes > IMG_SOFT_LIMIT) return true;
        if (!navigator.storage || !navigator.storage.estimate) return false;
        return navigator.storage
          .estimate()
          .then(function (e) {
            return !!(e && e.quota && e.usage > e.quota * 0.8);
          })
          .catch(function () {
            return false;
          });
      })
      .then(function (need) {
        if (!need) return;
        var n = pruneOldImages(8);
        if (!n) return;
        flushSave();
        renderChat();
        updateGuardNote();
        setTimeout(function () {
          refreshImageStats().then(updateGuardNote);
        }, 300);
        toast('图片空间偏满，已清理 ' + n + ' 张旧图片（保留最近 8 条）');
      });
  }

  function updateGuardNote() {
    var el = document.getElementById('guardNote');
    if (!el) return;
    var json = '';
    try {
      json = JSON.stringify(state);
    } catch (e) {}
    var bytes = json ? storageBytes(json) : 0;
    var sizeText =
      bytes < 1024 * 1024
        ? (bytes / 1024).toFixed(bytes < 10240 ? 1 : 0) + ' KB'
        : (bytes / 1024 / 1024).toFixed(2) + ' MB';
    var tight = bytes > 4 * 1024 * 1024;
    var legacyImgs = 0;
    state.convs.forEach(function (c) {
      (c.messages || []).forEach(function (m) {
        (m.images || []).forEach(function (img) {
          if (typeof img === 'string') legacyImgs++;
        });
      });
    });
    var le = state.settings.lastExportAt;
    var days = daysSince(le);
    var exportTxt;
    if (days === null) {
      exportTxt = '<span class="warn">从未导出</span>';
    } else {
      var dt = new Date(le);
      var rel = days === 0 ? '今天' : days === 1 ? '昨天' : days + ' 天前';
      exportTxt = dt.getMonth() + 1 + '/' + dt.getDate() + '（' + rel + '）';
      if (days >= 30) {
        exportTxt = '<span class="warn">' + exportTxt + '，建议再导一次</span>';
      }
    }
    var imgLine = imgStatsState.count
      ? '<b>图片</b> ' +
        imgStatsState.count +
        ' 张 · ' +
        fmtSize(imgStatsState.bytes) +
        '（IndexedDB）' +
        (ui.quota ? ' · 配额约 ' + fmtSize(ui.quota) : '')
      : '<b>图片</b> 暂无';
    if (legacyImgs) {
      imgLine +=
        '<br><b>旧版图片</b> ' +
        legacyImgs +
        ' 张（仍在文字存储里，可点上方「清理旧图片」）';
    }
    el.innerHTML =
      '<b>文字</b> ' +
      sizeText +
      ' / 约 5 MB' +
      (tight ? ' <span class="warn">偏满</span>' : '') +
      '<br>' +
      imgLine +
      '<br>' +
      '<b>最近导出</b> ' +
      exportTxt +
      '<br>' +
      '<b>当前地址</b> ' +
      esc(location.host || location.protocol || '本地文件') +
      '（换地址=换保险箱）';
  }

  function updateBackupNote() {
    var el = document.getElementById('backupNote');
    if (!el) return;
    if (ui.serverMode === false) {
      el.textContent = '托管模式：数据只存在当前浏览器里，不会上传。请定期用上面的「导出备份」。';
      return;
    }
    if (ui.backupErr) {
      el.textContent = '自动备份失败：' + ui.backupErr + '（电脑上的服务没开？）';
      return;
    }
    if (!ui.backupAt) {
      el.textContent = '还没有自动备份。保持电脑上的服务运行，聊完会自动存一份到电脑。';
      return;
    }
    var d = new Date(ui.backupAt);
    var hh = ('0' + d.getHours()).slice(-2);
    var mm = ('0' + d.getMinutes()).slice(-2);
    el.textContent =
      '已自动备份 · ' +
      hh +
      ':' +
      mm +
      (ui.backupLocs > 1 ? ' · ' + ui.backupLocs + ' 处落盘' : '') +
      ' · 浏览器数据被清也能找回';
  }

  function probeServer() {
    return fetch('/api/health')
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (j) {
        return !!(j && j.ok);
      })
      .catch(function () {
        return false;
      })
      .then(function (ok) {
        ui.serverMode = ok;
        var rb = document.getElementById('btnRestore');
        var sb = document.getElementById('btnSnapshots');
        if (rb) rb.style.display = ok ? '' : 'none';
        if (sb) sb.style.display = ok ? '' : 'none';
        updateBackupNote();
        if (!ok) maybeExportNag();
        return ok;
      });
  }

  function maybeExportNag() {
    // 只在没有电脑备份的托管模式下提醒；本地服务模式有自动备份，不打扰
    if (ui.serverMode !== false) return;
    if (!hasAnyMessages()) return;
    var days = daysSince(state.settings.lastExportAt);
    if (days !== null && days < 30) return;
    var last = Number(state.settings.lastExportNagAt) || 0;
    if (last && Date.now() - last < 7 * 86400000) return;
    state.settings.lastExportNagAt = Date.now();
    save();
    setTimeout(function () {
      toast(
        days === null
          ? '还没导出过备份：iOS 清理网站数据会把对话一起清掉'
          : '已经 ' + days + ' 天没导出备份了，去设置里导一次'
      );
    }, 3000);
  }

  function hasAnyMessages() {
    return state.convs.some(function (c) {
      return c.messages && c.messages.length;
    });
  }

  function probeServerBackup() {
    if (ui.serverMode === false) return;
    if (hasAnyMessages()) return;
    fetch('/api/backup/latest')
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (d) {
        var n = ((d && d.convs) || []).filter(function (c) {
          return c && c.messages && c.messages.length;
        }).length;
        if (n > 0) {
          ui.foundBackup = n;
          renderChat();
        }
      })
      .catch(function () {});
  }

  function scheduleBackup() {
    clearTimeout(backupTimer);
    backupTimer = setTimeout(function () {
      if (ui.dirty && !ui.streaming) pushBackup(true);
    }, 5000);
  }

  function pushBackup(silent) {
    if (ui.serverMode === false) return Promise.resolve(false);
    if (!hasAnyMessages()) return Promise.resolve(false);
    if (ui.backupBusy) return Promise.resolve(false);
    ui.backupBusy = true;
    return backupPayloadAsync()
      .then(function (body) {
        return fetch('/api/backup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: body
        });
      })
      .then(function (r) {
        return r.json();
      })
      .then(function (j) {
        if (!j || !j.ok) throw new Error((j && j.error) || '服务端拒绝');
        ui.dirty = false;
        ui.backupAt = Date.now();
        ui.backupErr = '';
        ui.backupLocs = j.locations || 1;
        updateGuardNote();
        updateBackupNote();
        if (!silent) toast('已备份到电脑');
        return true;
      })
      .catch(function (e) {
        ui.backupErr = (e && e.message) || '网络错误';
        updateBackupNote();
        if (!silent) toast('备份失败：' + ui.backupErr);
        return false;
      })
      .then(function (ok) {
        ui.backupBusy = false;
        return ok;
      });
  }

  function mergeBackupData(data) {
    if (ui.streaming) throw new Error('请先停止当前生成');
    var convs = (data && data.convs) || [];
    if (!convs.length) throw new Error('备份里没有对话');
    // 老备份只有全局 system：导入时给每个对话落一份独立副本
    adoptConvProfile(convs, data.settings || {});
    stripLegacyReasoning(convs);
    if (data.settings && isAvatarData(data.settings.avatar)) {
      state.settings.avatar = data.settings.avatar;
    }
    var added = 0,
      replaced = 0;
    var byId = {};
    state.convs.forEach(function (c) {
      byId[c.id] = c;
    });
    convs.forEach(function (c) {
      if (!c || !Array.isArray(c.messages)) return;
      var cur = byId[c.id];
      if (!cur) {
        state.convs.push(c);
        byId[c.id] = c;
        added++;
      } else if (c.messages.length > cur.messages.length) {
        var i = state.convs.indexOf(cur);
        state.convs[i] = c;
        replaced++;
      }
    });
    if (!state.currentId && state.convs.length) state.currentId = state.convs[0].id;
    ui.foundBackup = 0;
    flushSave();
    syncAvatarUI();
    renderChat();
    renderDrawer();
    return { added: added, replaced: replaced };
  }

  function fmtSize(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  }

  function loadSnapshots() {
    var box = document.getElementById('snapList');
    if (!box) return;
    if (!box.hidden) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    box.innerHTML = '<div class="desc">正在读取…</div>';
    fetch('/api/backup/list')
      .then(function (r) {
        return r.json();
      })
      .then(function (j) {
        var list = (j && j.snapshots) || [];
        if (!list.length) {
          box.innerHTML = '<div class="desc">电脑上还没有快照</div>';
          return;
        }
        box.innerHTML = list
          .map(function (s) {
            var d = new Date(s.at);
            var p = function (n) {
              return ('0' + n).slice(-2);
            };
            var label =
              d.getMonth() +
              1 +
              '/' +
              d.getDate() +
              ' ' +
              p(d.getHours()) +
              ':' +
              p(d.getMinutes());
            return (
              '<button class="snap" data-snap="' +
              s.name +
              '">' +
              '<span class="t">' +
              label +
              '</span>' +
              '<span class="s">' +
              fmtSize(s.size) +
              '</span></button>'
            );
          })
          .join('');
      })
      .catch(function () {
        box.innerHTML = '<div class="desc">读取失败，电脑上的服务没开？</div>';
      });
  }

  function restoreSnapshot(name) {
    fetch('/api/backup/get?name=' + encodeURIComponent(name))
      .then(function (r) {
        if (!r.ok) throw new Error('这个快照取不到');
        return r.json();
      })
      .then(function (data) {
        var r = mergeBackupData(data);
        toast('已恢复：新增 ' + r.added + '，更新 ' + r.replaced);
      })
      .catch(function (e) {
        toast('恢复失败：' + ((e && e.message) || '未知错误'));
      });
  }

  function restoreBackup() {
    var b = document.getElementById('btnRestore');
    if (b && !b.classList.contains('arm')) {
      b.setAttribute('data-orig', b.textContent);
      b.classList.add('arm');
      b.textContent = '再点一次，合并电脑上的备份';
      setTimeout(function () {
        b.classList.remove('arm');
        b.textContent = b.getAttribute('data-orig') || '从电脑恢复';
      }, 3000);
      return;
    }
    if (b) {
      b.classList.remove('arm');
      b.textContent = '从电脑恢复';
    }

    fetch('/api/backup/latest')
      .then(function (r) {
        if (!r.ok) throw new Error('电脑上还没有备份');
        return r.json();
      })
      .then(function (data) {
        var r = mergeBackupData(data);
        toast('已恢复：新增 ' + r.added + ' 个会话，更新 ' + r.replaced + ' 个');
      })
      .catch(function (e) {
        toast('恢复失败：' + ((e && e.message) || '未知错误'));
      });
  }

  /* ---------- export / import ---------- */

  function download(name, text) {
    try {
      var blob = new Blob([text], { type: 'application/json' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      setTimeout(function () {
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
      }, 1500);
      toast('已导出到「文件」');
    } catch (e) {
      copyText(text).then(function (ok) {
        toast(ok ? '已复制到剪贴板' : '导出失败');
      });
    }
  }

  function exportData() {
    requestPersistence();
    toast('正在整理备份…');
    hydrateConvsForExport(state.convs)
      .then(function (convs) {
        var pay = {
          app: 'deepseek-chat',
          version: 1,
          exportedAt: new Date().toISOString(),
          settings: {
            model: state.settings.model,
            system: state.settings.system,
            userPersona: state.settings.userPersona,
            relationship: state.settings.relationship,
            temperature: state.settings.temperature,
            keepTurns: state.settings.keepTurns,
            theme: state.settings.theme,
            memLevel: state.settings.memLevel,
            avatar: isAvatarData(state.settings.avatar) ? state.settings.avatar : ''
          },
          convs: convs
        };
        var text = JSON.stringify(pay, null, 2);
        var size = new Blob([text]).size;
        if (
          size > 30 * 1024 * 1024 &&
          !confirm('备份约 ' + fmtSize(size) + '，iOS 上可能较慢，继续导出？')
        ) {
          toast('已取消导出');
          return;
        }
        state.settings.lastExportAt = Date.now();
        save();
        download(
          'deepseek-chat-backup-' + new Date().toISOString().slice(0, 10) + '.json',
          text
        );
        updateGuardNote();
      })
      .catch(function (e) {
        toast('导出失败：' + ((e && e.message) || '图片读取失败'));
      });
  }

  function hydrateImportedImages(conv) {
    return (conv.messages || [])
      .reduce(function (chain, m) {
        return chain.then(function () {
          if (!m.images || !m.images.length) return;
          return Promise.all(
            m.images.map(function (img) {
              if (typeof img !== 'string' || img.indexOf('data:') !== 0) return img;
              var blob = dataURLToBlob(img);
              if (!blob) return '';
              var id = uid();
              return imgPut({
                id: id,
                blob: blob,
                w: 0,
                h: 0,
                size: blob.size || 0,
                at: Date.now()
              })
                .then(function () {
                  return { id: id, w: 0, h: 0, type: blob.type || 'image/jpeg' };
                })
                .catch(function () {
                  return img;
                });
            })
          ).then(function (list) {
            var clean = list.filter(Boolean);
            if (clean.length) m.images = clean;
            else delete m.images;
          });
        });
      }, Promise.resolve());
  }

  function importConvs(convs) {
    var added = 0;
    return convs
      .reduce(function (chain, c) {
        return chain.then(function () {
          if (!c || !Array.isArray(c.messages)) return;
          c.id = c.id || uid();
          if (
            state.convs.some(function (x) {
              return x.id === c.id;
            })
          ) {
            c.id = uid();
          }
          return hydrateImportedImages(c).then(function () {
            state.convs.push(c);
            added++;
          });
        });
      }, Promise.resolve())
      .then(function () {
        return added;
      });
  }

  function importData(e) {
    var f = e.target.files && e.target.files[0];
    if (!f) return;
    var fr = new FileReader();
    fr.onload = function () {
      var convs;
      try {
        var j = JSON.parse(String(fr.result));
        convs = Array.isArray(j.convs) ? j.convs : Array.isArray(j) ? j : null;
        if (!convs) throw new Error('格式不正确');
        adoptConvProfile(convs, j.settings || {});
        stripLegacyReasoning(convs);
        if (j.settings && isAvatarData(j.settings.avatar)) {
          state.settings.avatar = j.settings.avatar;
        }
      } catch (err) {
        toast('导入失败：文件格式不正确');
        e.target.value = '';
        return;
      }
      toast('正在导入…');
      importConvs(convs)
        .then(function (added) {
          if (!state.currentId && state.convs.length) state.currentId = state.convs[0].id;
          save();
          syncAvatarUI();
          renderChat();
          renderDrawer();
          refreshImageStats().then(updateGuardNote);
          maybeAutoCleanImages();
          toast('已导入 ' + added + ' 个会话');
        })
        .catch(function (err) {
          toast('导入失败：' + ((err && err.message) || '图片写入失败'));
        })
        .then(function () {
          e.target.value = '';
        });
    };
    fr.readAsText(f);
  }

  /* ---------- boot ---------- */

  function boot() {
    state = loadState();
    var stripped = stripLegacyReasoning(state.convs);
    applyTheme();
    if (desktopMQ.matches && state.settings.sidebar === false) {
      document.body.classList.add('sb-collapsed');
    }
    syncHint();
    bind();
    syncAvatarUI();
    // 禁止双指缩放（iOS Safari 会忽略 viewport 的 user-scalable，这里再兜一层）
    ['gesturestart', 'gesturechange', 'gestureend'].forEach(function (ev) {
      document.addEventListener(
        ev,
        function (e) {
          e.preventDefault();
        },
        { passive: false }
      );
    });

    // 环境不支持语音（非 HTTPS 或无识别接口）时，不显示麦克风，避免留下死按钮
    var micEl = document.getElementById('mic');
    if (micEl && (!window.isSecureContext || !SpeechRec())) micEl.style.display = 'none';
    if (!state.convs.length) {
      ensureConv();
      save();
    }
    if (!state.currentId && state.convs.length) state.currentId = state.convs[0].id;
    renderChat();
    renderDrawer();
    syncWebToggle();
    syncSend();
    autosize();
    fitViewport();
    refreshImageStats().then(updateGuardNote);
    refreshQuota();
    setTimeout(function () {
      maybeAutoCleanLocal();
      maybeAutoCleanImages();
    }, 1800);
    if (stripped) flushSave();
  }

  function showFatal(msg) {
    try {
      var box = document.createElement('div');
      box.style.cssText =
        'position:fixed;inset:0;z-index:99999;background:#0b0d13;color:#e9ecf3;' +
        'font:14px/1.6 -apple-system,sans-serif;padding:calc(env(safe-area-inset-top,0px) + 40px) 22px 22px;white-space:pre-wrap';
      box.innerHTML =
        '<div style="font-size:17px;font-weight:600;margin-bottom:12px">页面没能启动</div>' +
        '<div style="color:#9aa4b8;margin-bottom:16px" id="fatalMsg"></div>' +
        '<button id="fatalReload" style="padding:10px 18px;border-radius:12px;background:#3d7bff;color:#fff;border:0;font-size:15px">重新加载</button>' +
        '<div style="color:#5f6a7e;font-size:12px;margin-top:14px">把这个画面截图发给助手，能直接定位问题。</div>';
      document.body.appendChild(box);
      document.getElementById('fatalMsg').textContent = String(msg || '未知错误');
      document.getElementById('fatalReload').onclick = function () {
        location.reload();
      };
    } catch (e) {}
  }

  window.addEventListener('error', function (e) {
    if (e && e.message)
      showFatal(e.message + (e.filename ? '\n' + e.filename + ':' + e.lineno : ''));
  });
  window.addEventListener('unhandledrejection', function (e) {
    var r = e && e.reason;
    showFatal('Promise 未处理：' + ((r && (r.message || r)) || '未知'));
  });

  function safeBoot() {
    try {
      boot();
    } catch (err) {
      showFatal('启动失败：' + ((err && err.message) || err));
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', safeBoot);
  } else {
    safeBoot();
  }
})();
