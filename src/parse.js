/**
 * Normalizes Evolution API (Baileys) webhook payloads into a stable shape.
 *
 * Reference payload (MESSAGES_UPSERT):
 * {
 *   event: 'MESSAGES_UPSERT',
 *   instance: 'stewie',
 *   data: {
 *     key: { remoteJid: '120363...@g.us', fromMe: false, id: '3EB0...', participant: '277...@s.whatsapp.net' },
 *     pushName: 'David',
 *     messageTimestamp: 1762345678901,
 *     message: { conversation: 'hello' }
 *   }
 * }
 */

const GROUP_SUFFIX = '@g.us';
const USER_SUFFIX = '@s.whatsapp.net';
const LID_SUFFIX = '@lid';
const LEGACY_USER_SUFFIX = '@c.us';

function isGroup(jid) {
  return typeof jid === 'string' && jid.endsWith(GROUP_SUFFIX);
}

function isDirect(jid) {
  return typeof jid === 'string' && (
    jid.endsWith(USER_SUFFIX) || jid.endsWith(LID_SUFFIX) || jid.endsWith(LEGACY_USER_SUFFIX)
  );
}

const WRAPPER_KEYS = [
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage'
];

/** Unwraps common Baileys containers without discarding the original envelope. */
function unwrapMessage(message) {
  let current = message;
  for (let depth = 0; depth < 8 && current && typeof current === 'object'; depth++) {
    const wrapper = WRAPPER_KEYS.find(key => current[key]?.message);
    if (!wrapper) break;
    current = current[wrapper].message;
  }
  return current && typeof current === 'object' ? current : {};
}

function messageContext(item) {
  const message = item?.message || {};
  const content = unwrapMessage(message);
  return item?.contextInfo
    || content.contextInfo
    || message.extendedTextMessage?.contextInfo
    || message.imageMessage?.contextInfo
    || message.videoMessage?.contextInfo
    || message.documentMessage?.contextInfo
    || {};
}

function normalizeTimestamp(value, fallback = Date.now()) {
  let timestamp = Number(typeof value?.toNumber === 'function' ? value.toNumber() : value);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return fallback;
  // Evolution 2.3.7 emits seconds; fixtures and some integrations emit millis.
  if (timestamp < 100_000_000_000) timestamp *= 1000;
  return timestamp;
}

function messageType(message, fallback = '') {
  const content = unwrapMessage(message);
  return fallback || Object.keys(content).find(key => content[key] != null) || 'unknown';
}

function extractMedia(message, fallbackType = '') {
  const content = unwrapMessage(message);
  const types = ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage', 'stickerMessage'];
  for (const type of types) {
    const media = content[type];
    if (!media || typeof media !== 'object') continue;
    return {
      type: fallbackType || type,
      url: typeof media.url === 'string' ? media.url : null,
      mimetype: typeof media.mimetype === 'string' ? media.mimetype : null,
      fileName: typeof media.fileName === 'string' ? media.fileName : null,
      caption: typeof media.caption === 'string' ? media.caption : null,
      fileLength: Number(media.fileLength) || null
    };
  }
  return null;
}

/** Pull text out of common Baileys/Evolution message shapes. */
function extractText(message) {
  if (!message || typeof message !== 'object') return '';
  const content = unwrapMessage(message);
  if (typeof content.conversation === 'string') return content.conversation;
  if (typeof content.extendedTextMessage?.text === 'string') return content.extendedTextMessage.text;
  const captioned = content.imageMessage || content.videoMessage || content.documentMessage;
  if (typeof captioned?.caption === 'string') return captioned.caption;
  if (typeof content.buttonsResponseMessage?.selectedDisplayText === 'string') return content.buttonsResponseMessage.selectedDisplayText;
  if (typeof content.buttonsResponseMessage?.selectedButtonId === 'string') return content.buttonsResponseMessage.selectedButtonId;
  if (typeof content.listResponseMessage?.singleSelectReply?.selectedRowId === 'string') return content.listResponseMessage.singleSelectReply.selectedRowId;
  if (typeof content.templateButtonReplyMessage?.selectedDisplayText === 'string') return content.templateButtonReplyMessage.selectedDisplayText;
  if (typeof content.pollCreationMessage?.name === 'string') return content.pollCreationMessage.name;
  if (typeof content.speechToText === 'string') return content.speechToText;
  return '';
}

/**
 * Evolution sends the raw event name in the payload (for example
 * "messages.upsert" or "connection.update") while the webhook subscription
 * filter uses the upper-cased form ("MESSAGES_UPSERT"). Normalise both sides
 * so an event is never silently dropped because of naming.
 */
function normalizeEvent(value) {
  return String(value || '').replace(/[^a-z0-9]/gi, '_').toUpperCase();
}

/**
 * Returns an array of normalized inbound messages.
 * Preserves provider metadata, including self-sent messages. The server decides
 * whether a self-sent event matches a known bot output or a trusted operator.
 */
function parseUpsert(payload) {
  const results = [];
  if (!payload || typeof payload !== 'object') return results;
  if (normalizeEvent(payload.event) !== 'MESSAGES_UPSERT') return results;

  const data = payload.data;
  if (!data || typeof data !== 'object') return results;

  // Evolution may deliver a single message object or an array of them.
  const items = Array.isArray(data) ? data : [data];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const key = item.key;
    if (!key || typeof key !== 'object') continue;

    const rawChatId = typeof key.remoteJid === 'string' ? key.remoteJid : '';
    const chatIdAlt = typeof key.remoteJidAlt === 'string' ? key.remoteJidAlt : '';
    const chatId = isDirect(rawChatId) && chatIdAlt ? chatIdAlt : rawChatId;
    if (!chatId) continue;
    if (!isGroup(chatId) && !isDirect(chatId)) continue;

    const fromMe = key.fromMe === true;

    const context = messageContext(item);
    const rawParticipant = typeof key.participant === 'string' ? key.participant : '';
    const participantAlt = typeof key.participantAlt === 'string' ? key.participantAlt : '';
    const senderId = isGroup(chatId) ? (rawParticipant || '') : rawChatId;
    const senderAltId = isGroup(chatId) ? (participantAlt || null) : (chatIdAlt || null);
    const text = extractText(item.message);
    const media = extractMedia(item.message, item.messageType || '');
    if (!text && !media) continue;

    const timestamp = normalizeTimestamp(item.messageTimestamp);
    const quotedMessage = context.quotedMessage || null;
    const quoteKey = quotedMessage?.key || {};
    const mentions = Array.isArray(context.mentionedJid) ? context.mentionedJid.filter(x => typeof x === 'string') : [];

    results.push({
      instance: typeof payload.instance === 'string' ? payload.instance : (typeof item.instance === 'string' ? item.instance : ''),
      instanceId: item.instanceId || payload.instanceId || null,
      messageId: typeof key.id === 'string' ? key.id : '',
      fromMe,
      chatId,
      chatJid: rawChatId,
      chatIdAlt: chatIdAlt || null,
      isGroup: isGroup(chatId),
      senderId,
      senderAltId,
      senderIdVerified: Boolean(isGroup(chatId) ? (rawParticipant || participantAlt) : rawChatId),
      senderName: typeof item.pushName === 'string' ? item.pushName : '',
      text: text.trim(),
      messageType: messageType(item.message, item.messageType),
      media,
      document: media?.type.includes('document') || item.messageType === 'documentMessage' ? media : null,
      mentionedJids: mentions,
      quoted: quotedMessage ? {
        messageId: typeof context.stanzaId === 'string' ? context.stanzaId : (quoteKey.id || null),
        participantId: typeof context.participant === 'string' ? context.participant : (quoteKey.participant || quoteKey.remoteJid || null),
        participantAltId: typeof context.participantAlt === 'string' ? context.participantAlt : null,
        text: extractText(quotedMessage),
        messageType: messageType(quotedMessage),
        media: extractMedia(quotedMessage)
      } : null,
      timestamp,
      sourceTimestamp: item.messageTimestamp ?? null
    });
  }
  return results;
}

module.exports = { parseUpsert, extractText, isGroup, isDirect, normalizeEvent, normalizeTimestamp, unwrapMessage, messageContext, extractMedia, GROUP_SUFFIX, USER_SUFFIX };
