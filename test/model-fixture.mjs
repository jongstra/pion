// Scripted OpenAI-compatible responses for the launcher and task benchmarks.
/** @param {string} name @param {object} args */
export const call = (name, args) => ({ type: 'function', function: { name, arguments: JSON.stringify(args) } });

/** @param {import('node:http').ServerResponse} res
 * @param {string | ReturnType<typeof call>[]} answer
 * @param {number} requests @param {number} [promptTokens] @param {number} [limit] */
export function sendReply(res, answer, requests, promptTokens = 10, limit) {
  const delta = Array.isArray(answer)
    ? { tool_calls: answer.map((tool, index) => ({ index, id: `call_${requests}_${index}`, ...tool })) }
    : { content: answer };
  const finish = limit !== undefined ? 'length' : delta.tool_calls ? 'tool_calls' : 'stop';
  const output = limit !== undefined ? limit : 5;
  res.setHeader('Content-Type', 'text/event-stream');
  for (const data of [
    { choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: promptTokens, completion_tokens: output, total_tokens: promptTokens + output } },
  ]) res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', model: 'fixture', ...data })}\n\n`);
  res.end('data: [DONE]\n\n');
}
