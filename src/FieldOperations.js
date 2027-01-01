import Parse from 'parse/node';
import { opFromJSON } from 'parse/lib/node/ParseOp.js';

// Builds the operation of a field from the value of a request
export const operationFromJSON = opFromJSON;

// Keeps the SDK from building an operation out of data that it decodes, such as a value
// inside a stored object: an object with an `__op` key stays data. The exception is the
// unset operation, which a save response holds for a removed field. The operations of a
// write are built by `Parse.Object.set` and by `operationFromJSON`.
Parse.CoreManager.setParseOp({
  ...Parse.CoreManager.getParseOp(),
  opFromJSON: value => (value.__op === 'Delete' ? opFromJSON(value) : structuredClone(value)),
});
