const key = Symbol.for('pion.provider.status');
/** @type {Map<string, {status:string, models:number}>} */
export const providerStatus = /** @type {any} */ (globalThis)[key] ??= new Map();
