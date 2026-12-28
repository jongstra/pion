// Interpret enabledModels the same way in setup and in the pinned Pi runtime.
import { escape, minimatch, Minimatch } from 'minimatch';
import { isValidThinkingLevel, parseArgs } from '../node_modules/@earendil-works/pi-coding-agent/dist/cli/args.js';
import { applyAgentDirArg } from '../node_modules/@earendil-works/pi-coding-agent/dist/cli/agent-dir-arg.js';
import { resolveModelReference } from '../node_modules/@earendil-works/pi-coding-agent/dist/core/model-resolver.js';

/** Match Pi's two parsing passes, including a flag-shaped option value.
 * The preload must still read policy from Pion's own profile.
 * @param {string[]} args */
export function startupArgs(args) {
  if (!args.includes('--agent-dir')) return parseArgs(args);
  const saved = process.env.PI_CODING_AGENT_DIR;
  try {
    const result = applyAgentDirArg(args);
    if (result.kind === 'error') throw new Error(result.message);
    return parseArgs(result.args);
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
  }
}

/** A new single-model approval must stay literal if the ID disappears.
 * Pi recognizes a character class as a glob, including an escaped literal.
 * @param {string} provider @param {string} id */
export function singleModelRule(provider, id) {
  const literal = id.replace(/[?*()[\]{}\\]/g, '[\\$&]')
    .replace(/:([^:]*)$/, (suffix, level) => isValidThinkingLevel(level) ? '[:]' + level : suffix);
  return provider + '/' + literal;
}

/** Compile once per policy. Resolve literal IDs against the catalog before
 * filtering for availability, the requested provider or a default model.
 * @param {string[]} patterns @param {Iterable<string>} providers */
export function modelRules(patterns, providers) {
  const names = [...providers].sort((a, b) => b.length - a.length);
  const rules = patterns.map(pattern => modelRule(pattern.trim(), names));
  return (/** @type {any[]} */ catalog) => {
    const matches = rules.map(resolve => resolve(catalog));
    return (/** @type {{provider: string, id: string}} */ model) => matches.some(match => match(model));
  };
}

/** @param {string} pattern @param {string[]} providers Longest names first. */
function modelRule(pattern, providers) {
  const colon = pattern.lastIndexOf(':');
  const base = colon >= 0 && isValidThinkingLevel(pattern.slice(colon + 1)) ? pattern.slice(0, colon) : pattern;
  // Like pi, try the longest literal provider first (names may contain /
  // or brackets). Other providers cannot borrow its name via a bare id.
  const literal = providers.find(id => {
    const slash = base.indexOf('/', id.length);
    return slash >= 0 && base.slice(0, slash).trim().toLowerCase() === id.toLowerCase();
  });
  const prefix = base.split('/')[0].trim();
  const named = literal ? [literal] : providers.filter(id => base.includes('/') && minimatch(id, prefix, { nocase: true }));
  const bare = (/** @type {any} */ m) => named.every(id => id === m.provider);
  const glob = new Minimatch(literal ? escape(literal) + base.slice(literal.length) : base, { nocase: true });

  return (/** @type {any[]} */ known) => {
    const pool = known.filter(bare);
    for (const text of pattern === base ? [pattern] : [pattern, base]) {
      const exact = resolveModelReference({ text, thinkingSuffix: 'none', fuzzy: false }, pool, () => true);
      if (exact.status === 'not-found') continue;
      const models = exact.status === 'resolved' ? [exact.model] : exact.candidates;
      return (/** @type {any} */ m) => models.some(x => x.provider === m.provider && x.id === m.id);
    }
    return (/** @type {any} */ m) => (!literal || m.provider === literal) &&
      (glob.match(`${m.provider}/${m.id}`) || !literal && bare(m) && glob.match(m.id));
  };
}
