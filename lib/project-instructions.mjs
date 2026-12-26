import { createHash } from 'node:crypto';

// The project's instructions (AGENTS.md, CLAUDE.md) are a section of pi's
// prompt, and pi reads the files when it starts. When they have changed since
// the conversation began, pi writes the new text into the prompt: the very
// beginning of every request. A model server that keeps what it has read then
// reads the whole conversation again. So the prompt keeps the instructions the
// conversation has, and the agent is told of the new ones in a message at the
// end, the way it is told of added folders (foldersMessage).

/** @typedef {{ path: string, content: string }} ContextFile as pi loaded it, through contextPolicy */
/** What is used of pi's options for a run.
 * @typedef {{ contextFiles: ContextFile[], sections: Record<string, string>, customPrompt?: string }} RunOptions */
/** @typedef {{ customType: string, content: string, display: false, details: { files: string, where: 'prompt' | 'message' } }} Update */
/** What pi loaded, while the prompt holds other instructions: `section` is what it holds.
 * @typedef {{ files: ContextFile[], section: string | undefined }} Apart */

/** pi's name for the section, and the tags it puts around one. */
const SECTION = 'project_context';
const OPEN = `<${SECTION}>\n`, CLOSE = `\n</${SECTION}>`;
/** The kind of message that tells the agent of changed instructions. */
const UPDATE = 'pion-instructions';

/** A model that takes a system message in the middle of a conversation. pi then
 * leaves its update where it happened: at the end, with the authority of the
 * prompt, and nothing is read again. There is nothing to hold for such a model.
 * @param {{ compat?: object } | undefined} model */
export const takesLaterPrompt = model => /** @type {{ supportsMidConvoSystemMessages?: unknown } | undefined} */ (model?.compat)?.supportsMidConvoSystemMessages === true;

/** The named sections of the prompt as the conversation has it. Every system
 * message may set a section or take one away, and the last word counts: pi's
 * own replay. Empty for a conversation that has no such prompt yet: pi then
 * writes all of it.
 * @param {readonly any[]} messages what the model still gets (buildSessionProjection)
 * @returns {Map<string, string>} */
export function promptSections(messages) {
  /** @type {Map<string, string>} */ const sections = new Map();
  for (const message of messages) {
    if (message?.role !== 'system') continue;
    for (const [name, text] of Object.entries(message.sections ?? {})) {
      if (typeof text === 'string') sections.set(name, text); else sections.delete(name);
    }
  }
  return sections;
}

/** One name for a set of instruction files. @param {ContextFile[]} files */
const filesKey = files => createHash('sha256').update(JSON.stringify(files.map(({ path, content }) => [path, content]))).digest('hex');

/** @param {readonly any[]} messages */
function lastUpdate(messages) {
  const last = messages.findLast(message => message?.role === 'custom' && message.customType === UPDATE);
  return last?.details?.where === 'message' ? last : undefined;
}

/** Give a new worker just the current, already checked project instructions.
 * @param {readonly any[]} messages @returns {string} */
export function projectInstructions(messages) {
  return lastUpdate(messages)?.content ?? promptSections(messages).get(SECTION) ?? '';
}

/** The instructions that the last message about them gave the agent, as
 * filesKey names them. Nothing when that message took an earlier one back: the
 * agent then goes by its prompt.
 * @param {readonly any[]} messages @returns {string | undefined} */
function toldOf(messages) {
  const files = lastUpdate(messages)?.details.files;
  return typeof files === 'string' ? files : undefined;
}

/** A file as the agent gets it. Neither its path nor what is in it can end
 * the tags around it: after them, text would read as the user's own words.
 * @param {ContextFile} file */
const quoted = ({ path, content }) => `<project_instructions path=${JSON.stringify(path).replace(/</g, '\\u003c')}>\n${content.replace(/<(?=\/project_instructions)/g, '\\u003c')}\n</project_instructions>`;

/** @param {ContextFile[]} files what holds now
 * @param {'prompt' | 'message'} where `prompt`: the prompt says the same; `message`: only this message does
 * @param {boolean} had the prompt names instructions @param {boolean} toldBefore an earlier message said something else
 * @returns {Update} */
function update(files, where, had, toldBefore) {
  const earlier = toldBefore ? ' and what an earlier message told you about them' : '';
  const text = where === 'prompt'
    ? `${files.length ? 'The project\'s instructions are the ones in your system prompt.' : 'The project has no instructions any more.'} What an earlier message told you about them no longer holds.`
    : !files.length ? `The project's instruction files are gone. The project instructions in your system prompt${earlier} no longer hold.`
      : [had ? `The project's instructions were changed after this conversation began. The ones below replace the project instructions in your system prompt${earlier}.`
        : `The project got instructions after this conversation began: your system prompt has none. They are below${toldBefore ? ', and replace what an earlier message told you about them' : ''}.`,
      ...files.map(quoted)].join('\n\n');
  return { customType: UPDATE, content: `<project_instructions_update>\n${text}\n</project_instructions_update>`, display: false, details: { files: filesKey(files), where } };
}

/** What the user is told with a message. @param {boolean} oldStays the prompt keeps instructions that no longer hold */
const notice = oldStays => oldStays
  ? 'The project\'s instructions changed. The agent is told in a message; the old ones stay at the beginning of this conversation, and a new conversation drops them.'
  : 'The project\'s instructions changed: the agent is told in a message.';

/** Make the options say of the instructions what the conversation's prompt
 * says. A section pi wrote is put back as one of the options' own sections,
 * which pi lets take the place of the one it builds from the files.
 * @param {RunOptions} options @param {string | undefined} section as the prompt has it
 * @returns {(() => void) | undefined} how to take it back; nothing for a section that is not in pi's shape */
function hold(options, section) {
  const { contextFiles } = options, own = Object.hasOwn(options.sections, SECTION), custom = options.sections[SECTION];
  const back = () => {
    options.contextFiles = contextFiles;
    if (own) options.sections[SECTION] = custom; else delete options.sections[SECTION];
  };
  if (section === undefined) { options.contextFiles = []; delete options.sections[SECTION]; return back; }
  if (!section.startsWith(OPEN) || !section.endsWith(CLOSE) || section.length <= OPEN.length + CLOSE.length) return undefined;
  options.sections[SECTION] = section.slice(OPEN.length, -CLOSE.length);
  return back;
}

/** When a run starts: keep the prompt's instructions as the conversation has
 * them, and say what there is to tell. Whether they changed is asked of pi
 * itself: the prompt it gives with and without the old section. What the agent
 * was told is read from the conversation, not kept in memory: a restart says
 * nothing twice. Only the instructions are held: another section that changed
 * (the tools, after a mode switch or an upgrade) still changes the prompt.
 * Nothing is read from disk here: the files are the ones pi loaded, which
 * contextPolicy has judged.
 * @param {readonly any[]} messages what the model still gets (buildSessionProjection)
 * @param {RunOptions} options pi's options for this run
 * @param {() => string} render the prompt these options give, in pi's words
 * @param {boolean} [laterPrompt] the model takes a later system message (takesLaterPrompt): pi's own update is the better one
 * @param {string} [readme] pi's installed guide
 * @returns {{ message?: Update, notice?: string, apart?: Apart }} */
export function instructionsUpdate(messages, options, render, laterPrompt = false, readme) {
  const had = promptSections(messages);
  // Keep the full catalog in chats that already have it. Never paste section
  // text from a transcript into a new prompt or change a custom prompt.
  if (readme && !options.customPrompt && !Object.hasOwn(options.sections, 'docs') &&
      (!had.size || had.get('docs')?.startsWith('<docs>\nPion runs Pi '))) {
    const guide = JSON.stringify(readme).replace(/</g, '\\u003c');
    options.sections.docs = `Pion runs Pi with sandboxed tools. MCP and project extensions are disabled. For questions about Pi itself, see ${guide} and the docs and examples beside it.`;
  }
  if (!had.size) return {};
  const files = options.contextFiles.map(({ path, content }) => ({ path, content }));
  const section = had.get(SECTION), told = toldOf(messages), now = filesKey(files);
  const wanted = render(), release = laterPrompt ? undefined : hold(options, section), kept = release ? render() : wanted;
  // The second question is whether pi still writes a section the way hold() takes it.
  const held = kept !== wanted && (section === undefined || kept.includes(section));
  if (!held) {
    release?.();
    return told !== undefined && told !== now ? { message: update(files, 'prompt', section !== undefined, true), notice: notice(false) } : {};
  }
  const apart = { files, section };
  return told === now ? { apart } : { apart, message: update(files, 'message', section !== undefined, told !== undefined), notice: notice(section !== undefined) };
}

/** After a compaction, which may have summed up the message: the same again,
 * unless the model still gets it. Not when the prompt is no longer the one the
 * run found: the user went to another branch, where other instructions hold.
 * @param {readonly any[]} messages @param {Apart} apart what the last run found
 * @returns {Update | undefined} */
export function instructionsReminder(messages, apart) {
  if (promptSections(messages).get(SECTION) !== apart.section) return undefined;
  const told = toldOf(messages);
  return told === filesKey(apart.files) ? undefined : update(apart.files, 'message', apart.section !== undefined, told !== undefined);
}
