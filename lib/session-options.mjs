import { EXCLUDED_TOOLS, REVIEW_TOOLS } from './guard.mjs';

// The launcher clears inherited settings. A saved chat can only tighten them.
/** @param {NodeJS.ProcessEnv} [env] */
export function sensitiveSession(env = process.env) {
  return env.PION_SENSITIVE === '1' || env.PION_SENSITIVE_SESSION === '1' || env.PION_SENSITIVE_SESSION === 'strict';
}

/** @param {boolean} strict */
export function secretStatus(strict) {
  return strict ? 'Strict secrets ON · Blocks protected build settings and project keys.'
    : 'Strict secrets OFF · Commands may read project keys. Use --strict-secrets.';
}

/** @param {NodeJS.ProcessEnv} [env] */
export function sessionRestrictions(env = process.env) {
  return {
    review: env.PION_REVIEW === '1', strictSecrets: env.PION_STRICT_SECRETS === '1' || env.PION_SENSITIVE_SESSION === 'strict',
    onlyProvider: env.PION_ONLY_PROVIDER, onlyModel: env.PION_ONLY_MODEL,
  };
}

/** @param {ReturnType<typeof sessionRestrictions>} restrictions @param {string[]} exclusions */
export function sessionLaunch({ review, strictSecrets, onlyProvider, onlyModel }, exclusions) {
  return {
    env: {
      PION_REVIEW: review ? '1' : undefined, PION_STRICT_SECRETS: strictSecrets ? '1' : undefined,
      PION_ONLY_PROVIDER: onlyProvider, PION_ONLY_MODEL: onlyModel,
    },
    // Pi uses only the last -xt. A user exclusion must never displace Pion’s.
    exclude: [...new Set([...EXCLUDED_TOOLS, ...exclusions])].join(','),
    // Empty cycling list suppresses hints for intentionally skipped endpoints.
    args: [...(onlyProvider ? ['--models', ''] : []), ...(review ? ['--tools', REVIEW_TOOLS.join(',')] : [])],
  };
}

/** Only copy restrictions into the printed resume command. Raw arguments
 * may include prompts, attachments and credentials.
 * @param {ReturnType<typeof sessionRestrictions>} restrictions
 * @param {{tools?: string[], noTools?: boolean, noBuiltinTools?: boolean, excludeTools?: string[]}} parsed */
export function resumeLauncher({ review, strictSecrets, onlyProvider, onlyModel }, parsed) {
  const prefix = ['pion'];
  if (sensitiveSession()) prefix.push('--sensitive');
  if (review) prefix.push('--review');
  else {
    if (parsed.noTools) prefix.push('--no-tools');
    if (parsed.noBuiltinTools) prefix.push('--no-builtin-tools');
    if (parsed.tools) prefix.push('--tools', parsed.tools.join(','));
  }
  const excluded = (parsed.excludeTools ?? []).filter(name => !EXCLUDED_TOOLS.includes(name));
  if (excluded.length) prefix.push('--exclude-tools', excluded.join(','));
  if (strictSecrets) prefix.push('--strict-secrets');
  if (onlyProvider && onlyModel) prefix.push('--only-provider', onlyProvider, '--model', onlyProvider + '/' + onlyModel);
  return prefix;
}
