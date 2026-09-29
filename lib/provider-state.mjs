const key = Symbol.for('pion.provider.status');
/** @type {Map<string, {status:string, models:number, action?:string}>} */
export const providerStatus = /** @type {any} */ (globalThis)[key] ??= new Map();
