/* Đọc file người dùng đính kèm và đổi thành thứ gửi được cho Claude.
   Mọi việc chạy ngay trong trình duyệt của máy này. File không được gửi đi đâu ngoài Claude.

   Claude nhận được ba loại: ảnh, PDF và chữ. Nên:
   - Ảnh: thu nhỏ rồi gửi.
   - PDF: gửi nguyên file.
   - File chữ (txt, csv, code...): đọc chữ ra.
   - Word (.docx), Excel (.xlsx): thực chất là file nén chứa XML. App giải nén và rút chữ ra.
   - Video: Claude không xem được video chạy. App cắt ra các khung hình (khoảng mỗi giây một khung) và gửi như ảnh. Không có tiếng. */
(function (root) {
  'use strict';

  const IMAGE_EDGE = 2576;        // cạnh dài tối đa của ảnh. Đây là mức nét nhất Claude nhìn được, gửi to hơn cũng bị thu lại
  const FRAME_EDGE = 1280;        // cạnh dài tối đa của một khung hình video
  const MAX_PDF = 60 * 1024 * 1024;
  const MAX_TEXT_FILE = 50 * 1024 * 1024;
  const MAX_CHARS = 1500000;      // gần đầy sức chứa của Claude (1 triệu token) với chữ tiếng Việt

  const fail = (message) => { throw new Error(message); };
  const ext = (name) => (/\.([a-z0-9]+)$/i.exec(name || '') || [, ''])[1].toLowerCase();

  // Đổi dữ liệu nhị phân thành chữ base64, làm từng khúc để không tràn bộ nhớ với file lớn.
  function toBase64(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(out);
  }

  function clip(text, name) {
    if (text.length <= MAX_CHARS) return text;
    return text.slice(0, MAX_CHARS) + '\n\n[App đã cắt bớt: file "' + name + '" dài quá, chỉ gửi ' + MAX_CHARS + ' ký tự đầu.]';
  }

  /* ---------- Ảnh ---------- */

  function loadImage(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Trình duyệt không mở được ảnh này.')); };
      img.src = url;
    });
  }

  // Vẽ lên một tấm bảng (canvas) nhỏ hơn rồi xuất ra JPEG. Nền trắng để ảnh trong suốt không bị đen.
  function shrink(source, w, h, edge, quality) {
    const k = Math.min(1, edge / Math.max(w, h));
    const cw = Math.max(1, Math.round(w * k));
    const ch = Math.max(1, Math.round(h * k));
    const canvas = document.createElement('canvas');
    canvas.width = cw; canvas.height = ch;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, cw, ch);
    ctx.drawImage(source, 0, 0, cw, ch);
    const data = canvas.toDataURL('image/jpeg', quality).split(',')[1] || '';
    // Trả bộ nhớ của tấm bảng ngay. iPhone giới hạn tổng bộ nhớ cho canvas, chờ trình duyệt tự dọn thì gửi nhiều ảnh dễ bị hỏng.
    canvas.width = 0; canvas.height = 0;
    if (!data) fail('Không xử lý được ảnh này.');
    return { data, w: cw, h: ch };
  }

  async function readImage(file) {
    const img = await loadImage(file);
    if (!img.naturalWidth) fail('Trình duyệt không mở được ảnh này.');
    const out = shrink(img, img.naturalWidth, img.naturalHeight, IMAGE_EDGE, 0.85);
    return { kind: 'image', name: file.name || 'ảnh', mediaType: 'image/jpeg', data: out.data, w: out.w, h: out.h };
  }

  /* ---------- Video: cắt khung hình ---------- */

  const once = (target, event, ms) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('timeout')); }, ms);
    const ok = () => { cleanup(); resolve(); };
    const bad = () => { cleanup(); reject(new Error('error')); };
    function cleanup() { clearTimeout(timer); target.removeEventListener(event, ok); target.removeEventListener('error', bad); }
    target.addEventListener(event, ok);
    target.addEventListener('error', bad);
  });

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // Tua tới giây thứ t và chờ tới khi trình duyệt có hình ở đó.
  async function seekTo(video, t) {
    // Đăng ký trước khi tua, để không lỡ lúc khung hình được vẽ.
    const painted = new Promise((resolve) => {
      if (typeof video.requestVideoFrameCallback === 'function') video.requestVideoFrameCallback(() => resolve());
    });
    video.currentTime = t;
    await once(video, 'seeked', 8000);
    // Safari báo "tua xong" hơi sớm, vẽ ngay dễ ra hình trống. Chờ khung hình được vẽ, lâu nhất là một nhịp ngắn.
    await Promise.race([painted, sleep(120)]);
  }

  // Chờ video cho biết độ dài và kích thước.
  // Trả về false nếu hết giờ mà chưa có. Ném lỗi nếu trình duyệt báo thẳng là không đọc được file.
  async function waitMeta(video, ms) {
    if (video.readyState >= 1) return true;
    try { await once(video, 'loadedmetadata', ms); return true; }
    catch (err) { if (err && err.message === 'timeout') return false; throw err; }
  }

  // iPhone đôi khi chỉ chịu tải và giải mã hình sau khi video đã được phát.
  // Phát thử một nhịp rồi dừng. Video đã tắt tiếng nên không phát ra âm thanh.
  async function prime(video) {
    try {
      const playing = video.play();
      if (playing && playing.then) await Promise.race([playing.catch(() => {}), sleep(1500)]);
      await sleep(150);
      video.pause();
    } catch { /* không phát được cũng không sao: vẫn thử tua tiếp */ }
  }

  // Vẽ khung hình đang hiện của video ra JPEG.
  // Dùng chung một tấm bảng cho mọi khung hình, vì iPhone giới hạn tổng bộ nhớ dành cho canvas.
  function makeGrabber(video) {
    const k = Math.min(1, FRAME_EDGE / Math.max(video.videoWidth, video.videoHeight));
    const w = Math.max(1, Math.round(video.videoWidth * k));
    const h = Math.max(1, Math.round(video.videoHeight * k));
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    // Tấm bảng tí hon (16 x 16) để kiểm tra trình duyệt có thật sự vẽ ra hình không.
    const probe = document.createElement('canvas');
    probe.width = 16; probe.height = 16;
    const pctx = probe.getContext('2d', { willReadFrequently: true });

    /* Trả về { data, flat, empty, sig }:
         empty: trình duyệt không vẽ gì cả (chưa giải mã được hình) -> khung này bỏ.
         flat:  cả khung chỉ có một màu. Có thể là cảnh đen thật trong video, nên vẫn giữ.
         sig:   "dấu vân tay" của khung hình. Hai khung liền nhau trùng dấu nghĩa là hình y hệt nhau. */
    function grab() {
      // Tô sẵn một màu hồng chói gần như không gặp trong video thật. Vẽ xong mà vẫn y màu đó nghĩa là chưa vẽ được gì.
      pctx.fillStyle = '#ff00ff';
      pctx.fillRect(0, 0, 16, 16);
      pctx.drawImage(video, 0, 0, 16, 16);
      const px = pctx.getImageData(0, 0, 16, 16).data;
      const lo = [255, 255, 255];
      const hi = [0, 0, 0];
      let sig = 0;
      for (let i = 0; i < px.length; i += 4) {
        for (let c = 0; c < 3; c++) {
          if (px[i + c] < lo[c]) lo[c] = px[i + c];
          if (px[i + c] > hi[c]) hi[c] = px[i + c];
          sig = (Math.imul(sig, 31) + px[i + c]) | 0;
        }
      }
      const flat = (hi[0] - lo[0]) + (hi[1] - lo[1]) + (hi[2] - lo[2]) <= 12;
      const empty = flat && lo[0] > 245 && hi[1] < 10 && lo[2] > 245;
      if (empty) return { data: '', flat: true, empty: true, sig };

      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(video, 0, 0, w, h);
      const data = canvas.toDataURL('image/jpeg', 0.8).split(',')[1] || '';
      return { data, flat, empty: !data, sig };
    }
    // Trả bộ nhớ ngay, không chờ trình duyệt tự dọn.
    function release() { canvas.width = 0; canvas.height = 0; probe.width = 0; probe.height = 0; }
    return { grab, release };
  }

  /* Cắt video thành các khung hình. onProgress(chữ) được gọi để giao diện báo đang làm tới đâu.
     Cách làm này chạy được trên cả máy tính lẫn iPhone:
       - chỉ chờ biết độ dài video rồi tua từng điểm, không chờ tải xong cả video;
       - khung nào trình duyệt không vẽ ra được thì thử "mồi" bằng cách phát thử, rồi mới bỏ. */
  async function readVideo(file, onProgress) {
    const say = (text) => { if (onProgress) onProgress(text); };
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.muted = true;
    video.defaultMuted = true;
    video.playsInline = true;
    video.setAttribute('playsinline', '');   // iPhone: thiếu dòng này thì video đòi mở toàn màn hình
    video.preload = 'auto';
    // Gắn video vào trang, gần như vô hình (xem .offscreen-video). iPhone dễ chịu tải và giải mã hơn khi video nằm trong trang.
    video.className = 'offscreen-video';
    video.setAttribute('aria-hidden', 'true');
    video.tabIndex = -1;
    let grabber = null;
    let primed = false;   // đã phát thử lần nào chưa. Chỉ làm một lần cho mỗi video.
    try {
      say('Đang mở video');
      document.body.append(video);
      video.src = url;
      video.load();
      // Chỉ cần biết độ dài và kích thước là bắt đầu được.
      // Không chờ sự kiện "loadeddata" (đã tải xong dữ liệu đầu): iPhone không tải sẵn video nên sự kiện đó có thể không bao giờ tới.
      let ready = false;
      try {
        ready = await waitMeta(video, 4000);
        // Chờ mãi chưa thấy gì: có máy phải phát thử thì video mới chịu tải.
        if (!ready) { primed = true; await prime(video); ready = await waitMeta(video, 26000); }
      } catch { ready = false; }
      if (!ready) fail('Trình duyệt không mở được video này. Hãy thử video dạng MP4. Video quay bằng iPhone thì nên gửi từ chính iPhone.');

      // Video quay bằng trình duyệt (WebM) thường chưa ghi độ dài. Tua thật xa để trình duyệt tự đo.
      if (video.duration === Infinity) {
        try { video.currentTime = 1e7; await once(video, 'durationchange', 8000); } catch { /* xét ở ngay dưới */ }
      }
      // Chưa biết kích thước hình: phát thử một nhịp rồi xem lại.
      if (!video.videoWidth && !primed) { primed = true; await prime(video); }
      const duration = video.duration;
      if (!isFinite(duration) || duration <= 0) fail('Không đọc được độ dài của video này.');
      if (!video.videoWidth) fail('File này không có hình để cắt.');

      // Khoảng mỗi giây một khung, ít nhất 6 và nhiều nhất 60 khung, rải đều cả video.
      const count = Math.max(6, Math.min(60, Math.round(duration)));
      grabber = makeGrabber(video);
      await sleep(200);   // Safari: tua ngay sau khi mở thì có lúc không nhận được tín hiệu "tua xong"

      const frames = [];
      const started = Date.now();
      let misses = 0;     // số lần liên tiếp không lấy được hình
      let cut = false;    // phải dừng giữa chừng
      let prev = null;    // dấu vân tay của khung hình vừa lấy
      for (let i = 0; i < count; i++) {
        // Bốn lần liền không được, hoặc đã quá 3 phút: máy này không tua nổi video, dừng lại và dùng những gì đã có.
        if (misses >= 4 || Date.now() - started > 180000) { cut = true; break; }
        say('Đang cắt khung hình ' + (i + 1) + '/' + count);
        const t = duration * (i + 0.5) / count;
        let shot = null;
        try { await seekTo(video, t); shot = grabber.grab(); } catch { shot = null; }
        /* Ba dấu hiệu trình duyệt chưa đưa ra hình thật: không vẽ gì, hình chỉ một màu, hoặc hình y hệt khung trước
           (tua rồi mà vẫn vẽ lại hình cũ). Gặp một trong ba thì phát thử video một lần rồi lấy lại khung này.
           Nếu video vốn đứng yên thật thì lần thử lại cho ra đúng hình đó, không mất gì ngoài một hai giây. */
        const suspect = !shot || shot.flat || (prev !== null && shot.sig === prev);
        if (suspect && !primed) {
          primed = true;
          await prime(video);
          try { await seekTo(video, Math.max(0, Math.min(t + 0.05, duration - 0.01))); shot = grabber.grab(); }
          catch { /* giữ kết quả của lần thử đầu */ }
        }
        if (!shot || shot.empty) { misses++; continue; }
        misses = 0;
        prev = shot.sig;
        frames.push({ t: Math.round(t * 10) / 10, data: shot.data, flat: shot.flat });
      }

      // Không có khung nào, hoặc mọi khung đều chỉ một màu: trình duyệt đã không giải mã được hình.
      if (!frames.some((f) => !f.flat)) fail('Không lấy được hình nào từ video này. Hãy thử video khác, hoặc gửi ảnh chụp màn hình.');
      const out = {
        kind: 'video', name: file.name || 'video', duration: Math.round(duration * 10) / 10,
        frames: frames.map((f) => ({ t: f.t, data: f.data })),
      };
      if (cut) out.cut = true;   // chỉ cắt được phần đầu của video
      return out;
    } finally {
      if (grabber) grabber.release();
      try { video.pause(); } catch { /* bỏ qua */ }
      video.remove();
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(url);
    }
  }

  /* ---------- Giải nén file .docx và .xlsx (định dạng ZIP) ---------- */

  async function unzip(buffer) {
    const view = new DataView(buffer);
    const bytes = new Uint8Array(buffer);
    // Mục lục nằm ở cuối file. Tìm dấu hiệu kết thúc mục lục từ cuối ngược lên.
    let end = -1;
    for (let i = buffer.byteLength - 22; i >= Math.max(0, buffer.byteLength - 66000); i--) {
      if (view.getUint32(i, true) === 0x06054b50) { end = i; break; }
    }
    if (end < 0) fail('File hỏng hoặc không đúng định dạng.');
    const total = view.getUint16(end + 10, true);
    let p = view.getUint32(end + 16, true);
    const decoder = new TextDecoder();
    const entries = new Map();
    for (let n = 0; n < total; n++) {
      if (p + 46 > buffer.byteLength || view.getUint32(p, true) !== 0x02014b50) break;
      const method = view.getUint16(p + 10, true);
      const size = view.getUint32(p + 20, true);
      const nameLen = view.getUint16(p + 28, true);
      const extraLen = view.getUint16(p + 30, true);
      const commentLen = view.getUint16(p + 32, true);
      const offset = view.getUint32(p + 42, true);
      const name = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLen));
      entries.set(name, { method, size, offset });
      p += 46 + nameLen + extraLen + commentLen;
    }

    async function read(name) {
      const e = entries.get(name);
      if (!e) return null;
      const o = e.offset;
      if (view.getUint32(o, true) !== 0x04034b50) fail('File hỏng hoặc không đúng định dạng.');
      const start = o + 30 + view.getUint16(o + 26, true) + view.getUint16(o + 28, true);
      const packed = bytes.subarray(start, start + e.size);
      if (e.method === 0) return decoder.decode(packed);
      if (e.method !== 8) fail('File dùng kiểu nén mà app chưa đọc được.');
      if (typeof DecompressionStream === 'undefined') fail('Trình duyệt này cũ quá, chưa đọc được file Word và Excel. Hãy lưu file thành PDF rồi gửi.');
      const stream = new Blob([packed]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      return await new Response(stream).text();
    }
    return { names: Array.from(entries.keys()), read };
  }

  const parseXml = (text) => new DOMParser().parseFromString(text, 'application/xml');
  // Tên thẻ trong file Office có tiền tố (w:p, w:t...). localName là phần sau dấu hai chấm.
  const kids = (node, name) => Array.from(node.children).filter((c) => c.localName === name);

  /* ---------- Word ---------- */

  function paragraphText(p) {
    let out = '';
    const walk = (node) => {
      for (const c of node.children) {
        if (c.localName === 't') out += c.textContent;
        else if (c.localName === 'tab') out += '\t';
        else if (c.localName === 'br' || c.localName === 'cr') out += '\n';
        else walk(c);
      }
    };
    walk(p);
    return out;
  }

  function wordBlocks(container, lines) {
    for (const node of container.children) {
      if (node.localName === 'p') lines.push(paragraphText(node));
      else if (node.localName === 'tbl') {
        for (const row of kids(node, 'tr')) {
          const cells = kids(row, 'tc').map((cell) => { const inner = []; wordBlocks(cell, inner); return inner.join(' ').trim(); });
          lines.push('| ' + cells.join(' | ') + ' |');
        }
        lines.push('');
      } else if (node.children.length) wordBlocks(node, lines);
    }
  }

  async function readDocx(file) {
    const zip = await unzip(await file.arrayBuffer());
    const xml = await zip.read('word/document.xml');
    if (!xml) fail('Không tìm thấy nội dung trong file Word này.');
    const body = parseXml(xml).getElementsByTagNameNS('*', 'body')[0];
    if (!body) fail('Không đọc được nội dung file Word này.');
    const lines = [];
    wordBlocks(body, lines);
    const text = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    if (!text) fail('File Word này không có chữ (có thể chỉ có ảnh). Hãy lưu thành PDF rồi gửi.');
    return { kind: 'text', name: file.name, text: clip(text, file.name), note: 'chữ rút từ file Word, không kèm ảnh' };
  }

  /* ---------- Excel ---------- */

  // Đổi tên cột kiểu "B", "AA" thành số thứ tự bắt đầu từ 0.
  function columnIndex(ref) {
    const letters = (/^[A-Z]+/i.exec(ref || '') || [''])[0].toUpperCase();
    let n = 0;
    for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n - 1;
  }

  async function readXlsx(file) {
    const zip = await unzip(await file.arrayBuffer());
    const workbookXml = await zip.read('xl/workbook.xml');
    if (!workbookXml) fail('Không tìm thấy nội dung trong file Excel này.');

    // Excel cất các chuỗi chữ ở một file riêng, ô chỉ ghi số thứ tự của chuỗi.
    const shared = [];
    const sharedXml = await zip.read('xl/sharedStrings.xml');
    if (sharedXml) {
      for (const si of parseXml(sharedXml).getElementsByTagNameNS('*', 'si')) {
        let s = '';
        for (const t of si.getElementsByTagNameNS('*', 't')) {
          if (t.parentNode.localName !== 'rPh') s += t.textContent;
        }
        shared.push(s);
      }
    }

    // Bảng nối: mã của trang tính -> file chứa trang tính đó.
    const targets = {};
    const relsXml = await zip.read('xl/_rels/workbook.xml.rels');
    if (relsXml) {
      for (const r of parseXml(relsXml).getElementsByTagNameNS('*', 'Relationship')) {
        targets[r.getAttribute('Id')] = r.getAttribute('Target');
      }
    }

    const out = [];
    const sheets = Array.from(parseXml(workbookXml).getElementsByTagNameNS('*', 'sheet'));
    for (let i = 0; i < sheets.length; i++) {
      const sheet = sheets[i];
      const rid = sheet.getAttribute('r:id') || sheet.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id');
      let target = targets[rid] || ('worksheets/sheet' + (i + 1) + '.xml');
      target = target.replace(/^\/?xl\//, '').replace(/^\//, '');
      const xml = await zip.read('xl/' + target);
      if (!xml) continue;

      const rows = [];
      for (const row of parseXml(xml).getElementsByTagNameNS('*', 'row')) {
        const cells = [];
        let next = 0;
        for (const c of kids(row, 'c')) {
          const ref = c.getAttribute('r');
          const col = ref ? columnIndex(ref) : next;
          next = col + 1;
          const type = c.getAttribute('t');
          const v = kids(c, 'v')[0];
          let value = '';
          if (type === 's') value = shared[Number(v && v.textContent)] || '';
          else if (type === 'inlineStr') value = Array.from(c.getElementsByTagNameNS('*', 't')).map((t) => t.textContent).join('');
          else if (type === 'b') value = v && v.textContent === '1' ? 'TRUE' : 'FALSE';
          else value = v ? v.textContent : '';
          cells[col] = value.replace(/[\t\r\n]+/g, ' ');
        }
        for (let k = 0; k < cells.length; k++) if (cells[k] == null) cells[k] = '';
        if (cells.some((x) => x !== '')) rows.push(cells.join('\t'));
      }
      out.push('### Trang tính: ' + (sheet.getAttribute('name') || ('Sheet' + (i + 1))) + '\n' + (rows.length ? rows.join('\n') : '(trống)'));
    }
    if (!out.length) fail('Không đọc được trang tính nào trong file Excel này.');
    return {
      kind: 'text', name: file.name, text: clip(out.join('\n\n'), file.name),
      note: 'số liệu rút từ file Excel, các cột cách nhau bằng dấu tab, ngày tháng có thể hiện dưới dạng số',
    };
  }

  /* ---------- PDF và file chữ ---------- */

  async function readPdf(file) {
    if (file.size > MAX_PDF) fail('File PDF lớn hơn 60 MB. Hãy tách nhỏ rồi gửi.');
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (String.fromCharCode.apply(null, bytes.subarray(0, 5)) !== '%PDF-') fail('File này không phải PDF thật.');
    return { kind: 'pdf', name: file.name || 'file.pdf', data: toBase64(bytes), size: file.size };
  }

  async function readText(file) {
    if (file.size > MAX_TEXT_FILE) fail('File lớn quá (trên 50 MB).');
    const text = await file.text();
    // File nhị phân (không phải chữ) khi đọc như chữ sẽ có ký tự rỗng hoặc rất nhiều ký tự hỏng.
    const sample = text.slice(0, 4000);
    const broken = (sample.match(/[\u0000\uFFFD]/g) || []).length;
    if (sample.indexOf('\u0000') !== -1 || broken > sample.length / 20) fail('App chưa đọc được loại file này. Hãy lưu thành PDF hoặc file chữ rồi gửi.');
    if (!text.trim()) fail('File này trống.');
    return { kind: 'text', name: file.name || 'file', text: clip(text, file.name) };
  }

  /** Đọc một file người dùng chọn. Trả về một "đính kèm" để hiện và để gửi. Lỗi thì ném Error có câu tiếng Việt.
      onProgress(chữ): với file đọc lâu (video), báo đang làm tới đâu. */
  async function read(file, onProgress) {
    const type = (file.type || '').toLowerCase();
    const e = ext(file.name);
    if (type.startsWith('image/') || ['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'heif', 'bmp'].includes(e)) return readImage(file);
    if (type.startsWith('video/') || ['mp4', 'mov', 'm4v', 'webm'].includes(e)) return readVideo(file, onProgress);
    if (type.startsWith('audio/') || ['mp3', 'm4a', 'wav', 'aac', 'ogg'].includes(e)) fail('Claude không nghe được âm thanh.');
    if (type === 'application/pdf' || e === 'pdf') return readPdf(file);
    if (e === 'docx') return readDocx(file);
    if (e === 'xlsx') return readXlsx(file);
    if (['doc', 'xls', 'ppt', 'pptx'].includes(e)) fail('App chưa đọc được file .' + e + '. Hãy lưu thành PDF rồi gửi.');
    return readText(file);
  }

  // Câu ngắn mô tả một đính kèm, dùng trên các nhãn trong giao diện.
  function label(a) {
    if (a.kind === 'video') return a.name + ' · ' + a.frames.length + ' khung hình' + (a.cut ? ' (chưa hết video)' : '') + ', không tiếng';
    if (a.kind === 'pdf') return a.name + ' · PDF';
    return a.name;
  }

  root.Files = { read, label };
})(window);
