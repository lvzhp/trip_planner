/* ============================================================
   共用对话工具：气泡渲染 / 输入框自适应 / 脚本化 AI 回复
   ============================================================ */
(function () {
  'use strict';

  function esc(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function bubble(msg) {
    const mine = msg.role === 'user';
    return (
      '<div class="msg ' + (mine ? 'user' : 'ai') + '">' +
        (mine ? '' : '<span class="avatar">' + TPIcon('sparkle', 15) + '</span>') +
        '<div style="min-width:0">' +
          '<div class="bubble">' + esc(msg.text) + '</div>' +
          (msg.time ? '<div class="msg-time">' + esc(msg.time) + '</div>' : '') +
        '</div>' +
      '</div>'
    );
  }

  function typing() {
    return (
      '<div class="msg ai" data-typing>' +
        '<span class="avatar">' + TPIcon('sparkle', 15) + '</span>' +
        '<div class="bubble"><span class="typing"><i></i><i></i><i></i></span></div>' +
      '</div>'
    );
  }

  function now() {
    const d = new Date();
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function autoGrow(ta, max) {
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, max || 120) + 'px';
  }

  window.TPChat = { bubble, typing, now, autoGrow, esc };
})();
