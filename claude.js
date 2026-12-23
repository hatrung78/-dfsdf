/* Phần nói chuyện với Claude: giữ API key, soạn yêu cầu, gửi đi, đọc câu trả lời về dần dần.
   Trình duyệt gọi thẳng tới api.anthropic.com. Không có máy chủ trung gian.
   Key chỉ nằm trong máy này (localStorage) và chỉ được gửi tới đúng địa chỉ đó. */
(function (root) {
  'use strict';

  const STORE = 'chat-claude:cfg';
  const ENDPOINT = 'https://api.anthropic.com/v1/messages';
  const VERSION = '2026-10-21';
  const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
  const DEFAULT_SYSTEM = 'Bạn là một trợ lý thông minh, thẳng thắn và tận tâm. Trả lời bằng ngôn ngữ mà người dùng đang dùng. '
    + 'Đi thẳng vào câu trả lời. Điều gì không chắc thì nói rõ là không chắc.';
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
      // Cho Claude tìm trên mạng khi cần. Mặc định bật, để nó không trả lời bằng kiến thức đã cũ.
      web: c.web !== false,
      // Trí nhớ giữa các cuộc trò chuyện (ghi chú, mục lục, đọc lại cuộc trò chuyện cũ). Mặc định bật.
      memory: c.memory !== false,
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
    /* Ba kiểu "nặng quá" dưới đây: app sẽ tự tóm gọn phần cũ của cuộc trò chuyện rồi gửi lại (xem compact.js).
       Người dùng chỉ thấy các câu báo này khi tóm gọn rồi vẫn không vừa, tức là chính tin nhắn mới đã quá nặng. */
    // 1. Vượt quá sức đọc của Claude (1 triệu token). Máy chủ thường ghi rõ con số, ví dụ "prompt is too long: 1200000 tokens > 1000000 maximum".
    if (status === 400 && /prompt is too long|too many (input )?tokens|context (window|length)|exceeds? the (maximum|context)/i.test(msg)) {
      const e = new ChatError('long', 'Tin nhắn này dài quá sức đọc của Claude. Hãy gửi file nhỏ hơn hoặc ít file hơn.');
      const n = /(\d[\d,.]*)\s*tokens?\s*>\s*\d/i.exec(msg);
      if (n) e.tokens = Number(n[1].replace(/[,.]/g, '')) || 0;
      return e;
    }
    // 2. Quá nhiều ảnh và trang PDF trong một lần gửi (tối đa 600).
    if (status === 400 && /too much media|too many (images|documents|pages|pdf)|maximum of \d+ (pdf )?pages|(images|pages) (per|in a|in one|for each) request/i.test(msg))
      return new ChatError('media', 'Một lần gửi chỉ chứa được tối đa 600 ảnh và trang PDF. Hãy gửi ít file hơn, hoặc file ít trang hơn.');
    // 3. Lần gửi nặng quá 128 MB.
    if (status === 413) return new ChatError('large', 'Các file trong tin nhắn này nặng quá mức một lần gửi cho phép (128 MB). Hãy gửi file nhỏ hơn hoặc ít file hơn.');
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
            + ' khung hình cắt ra theo thứ tự thời gian. Không có âm thanh, và bạn không thấy được những gì xảy ra giữa các khung.'
            // Chỉ thêm câu này khi app phải dừng cắt giữa chừng, để các video đã gửi trước đây vẫn cho ra đúng nội dung cũ.
            + (a.cut ? ' App phải dừng cắt giữa chừng, nên phần video sau khung hình cuối cùng không có hình.' : ''),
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

  const WEEKDAYS = ['Chủ nhật', 'thứ Hai', 'thứ Ba', 'thứ Tư', 'thứ Năm', 'thứ Sáu', 'thứ Bảy'];

  /* Lời dặn nền gửi kèm mỗi câu hỏi. Model chỉ thông minh đúng mức khi biết mình đang ở đâu và có gì trong tay, nên gồm bốn phần:
       1. Lời dặn của người dùng (hoặc lời dặn mặc định).
       2. Mô tả app: Claude là model nào, màn hình hiển thị được gì, đang có công cụ gì.
       3. Trí nhớ: ghi chú về người dùng và mục lục các cuộc trò chuyện trước (do memory.js soạn).
       4. Ngày hôm nay, vì Claude không tự biết.
     Trong một lượt hỏi, lời dặn này phải giữ nguyên từ đầu tới cuối, nên chỉ soạn một lần ở đầu lượt. */
  function buildSystem(cfg, model, context, web) {
    const m = modelOf(model);
    const app = [
      'Bạn là Claude' + (m ? ', model ' + m.name : '') + ', do Anthropic phát triển. Người dùng đang trò chuyện với bạn qua một app chat cá nhân, thường là trên điện thoại.',
      'App hiển thị Markdown: chữ đậm, chữ nghiêng, tiêu đề, danh sách, bảng, trích dẫn, khối code và liên kết. '
        + 'App không hiển thị công thức LaTeX, nên hãy viết công thức bằng chữ thường và ký hiệu Unicode. Màn hình điện thoại hẹp, nên bảng chỉ nên có ít cột.',
      'Người dùng có thể gửi ảnh, PDF, Word, Excel và file chữ. Với video, app chỉ gửi cho bạn một số khung hình tĩnh, không có âm thanh. '
        + 'Bạn không tạo được ảnh hay file để tải về, chỉ viết được chữ.',
      web
        ? 'Bạn có công cụ tìm trên mạng (web_search) và đọc trang web (web_fetch). Hãy dùng khi câu trả lời phụ thuộc vào thông tin có thể đã đổi sau lúc bạn được huấn luyện '
          + '(tin tức, giá cả, phiên bản phần mềm, lịch, sự kiện gần đây), khi người dùng đưa một đường link, hoặc khi cần kiểm chứng điều bạn không chắc. '
          + 'Với kiến thức ổn định thì trả lời thẳng, không cần tìm.'
        : 'Công cụ tìm web đang tắt. Khi câu hỏi cần thông tin mới hơn kiến thức của bạn, hãy nói rõ điều đó và nhắc người dùng bật nút Web cạnh ô nhập tin nhắn, đừng đoán.',
    ];
    // Claude không tự biết hôm nay là ngày nào. Ghi vào để nó tra cứu tin mới và hiểu "hôm qua", "tuần trước" cho đúng.
    const d = new Date();
    const today = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    return [
      cfg.system.trim() || DEFAULT_SYSTEM,
      '## Về ứng dụng này\n' + app.map((line) => '- ' + line).join('\n'),
      context || '',
      'Hôm nay là ' + WEEKDAYS[d.getDay()] + ', ngày ' + today + ' (năm-tháng-ngày).',
    ].filter(Boolean).join('\n\n');
  }

  function baseHeaders(cfg) {
    return {
      'content-type': 'application/json',
      'x-api-key': cfg.key,
      'anthropic-version': VERSION,
      // Anthropic yêu cầu dòng này khi gọi thẳng từ trình duyệt, để chắc rằng người làm app hiểu key đang nằm ở máy người dùng.
      'anthropic-dangerous-direct-browser-access': 'true',
    };
  }

  // r: { model, messages, system, web, tools, plain, effort, maxTokens }
  function buildRequest(cfg, r) {
    const headers = baseHeaders(cfg);
    const body = {
      model: r.model,
      // Mức trần cho độ dài câu trả lời. Đặt rộng để câu trả lời không bị cắt giữa chừng.
      max_tokens: r.maxTokens || 64000,
      stream: true,
      system: r.system,
      messages: r.messages,
      output_config: { effort: r.effort || cfg.effort },
      // Bật bộ nhớ đệm: phần lịch sử đã gửi ở lượt trước được tính giá rẻ hơn nhiều.
      cache_control: { type: 'ephemeral' },
    };
    const tools = [];
    if (r.web) {
      // Hai công cụ do Anthropic chạy hộ: tìm trên mạng, và đọc một trang web theo địa chỉ.
      tools.push(
        { type: 'web_search_20260318', name: 'web_search', max_uses: MAX_SEARCHES, allowed_callers: ['direct'] },
        { type: 'web_fetch_20260318', name: 'web_fetch', max_uses: MAX_FETCHES, allowed_callers: ['direct'], max_content_tokens: 100000 },
      );
    }
    // Công cụ do chính app chạy trong máy này (ví dụ: đọc lại các cuộc trò chuyện cũ, ghi nhớ về người dùng).
    if (r.tools) tools.push(...r.tools);
    if (tools.length) body.tools = tools;
    // Nếu model từ chối vì bộ lọc an toàn, cho phép Anthropic chuyển sang một model khác phù hợp trong cùng lần gọi.
    if (!r.plain) {
      headers['anthropic-beta'] = FALLBACK_BETA;
      body.fallbacks = 'default';
    }
    return { headers, body: JSON.stringify(body) };
  }

  const isHttp = (url) => /^https?:\/\//i.test(String(url || ''));

  /**
   * Gửi câu hỏi và nhận câu trả lời dần dần.
   * o: { model, history, text, attachments, web, signal, onDelta(text), onStatus(text),
   *      context, tools, runTool(name, input), describeTool(name, input) }
   *    history: các tin nhắn trước, mỗi cái { role, content, attachments }.
   *    context: phần trí nhớ thêm vào lời dặn nền. tools, runTool, describeTool: các công cụ do app tự chạy.
   *    Dùng cho việc nội bộ như tóm gọn: system (thay hẳn lời dặn nền), effort, maxTokens.
   * Trả về { text, model, inputTokens, outputTokens, stopReason, searches, sources, toolUses, webError, contextTokens }.
   *    toolUses: tên các công cụ của app mà Claude đã dùng. webError: lý do không dùng được tìm web (nếu có).
   *    contextTokens: cả cuộc trò chuyện nặng bao nhiêu token lúc gửi câu hỏi này, theo số máy chủ báo.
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
    const toolUses = [];          // tên các công cụ của app mà Claude đã dùng trong lượt này
    let afterTool = false;        // vừa có một lần tìm web hoặc đọc trang xong
    let web = !!o.web;
    let webError = '';
    let contextTokens = 0;
    const makeSystem = (withWeb) => (typeof o.system === 'string' ? o.system : buildSystem(cfg, model, o.context, withWeb));
    let system = makeSystem(web);
    const addSource = (url, title) => {
      if (!isHttp(url) || sources.some((s) => s.url === url)) return;
      sources.push({ url, title: String(title || '').slice(0, 200) });
    };

    try {
      // Thường chỉ một vòng. Khi tìm web lâu, máy chủ có thể tạm nghỉ giữa chừng (pause_turn) và chờ app gọi tiếp.
      for (let round = 0; round < 16; round++) {
        let res = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          const req = buildRequest(cfg, { model, messages, system, web, tools: o.tools, plain, effort: o.effort, maxTokens: o.maxTokens });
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
          // Key hoặc tài khoản chưa dùng được công cụ tìm web: gửi lại không kèm nó, để người dùng vẫn nhận được câu trả lời.
          if (web && round === 0 && res.status === 400 && /web[_ ]?(search|fetch)|allowed_callers|max_content_tokens|max_uses|tools\.\d/i.test(msg)) {
            web = false;
            webError = msg.slice(0, 200);
            system = makeSystem(false);
            continue;
          }
          throw explain(res.status, data);
        }
        if (!res || !res.ok) throw new ChatError('bad', 'Máy chủ không nhận yêu cầu. Hãy thử lại.');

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
            } else if (b.type === 'server_tool_use' || b.type === 'tool_use') {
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
            if (b && (b.type === 'server_tool_use' || b.type === 'tool_use')) {
              try { b.input = JSON.parse(partialJson[ev.index] || '{}'); } catch { b.input = {}; }
              if (o.onStatus && b.type === 'server_tool_use') {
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
        const roundInput = (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
        // Vòng đầu tiên cho biết cả cuộc trò chuyện đang nặng bao nhiêu. App dựa vào đó để biết lúc nào cần tóm gọn.
        if (round === 0) contextTokens = roundInput;
        inputTokens += roundInput;
        outputTokens += usage.output_tokens || 0;
        searches += (usage.server_tool_use && usage.server_tool_use.web_search_requests) || 0;
        stopReason = roundStop;

        if (roundStop !== 'pause_turn' && roundStop !== 'tool_use') break;
        // Gửi lại đúng những gì máy chủ vừa trả, không sửa gì, để nó làm tiếp phần còn dở.
        const content = blocks.filter(Boolean);
        messages.push({ role: 'assistant', content });
        if (roundStop === 'tool_use') {
          // Claude vừa yêu cầu dùng công cụ của app. App chạy công cụ trong máy này rồi gửi kết quả lại.
          const results = [];
          for (const b of content) {
            if (b.type !== 'tool_use') continue;
            if (o.onStatus && o.describeTool) o.onStatus(o.describeTool(b.name, b.input));
            const output = o.runTool ? await o.runTool(b.name, b.input) : 'Công cụ này chưa dùng được.';
            if (o.signal && o.signal.aborted) throw new DOMException('aborted', 'AbortError');
            results.push({ type: 'tool_result', tool_use_id: b.id, content: String(output) });
            toolUses.push(b.name);
          }
          if (!results.length) break;
          messages.push({ role: 'user', content: results });
          afterTool = true;
        }
      }
    } catch (e) {
      if (e && e.name === 'AbortError') e = new ChatError('stopped', 'Đã dừng.');
      // Kèm phần chữ đã nhận, để app vẫn giữ lại được câu trả lời dở dang.
      e.partial = text;
      throw e;
    }

    return { text, model: answeredBy, inputTokens, outputTokens, stopReason, searches, sources, toolUses, webError, contextTokens };
  }

  /**
   * Hỏi một câu ngắn và nhận trọn câu trả lời một lần, không hiện dần. Dùng cho việc chạy ngầm, ví dụ tóm tắt một cuộc trò chuyện.
   * o: { model, system, text, maxTokens, effort }. Trả về phần chữ của câu trả lời.
   */
  async function ask(o) {
    const cfg = loadCfg();
    if (!cfg.key) throw new ChatError('nokey', 'Chưa có API key.');
    const body = {
      model: o.model,
      max_tokens: o.maxTokens || 4000,
      system: o.system,
      messages: [{ role: 'user', content: o.text }],
      output_config: { effort: o.effort || 'low' },
    };
    let res;
    try {
      res = await root.fetch(ENDPOINT, {
        method: 'POST', headers: baseHeaders(cfg), body: JSON.stringify(body),
        cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer',
      });
    } catch {
      throw new ChatError('network', 'Không kết nối được tới Claude.');
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) throw explain(res.status, data);
    return ((data && data.content) || []).filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
  }

  // Ước tính tiền theo giá niêm yết, tính bằng đô. Số thật thường thấp hơn nhờ bộ nhớ đệm.
  function cost(modelId, inputTokens, outputTokens, searches) {
    const m = modelOf(modelId);
    if (!m || inputTokens == null || outputTokens == null) return null;
    return (inputTokens * m.inUSD + outputTokens * m.outUSD) / 1e6 + (searches || 0) * SEARCH_USD;
  }

  root.Claude = { MODELS, DEFAULT_MODEL, EFFORTS, DEFAULT_SYSTEM, modelOf, loadCfg, saveCfg, clearKey, keyTail, checkKey, send, ask, cost, ChatError };
})(window);
