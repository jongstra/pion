// File and shell operations must use the same path rules, edit matching
// and pipe handling as the pinned pi tools.
export { normalizeForFuzzyMatch, normalizeToLF } from '../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/edit-diff.js';
export { resolveReadPath } from '../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/path-utils.js';
export { detectSupportedImageMimeType } from '../node_modules/@earendil-works/pi-coding-agent/dist/utils/mime.js';
export { waitForChildProcess } from '../node_modules/@earendil-works/pi-coding-agent/dist/utils/child-process.js';
// Pi's extension loader redirects the pi-ai package name to a file, even
// for exported subpaths like utils/estimate. Use the actual module here.
export { estimateContextTokens, estimateTextAndImageContentTokens, estimateTextTokens } from '../node_modules/@earendil-works/pi-ai/dist/utils/estimate.js';
