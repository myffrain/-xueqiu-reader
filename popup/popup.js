/**
 * 雪球朗读助手 - Popup 脚本
 * 负责：UI 交互、与 content script 通信、状态同步、可拖拽进度条、音色切换
 */
(function () {
  'use strict';

  // ========== DOM 引用 ==========
  const $statusDot = document.getElementById('statusDot');
  const $statusText = document.getElementById('statusText');
  const $contentTypeBadge = document.getElementById('contentTypeBadge');
  const $contentTitle = document.getElementById('contentTitle');
  const $contentPreview = document.getElementById('contentPreview');
  const $seekBar = document.getElementById('seekBar');
  const $progressText = document.getElementById('progressText');
  const $sentenceInfo = document.getElementById('sentenceInfo');
  const $rateSlider = document.getElementById('rateSlider');
  const $rateValue = document.getElementById('rateValue');
  const $iconPlay = document.getElementById('iconPlay');
  const $iconPause = document.getElementById('iconPause');
  const $playLabel = document.getElementById('playLabel');
  const $btnPlayPause = document.getElementById('btnPlayPause');
  const $btnSkipForward = document.getElementById('btnSkipForward');
  const $btnSkipBackward = document.getElementById('btnSkipBackward');
  const $btnStop = document.getElementById('btnStop');
  const $emptyState = document.getElementById('emptyState');
  const $contentSection = document.getElementById('contentSection');
  const $voiceSection = document.getElementById('voiceSection');
  const $voiceOptions = document.getElementById('voiceOptions');
  const $contentExpand = document.getElementById('contentExpand');
  const $fulltextPanel = document.getElementById('fulltextPanel');
  const $fulltextTitle = document.getElementById('fulltextTitle');
  const $fulltextBody = document.getElementById('fulltextBody');
  const $fulltextClose = document.getElementById('fulltextClose');
  const $btnSave = document.getElementById('btnSave');
  const $saveLabel = document.getElementById('saveLabel');
  const $modePost = document.getElementById('modePost');
  const $modeComments = document.getElementById('modeComments');
  const $sortSection = document.getElementById('sortSection');
  const $sortSelect = document.getElementById('sortSelect');

  let currentState = null;
  let activeTabId = null;
  let isUserDragging = false;
  let lastProgressFromContent = 0;
  let fullTextCache = '';

  // ========== 进度条渐变同步 ==========
  function updateSeekBarStyle(percent) {
    $seekBar.style.setProperty('--seek-pos', percent + '%');
    $seekBar.value = percent;
  }

  // ========== 初始化 ==========
  function init() {
    // 获取当前活跃的雪球标签页
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (!tabs[0] || !tabs[0].url.includes('xueqiu.com')) {
        showNotOnXueqiu();
        return;
      }
      activeTabId = tabs[0].id;
      // 先加载保存的设置
      loadSavedSettings();
      // 查询 content script 状态
      sendToContent({ action: 'getState' })
        .then(state => {
          updateUI(state);
          // 将保存的设置同步到 content script
          const s = getSettings();
          sendToContent({ action: 'setRate', rate: s.rate });
          if (s.voice) sendToContent({ action: 'setVoice', presetId: s.voice });
        })
        .catch(() => {
          showNeedRefresh('插件加载中，请刷新雪球页面后重试');
        });
    });

    // 绑定控制按钮事件
    $btnPlayPause.addEventListener('click', handlePlayPause);
    $btnSkipForward.addEventListener('click', handleSkipForward);
    $btnSkipBackward.addEventListener('click', handleSkipBackward);
    $btnStop.addEventListener('click', handleStop);
    $rateSlider.addEventListener('input', handleRateChange);

    // 绑定进度条拖拽事件
    $seekBar.addEventListener('input', handleSeekInput);
    $seekBar.addEventListener('change', handleSeekChange);
    $seekBar.addEventListener('mousedown', () => { isUserDragging = true; });
    $seekBar.addEventListener('touchstart', () => { isUserDragging = true; });
    document.addEventListener('mouseup', () => {
      if (isUserDragging) {
        setTimeout(() => { isUserDragging = false; }, 100);
      }
    });
    document.addEventListener('touchend', () => {
      if (isUserDragging) {
        setTimeout(() => { isUserDragging = false; }, 100);
      }
    });

    // 绑定音色切换事件（事件委托）
    $voiceOptions.addEventListener('click', (e) => {
      const btn = e.target.closest('.voice-option');
      if (!btn || btn.disabled) return;
      const presetId = btn.dataset.voice;
      handleVoiceSwitch(presetId);
    });

    // 全文查看
    $contentExpand.addEventListener('click', () => {
      if (fullTextCache) {
        $fulltextTitle.textContent = currentState?.title || '';
        $fulltextBody.textContent = fullTextCache;
        $fulltextPanel.style.display = 'flex';
      }
    });
    $fulltextClose.addEventListener('click', () => {
      $fulltextPanel.style.display = 'none';
    });

    // 保存设置按钮
    $btnSave.addEventListener('click', saveNow);

    // 主贴/评论模式切换
    $modePost.addEventListener('click', () => switchMode('post'));
    $modeComments.addEventListener('click', () => switchMode('comments'));
    $sortSelect.addEventListener('change', handleSortChange);
  }

  // ========== 设置持久化 ==========

  const SETTINGS_KEY = 'xueqiu_reader_settings';

  function getSettings() {
    return {
      rate: parseFloat($rateSlider.value),
      voice: $voiceOptions.querySelector('.voice-option.active')?.dataset?.voice || 'xiaoxiao',
      mode: currentState?.mode || 'post',
      commentSort: $sortSelect.value,
    };
  }

  function saveNow() {
    chrome.storage.local.set({ [SETTINGS_KEY]: getSettings() }, () => {
      $btnSave.classList.add('saved');
      $saveLabel.textContent = '✓ 已保存';
      setTimeout(() => {
        $btnSave.classList.remove('saved');
        $saveLabel.textContent = '保存当前设置';
      }, 1500);
    });
  }

  function loadSavedSettings() {
    chrome.storage.local.get([SETTINGS_KEY], (result) => {
      const s = result[SETTINGS_KEY];
      if (!s) return;
      if (s.rate) {
        $rateSlider.value = s.rate;
        $rateValue.textContent = s.rate.toFixed(1) + 'x';
      }
      if (s.voice) {
        $voiceOptions.querySelectorAll('.voice-option').forEach(b => b.classList.remove('active'));
        const target = $voiceOptions.querySelector(`[data-voice="${s.voice}"]`);
        if (target) target.classList.add('active');
      }
      if (s.commentSort) $sortSelect.value = s.commentSort;
    });
  }

  // 自动保存：语速/音色变动时写入 storage
  function autoSave() {
    chrome.storage.local.set({ [SETTINGS_KEY]: getSettings() });
  }

  // ========== 模式切换 ==========

  function switchMode(mode) {
    if (currentState?.status === 'reading' || currentState?.status === 'paused') {
      sendToContent({ action: 'stop' });
    }
    const sort = $sortSelect.value;
    sendToContent({ action: 'switchMode', mode, sort }).then(() => {
      // mode 切换后 refresh state
      sendToContent({ action: 'getState' }).then(updateUI);
    });
  }

  function handleSortChange() {
    const sort = $sortSelect.value;
    sendToContent({ action: 'setCommentSort', sort });
    if (currentState?.mode === 'comments') {
      sendToContent({ action: 'getState' }).then(updateUI);
    }
  }

  function updateModeButtons(mode) {
    $modePost.classList.toggle('active', mode === 'post');
    $modeComments.classList.toggle('active', mode === 'comments');
    $sortSection.style.display = mode === 'comments' ? 'block' : 'none';
  }

  // ========== 消息通信 ==========

  async function sendToContent(message) {
    return new Promise((resolve, reject) => {
      chrome.tabs.sendMessage(activeTabId, message, (response) => {
        if (chrome.runtime.lastError) {
          reject(chrome.runtime.lastError);
          return;
        }
        resolve(response);
      });
    });
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (message.type === 'STATE_UPDATE' && message.state) {
      updateUI(message.state);
    }
  });

  // ========== UI 更新 ==========

  function updateUI(state) {
    currentState = state;

    const { status, title, textPreview, contentType, progress, rate, text,
      sentenceIndex, totalSentences, hasContent, currentVoiceId, voicePresets,
      mode, commentSort, commentCount } = state;

    // 更新模式按钮
    const actualMode = mode || 'post';
    updateModeButtons(actualMode);
    if (commentSort) $sortSelect.value = commentSort;

    // 缓存完整文本
    if (text) fullTextCache = text;

    // 无内容
    if (!hasContent) {
      $contentSection.style.display = 'none';
      $emptyState.style.display = 'block';
      $voiceSection.style.display = 'none';
      $contentExpand.style.display = 'none';
      setControlsEnabled(false);
      updateStatusBar('idle', '无可朗读内容');
      updateSeekBarStyle(0);
      return;
    }

    $contentSection.style.display = 'block';
    $emptyState.style.display = 'none';
    $voiceSection.style.display = 'flex';
    $contentExpand.style.display = text ? 'block' : 'none';

    // 内容类型标识
    if (actualMode === 'comments') {
      $contentTypeBadge.textContent = `评论 (${commentCount || 0}条)`;
      $contentTypeBadge.className = 'content-type-badge discussion';
    } else {
      $contentTypeBadge.textContent = contentType === 'article' ? '长文' :
        contentType === 'discussion' ? '讨论区' : '内容';
      $contentTypeBadge.className = `content-type-badge ${contentType || 'unknown'}`;
    }

    // 标题和预览
    $contentTitle.textContent = title || '（无标题）';
    $contentPreview.textContent = textPreview || '（无内容预览）';

    // 音色按钮状态更新
    updateVoiceButtons(currentVoiceId, voicePresets);

    // 更新状态指示
    updateStatusBar(status);

    // 更新按钮状态
    updatePlayControls(status);

    // 更新进度条（仅在用户未拖拽时更新）
    if (!isUserDragging) {
      lastProgressFromContent = progress;
      updateSeekBarStyle(progress);
    }
    $progressText.textContent = `${progress}%`;
    if (totalSentences > 0) {
      $sentenceInfo.textContent = `第 ${sentenceIndex + 1}/${totalSentences} 句`;
    } else {
      $sentenceInfo.textContent = '';
    }

    // 更新语速
    $rateSlider.value = rate;
    $rateValue.textContent = `${rate.toFixed(1)}x`;
  }

  /**
   * 更新音色按钮选中状态和可用性
   */
  function updateVoiceButtons(currentId, presets) {
    if (!presets || !presets.length) return;

    // 构建可用性映射
    const availability = {};
    presets.forEach(p => { availability[p.id] = p.available; });

    // 更新每个按钮
    const buttons = $voiceOptions.querySelectorAll('.voice-option');
    buttons.forEach(btn => {
      const id = btn.dataset.voice;
      const isAvailable = availability[id] !== false;

      btn.disabled = !isAvailable;
      btn.style.opacity = isAvailable ? '' : '0.35';

      if (id === currentId) {
        btn.classList.add('active');
      } else {
        btn.classList.remove('active');
      }
    });
  }

  function updateStatusBar(status, customText) {
    const map = {
      idle: { cls: '', text: '就绪' },
      reading: { cls: 'reading', text: '朗读中' },
      paused: { cls: 'paused', text: '已暂停' },
    };

    const info = customText ? { cls: '', text: customText } : (map[status] || map.idle);
    $statusDot.className = `status-dot ${info.cls}`;
    $statusText.textContent = info.text;
  }

  function updatePlayControls(status) {
    const isActive = status === 'reading' || status === 'paused';
    const isPlaying = status === 'reading';

    $iconPlay.style.display = isPlaying ? 'none' : 'block';
    $iconPause.style.display = isPlaying ? 'block' : 'none';
    $playLabel.textContent = isActive ? (isPlaying ? '暂停' : '继续') : '朗读';

    $btnPlayPause.disabled = !currentState?.hasContent;
    $btnSkipForward.disabled = !isActive;
    $btnSkipBackward.disabled = !isActive;
    $btnStop.disabled = !isActive;
    $rateSlider.disabled = !isActive;
    $seekBar.disabled = !isActive;
  }

  function setControlsEnabled(enabled) {
    $btnPlayPause.disabled = !enabled;
    $btnSkipForward.disabled = true;
    $btnSkipBackward.disabled = true;
    $btnStop.disabled = true;
    $seekBar.disabled = true;
  }

  function showNotOnXueqiu() {
    $contentSection.style.display = 'none';
    $emptyState.style.display = 'block';
    $voiceSection.style.display = 'none';
    $emptyState.querySelector('.empty-text').textContent = '请在雪球网页面使用';
    $emptyState.querySelector('.empty-hint').textContent =
      '打开 xueqiu.com 的文章或讨论页面，然后点击插件图标';
    setControlsEnabled(false);
    updateStatusBar('idle', '未在雪球网');
    updateSeekBarStyle(0);
  }

  function showNeedRefresh(msg) {
    $contentSection.style.display = 'none';
    $emptyState.style.display = 'block';
    $voiceSection.style.display = 'none';
    $emptyState.querySelector('.empty-text').textContent = msg || '请刷新页面';
    $emptyState.querySelector('.empty-hint').textContent =
      '如果已安装扩展，请刷新雪球页面后再打开插件';
    setControlsEnabled(false);
    updateStatusBar('idle', '未连接');
    updateSeekBarStyle(0);
  }

  // ========== 事件处理 ==========

  function handlePlayPause() {
    if (!currentState) return;

    if (currentState.status === 'reading' || currentState.status === 'paused') {
      sendToContent({ action: 'pauseResume' });
    } else {
      sendToContent({ action: 'startReading' });
    }
  }

  function handleSkipForward() {
    sendToContent({ action: 'skipForward' });
  }

  function handleSkipBackward() {
    sendToContent({ action: 'skipBackward' });
  }

  function handleStop() {
    sendToContent({ action: 'stop' });
  }

  function handleRateChange() {
    const rate = parseFloat($rateSlider.value);
    $rateValue.textContent = `${rate.toFixed(1)}x`;
    sendToContent({ action: 'setRate', rate });
    autoSave();
  }

  function handleVoiceSwitch(presetId) {
    const wasActive = currentState &&
      (currentState.status === 'reading' || currentState.status === 'paused');

    sendToContent({ action: 'setVoice', presetId }).then(response => {
      if (response && response.state) {
        updateUI(response.state);
        if (wasActive && response.state.status === 'reading') {
          updateStatusBar('reading', '音色已切换');
        }
      }
    });
    autoSave();
  }

  function handleSeekInput() {
    const percent = parseFloat($seekBar.value);
    $progressText.textContent = `${Math.round(percent)}%`;
    updateSeekBarStyle(percent);
  }

  function handleSeekChange() {
    const percent = parseFloat($seekBar.value);
    sendToContent({ action: 'seekTo', percent });
  }

  // ========== 键盘快捷键 ==========
  document.addEventListener('keydown', (e) => {
    if (!currentState || !currentState.hasContent) return;

    switch (e.key) {
      case ' ':
        e.preventDefault();
        handlePlayPause();
        break;
      case 'ArrowLeft':
        e.preventDefault();
        if (currentState.status === 'reading' || currentState.status === 'paused') {
          handleSkipBackward();
        }
        break;
      case 'ArrowRight':
        e.preventDefault();
        if (currentState.status === 'reading' || currentState.status === 'paused') {
          handleSkipForward();
        }
        break;
    }
  });

  // ========== 启动 ==========
  init();
})();
