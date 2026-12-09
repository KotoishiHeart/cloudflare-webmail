import { formatBytes, fullDate } from './format.js';
import { shouldShowHtmlByDefault } from './body-display.js';

const panel = document.querySelector('#detail-panel');
const placeholder = document.querySelector('#detail-placeholder');
const content = document.querySelector('#detail-content');
const actions = document.querySelector('#detail-actions');
const attachmentSection = document.querySelector('#attachment-section');
const attachmentList = document.querySelector('#attachment-list');
const attachmentTemplate = document.querySelector('#attachment-template');
let htmlBodyGeneration = 0;

export function showMessageDetail(detail, body, handlers) {
  const { message, attachments } = detail;
  placeholder.hidden = true;
  content.hidden = false;
  panel.classList.add('open');
  setText('#detail-date', fullDate(message.receivedAt));
  setText('#detail-state', statusLabel(message, body.source));
  const detailError = document.querySelector('#detail-error');
  detailError.hidden = !message.processingErrorMessage;
  setText('#detail-error-message', message.processingErrorMessage);
  setText('#detail-subject', message.subject || '（件名なし）');
  setText('#detail-sender', message.sender || '差出人不明');
  setText('#detail-recipients', message.recipients || message.deliveredTo);
  setText('#detail-cc', message.cc);
  document.querySelector('#detail-cc-row').hidden = !message.cc;
  renderBody(message, body, handlers.showHtmlByDefault);
  const rawLink = document.querySelector('#raw-link');
  rawLink.href = message.rawUrl;
  renderActions(message, handlers);
  renderAttachments(attachments);
  renderLabels(message, detail.labels || [], handlers);
  document.querySelector('#detail-subject').focus({ preventScroll: true });
}

export function showDetailLoading() {
  placeholder.hidden = true;
  content.hidden = false;
  panel.classList.add('open');
  setText('#detail-state', '読み込み中');
  document.querySelector('#detail-error').hidden = true;
  setText('#detail-error-message', '');
  setText('#detail-subject', 'メッセージを読み込んでいます…');
  setText('#detail-body', '');
  clearHtmlBody();
  actions.replaceChildren();
  attachmentSection.hidden = true;
}

export function closeMessageDetail() {
  panel.classList.remove('open');
  content.hidden = true;
  placeholder.hidden = false;
  clearHtmlBody();
}

function renderBody(message, body, showHtmlByDefault) {
  const frame = document.querySelector('#detail-html');
  const text = document.querySelector('#detail-body');
  const modes = document.querySelector('#body-modes');
  const showHtml = document.querySelector('#show-html-body');
  const showText = document.querySelector('#show-text-body');
  text.textContent = body.text || (body.html ? '' : '本文は保存されていません。');
  frame.title = `HTMLメール本文: ${message.subject || '件名なし'}`;
  modes.hidden = body.html === null || body.text === '';
  const generation = ++htmlBodyGeneration;
  const selectHtml = () => {
    frame.hidden = body.html === null;
    text.hidden = body.html !== null;
    showHtml.disabled = body.html !== null;
    showText.disabled = false;
    scheduleHtmlBody(frame, body.html, generation);
  };
  const selectText = () => {
    frame.hidden = true;
    text.hidden = false;
    showHtml.disabled = false;
    showText.disabled = true;
  };
  showHtml.onclick = selectHtml;
  showText.onclick = selectText;
  if (shouldShowHtmlByDefault(body, showHtmlByDefault)) selectHtml();
  else selectText();
}

function renderLabels(message, assigned, handlers) {
  const chips = document.querySelector('#detail-label-chips');
  const editor = document.querySelector('#detail-label-editor');
  const select = document.querySelector('#detail-label-select');
  chips.replaceChildren();
  for (const label of assigned) {
    const chip = document.createElement('span');
    chip.className = 'label-chip';
    chip.style.borderColor = label.color;
    chip.textContent = label.name;
    chips.append(chip);
  }
  if (assigned.length === 0) chips.textContent = 'ラベルなし';
  editor.hidden = message.role === 'viewer';
  select.replaceChildren();
  const assignedIds = new Set(assigned.map((label) => label.id));
  for (const label of handlers.availableLabels) {
    const option = new Option(label.name, label.id, false, assignedIds.has(label.id));
    select.add(option);
  }
  const save = document.querySelector('#detail-label-save');
  save.disabled = handlers.availableLabels.length === 0;
  save.onclick = async () => {
    save.disabled = true;
    try {
      await handlers.onLabels([...select.selectedOptions].map((option) => option.value));
    } catch {
      save.disabled = handlers.availableLabels.length === 0;
    }
  };
}

// Assign srcdoc only after the frame has become visible. Setting srcdoc
// while the iframe is display:none (via the hidden attribute) can leave a
// sandboxed srcdoc frame stuck on a blank document in some browsers, which
// is why a manual text/HTML toggle (visibility change long after the
// assignment) used to recover the display. Deferring to the next animation
// frame guarantees the frame is laid out as visible before the assignment,
// and the generation guard drops assignments superseded by a newer message
// or by switching back to the text view first.
function scheduleHtmlBody(frame, html, generation) {
  if (html === null) return;
  requestAnimationFrame(() => {
    if (generation !== htmlBodyGeneration || frame.hidden) return;
    if (frame.srcdoc !== html) frame.srcdoc = html;
  });
}

function clearHtmlBody() {
  htmlBodyGeneration += 1;
  const frame = document.querySelector('#detail-html');
  frame.srcdoc = '';
  frame.hidden = true;
  document.querySelector('#detail-body').hidden = false;
  document.querySelector('#body-modes').hidden = true;
}

function renderActions(message, handlers) {
  actions.replaceChildren();
  if (message.role === 'viewer') {
    const notice = document.createElement('span');
    notice.textContent = '閲覧専用';
    actions.append(notice);
    return;
  }
  addCallbackAction('返信', handlers.onReply);
  addCallbackAction('転送', handlers.onForward);
  if (message.direction === 'outbound' && message.status === 'failed') {
    addRetryAction(handlers.onRetry);
  }
  addPatchAction(message.isRead ? '未読にする' : '既読にする', { isRead: !message.isRead }, handlers.onPatch);
  addPatchAction(message.isStarred ? 'スター解除' : 'スター', { isStarred: !message.isStarred }, handlers.onPatch);
  if (!message.isSpam) {
    addPatchAction('迷惑メールにする', { isSpam: true }, handlers.onPatch, 'danger');
  } else {
    addPatchAction('迷惑メールではない', { isSpam: false }, handlers.onPatch);
  }
  if (!message.isDeleted) {
    addPatchAction(message.isArchived ? '受信箱へ戻す' : 'アーカイブ', {
      isArchived: !message.isArchived,
    }, handlers.onPatch);
    addPatchAction('ゴミ箱へ', { isDeleted: true }, handlers.onPatch, 'danger');
  } else {
    addPatchAction('復元', { isDeleted: false }, handlers.onPatch);
  }
}

function addPatchAction(label, patch, onPatch, className = '') {
  addCallbackAction(label, () => onPatch(patch), className);
}

function addCallbackAction(label, callback, className = '') {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.className = className;
  button.addEventListener('click', callback);
  actions.append(button);
}

function addRetryAction(callback) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = '再送';
  let running = false;
  button.addEventListener('click', async () => {
    if (running) return;
    running = true;
    button.disabled = true;
    button.textContent = '再送中…';
    try {
      await callback();
    } finally {
      running = false;
      if (button.isConnected) {
        button.disabled = false;
        button.textContent = '再送';
      }
    }
  });
  actions.append(button);
}

function renderAttachments(attachments) {
  attachmentList.replaceChildren();
  attachmentSection.hidden = attachments.length === 0;
  for (const attachment of attachments) {
    const card = attachmentTemplate.content.firstElementChild.cloneNode(true);
    card.href = attachment.downloadUrl;
    card.querySelector('.attachment-name').textContent = attachment.filename;
    card.querySelector('.attachment-meta').textContent =
      `${attachment.contentType} · ${formatBytes(attachment.size)}`;
    attachmentList.append(card);
  }
}

function statusLabel(message, bodySource) {
  if (message.status === 'quarantined') return '隔離済みメッセージ';
  if (message.status === 'queued') return '送信待ち';
  if (message.status === 'sending') return '送信処理中';
  if (message.status === 'sent') return '送信済み';
  if (message.status === 'failed') return `送信失敗${message.processingError ? ` (${message.processingError})` : ''}`;
  if (bodySource === 'sanitized-html') return 'HTML本文を安全なsandboxで表示';
  return message.isRead ? '既読' : '未読';
}

function setText(selector, value) {
  document.querySelector(selector).textContent = value || '';
}
