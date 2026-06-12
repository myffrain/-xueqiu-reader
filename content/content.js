/**
 * 雪球朗读助手 - Content Script
 * 负责：文本提取、TTS朗读控制、与popup通信
 */
(function () {
  'use strict';

  // ========== 常量 ==========
  const CHARS_PER_SECOND = 5.0;
  const SENTENCE_PAUSE_MS = 280;
  const DEFAULT_RATE = 0.9;
  const PROGRESS_NOTIFY_INTERVAL = 600;

  // ========== 状态变量 ==========
  let synth = null;
  let selectedVoice = null;
  let fullText = '';
  let pageTitle = '';
  let contentType = '';
  let isReading = false;
  let isPaused = false;
  let speechRate = DEFAULT_RATE;
  let speechPitch = 1.0;
  let savedVoiceId = null;   // 保存的音色预设 ID
  let currentSentenceIdx = 0;
  let sentences = [];
  let sentenceCharOffsets = [];
  let charOffsetInSentence = 0;
  let pauseStartTime = 0;
  let totalPausedMs = 0;
  let lastProgressNotify = 0;
  let activeUtterance = null;
  let currentMode = 'post';     // 'post' | 'comments'
  let commentSort = 'time';     // 'time' | 'hot'

  // ========== 初始化 ==========
  function init() {
    if (typeof speechSynthesis === 'undefined') return;
    synth = speechSynthesis;

    // 从 storage 加载保存的语速和音色
    chrome.storage.local.get(['xueqiu_reader_settings'], (result) => {
      const s = result.xueqiu_reader_settings;
      if (s) {
        if (s.rate) speechRate = s.rate;
        if (s.voice) savedVoiceId = s.voice;
        applyVoicePreference();
      }
    });

    const loadVoices = () => {
      const voices = synth.getVoices();
      if (voices.length > 0) {
        selectedVoice = selectBestVoice(voices);
        applyVoicePreference();
      }
    };
    loadVoices();
    synth.onvoiceschanged = loadVoices;

    setInterval(() => {
      if (!isReading && !isPaused && synth) {
        const dummy = new SpeechSynthesisUtterance('');
        dummy.volume = 0;
        synth.speak(dummy);
      }
    }, 15000);
  }

  function selectBestVoice(voices) {
    const xiaoxiao = voices.find(v => v.name.includes('Xiaoxiao') || v.name.includes('晓晓'));
    if (xiaoxiao) return xiaoxiao;
    const yunyang = voices.find(v => v.name.includes('Yunyang') || v.name.includes('云扬'));
    if (yunyang) return yunyang;
    const xiaohan = voices.find(v => v.name.includes('Xiaohan') || v.name.includes('晓涵'));
    if (xiaohan) return xiaohan;
    const msZh = voices.find(v => v.name.includes('Microsoft') && (v.lang.startsWith('zh-CN') || v.lang.startsWith('zh')));
    if (msZh) return msZh;
    const anyZh = voices.find(v => v.lang.startsWith('zh-CN') || v.lang.startsWith('zh') || v.lang.startsWith('yue'));
    return anyZh || null;
  }

  function refreshVoice() {
    const voices = synth.getVoices();
    if (voices.length > 0) selectedVoice = selectBestVoice(voices);
    applyVoicePreference();
  }

  /** 如果 storage 中有保存的音色预设，覆盖默认选择 */
  function applyVoicePreference() {
    if (!savedVoiceId) return;
    const preset = VOICE_PRESETS[savedVoiceId];
    if (!preset) return;
    const voices = synth.getVoices();
    const voice = voices.find(v => preset.namePattern.test(v.name));
    if (voice) selectedVoice = voice;
  }

  // ========== 音色预设 ==========
  const VOICE_PRESETS = {
    xiaoxiao: { id: 'xiaoxiao', label: '晓晓 (温婉女声)', namePattern: /Xiaoxiao|晓晓/ },
    yunyang: { id: 'yunyang', label: '云扬 (沉稳男声)', namePattern: /Yunyang|云扬/ },
    xiaohan: { id: 'xiaohan', label: '晓涵 (清新女声)', namePattern: /Xiaohan|晓涵/ },
  };

  function getAvailableVoicePresets() {
    const voices = synth.getVoices();
    const available = [];
    for (const [key, preset] of Object.entries(VOICE_PRESETS)) {
      const voice = voices.find(v => preset.namePattern.test(v.name));
      available.push({ id: key, label: preset.label, available: !!voice });
    }
    return available;
  }

  function getCurrentPresetId() {
    if (!selectedVoice) return 'default';
    for (const [key, preset] of Object.entries(VOICE_PRESETS)) {
      if (preset.namePattern.test(selectedVoice.name)) return key;
    }
    return 'other';
  }

  function setVoiceByPreset(presetId) {
    const preset = VOICE_PRESETS[presetId];
    if (!preset) return false;
    const voices = synth.getVoices();
    const voice = voices.find(v => preset.namePattern.test(v.name));
    if (!voice) return false;
    selectedVoice = voice;
    savedVoiceId = presetId;
    if (isReading && !isPaused && sentences.length > 0) {
      const offset = getCurrentGlobalOffset();
      synth.cancel();
      activeUtterance = null;
      jumpToOffset(offset);
    }
    notifyProgress();
    return true;
  }

  // ========== 文本提取 ==========

  function extractContent() {
    if (currentMode === 'comments') {
      const result = extractComments();
      if (result) return result;
      // 没评论，回退到主贴
      currentMode = 'post';
    }

    const url = window.location.href;

    if (url.match(/xueqiu\.com\/\d+\/\d+/)) {
      const result = extractArticle();
      if (result) return result;
    }

    if (url.includes('xueqiu.com/S/')) {
      const result = extractDiscussion();
      if (result) return result;
    }

    const result = extractArticle(); // 兜底再用一次
    if (result) return result;

    return { text: '', title: pageTitle, type: 'unknown' };
  }

  function extractArticle() {
    const titleEl = document.querySelector('h1, .article__title, [class*="article-title"]');
    const title = titleEl ? titleEl.textContent.trim() : document.title;

    // 已知选择器
    const sels = ['.article__bd', '.article__content', '.kb-article-body',
      '.detail__content', '.stock-article-content', 'article'];
    for (const sel of sels) {
      const el = document.querySelector(sel);
      if (el) {
        const t = el.textContent.trim().replace(/[\s\u00A0]+/g, ' ');
        if (t.length > 50) {
          pageTitle = title;
          return { text: cleanPrefix(t), title, type: 'article' };
        }
      }
    }

    // 兜底：找排除导航/评论后文本最多的 div
    const exclude = new Set();
    document.querySelectorAll(
      'nav, .nav, .navbar, .sidebar, .comment, .comment-list, ' +
      '.reply, .recommend, .related, .hot, .share, .ad, .banner, script, style'
    ).forEach(e => exclude.add(e));

    let best = '';
    document.querySelectorAll('div, article, section, [class*="content"]').forEach(el => {
      let skip = false;
      for (const ex of exclude) { if (ex.contains(el)) { skip = true; break; } }
      if (skip) return;
      const t = el.textContent.trim().replace(/[\s\u00A0]+/g, ' ');
      if (t.length > best.length) best = t;
    });

    if (best.length > 30) {
      pageTitle = title;
      return { text: cleanPrefix(best), title, type: 'article' };
    }
    return null;
  }

  function extractDiscussion() {
    const stockName = document.querySelector('.stock-name, .stock-title, h1')?.textContent?.trim() || '';
    const title = stockName ? stockName + ' - 讨论区' : document.title;
    const sels = ['.status-list .status-content', '.timeline__item .content',
      '.comment__list .comment-content', '.feed__content', '.status-content'];
    for (const sel of sels) {
      const els = document.querySelectorAll(sel);
      if (els.length > 0) {
        const parts = [];
        els.forEach(el => {
          const t = el.textContent.trim().replace(/[\s\u00A0]+/g, ' ');
          if (t.length > 5) parts.push(t);
        });
        if (parts.length > 0) {
          pageTitle = title;
          return { text: parts.join('\n\n'), title, type: 'discussion' };
        }
      }
    }
    return null;
  }

  // ========== 评论提取 ==========

  function extractComments() {
    // 评论区容器
    const container = document.querySelector(
      '.comment-list, .comment__list, .timeline, .status-list, ' +
      '.feed-list, [class*="comment-list"], [class*="comment__list"]'
    );
    if (!container) return null;

    // 顶层评论条目
    const items = container.querySelectorAll(
      ':scope > div, :scope > li, :scope > .item, :scope > [class*="item"]'
    );
    if (items.length === 0) return null;

    const comments = [];
    const sysReject = ['讨论暂时受限', '评论已关闭', '暂无评论', '展开', '加载更多'];

    items.forEach(el => {
      // 正文容器：精确匹配，避免 `[class*="content"]` 抓到侧边栏
      const bodyEl = el.querySelector(
        '.comment-content, .comment-text, .content-text, ' +
        'p, .detail, .desc, [class*="comment-content"], [class*="comment-text"]'
      );
      let text = '';
      if (bodyEl) {
        text = bodyEl.textContent.trim().replace(/[\s\u00A0]+/g, ' ');
      } else {
        text = el.textContent.trim().replace(/[\s\u00A0]+/g, ' ');
      }
      if (text.length < 5) return;

      // 跳过系统消息
      if (text.length < 40 && sysReject.some(p => text.includes(p))) return;

      const authorEl = el.querySelector(
        '.user-name, .username, .nickname, .name, a[href*="/u/"]'
      );
      const author = authorEl ? authorEl.textContent.trim() : '';

      const timeEl = el.querySelector('time, [class*="time"], [class*="date"]');
      let timeStr = timeEl ? timeEl.textContent.trim() : '';
      const locEl = el.querySelector('[class*="location"], [class*="ip"]');
      if (locEl) timeStr += '·' + locEl.textContent.trim().replace(/[·•]/g, '');

      const likeEl = el.querySelector('[class*="like"], [class*="vote"], [class*="up"]');
      const likes = likeEl ? parseInt(likeEl.textContent) || 0 : 0;
      const replyEl = el.querySelector('[class*="reply-count"], [class*="comment-count"]');
      const replies = replyEl ? parseInt(replyEl.textContent) || 0 : 0;

      comments.push({ text, author, timeStr, hotScore: likes + replies * 2 });
    });

    if (comments.length === 0) return null;

    if (commentSort === 'hot') {
      comments.sort((a, b) => b.hotScore - a.hotScore);
    }

    const parts = comments.map((c, i) => {
      let prefix = `第${i + 1}条`;
      if (c.author) prefix += `，${c.author}`;
      if (c.timeStr) prefix += `，${c.timeStr}`;
      return prefix + '：' + c.text;
    });

    const title = document.title + ' - 评论区';
    return { text: parts.join('\n\n'), title, type: 'comments', count: comments.length };
  }

  /** 移除雪球元数据 */
  function cleanPrefix(text) {
    // 1. 文本级：删除 "来源：雪球App，作者：xxx，(URL)" 模式（可能嵌在行内）
    text = text.replace(
      /来源[：:]\s*雪球(?:App)?[，,]\s*作者[：:]\s*\S+?[，,]\s*[(（]https?:\/\/xueqiu\.com\/\S+?[)）]/g,
      ''
    );
    // 2. 文本级：删除行内 "来自xxx的雪球专栏"
    text = text.replace(
      /来自\S+的雪球专栏/g,
      ''
    );

    // 3. 行级：删除独立的元数据行（前 4 行）
    const lines = text.split('\n');
    const keep = [];
    const linePats = [
      /^来源[：:]\s*雪球\s*$/,
      /^作者[：:]\s*\S+$/,
      /^链接[：:]\s*https?:/,
    ];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (i < 4 && line.length > 0 && line.length < 120) {
        if (linePats.some(p => p.test(line))) continue;
      }
      keep.push(lines[i]);
    }
    return keep.join('\n').trim();
  }

  function stripMetadata(text) { return cleanPrefix(text); }

  // ========== 文本分句 ==========

  function splitSentences(text) {
    const raw = text.split(/(?<=[。！？；\n])(?![」"」'）])|(?<=\n)/);
    const result = [];
    for (const part of raw) {
      const t = part.trim();
      if (t.length > 0) result.push(t);
    }
    return result;
  }

  // ========== TTS 引擎 ==========

  function createUtterance(text) {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'zh-CN';
    u.rate = speechRate;
    u.pitch = speechPitch;
    if (selectedVoice) u.voice = selectedVoice;
    return u;
  }

  function startReading(text, title) {
    stopReading(true);
    refreshVoice();
    fullText = text;
    pageTitle = title || pageTitle;
    sentences = splitSentences(text);
    sentenceCharOffsets = [];
    let cum = 0;
    for (const s of sentences) { sentenceCharOffsets.push(cum); cum += s.length + 1; }
    currentSentenceIdx = 0;
    charOffsetInSentence = 0;
    totalPausedMs = 0;
    lastProgressNotify = 0;
    isReading = true;
    isPaused = false;
    if (sentences.length === 0) { isReading = false; return; }
    speakCurrentSentence();
    notifyProgress();
  }

  function speakCurrentSentence() {
    if (currentSentenceIdx >= sentences.length) { stopReading(true); notifyProgress(); return; }
    const text = sentences[currentSentenceIdx];
    if (!text) { currentSentenceIdx++; speakCurrentSentence(); return; }

    const u = createUtterance(text);
    const last = text.charAt(text.length - 1);
    if (last === '？' || last === '?') u.pitch = Math.min(2, speechPitch + 0.08);
    else if (last === '！' || last === '!') u.pitch = Math.min(2, speechPitch + 0.05);
    else if (last === '。' || last === '.') u.pitch = Math.max(0.5, speechPitch - 0.02);

    u.onboundary = e => { if (e.charIndex !== undefined) { charOffsetInSentence = e.charIndex; throttleProgressNotify(); } };
    u.onend = () => {
      if (!isReading && !isPaused) return;
      activeUtterance = null;
      currentSentenceIdx++;
      charOffsetInSentence = 0;
      throttleProgressNotify();
      if (currentSentenceIdx < sentences.length && isReading && !isPaused) {
        setTimeout(() => { if (isReading && !isPaused) speakCurrentSentence(); }, SENTENCE_PAUSE_MS);
      } else if (currentSentenceIdx >= sentences.length) { stopReading(true); notifyProgress(); }
    };
    u.onerror = e => {
      if (e.error === 'interrupted' || e.error === 'canceled') return;
      activeUtterance = null;
      currentSentenceIdx++;
      charOffsetInSentence = 0;
      setTimeout(() => { if (isReading && !isPaused) speakCurrentSentence(); }, 500);
    };

    activeUtterance = u;
    synth.speak(u);
    throttleProgressNotify();
  }

  function throttleProgressNotify() {
    const now = Date.now();
    if (now - lastProgressNotify > PROGRESS_NOTIFY_INTERVAL) { lastProgressNotify = now; notifyProgress(); }
  }

  function notifyProgress() { lastProgressNotify = Date.now(); notifyStateChange(); }

  function togglePause() {
    if (!isReading) return;
    if (isPaused) { totalPausedMs += Date.now() - pauseStartTime; synth.resume(); isPaused = false; }
    else { synth.pause(); pauseStartTime = Date.now(); isPaused = true; }
    notifyStateChange();
  }

  function skip(seconds) {
    if (!isReading || sentences.length === 0) return;
    const target = Math.max(0, Math.min(getCurrentGlobalOffset() + seconds * CHARS_PER_SECOND, fullText.length - 1));
    jumpToOffset(target);
    notifyProgress();
  }

  function seekTo(percent) {
    if (!isReading || sentences.length === 0) return;
    const target = Math.round((percent / 100) * fullText.length);
    jumpToOffset(Math.min(target, fullText.length - 1));
    notifyProgress();
  }

  function jumpToOffset(target) {
    let si = 0, ci = 0;
    for (let i = sentences.length - 1; i >= 0; i--) {
      if (target >= sentenceCharOffsets[i]) { si = i; ci = Math.round(target - sentenceCharOffsets[i]); break; }
    }
    if (ci >= sentences[si].length) { si++; ci = 0; }
    if (si >= sentences.length) { stopReading(true); notifyProgress(); return; }

    synth.cancel();
    activeUtterance = null;
    isPaused = false;
    currentSentenceIdx = si;
    charOffsetInSentence = ci;

    if (ci > 0) {
      const sub = sentences[si].substring(ci);
      const u = createUtterance(sub);
      u.onend = () => { if (!isReading) return; activeUtterance = null; currentSentenceIdx++; charOffsetInSentence = 0; setTimeout(() => { if (isReading && !isPaused) speakCurrentSentence(); }, SENTENCE_PAUSE_MS); };
      u.onerror = () => { activeUtterance = null; currentSentenceIdx++; charOffsetInSentence = 0; setTimeout(() => { if (isReading && !isPaused) speakCurrentSentence(); }, 300); };
      activeUtterance = u;
      synth.speak(u);
    } else {
      speakCurrentSentence();
    }
  }

  function getCurrentGlobalOffset() { return (sentenceCharOffsets[currentSentenceIdx] || 0) + charOffsetInSentence; }

  function stopReading(silent) {
    if (synth) synth.cancel();
    activeUtterance = null;
    isReading = false;
    isPaused = false;
    currentSentenceIdx = 0;
    charOffsetInSentence = 0;
    totalPausedMs = 0;
    if (!silent) notifyStateChange();
  }

  function setRate(rate) {
    speechRate = Math.max(0.5, Math.min(2, rate));
    if (isReading && !isPaused && sentences.length > 0) {
      const offset = getCurrentGlobalOffset();
      synth.cancel();
      activeUtterance = null;
      jumpToOffset(offset);
      notifyProgress();
    }
  }

  // ========== 状态 ==========

  function getState() {
    const content = extractContent();
    const progress = sentences.length > 0 ? Math.round((getCurrentGlobalOffset() / fullText.length) * 100) : 0;
    return {
      status: isReading ? (isPaused ? 'paused' : 'reading') : 'idle',
      title: pageTitle || content.title,
      text: fullText || content.text,
      textPreview: (fullText || content.text).substring(0, 200),
      contentType: contentType || content.type,
      mode: currentMode,
      commentSort: commentSort,
      commentCount: content.count || 0,
      progress: Math.min(100, Math.max(0, progress)),
      rate: speechRate,
      pitch: speechPitch,
      voiceName: selectedVoice ? selectedVoice.name : '系统默认',
      currentVoiceId: getCurrentPresetId(),
      voicePresets: getAvailableVoicePresets(),
      sentenceIndex: currentSentenceIdx,
      totalSentences: sentences.length,
      hasContent: (fullText || content.text).length > 0,
    };
  }

  function notifyStateChange() {
    try { chrome.runtime.sendMessage({ type: 'STATE_UPDATE', state: getState() }).catch(() => {}); } catch (_) {}
  }

  // ========== 消息 ==========

  chrome.runtime.onMessage.addListener((msg, sender, send) => {
    switch (msg.action) {
      case 'getState': send(getState()); break;
      case 'startReading': {
        const c = extractContent();
        if (!c.text) { send({ success: false, error: '无可朗读内容' }); }
        else { startReading(c.text, c.title); contentType = c.type; send({ success: true, state: getState() }); }
        break;
      }
      case 'pauseResume': togglePause(); send({ success: true, state: getState() }); break;
      case 'skipForward': skip(5); send({ success: true, state: getState() }); break;
      case 'skipBackward': skip(-5); send({ success: true, state: getState() }); break;
      case 'stop': stopReading(); send({ success: true, state: getState() }); break;
      case 'setRate': setRate(msg.rate); send({ success: true, state: getState() }); break;
      case 'seekTo': seekTo(msg.percent); send({ success: true, state: getState() }); break;
      case 'setVoice': setVoiceByPreset(msg.presetId); send({ success: true, state: getState() }); break;
      case 'getVoicePresets': send({ presets: getAvailableVoicePresets(), currentId: getCurrentPresetId() }); break;
      case 'switchMode':
        stopReading(true);
        currentMode = msg.mode;
        commentSort = msg.sort || commentSort;
        send({ success: true, state: getState() });
        break;
      case 'setCommentSort':
        commentSort = msg.sort;
        send({ success: true, state: getState() });
        break;
    }
    return true;
  });

  init();
  window.addEventListener('beforeunload', () => stopReading(true));
})();
