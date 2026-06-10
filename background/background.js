/**
 * 雪球朗读助手 - Background Service Worker
 * 负责：插件点击处理、扩展生命周期管理
 */

// 点击插件图标时注入 content script（处理需要注入的情况）
chrome.action.onClicked.addListener(async (tab) => {
  if (!tab.url || !tab.url.includes('xueqiu.com')) return;

  try {
    // 尝试向 content script 发送 ping，如果失败说明需要注入
    await chrome.tabs.sendMessage(tab.id, { action: 'getState' });
  } catch {
    // content script 未加载，重新注入
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['content/content.js'],
      });
    } catch (err) {
      console.warn('[雪球朗读助手] Content script 注入失败:', err);
    }
  }
});

// 初始化日志
console.log('[雪球朗读助手] Background Service Worker 已启动');
