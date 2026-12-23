/* Phần nói chuyện với Claude: giữ API key, soạn yêu cầu, gửi đi, đọc câu trả lời về dần dần.
   Trình duyệt gọi thẳng tới api.anthropic.com. Không có máy chủ trung gian.
   Key chỉ nằm trong máy này (localStorage) và chỉ được gửi tới đúng địa chỉ đó. */
(function (root) {
  'use strict';

  const STORE = 'chat-claude:cfg';
  const ENDPOINT = 'https://api.anthropic.com/v1/messages';
  const VERSION = '2026-10-21';
  const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
  const DEFAULT_SYSTEM = 'Bạn là một trợ lý hữu ích. Trả lời bằng ngôn ngữ mà người dùng đang dùng.';
  const SEARCH_USD = 0.01;        // giá một lượt tìm web: 10 đô cho 1.000 lượt
  const MAX_SEARCHES = 20;        // số lượt tìm tối đa cho một câu hỏi
  const MAX_FETCHES = 20;         // số trang web đọc tối đa cho một câu hỏi

  /* Các model chọn được. Một key dùng được mọi model: mỗi lần gửi, app ghi tên model muốn dùng.
     Giá tính bằng đô cho 1 triệu token. fallback: model có hỗ trợ tự chuyển model dự phòng khi bị từ chối. */
  const MODELS = [
    { id: 'claude-opus-5-6',   name: 'Opus 5.6',   note: 'Việc khó, lập trình',       inUSD: 4,   outUSD: 20,  fallback: true },
    { id: 'claude-sonnet-5-6', name: 'Sonnet 5.6', note: 'Việc hằng ngày, tiết kiệm', inUSD: 2,   outUSD: 10,  fallback: true },
    { id: 'claude-haiku-5-5',  name: 'Haiku 5.5',  note: 'Nhanh nhất, rẻ nhất',       inUSD: 0.1, outUSD: 0.5, fallback: false },
    { id: 'claude-fable-5-2',  name: 'Fable 5.2',  note: 'Mạnh nhất, đắt nhất',       inUSD: 8,   outUSD: 40,  fallback: true },
  ];
  const DEFAULT_MODEL = 'claude-opus-5-6';
  const modelOf = (id) => MODELS.find((m) => m.id === id) || null;

  /* Mức suy nghĩ: Claude nghĩ kỹ tới đâu trước khi trả lời. Càng cao càng chậm và càng tốn. */
  const EFFORTS = [
    { id: 'low',    name: 'Thấp: nhanh và rẻ' },
    { id: 'medium', name: 'Vừa' },
    { id: 'high',   name: 'Cao (nên dùng)' },
    { id: 'xhigh',  name: 'Rất cao: chậm, tốn hơn' },
  ];
  const DEFAULT_EFFORT = 'high';

  // Lỗi có kèm mã ngắn (code) để app biết nên làm gì, và câu tiếng Việt để hiện cho người dùng.
  class ChatError extends Error {
    constructor(code, message) { super(message); this.name = 'ChatError'; this.code = code; }
  }

  /* ---------- Cài đặt ---------- */

  function loadCfg() {
    let c = {};
    try { c = JSON.parse(localStorage.getItem(STORE) || '{}') || {}; } catch { c = {}; }
    return {
      key: typeof c.key === 'string' ? c.key : '',
      model: modelOf(c.model) ? c.model : DEFAULT_MODEL,
      noFallback: c.noFallback === true,
      effort: EFFORTS.some((e) => e.id === c.effort) ? c.effort : DEFAULT_EFFORT,
      // Lời dặn nền do người dùng tự viết. Để trống là dùng lời dặn mặc định.
      system: typeof c.system === 'string' ? c.system : '',
      web: c.web === true,
    };
  }
  function saveCfg(patch) {
    try {
      localStorage.setItem(STORE, JSON.stringify(Object.assign({ v: 2 }, loadCfg(), patch)));
      return true;
    } catch { return false; }
  }
  function clearKey() { saveCfg({ key: '' }); }

  // Chỉ hiện 4 ký tự cuối, không bao giờ hiện lại cả key.
  const keyTail = (key) => (key ? '…' + key.slice(-4) : '');

  // Soát key lúc dán vào. Trả về '' nếu ổn, hoặc câu báo lỗi.
  function checkKey(value) {
    const k = String(value == null ? '' : value).trim();
    if (!k) return 'Dán API key vào ô trên.';
    if (/\s/.test(k)) return 'Key không có dấu cách hay xuống dòng. Hãy chép lại cho đủ.';
    if (!/^[\x21-\x7e]+$/.test(k)) return 'Key chỉ gồm chữ không dấu, số và dấu gạch. Hãy chép lại.';
    if (/^sk-ant-admin/i.test(k)) return 'Đây là key quản trị (Admin key). App cần key thường, tạo ở mục API keys.';
    if (/^sk-ant-oat/i.test(k)) return 'Đây là mã đăng nhập, không phải API key. Hãy tạo key ở mục API keys.';
    if (!/^sk-ant-/.test(k) || k.length < 20) return 'Key của Claude bắt đầu bằng sk-ant- và khá dài. Hãy chép lại cho đủ.';
    return '';
  }

  /* ---------- Đổi lỗi của máy chủ thành lời dễ hiểu ---------- */

  function explain(status, data) {
    const err = (data && data.error) || {};
    const msg = String(err.message || '');
    if (status === 401) return new ChatError('key', 'API key không đúng, đã bị xóa hoặc hết hạn. Hãy dán lại key trong Cài đặt.');
    if (status === 402 || /credit balance is too low/i.test(msg)) return new ChatError('credit', 'Tài khoản API đã hết tiền (credits).');
    if (status === 400 && /anthropic-workspace-id|not scoped to a workspace/i.test(msg))
      return new ChatError('scope', 'Key này thuộc cả tổ chức nên app chưa dùng được. Hãy tạo key mới và chọn một workspace (ví dụ Default).');
    if (status === 400 && /web (search|fetch) is not enabled/i.test(msg))
      return new ChatError('web', 'Tài khoản API này đang tắt tính năng tìm web. Bật lại ở Claude Console, mục Capabilities, hoặc tắt nút Web rồi gửi lại.');
    if (status === 403) return new ChatError('forbidden', 'Key này không được phép dùng model đã chọn.');
    if (status === 404) return new ChatError('model', 'Tài khoản API này chưa dùng được model đã chọn. Hãy đổi model khác.');
    if (status === 413) return new ChatError('large', 'Cuộc trò chuyện hoặc file đính kèm lớn quá. Hãy mở cuộc trò chuyện mới hoặc gửi file nhỏ hơn.');
    if (status === 429) {
      if (err.details && err.details.error_code === 'enforced_spend_limit_reached')
        return new ChatError('limit', 'Đã chạm hạn mức chi trong tháng đặt ở Claude Console.');
      return new ChatError('busy', 'Đang gửi nhiều yêu cầu quá. Chờ một phút rồi thử lại.');
    }
    if (status === 529 || status >= 500) return new ChatError('server', 'Máy chủ của Claude đang bận. Thử lại sau ít phút.');
    return new ChatError('bad', 'Máy chủ không nhận yêu cầu (lỗi ' + status + '): ' + (msg.slice(0, 300) || 'không có mô tả'));
  }

  // Lỗi tới giữa dòng chảy (sau khi máy chủ đã bắt đầu trả lời) chỉ có tên loại, không có mã số.
  function explainStreamError(error) {
    const type = (error && error.type) || '';
    if (type === 'overloaded_error') return new ChatError('server', 'Máy chủ của Claude đang quá tải. Thử lại sau ít phút.');
    if (type === 'rate_limit_error') return new ChatError('busy', 'Đang gửi nhiều yêu cầu quá. Chờ một phút rồi thử lại.');
    if (type === 'authentication_error') return new ChatError('key', 'API key không đúng. Hãy dán lại key trong Cài đặt.');
    return new ChatError('server', 'Máy chủ của Claude gặp lỗi giữa chừng. Hãy thử lại.');
  }

  /* ---------- Soạn nội dung gửi đi ---------- */

  const seconds = (t) => (t >= 60 ? Math.floor(t / 60) + ' phút ' + Math.round(t % 60) + ' giây' : t + ' giây');

  /* Đổi một tin nhắn của người dùng (chữ + đính kèm) thành dạng Claude hiểu.
     Cùng một tin nhắn phải luôn cho ra cùng một kết quả, để bộ nhớ đệm của Claude dùng lại được. */
  function userContent(text, attachments) {
    if (!attachments || !attachments.length) return text;
    const blocks = [];
    const image = (data) => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } });
    for (const a of attachments) {
      if (a.kind === 'image') {
        blocks.push({ type: 'text', text: 'Ảnh đính kèm: ' + a.name });
        blocks.push(image(a.data));
      } else if (a.kind === 'video') {
        blocks.push({
          type: 'text',
          text: 'Video đính kèm: ' + a.name + ', dài ' + seconds(a.duration) + '. Dưới đây là ' + a.frames.length
            + ' khung hình cắt ra theo thứ tự thời gian. Không có âm thanh, và bạn không thấy được những gì xảy ra giữa các khung.',
        });
        for (const f of a.frames) {
          blocks.push({ type: 'text', text: 'Khung hình ở giây thứ ' + f.t + ':' });
          blocks.push(image(f.data));
        }
      } else if (a.kind === 'pdf') {
        blocks.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: a.data }, title: a.name });
      } else if (a.kind === 'text') {
        blocks.push({
          type: 'text',
          text: 'File đính kèm: ' + a.name + (a.note ? ' (' + a.note + ')' : '') + '\n<noi_dung_file>\n' + a.text + '\n</noi_dung_file>',
        });
      }
    }
    if (text) blocks.push({ type: 'text', text });
    return blocks;
  }

  function systemPrompt(cfg) {
    const base = cfg.system.trim() || DEFAULT_SYSTEM;
    // Claude không tự biết hôm nay là ngày nào. Ghi vào để nó tra cứu tin mới cho đúng.
    const d = new Date();
    const today = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    return base + '\n\nHôm nay là ngày ' + today + ' (năm-tháng-ngày).';
  }

  function buildRequest(cfg, model, messages, plain, web) {
    const headers = {
      'content-type': 'application/json',
      'x-api-key': cfg.key,
      'anthropic-version': VERSION,
      // Anthropic yêu cầu dòng này khi gọi thẳng từ trình duyệt, để chắc rằng người làm app hiểu key đang nằm ở máy người dùng.
      'anthropic-dangerous-direct-browser-access': 'true',
    };
    const body = {
      model,
      // Mức trần cho độ dài câu trả lời. Đặt rộng để câu trả lời không bị cắt giữa chừng.
      max_tokens: 64000,
      stream: true,
      system: systemPrompt(cfg),
      messages,
      output_config: { effort: cfg.effort },
      // Bật bộ nhớ đệm: phần lịch sử đã gửi ở lượt trước được tính giá rẻ hơn nhiều.
      cache_control: { type: 'ephemeral' },
    };
    if (web) {
      // Hai công cụ do Anthropic chạy hộ: tìm trên mạng, và đọc một trang web theo địa chỉ.
      body.tools = [
        { type: 'web_search_20260318', name: 'web_search', max_uses: MAX_SEARCHES, allowed_callers: ['direct'] },
        { type: 'web_fetch_20260318', name: 'web_fetch', max_uses: MAX_FETCHES, allowed_callers: ['direct'], max_content_tokens: 100000 },
      ];
    }
    // Nếu model từ chối vì bộ lọc an toàn, cho phép Anthropic chuyển sang một model khác phù hợp trong cùng lần gọi.
    if (!plain) {
      headers['anthropic-beta'] = FALLBACK_BETA;
      body.fallbacks = 'default';
    }
    return { headers, body: JSON.stringify(body) };
  }

  const isHttp = (url) => /^https?:\/\//i.test(String(url || ''));

  /**
   * Gửi câu hỏi và nhận câu trả lời dần dần.
   * o: { model, history, text, attachments, web, signal, onDelta(text), onStatus(text) }
   *    history: các tin nhắn trước, mỗi cái { role, content, attachments }.
   * Trả về { text, model, inputTokens, outputTokens, stopReason, searches, sources }.
   * Khi bị dừng giữa chừng (signal), ném lỗi 'stopped' có kèm phần chữ đã nhận ở err.partial.
   */
  async function send(o) {
    const cfg = loadCfg();
    if (!cfg.key) throw new ChatError('nokey', 'Chưa có API key. Mở Cài đặt để dán key.');
    if (root.navigator && root.navigator.onLine === false) throw new ChatError('offline', 'Máy đang không có mạng.');
    const model = modelOf(o.model) ? o.model : cfg.model;
    let plain = cfg.noFallback || !modelOf(model).fallback;

    // Claude không tự nhớ gì. Mỗi lần hỏi phải gửi lại toàn bộ các lượt trước.
    // Lượt trả lời cũ chỉ gửi lại phần chữ: nhẹ hơn và rẻ hơn nhiều so với gửi lại cả kết quả tìm web.
    const messages = o.history.map((m) => (m.role === 'assistant'
      ? { role: 'assistant', content: m.content }
      : { role: 'user', content: userContent(m.content, m.attachments) }));
    messages.push({ role: 'user', content: userContent(o.text, o.attachments) });

    let text = '';
    let answeredBy = model;
    let stopReason = '';
    let inputTokens = 0;
    let outputTokens = 0;
    let searches = 0;
    const sources = [];
    let afterTool = false;        // vừa có một lần tìm web hoặc đọc trang xong
    const addSource = (url, title) => {
      if (!isHttp(url) || sources.some((s) => s.url === url)) return;
      sources.push({ url, title: String(title || '').slice(0, 200) });
    };

    try {
      // Thường chỉ một vòng. Khi tìm web lâu, máy chủ có thể tạm nghỉ giữa chừng (pause_turn) và chờ app gọi tiếp.
      for (let round = 0; round < 6; round++) {
        let res = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          const req = buildRequest(cfg, model, messages, plain, o.web);
          try {
            res = await root.fetch(ENDPOINT, {
              method: 'POST', headers: req.headers, body: req.body, signal: o.signal,
              cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer',
            });
          } catch (e) {
            if (e && e.name === 'AbortError') throw e;
            throw new ChatError('network', 'Không kết nối được tới Claude. Kiểm tra mạng rồi thử lại.');
          }
          if (res.ok) break;

          const data = await res.json().catch(() => null);
          const msg = String((data && data.error && data.error.message) || '');
          // Tính năng model dự phòng còn ở dạng thử nghiệm. Nếu tài khoản chưa dùng được thì gửi lại không kèm nó, và nhớ để lần sau khỏi thử.
          if (!plain && res.status === 400 && /fallback|anthropic-beta/i.test(msg)) {
            plain = true;
            saveCfg({ noFallback: true });
            continue;
          }
          throw explain(res.status, data);
        }

        // Máy chủ gửi về từng sự kiện, mỗi sự kiện có một dòng "data: {...}", cách nhau bằng một dòng trống.
        // App ghép các sự kiện lại thành từng "khối": khối chữ, khối gọi công cụ, khối kết quả tìm web...
        const blocks = [];
        const partialJson = {};
        let usage = {};
        let roundStop = '';

        const handle = (ev) => {
          if (ev.type === 'message_start' && ev.message) {
            usage = Object.assign(usage, ev.message.usage || {});
            if (ev.message.model) answeredBy = ev.message.model;
          } else if (ev.type === 'content_block_start' && ev.content_block) {
            const b = ev.content_block;
            blocks[ev.index] = b;
            if (b.type === 'text') {
              // Chữ viết tiếp sau một lần tìm web thì xuống dòng, để không dính vào câu trước.
              if (afterTool && text && !/\n\s*$/.test(text)) { text += '\n\n'; if (o.onDelta) o.onDelta('\n\n'); }
              afterTool = false;
              if (b.text) { text += b.text; if (o.onDelta) o.onDelta(b.text); }
            } else if (b.type === 'server_tool_use') {
              partialJson[ev.index] = '';
            } else if (b.type === 'web_search_tool_result' || b.type === 'web_fetch_tool_result') {
              afterTool = true;
              const c = b.content;
              if (b.type === 'web_fetch_tool_result' && c && c.type === 'web_fetch_result') addSource(c.url, c.content && c.content.title);
              if (o.onStatus) o.onStatus('Đang đọc kết quả…');
            } else if (b.type === 'thinking' && o.onStatus && !text) {
              o.onStatus('Đang suy nghĩ…');
            }
          } else if (ev.type === 'content_block_delta' && ev.delta) {
            const d = ev.delta;
            const b = blocks[ev.index];
            if (d.type === 'text_delta') {
              if (b) b.text = (b.text || '') + d.text;
              text += d.text;
              if (o.onDelta) o.onDelta(d.text);
            } else if (d.type === 'input_json_delta') {
              partialJson[ev.index] = (partialJson[ev.index] || '') + (d.partial_json || '');
            } else if (d.type === 'citations_delta' && d.citation) {
              if (b) (b.citations = b.citations || []).push(d.citation);
              addSource(d.citation.url, d.citation.title);
            } else if (d.type === 'thinking_delta') {
              if (b) b.thinking = (b.thinking || '') + (d.thinking || '');
            } else if (d.type === 'signature_delta') {
              if (b) b.signature = (b.signature || '') + (d.signature || '');
            }
          } else if (ev.type === 'content_block_stop') {
            const b = blocks[ev.index];
            if (b && b.type === 'server_tool_use') {
              try { b.input = JSON.parse(partialJson[ev.index] || '{}'); } catch { b.input = {}; }
              if (o.onStatus) {
                if (b.name === 'web_search' && b.input.query) o.onStatus('Đang tìm trên mạng: ' + String(b.input.query).slice(0, 120));
                else if (b.name === 'web_fetch' && b.input.url) o.onStatus('Đang đọc trang: ' + String(b.input.url).slice(0, 120));
              }
            }
          } else if (ev.type === 'message_delta') {
            usage = Object.assign(usage, ev.usage || {});
            if (ev.delta && ev.delta.stop_reason) roundStop = ev.delta.stop_reason;
          } else if (ev.type === 'error') {
            throw explainStreamError(ev.error);
          }
        };

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let cut;
          while ((cut = buffer.search(/\r?\n\r?\n/)) !== -1) {
            const chunk = buffer.slice(0, cut);
            buffer = buffer.slice(cut).replace(/^\r?\n\r?\n/, '');
            for (const line of chunk.split(/\r?\n/)) {
              if (!line.startsWith('data:')) continue;
              let ev = null;
              try { ev = JSON.parse(line.slice(5)); } catch { continue; }
              handle(ev);
            }
          }
        }
        if (!roundStop) throw new ChatError('cut', 'Kết nối bị ngắt giữa chừng.');

        // Token đầu vào gồm cả phần đọc từ bộ nhớ đệm và phần vừa ghi vào bộ nhớ đệm.
        inputTokens += (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
        outputTokens += usage.output_tokens || 0;
        searches += (usage.server_tool_use && usage.server_tool_use.web_search_requests) || 0;
        stopReason = roundStop;

        if (roundStop !== 'pause_turn') break;
        // Gửi lại đúng những gì máy chủ vừa trả, không sửa gì, để nó làm tiếp phần còn dở.
        messages.push({ role: 'assistant', content: blocks.filter(Boolean) });
      }
    } catch (e) {
      if (e && e.name === 'AbortError') e = new ChatError('stopped', 'Đã dừng.');
      // Kèm phần chữ đã nhận, để app vẫn giữ lại được câu trả lời dở dang.
      e.partial = text;
      throw e;
    }

    return { text, model: answeredBy, inputTokens, outputTokens, stopReason, searches, sources };
  }

  // Ước tính tiền theo giá niêm yết, tính bằng đô. Số thật thường thấp hơn nhờ bộ nhớ đệm.
  function cost(modelId, inputTokens, outputTokens, searches) {
    const m = modelOf(modelId);
    if (!m || inputTokens == null || outputTokens == null) return null;
    return (inputTokens * m.inUSD + outputTokens * m.outUSD) / 1e6 + (searches || 0) * SEARCH_USD;
  }

  root.Claude = { MODELS, DEFAULT_MODEL, EFFORTS, DEFAULT_SYSTEM, modelOf, loadCfg, saveCfg, clearKey, keyTail, checkKey, send, cost, ChatError };
})(window);
