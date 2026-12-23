/* Phần nói chuyện với Claude: giữ API key, soạn yêu cầu, gửi đi, đọc câu trả lời về dần dần.
   Trình duyệt gọi thẳng tới api.anthropic.com. Không có máy chủ trung gian.
   Key chỉ nằm trong máy này (localStorage) và chỉ được gửi tới đúng địa chỉ đó. */
(function (root) {
  'use strict';

  const STORE = 'chat-claude:cfg';
  const ENDPOINT = 'https://api.anthropic.com/v1/messages';
  const VERSION = '2026-10-21';
  const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
  const SYSTEM = 'Bạn là một trợ lý hữu ích. Trả lời bằng ngôn ngữ mà người dùng đang dùng.';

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

  // Lỗi có kèm mã ngắn (code) để app biết nên làm gì, và câu tiếng Việt để hiện cho người dùng.
  class ChatError extends Error {
    constructor(code, message) { super(message); this.name = 'ChatError'; this.code = code; }
  }

  /* ---------- Cài đặt: key và model ---------- */

  function loadCfg() {
    let c = {};
    try { c = JSON.parse(localStorage.getItem(STORE) || '{}') || {}; } catch { c = {}; }
    return {
      key: typeof c.key === 'string' ? c.key : '',
      model: modelOf(c.model) ? c.model : DEFAULT_MODEL,
      noFallback: c.noFallback === true,
    };
  }
  function saveCfg(patch) {
    try {
      localStorage.setItem(STORE, JSON.stringify(Object.assign({ v: 1 }, loadCfg(), patch)));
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
    if (status === 403) return new ChatError('forbidden', 'Key này không được phép dùng model đã chọn.');
    if (status === 404) return new ChatError('model', 'Tài khoản API này chưa dùng được model đã chọn. Hãy đổi model khác.');
    if (status === 413) return new ChatError('large', 'Cuộc trò chuyện dài quá. Hãy mở cuộc trò chuyện mới.');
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

  /* ---------- Gửi đi và đọc câu trả lời dần dần ---------- */

  function buildRequest(key, model, history, text, plain) {
    const headers = {
      'content-type': 'application/json',
      'x-api-key': key,
      'anthropic-version': VERSION,
      // Anthropic yêu cầu dòng này khi gọi thẳng từ trình duyệt, để chắc rằng người làm app hiểu key đang nằm ở máy người dùng.
      'anthropic-dangerous-direct-browser-access': 'true',
    };
    // Claude không tự nhớ gì. Mỗi lần hỏi phải gửi lại toàn bộ các lượt trước.
    const messages = history.map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content }));
    messages.push({ role: 'user', content: text });

    const body = {
      model,
      // Mức trần cho độ dài câu trả lời. Đặt rộng để câu trả lời không bị cắt giữa chừng.
      max_tokens: 64000,
      stream: true,
      system: SYSTEM,
      messages,
      // Bật bộ nhớ đệm: phần lịch sử đã gửi ở lượt trước được tính giá rẻ hơn nhiều.
      cache_control: { type: 'ephemeral' },
    };
    // Nếu model từ chối vì bộ lọc an toàn, cho phép Anthropic chuyển sang một model khác phù hợp trong cùng lần gọi.
    if (!plain) {
      headers['anthropic-beta'] = FALLBACK_BETA;
      body.fallbacks = 'default';
    }
    return { headers, body: JSON.stringify(body) };
  }

  /**
   * Gửi câu hỏi và nhận câu trả lời dần dần.
   * o: { model, history, text, signal, onDelta(text) }
   * Trả về { text, model, inputTokens, outputTokens, stopReason }.
   * Khi bị dừng giữa chừng (signal), ném lỗi 'stopped' có kèm phần chữ đã nhận ở err.partial.
   */
  async function send(o) {
    const cfg = loadCfg();
    if (!cfg.key) throw new ChatError('nokey', 'Chưa có API key. Mở Cài đặt để dán key.');
    if (root.navigator && root.navigator.onLine === false) throw new ChatError('offline', 'Máy đang không có mạng.');
    const model = modelOf(o.model) ? o.model : cfg.model;
    let plain = cfg.noFallback || !modelOf(model).fallback;

    let text = '';
    let usage = {};
    let answeredBy = model;
    let stopReason = '';

    try {
      let res = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        const req = buildRequest(cfg.key, model, o.history, o.text, plain);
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
        if (!plain && res.status === 400 && /fallback|anthropic-beta|beta/i.test(msg)) {
          plain = true;
          saveCfg({ noFallback: true });
          continue;
        }
        throw explain(res.status, data);
      }

      // Máy chủ gửi về từng sự kiện, mỗi sự kiện có một dòng "data: {...}", cách nhau bằng một dòng trống.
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

            if (ev.type === 'message_start' && ev.message) {
              usage = Object.assign(usage, ev.message.usage || {});
              if (ev.message.model) answeredBy = ev.message.model;
            } else if (ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta') {
              text += ev.delta.text;
              if (o.onDelta) o.onDelta(ev.delta.text);
            } else if (ev.type === 'message_delta') {
              usage = Object.assign(usage, ev.usage || {});
              if (ev.delta && ev.delta.stop_reason) stopReason = ev.delta.stop_reason;
            } else if (ev.type === 'error') {
              throw explainStreamError(ev.error);
            }
          }
        }
      }
      if (!stopReason) throw new ChatError('cut', 'Kết nối bị ngắt giữa chừng.');
    } catch (e) {
      if (e && e.name === 'AbortError') e = new ChatError('stopped', 'Đã dừng.');
      // Kèm phần chữ đã nhận, để app vẫn giữ lại được câu trả lời dở dang.
      e.partial = text;
      throw e;
    }

    // Token đầu vào gồm cả phần đọc từ bộ nhớ đệm và phần vừa ghi vào bộ nhớ đệm.
    const inputTokens = (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
    return { text, model: answeredBy, inputTokens, outputTokens: usage.output_tokens || 0, stopReason };
  }

  // Ước tính tiền theo giá niêm yết, tính bằng đô. Số thật thường thấp hơn nhờ bộ nhớ đệm.
  function cost(modelId, inputTokens, outputTokens) {
    const m = modelOf(modelId);
    if (!m || inputTokens == null || outputTokens == null) return null;
    return (inputTokens * m.inUSD + outputTokens * m.outUSD) / 1e6;
  }

  root.Claude = { MODELS, DEFAULT_MODEL, modelOf, loadCfg, saveCfg, clearKey, keyTail, checkKey, send, cost, ChatError };
})(window);
