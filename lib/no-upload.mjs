import { audit } from './audit.mjs';
import { effectivePolicy } from './policy.mjs';

// Two of pi's own commands send a session to someone else, from the host
// process, so no network rule sees it: /share makes a GitHub gist through the
// user's `gh` login (or a Radius page), and /bug reports to the developers of
// pi. Only the user can type them, but "closed by default" holds for a slip
// of the keyboard too.

/** Install on the pinned class before Pi starts. @param {any} Interactive */
export function enforceNoUpload(Interactive) {
  const share = Interactive?.prototype?.handleShareCommand;
  if (typeof share !== 'function' || typeof Interactive.prototype.handleBugCommand !== 'function') throw new Error('Pion: incompatible Pi runtime (/share, /bug); refusing to start.');
  Interactive.prototype.handleShareCommand = async function () {
    // /resume changes the active project without changing the process cwd.
    const cwd = this.sessionManager.getCwd();
    const { mode } = effectivePolicy(cwd);
    if (mode !== 'open') {
      this.showError(`Pion: /share uploads this session to GitHub or Radius, so it is off in ${mode} mode. Use /export for a file on this machine, or /mode open first.`);
      return;
    }
    audit(cwd, 'grant', { kind: 'share', target: 'session transcript', scope: 'once' });
    return share.call(this);
  };
  // Nobody at pi maintains Pion, and a report can hold parts of the session.
  Interactive.prototype.handleBugCommand = async function () {
    this.showError('Pion: /bug sends a report to the developers of pi, so it is off. Use /export for a file on this machine.');
  };
}
