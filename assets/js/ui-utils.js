(function initializeTradingUI(global) {
  'use strict';

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>'"]/g, character => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      "'": '&#39;',
      '"': '&quot;'
    }[character]));
  }

  function formatPercent(value) {
    return `${value > 0 ? '+' : ''}${value.toFixed(2)}%`;
  }

  function friendlyHistoryError(message) {
    const text = String(message ?? '未知错误');
    if (/NameResolutionError|Could not resolve|nodename nor servname|Max retries exceeded/i.test(text)) {
      return '历史数据源无法连接。请检查网络或 DNS 后点击“重新加载”。';
    }
    return text.length > 180 ? `${text.slice(0, 177)}...` : text;
  }

  const historyRanges = Object.freeze([
    Object.freeze(['1m', '1月', 1]),
    Object.freeze(['3m', '3月', 3]),
    Object.freeze(['6m', '6月', 6]),
    Object.freeze(['1y', '1年', 12]),
    Object.freeze(['3y', '3年', 36]),
    Object.freeze(['5y', '5年', 60]),
    Object.freeze(['10y', '10年', 120]),
    Object.freeze(['all', '成立来', null])
  ]);

  global.TradingUI = Object.freeze({
    escapeHtml,
    formatPercent,
    friendlyHistoryError,
    historyRanges
  });
}(window));
