// The provider and doctor extensions can load separate copies of this module.
const key = Symbol.for('pion.provider.state');
/** @typedef {{status:string, models:number, action?:string}} Discovery */
/** @typedef {{saved:string|null, active:string|null, reason?:string, fallback?:boolean}} Selection */
/** @type {{endpoints: Map<string, Discovery>, selection?: Selection}} */
export const providerState = /** @type {any} */ (globalThis)[key] ??= { endpoints: new Map() };
