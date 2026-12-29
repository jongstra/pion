// The provider and doctor extensions can load separate copies of this module.
const key = Symbol.for('pion.provider.state');
/** @typedef {{status:string, models:number, action?:string, elapsedMs?:number}} Discovery */
/** @typedef {{saved:string|null, active:string|null, reason?:string, fallback?:boolean}} Selection */
/** How many read-only subagents a server may run at once. `lowered` is what it
 * could handle this session, once it has run out of memory.
 * @typedef {{most:number, source:'models.json'|'default', lowered?:number}} Subagents */
/** @type {{endpoints: Map<string, Discovery>, subagents: Map<string, Subagents>, selection?: Selection, discoveryMs?: number,
 * takeDiscovery?: import('./model-discovery.mjs').TakeDiscovery}} */
export const providerState = /** @type {any} */ (globalThis)[key] ??= { endpoints: new Map(), subagents: new Map() };
