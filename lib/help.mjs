// Help must work before the first launch, even with no runtime or model.
const overview = `Pion · Terminal coding agent for local and self-hosted models

  pion [options] [--] [@file ...] [prompt]

Getting started
  pion setup                  Connect a server and test a model
  pion doctor [--json]        Check local settings and dependencies offline
  pion                        Start a chat in this folder
  pion -p "Review the diff"   Run once and print the answer

Sessions
  -c, --continue              Continue the last chat in this folder
  -r, --resume                Choose a saved chat
      --session <path|id>     Open a specific chat
      --fork <path|id>        Start a new branch of a chat
      --no-session            Skip saving this chat
  -n, --name <name>           Name the chat

Models and tools
      --daily                 Use Open or your Daily preference here. Git
                              asks before connecting in interactive chats.
      --sensitive             Keep this chat Closed with Git Off on resume
                              Add --strict-secrets for extra file protection.
      --list-models [filter]  Discover available models
      --model <provider/id>   Choose a model for this session
      --only-provider <name>  Contact only this provider and require the exact
                              saved model or --model ID. No fallback.
  -t, --tools <names>         Choose tools, separated by commas
  -xt, --exclude-tools <list> Remove tools by name or pattern
      --review                Limit the agent to read, grep, find and ls
      --strict-secrets        Also block sensitive build files and project
                              keys in the command sandbox
      --no-tools              Disable tools by default

Output and run limits
  -p, --print                 Run without interactive permission prompts
      --mode <text|json|rpc>  Set the output format
      --max-requests <n>      Cap model requests across retries and subagents
      --max-duration <time>   Limit elapsed time (30s, 5m, 1h)

  Limits apply to print runs only. Exit 124 means a limit stopped the run.
  Partial edits may remain.

  -v, --version               Show versions and build information
  -h, --help                  Show this guide

In a chat, type / to see commands
  /model        Switch models          /doctor   Check the running session
  /mode         Set network and Git    /sandbox  Inspect all permission rules
  /mode daily   Use daily settings     /mode sensitive  Closed and Git Off
  /mode sensitive strict   Also block protected build settings and keys
  /mode git ask  Ask for SSH access    /mode git off    Revoke access
  /changes      Review edits, browse with --all or compare /changes <path>
  /permissions  Review access and refusals or check /permissions <path>
  /allow        List or add grants     /revoke   Remove a grant

While Pion works
  Enter         Steer after the current tool batch
  Alt+Enter     Queue a follow-up       Alt+Up    Edit queued messages
  Esc           Interrupt the task     Ctrl+O    Toggle tool output
  On macOS, Alt is Option. See /hotkeys for your shortcuts.

Commands start in closed mode by default. In every mode, Pion sends prompts
and tool results to the configured model outside the command sandbox.`;

/** Match only leading help flags. A later -h may be a value or a prompt.
 * @param {string[]} argv */
export function helpFor([command, option]) {
  if (command === '--help' || command === '-h') return overview;
  if (option !== '--help' && option !== '-h') return;
  if (command === 'setup') return `pion setup

Choose a model server and model in a terminal. Pion tests a tool call
before saving your choice. Type q at any question to stop.`;
  if (command === 'doctor' || command === '--doctor') return `pion doctor [--json]

Check local settings, permissions and dependencies without contacting a model.
Use --json for the complete report or /doctor in a chat for live results.`;
}
