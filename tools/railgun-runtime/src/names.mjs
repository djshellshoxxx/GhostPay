// Names of what the runtime owns in the storage of the origin. The guards let the worker use nothing else, so this file has
// no import: it is evaluated before the guards are in place.
export const ENGINE_DB = 'ghostpay-railgun-engine';
export const ENGINE_LOCK = 'ghostpay.railgun.v1.engine';
