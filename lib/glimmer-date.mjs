// Glimmer puts the server date before instructions, tools and conversation.
// A new day changes token 40. Keep that header stable and give the model the
// actual day at the end of the chat. Neither server settings nor saved
// messages need editing. Only operate on oMLX's compatible template.
/** @param {number} time */
function localDay(time) {
  const d = new Date(time);
  return new Date(time - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

const tag = 'pion-glimmer-date';
/** @param {unknown} value */
const valid = value => typeof value === 'string' && /^\d{4}-\d\d-\d\d$/.test(value);

/** On upgrade, the last successful request's start is the best estimate
 * of the date already in the cache. Use only a date from the active branch.
 * @param {readonly any[]} entries @param {number} [now] */
export function glimmerDate(entries, now = Date.now()) {
  const today = localDay(now);
  const saved = entries.findLast(e => (e.type === 'custom' || e.type === 'custom_message') && e.customType === tag);
  const marker = saved?.type === 'custom' ? saved.data : saved?.details;
  if (valid(marker?.anchor) && marker.day === today) return { anchor: String(marker.anchor) };
  const last = entries.findLast(e => e.type === 'message' && e.message?.role === 'assistant' &&
    e.message.stopReason !== 'error' && e.message.stopReason !== 'aborted')?.message.timestamp;
  const previous = Number.isSafeInteger(last) && last > 0 && last < 1e13 ? localDay(last) : today;
  const anchor = valid(marker?.anchor) ? String(marker.anchor) : previous;
  // Persist the initial date outside the prompt. A single tool loop can
  // cross midnight before the user has submitted another message.
  if (!valid(marker?.anchor) && anchor === today) return { anchor, record: { tag, data: { anchor, day: today } } };
  return { anchor, message: {
    customType: tag, display: false, details: { anchor, day: today },
    content: `The date in the model header is fixed for this conversation. The current local date is ${today}.`,
  } };
}

/** No message or tool rewriting. Preserve caller-supplied template options.
 * @param {unknown} payload @param {string} model @param {string} anchor */
export function withGlimmerDate(payload, model, anchor) {
  if (!payload || typeof payload !== 'object' || !('model' in payload) || payload.model !== model || !valid(anchor)) return;
  const kwargs = 'chat_template_kwargs' in payload ? payload.chat_template_kwargs : {};
  if (!kwargs || typeof kwargs !== 'object' || Array.isArray(kwargs) || 'current_date' in kwargs) return;
  return { ...payload, chat_template_kwargs: { ...kwargs, current_date: anchor } };
}
