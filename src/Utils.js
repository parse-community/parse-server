/**
 * utils.js
 * @file General purpose utilities
 * @description General purpose utilities.
 */

const path = require('path');
const fs = require('fs').promises;
const { types } = require('util');

// Zero-padded strings of 0-99 and 0-999, for formatting dates.
const pad2 = Array.from({ length: 100 }, (_, i) => String(i).padStart(2, '0'));
const pad3 = Array.from({ length: 1000 }, (_, i) => String(i).padStart(3, '0'));

/**
 * The general purpose utilities.
 */
class Utils {
  /**
   * @function getLocalizedPath
   * @description Returns a localized file path accoring to the locale.
   *
   * Localized files are searched in subfolders of a given path, e.g.
   *
   * root/
   * ├── base/                    // base path to files
   * │   ├── example.html         // default file
   * │   └── de/                  // de language folder
   * │   │   └── example.html     // de localized file
   * │   └── de-AT/               // de-AT locale folder
   * │   │   └── example.html     // de-AT localized file
   *
   * Files are matched with the locale in the following order:
   * 1. Locale match, e.g. locale `de-AT` matches file in folder `de-AT`.
   * 2. Language match, e.g. locale `de-AT` matches file in folder `de`.
   * 3. Default; file in base folder is returned.
   *
   * @param {String} defaultPath The absolute file path, which is also
   * the default path returned if localization is not available.
   * @param {String} locale The locale.
   * @returns {Promise<Object>} The object contains:
   * - `path`: The path to the localized file, or the original path if
   *   localization is not available.
   * - `subdir`: The subdirectory of the localized file, or undefined if
   *   there is no matching localized file.
   */
  static async getLocalizedPath(defaultPath, locale) {
    // Get file name and paths
    const file = path.basename(defaultPath);
    const basePath = path.dirname(defaultPath);

    // If locale is not set return default file
    if (!locale) {
      return { path: defaultPath };
    }

    // Check file for locale exists
    const localePath = path.join(basePath, locale, file);
    const localeFileExists = await Utils.fileExists(localePath);

    // If file for locale exists return file
    if (localeFileExists) {
      return { path: localePath, subdir: locale };
    }

    // Check file for language exists
    const language = locale.split('-')[0];
    const languagePath = path.join(basePath, language, file);
    const languageFileExists = await Utils.fileExists(languagePath);

    // If file for language exists return file
    if (languageFileExists) {
      return { path: languagePath, subdir: language };
    }

    // Return default file
    return { path: defaultPath };
  }

  /**
   * @function fileExists
   * @description Checks whether a file exists.
   * @param {String} path The file path.
   * @returns {Promise<Boolean>} Is true if the file can be accessed, false otherwise.
   */
  static async fileExists(path) {
    try {
      await fs.access(path);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * @function isPath
   * @description Evaluates whether a string is a file path (as opposed to a URL for example).
   * @param {String} s The string to evaluate.
   * @returns {Boolean} Returns true if the evaluated string is a path.
   */
  static isPath(s) {
    return /(^\/)|(^\.\/)|(^\.\.\/)/.test(s);
  }

  /**
   * Flattens an object and crates new keys with custom delimiters.
   * @param {Object} obj The object to flatten.
   * @param {String} [delimiter='.'] The delimiter of the newly generated keys.
   * @param {Object} result
   * @returns {Object} The flattened object.
   **/
  static flattenObject(obj, parentKey, delimiter = '.', result = {}) {
    for (const key in obj) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        const newKey = parentKey ? parentKey + delimiter + key : key;

        if (typeof obj[key] === 'object' && obj[key] !== null) {
          this.flattenObject(obj[key], newKey, delimiter, result);
        } else {
          result[newKey] = obj[key];
        }
      }
    }
    return result;
  }

  /**
   * Realm-safe check for Date.
   * @param {any} value The value to check.
   * @returns {Boolean} Returns true if the value is a Date.
   */
  static isDate(value) {
    return types.isDate(value);
  }

  /**
   * Same as `date.toISOString()`, which is several times slower; the difference is noticeable
   * when formatting the dates of a large query result. Years outside 1000-9999 use a different
   * format and fall back to the native method, which also throws for an invalid date.
   * @param {Date} date The date to format.
   * @returns {String} The date in ISO 8601 format, e.g. `2024-01-31T12:34:56.789Z`.
   */
  static toISOString(date) {
    const year = date.getUTCFullYear();
    if (!(year >= 1000 && year <= 9999)) {
      return date.toISOString();
    }
    return (
      year +
      '-' +
      pad2[date.getUTCMonth() + 1] +
      '-' +
      pad2[date.getUTCDate()] +
      'T' +
      pad2[date.getUTCHours()] +
      ':' +
      pad2[date.getUTCMinutes()] +
      ':' +
      pad2[date.getUTCSeconds()] +
      '.' +
      pad3[date.getUTCMilliseconds()] +
      'Z'
    );
  }

  /**
   * Realm-safe check for RegExp.
   * @param {any} value The value to check.
   * @returns {Boolean} Returns true if the value is a RegExp.
   */
  static isRegExp(value) {
    return types.isRegExp(value);
  }

  /**
   * Realm-safe check for Map.
   * @param {any} value The value to check.
   * @returns {Boolean} Returns true if the value is a Map.
   */
  static isMap(value) {
    return types.isMap(value);
  }

  /**
   * Realm-safe check for Set.
   * @param {any} value The value to check.
   * @returns {Boolean} Returns true if the value is a Set.
   */
  static isSet(value) {
    return types.isSet(value);
  }

  /**
   * Realm-safe check for native Error.
   * @param {any} value The value to check.
   * @returns {Boolean} Returns true if the value is a native Error.
   */
  static isNativeError(value) {
    return types.isNativeError(value);
  }

  /**
   * Realm-safe check for Promise (duck-typed as thenable).
   * Guards against Object.prototype pollution by ensuring `then` is not
   * inherited solely from Object.prototype.
   * @param {any} value The value to check.
   * @returns {Boolean} Returns true if the value is a Promise or thenable.
   */
  static isPromise(value) {
    if (value == null || typeof value.then !== 'function') {
      return false;
    }
    return Object.getPrototypeOf(value) !== Object.prototype || Object.prototype.hasOwnProperty.call(value, 'then');
  }

  /**
   * Realm-safe check for object type. Uses `typeof` instead of `instanceof Object`
   * which fails across realms. Returns true for any non-null value where
   * `typeof` is `'object'`, including plain objects, arrays, dates, maps, sets,
   * regex, and boxed primitives (e.g. `new String()`). Returns false for `null`,
   * `undefined`, unboxed primitives, and functions.
   * @param {any} value The value to check.
   * @returns {Boolean} Returns true if the value is a non-null object type.
   */
  static isObject(value) {
    return typeof value === 'object' && value !== null;
  }

  /**
   * Creates an object with all permutations of the original keys.
   * For example, this definition:
   * ```
   * {
   *   a: [true, false],
   *   b: [1, 2],
   *   c: ['x']
   * }
   * ```
   * permutates to:
   * ```
   * [
   *   { a: true, b: 1, c: 'x' },
   *   { a: true, b: 2, c: 'x' },
   *   { a: false, b: 1, c: 'x' },
   *   { a: false, b: 2, c: 'x' }
   * ]
   * ```
   * @param {Object} object The object to permutate.
   * @param {Integer} [index=0] The current key index.
   * @param {Object} [current={}] The current result entry being composed.
   * @param {Array} [results=[]] The resulting array of permutations.
   */
  static getObjectKeyPermutations(object, index = 0, current = {}, results = []) {
    const keys = Object.keys(object);
    const key = keys[index];
    const values = object[key];

    for (const value of values) {
      current[key] = value;
      const nextIndex = index + 1;

      if (nextIndex < keys.length) {
        Utils.getObjectKeyPermutations(object, nextIndex, current, results);
      } else {
        const result = Object.assign({}, current);
        results.push(result);
      }
    }
    return results;
  }

  /**
   * Validates parameters and throws if a parameter is invalid.
   * Example parameter types syntax:
   * ```
   * {
   *   parameterName: {
   *      t: 'boolean',
   *      v: isBoolean,
   *      o: true
   *   },
   *   ...
   * }
   * ```
   * @param {Object} params The parameters to validate.
   * @param {Array<Object>} types The parameter types used for validation.
   * @param {Object} types.t The parameter type; used for error message, not for validation.
   * @param {Object} types.v The function to validate the parameter value.
   * @param {Boolean} [types.o=false] Is true if the parameter is optional.
   */
  static validateParams(params, types) {
    for (const key of Object.keys(params)) {
      const type = types[key];
      const isOptional = !!type.o;
      const param = params[key];
      if (!(isOptional && param == null) && !type.v(param)) {
        throw `Invalid parameter ${key} must be of type ${type.t} but is ${typeof param}`;
      }
    }
  }

  /**
   * Computes the relative date based on a string.
   * @param {String} text The string to interpret the date from.
   * @param {Date} now The date the string is comparing against.
   * @returns {Object} The relative date object.
   **/
  static relativeTimeToDate(text, now = new Date()) {
    text = text.toLowerCase();
    let parts = text.split(' ');

    // Filter out whitespace
    parts = parts.filter(part => part !== '');

    const future = parts[0] === 'in';
    const past = parts[parts.length - 1] === 'ago';

    if (!future && !past && text !== 'now') {
      return {
        status: 'error',
        info: "Time should either start with 'in' or end with 'ago'",
      };
    }

    if (future && past) {
      return {
        status: 'error',
        info: "Time cannot have both 'in' and 'ago'",
      };
    }

    // strip the 'ago' or 'in'
    if (future) {
      parts = parts.slice(1);
    } else {
      // past
      parts = parts.slice(0, parts.length - 1);
    }

    if (parts.length % 2 !== 0 && text !== 'now') {
      return {
        status: 'error',
        info: 'Invalid time string. Dangling unit or number.',
      };
    }

    const pairs = [];
    while (parts.length) {
      pairs.push([parts.shift(), parts.shift()]);
    }

    let seconds = 0;
    for (const [num, interval] of pairs) {
      const val = Number(num);
      if (!Number.isInteger(val)) {
        return {
          status: 'error',
          info: `'${num}' is not an integer.`,
        };
      }

      switch (interval) {
        case 'yr':
        case 'yrs':
        case 'year':
        case 'years':
          seconds += val * 31536000; // 365 * 24 * 60 * 60
          break;

        case 'wk':
        case 'wks':
        case 'week':
        case 'weeks':
          seconds += val * 604800; // 7 * 24 * 60 * 60
          break;

        case 'd':
        case 'day':
        case 'days':
          seconds += val * 86400; // 24 * 60 * 60
          break;

        case 'hr':
        case 'hrs':
        case 'hour':
        case 'hours':
          seconds += val * 3600; // 60 * 60
          break;

        case 'min':
        case 'mins':
        case 'minute':
        case 'minutes':
          seconds += val * 60;
          break;

        case 'sec':
        case 'secs':
        case 'second':
        case 'seconds':
          seconds += val;
          break;

        default:
          return {
            status: 'error',
            info: `Invalid interval: '${interval}'`,
          };
      }
    }

    const milliseconds = seconds * 1000;
    if (future) {
      return {
        status: 'success',
        info: 'future',
        result: new Date(now.valueOf() + milliseconds),
      };
    } else if (past) {
      return {
        status: 'success',
        info: 'past',
        result: new Date(now.valueOf() - milliseconds),
      };
    } else {
      return {
        status: 'success',
        info: 'present',
        result: new Date(now.valueOf()),
      };
    }
  }

  /**
   * Deep-scans an object for a matching key/value definition.
   * @param {Object} obj The object to scan.
   * @param {String | undefined} key The key to match, or undefined if only the value should be matched.
   * @param {any | undefined} value The value to match, or undefined if only the key should be matched.
   * @returns {Boolean} True if a match was found, false otherwise.
   */
  static objectContainsKeyValue(obj, key, value) {
    const isMatch = (a, b) => (typeof a === 'string' && new RegExp(b).test(a)) || a === b;
    const isKeyMatch = k => isMatch(k, key);
    const isValueMatch = v => isMatch(v, value);
    const stack = [obj];
    const seen = new WeakSet();
    while (stack.length > 0) {
      const current = stack.pop();
      if (seen.has(current)) {
        continue;
      }
      seen.add(current);
      for (const [k, v] of Object.entries(current)) {
        if (key !== undefined && value === undefined && isKeyMatch(k)) {
          return true;
        } else if (key === undefined && value !== undefined && isValueMatch(v)) {
          return true;
        } else if (key !== undefined && value !== undefined && isKeyMatch(k) && isValueMatch(v)) {
          return true;
        }
        if (['[object Object]', '[object Array]'].includes(Object.prototype.toString.call(v))) {
          stack.push(v);
        }
      }
    }
    return false;
  }

  static checkProhibitedKeywords(config, data) {
    if (config?.requestKeywordDenylist) {
      // Scan request data for denied keywords
      for (const keyword of config.requestKeywordDenylist) {
        const match = Utils.objectContainsKeyValue(data, keyword.key, keyword.value);
        if (match) {
          throw `Prohibited keyword in request data: ${JSON.stringify(keyword)}.`;
        }
      }
    }
  }

  /**
   * Moves the nested keys of a specified key in an object to the root of the object.
   *
   * @param {Object} obj The object to modify.
   * @param {String} key The key whose nested keys will be moved to root.
   * @returns {Object} The modified object, or the original object if no modification happened.
   * @example
   * const obj = {
   *   a: 1,
   *   b: {
   *     c: 2,
   *     d: 3
   *   },
   *   e: 4
   * };
   * addNestedKeysToRoot(obj, 'b');
   * console.log(obj);
   * // Output: { a: 1, e: 4, c: 2, d: 3 }
  */
  static addNestedKeysToRoot(obj, key) {
    if (obj[key] && typeof obj[key] === 'object') {
      // Add nested keys to root
      Object.assign(obj, { ...obj[key] });
      // Delete original nested key
      delete obj[key];
    }
    return obj;
  }

  /**
   * Encodes a string to be used in a URL.
   * @param {String} input The string to encode.
   * @returns {String} The encoded string.
   */
  static encodeForUrl(input) {
    return encodeURIComponent(input).replace(/[!'.()*]/g, char =>
      '%' + char.charCodeAt(0).toString(16).toUpperCase()
    );
  }

  /**
   * Creates a JSON replacer function that handles Map, Set, and circular references.
   * This replacer can be used with JSON.stringify to safely serialize complex objects.
   *
   * @returns {Function} A replacer function for JSON.stringify that:
   * - Converts Map instances to plain objects
   * - Converts Set instances to arrays
   * - Replaces circular references with '[Circular]' marker
   *
   * @example
   * const obj = { name: 'test', map: new Map([['key', 'value']]) };
   * obj.self = obj; // circular reference
   * JSON.stringify(obj, Utils.getCircularReplacer());
   * // Output: {"name":"test","map":{"key":"value"},"self":"[Circular]"}
   */
  static getCircularReplacer() {
    const seen = new WeakSet();
    return (key, value) => {
      if (Utils.isMap(value)) {
        return Object.fromEntries(value);
      }
      if (Utils.isSet(value)) {
        return Array.from(value);
      }
      if (typeof value === 'object' && value !== null) {
        if (seen.has(value)) {
          return '[Circular]';
        }
        seen.add(value);
      }
      return value;
    };
  }

  /**
   * Gets a nested property value from an object using dot notation.
   * @param {Object} obj The object to get the property from.
   * @param {String} path The property path in dot notation, e.g. 'databaseOptions.allowPublicExplain'.
   * @returns {any} The property value or undefined if not found.
   * @example
   * const obj = { database: { options: { enabled: true } } };
   * Utils.getNestedProperty(obj, 'database.options.enabled');
   * // Output: true
   */
  static getNestedProperty(obj, path) {
    if (!obj || !path) {
      return undefined;
    }
    const keys = path.split('.');
    let current = obj;
    for (const key of keys) {
      if (current == null || typeof current !== 'object') {
        return undefined;
      }
      current = current[key];
    }
    return current;
  }

  /**
   * Parses a human-readable size string into a byte count.
   * @param {number | string} size - A number (floored to an integer), a numeric string
   *   (treated as bytes), or a string with a unit suffix: `b`, `kb`, `mb`, `gb`
   *   (case-insensitive). Examples: `'20mb'`, `'512kb'`, `'1.5gb'`, `1048576`.
   * @returns {number} The size in bytes, floored to the nearest integer.
   * @throws {Error} If the string does not match the expected format.
   */
  static parseSizeToBytes(size) {
    if (typeof size === 'number') {
      if (!Number.isFinite(size) || size < 0) {
        throw new Error(`Invalid size value: ${size}`);
      }
      return Math.floor(size);
    }
    const str = String(size).trim().toLowerCase();
    const match = str.match(/^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/);
    if (!match) {
      throw new Error(`Invalid size value: ${size}`);
    }
    const num = parseFloat(match[1]);
    const unit = match[2];
    switch (unit) {
      case 'kb':
        return Math.floor(num * 1024);
      case 'mb':
        return Math.floor(num * 1024 * 1024);
      case 'gb':
        return Math.floor(num * 1024 * 1024 * 1024);
      default:
        return Math.floor(num);
    }
  }

  /**
   * Returns the file extension as the substring after the last dot in the
   * filename. A trailing dot or a filename without a dot yields an empty
   * string. Callers apply any further normalization (whitespace, MIME
   * parameters, etc.) for their use case — this is a pure parser, not a
   * policy.
   *
   * @param {string} filename
   * @returns {string} the extension, or `''` if none
   */
  static getFileExtension(filename) {
    if (!filename || !filename.includes('.')) {
      return '';
    }
    return filename.substring(filename.lastIndexOf('.') + 1);
  }

  /**
   * @function safeToJSON
   * @description Serializes a Parse object, returning `undefined` if serialization
   * throws (for example a pointer left without an object ID by a dot notation write).
   * Use where a failed serialization must not interrupt control flow, such as logging.
   * @param {object} object The Parse object to serialize.
   * @returns {object|undefined} The serialized object, or `undefined` on failure.
   */
  static safeToJSON(object) {
    try {
      return object.toJSON();
    } catch {
      return undefined;
    }
  }

  /**
   * @function memoizeAsync
   * @description Wraps an async function so that it runs once per argument; later
   * calls with the same argument get the same result. Arguments are compared like
   * the keys of a `Map`, so an object matches only itself. A failed call is not
   * kept, so the next call with that argument runs the function again. Results are
   * never evicted and are kept for as long as the returned function is referenced,
   * so use the returned function in a short-lived scope, such as a single request.
   * @param {Function} fn The async function to wrap; it takes one argument.
   * @returns {Function} A function that returns a promise of the result of `fn`.
   */
  static memoizeAsync(fn) {
    const results = new Map();
    return arg => {
      if (!results.has(arg)) {
        results.set(
          arg,
          new Promise(resolve => resolve(fn(arg))).catch(error => {
            results.delete(arg);
            throw error;
          })
        );
      }
      return results.get(arg);
    };
  }

  /**
   * @function isArrayIndex
   * @description Checks whether a key is the index of an array element as JavaScript
   * defines it: a string that holds an integer from 0 to 4294967294 in its shortest
   * decimal form. Setting such a key on an array can extend the array. Other
   * number-like strings, such as `'05'`, `'-1'` or `'1e3'`, name a property of an
   * array, not one of its elements.
   * @param {any} key The key to check.
   * @returns {boolean} Whether the key is an array index.
   */
  static isArrayIndex(key) {
    return typeof key === 'string' && /^(0|[1-9]\d{0,9})$/.test(key) && Number(key) < 4294967295;
  }

  /**
   * @function skippedArrayPositions
   * @description Returns the number of array positions that setting a key on a container
   * skips: the positions between the end of an array and the index that the key sets, or
   * the positions that the key `length` adds. Returns 0 if the container is not an array
   * or if the key does not extend it.
   * @param {any} container The container on which the key is set.
   * @param {string} key The key to set.
   * @param {any} [value] The value to set, which the key `length` uses.
   * @returns {number} The number of skipped positions.
   */
  static skippedArrayPositions(container, key, value) {
    if (!Array.isArray(container)) {
      return 0;
    }
    let end = 0;
    if (Utils.isArrayIndex(key)) {
      end = Number(key);
    } else if (key === 'length') {
      try {
        end = Number(value);
      } catch {
        // Not a number
      }
    }
    return end > container.length ? end - container.length : 0;
  }

  /**
   * @function containsArray
   * @description Checks whether a value is an array or contains an array at any depth.
   * The value is plain data without circular references, such as parsed JSON.
   * @param {any} value The value to check.
   * @returns {boolean} Whether the value is or contains an array.
   */
  static containsArray(value) {
    const values = [value];
    while (values.length > 0) {
      const current = values.pop();
      if (Array.isArray(current)) {
        return true;
      }
      if (current !== null && typeof current === 'object') {
        for (const child of Object.values(current)) {
          values.push(child);
        }
      }
    }
    return false;
  }
}

module.exports = Utils;
