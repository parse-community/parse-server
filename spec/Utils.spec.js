const Utils = require('../lib/Utils');
const { createSanitizedError, createSanitizedHttpError } = require("../lib/Error")
const vm = require('vm');

describe('Utils', () => {
  describe('encodeForUrl', () => {
    it('should properly escape email with all special ASCII characters for use in URLs', async () => {
      const values = [
        { input: `!\"'),.:;<>?]^}`, output: '%21%22%27%29%2C%2E%3A%3B%3C%3E%3F%5D%5E%7D' },
      ]
      for (const value of values) {
        expect(Utils.encodeForUrl(value.input)).toBe(value.output);
      }
    });
  });

  describe('addNestedKeysToRoot', () => {
    it('should move the nested keys to root of object', async () => {
      const obj = {
        a: 1,
        b: {
          c: 2,
          d: 3
        },
        e: 4
      };
      Utils.addNestedKeysToRoot(obj, 'b');
      expect(obj).toEqual({
        a: 1,
        c: 2,
        d: 3,
        e: 4
      });
    });

    it('should not modify the object if the key does not exist', async () => {
      const obj = {
        a: 1,
        e: 4
      };
      Utils.addNestedKeysToRoot(obj, 'b');
      expect(obj).toEqual({
        a: 1,
        e: 4
      });
    });

    it('should not modify the object if the key is not an object', () => {
      const obj = {
        a: 1,
        b: 2,
        e: 4
      };
      Utils.addNestedKeysToRoot(obj, 'b');
      expect(obj).toEqual({
        a: 1,
        b: 2,
        e: 4
      });
    });
  });

  describe('getCircularReplacer', () => {
    it('should handle Map instances', () => {
      const obj = {
        name: 'test',
        mapData: new Map([
          ['key1', 'value1'],
          ['key2', 'value2']
        ])
      };
      const result = JSON.stringify(obj, Utils.getCircularReplacer());
      expect(result).toBe('{"name":"test","mapData":{"key1":"value1","key2":"value2"}}');
    });

    it('should handle Set instances', () => {
      const obj = {
        name: 'test',
        setData: new Set([1, 2, 3])
      };
      const result = JSON.stringify(obj, Utils.getCircularReplacer());
      expect(result).toBe('{"name":"test","setData":[1,2,3]}');
    });

    it('should handle circular references', () => {
      const obj = { name: 'test', value: 123 };
      obj.self = obj;
      const result = JSON.stringify(obj, Utils.getCircularReplacer());
      expect(result).toBe('{"name":"test","value":123,"self":"[Circular]"}');
    });

    it('should handle nested circular references', () => {
      const obj = {
        name: 'parent',
        child: {
          name: 'child'
        }
      };
      obj.child.parent = obj;
      const result = JSON.stringify(obj, Utils.getCircularReplacer());
      expect(result).toBe('{"name":"parent","child":{"name":"child","parent":"[Circular]"}}');
    });

    it('should handle mixed Map, Set, and circular references', () => {
      const obj = {
        mapData: new Map([['key', 'value']]),
        setData: new Set([1, 2]),
        regular: 'data'
      };
      obj.circular = obj;
      const result = JSON.stringify(obj, Utils.getCircularReplacer());
      expect(result).toBe('{"mapData":{"key":"value"},"setData":[1,2],"regular":"data","circular":"[Circular]"}');
    });

    it('should handle normal objects without modification', () => {
      const obj = {
        name: 'test',
        number: 42,
        nested: {
          key: 'value'
        }
      };
      const result = JSON.stringify(obj, Utils.getCircularReplacer());
      expect(result).toBe('{"name":"test","number":42,"nested":{"key":"value"}}');
    });
  });

  describe('getNestedProperty', () => {
    it('should get top-level property', () => {
      const obj = { foo: 'bar' };
      expect(Utils.getNestedProperty(obj, 'foo')).toBe('bar');
    });

    it('should get nested property with dot notation', () => {
      const obj = { database: { options: { enabled: true } } };
      expect(Utils.getNestedProperty(obj, 'database.options.enabled')).toBe(true);
    });

    it('should return undefined for non-existent property', () => {
      const obj = { foo: 'bar' };
      expect(Utils.getNestedProperty(obj, 'baz')).toBeUndefined();
    });

    it('should return undefined for non-existent nested property', () => {
      const obj = { database: { options: {} } };
      expect(Utils.getNestedProperty(obj, 'database.options.enabled')).toBeUndefined();
    });

    it('should return undefined when path traverses non-object', () => {
      const obj = { database: 'string' };
      expect(Utils.getNestedProperty(obj, 'database.options.enabled')).toBeUndefined();
    });

    it('should return undefined for null object', () => {
      expect(Utils.getNestedProperty(null, 'foo')).toBeUndefined();
    });

    it('should return undefined for empty path', () => {
      const obj = { foo: 'bar' };
      expect(Utils.getNestedProperty(obj, '')).toBeUndefined();
    });

    it('should handle value of 0', () => {
      const obj = { database: { timeout: 0 } };
      expect(Utils.getNestedProperty(obj, 'database.timeout')).toBe(0);
    });

    it('should handle value of false', () => {
      const obj = { database: { enabled: false } };
      expect(Utils.getNestedProperty(obj, 'database.enabled')).toBe(false);
    });

    it('should handle value of empty string', () => {
      const obj = { database: { name: '' } };
      expect(Utils.getNestedProperty(obj, 'database.name')).toBe('');
    });
  });

  describe('objectContainsKeyValue', () => {
    it('matches a key, a value or both', () => {
      const data = { a: { firstKey: 'one' }, b: [{ secondKey: 'two' }] };
      for (const [key, value, expected] of [
        ['Key', undefined, true],
        ['^Key', undefined, false],
        [undefined, 'tw', true],
        [undefined, 'three', false],
        ['second', 'two', true],
        ['second', 'one', false],
        [undefined, undefined, false],
      ]) {
        expect(Utils.objectContainsKeyValue(data, key, value))
          .withContext(`${key}, ${value}`)
          .toBe(expected);
      }
    });

    it('matches a regular expression with flags', () => {
      const data = { aKey: 'one', key: 'two' };
      for (const key of [/key/, /key/g, /key/y, /KEY/gi]) {
        expect(Utils.objectContainsKeyValue(data, key, 'two'))
          .withContext(key)
          .toBe(true);
      }
      expect(Utils.objectContainsKeyValue(data, /KEY/g, undefined)).toBe(false);
    });

    it('does not use an invalid value pattern for data without the key', () => {
      const data = { aKey: 'one', key: 1 };
      expect(Utils.objectContainsKeyValue(data, '^other', '*')).toBe(false);
      expect(Utils.objectContainsKeyValue(data, '^key', '*')).toBe(false);
      expect(() => Utils.objectContainsKeyValue(data, '^aKey', '*')).toThrowError(SyntaxError);
    });

    it('matches the index of an array item as a key', () => {
      const data = { list: ['a', 'b'] };
      expect(Utils.objectContainsKeyValue(data, '^1$', 'b')).toBe(true);
      expect(Utils.objectContainsKeyValue(data, '^1$', 'a')).toBe(false);
      expect(Utils.objectContainsKeyValue(data, '^2$', undefined)).toBe(false);
    });

    it('finds a key in a sparse array', () => {
      const list = [];
      list[4294967294] = { key: 1 };
      expect(Utils.objectContainsKeyValue({ list }, 'key', undefined)).toBe(true);
      expect(Utils.objectContainsKeyValue({ list }, 'other', undefined)).toBe(false);
    });

    it('finds a key in and next to deeply nested data', () => {
      const nest = data => {
        for (let depth = 0; depth < 100000; depth++) {
          data = depth % 2 ? [data] : { a: data };
        }
        return data;
      };
      expect(Utils.objectContainsKeyValue(nest({ key: 1 }), 'key', undefined)).toBe(true);
      expect(Utils.objectContainsKeyValue([[{ key: 1 }], nest({})], 'key', undefined)).toBe(true);
      expect(Utils.objectContainsKeyValue(nest({}), 'key', undefined)).toBe(false);
    });

    it('ends for data that contains itself many times', () => {
      const data = { list: [{ key: 1 }] };
      for (let i = 0; i < 100; i++) {
        data[`self${i}`] = data;
        data.list.push(data, data.list);
      }
      expect(Utils.objectContainsKeyValue(data, 'key', undefined)).toBe(true);
      expect(Utils.objectContainsKeyValue(data, 'other', undefined)).toBe(false);
    });

    it('ends for data that leads to the same object on many paths', () => {
      const nest = data => {
        for (let i = 0; i < 40; i++) {
          data = i % 2 ? [data, data] : { a: data, b: data };
        }
        return data;
      };
      const last = { key: 1 };
      const inner = nest(last);
      const data = nest(inner);
      expect(Utils.objectContainsKeyValue(data, 'other', undefined)).toBe(false);
      // Now the inner objects contain themselves
      last.a = inner;
      expect(Utils.objectContainsKeyValue(data, 'other', undefined)).toBe(false);
      expect(Utils.objectContainsKeyValue(data, 'key', undefined)).toBe(true);
    });

    it('does not scan an object again for every reference to it', () => {
      // Objects that contain the previous object twice, each next to an object without a reference
      const nested = [];
      for (let i = 0, object = {}; i < 16; i++) {
        nested.unshift(object, {});
        object = { a: object, b: object };
      }
      const list = Array.from({ length: 1000 }, () => []);
      const wide = Array.from({ length: 1000 }, (_, i) => [list, { i }]);
      const spies = [spyOn(Object, 'keys').and.callThrough(), spyOn(Object, 'values').and.callThrough()];
      const scans = data => {
        spies.forEach(spy => spy.calls.reset());
        expect(Utils.objectContainsKeyValue(data, 'key', undefined)).toBe(false);
        return spies[0].calls.count() + spies[1].calls.count();
      };
      expect(scans(nested)).toBeLessThan(10000);
      expect(scans(wide)).toBeLessThan(10000);
    });

    it('does not keep a record of every object', () => {
      const spies = [
        [WeakSet, 'add'],
        [WeakMap, 'set'],
        [Set, 'add'],
        [Map, 'set'],
      ].map(([type, method]) => spyOn(type.prototype, method).and.callThrough());
      const list = Array.from({ length: 1000 }, () => [{ a: { b: [] } }]);
      const deep = JSON.parse(`${'['.repeat(1000)}${JSON.stringify(list)}${']'.repeat(1000)}`);
      expect(Utils.objectContainsKeyValue({ list, deep }, 'key', undefined)).toBe(false);
      const records = spies.reduce((sum, spy) => sum + spy.calls.count(), 0);
      // The data has about 9,000 objects
      expect(records).toBeLessThan(1000);
    });
  });

  describe('parseSizeToBytes', () => {
    it('parses megabyte string', () => {
      expect(Utils.parseSizeToBytes('20mb')).toBe(20 * 1024 * 1024);
    });

    it('parses Mb string (case-insensitive)', () => {
      expect(Utils.parseSizeToBytes('20Mb')).toBe(20 * 1024 * 1024);
    });

    it('parses kilobyte string', () => {
      expect(Utils.parseSizeToBytes('512kb')).toBe(512 * 1024);
    });

    it('parses gigabyte string', () => {
      expect(Utils.parseSizeToBytes('1gb')).toBe(1 * 1024 * 1024 * 1024);
    });

    it('parses bytes suffix', () => {
      expect(Utils.parseSizeToBytes('100b')).toBe(100);
    });

    it('parses plain number as bytes', () => {
      expect(Utils.parseSizeToBytes(1048576)).toBe(1048576);
    });

    it('parses numeric string as bytes', () => {
      expect(Utils.parseSizeToBytes('1048576')).toBe(1048576);
    });

    it('parses decimal value and floors result', () => {
      expect(Utils.parseSizeToBytes('1.5mb')).toBe(Math.floor(1.5 * 1024 * 1024));
    });

    it('trims whitespace around value', () => {
      expect(Utils.parseSizeToBytes('  20mb  ')).toBe(20 * 1024 * 1024);
    });

    it('allows whitespace between number and unit', () => {
      expect(Utils.parseSizeToBytes('20 mb')).toBe(20 * 1024 * 1024);
    });

    it('parses zero', () => {
      expect(Utils.parseSizeToBytes('0')).toBe(0);
      expect(Utils.parseSizeToBytes(0)).toBe(0);
    });

    it('throws on invalid string', () => {
      expect(() => Utils.parseSizeToBytes('abc')).toThrow();
    });

    it('throws on negative value', () => {
      expect(() => Utils.parseSizeToBytes('-5mb')).toThrow();
    });

    it('throws on empty string', () => {
      expect(() => Utils.parseSizeToBytes('')).toThrow();
    });

    it('throws on unsupported unit', () => {
      expect(() => Utils.parseSizeToBytes('10tb')).toThrow();
    });

    it('throws on NaN', () => {
      expect(() => Utils.parseSizeToBytes(NaN)).toThrow();
    });

    it('throws on Infinity', () => {
      expect(() => Utils.parseSizeToBytes(Infinity)).toThrow();
    });

    it('throws on negative number', () => {
      expect(() => Utils.parseSizeToBytes(-1)).toThrow();
    });
  });

  describe('createSanitizedError', () => {
    it('should return "Permission denied" when enableSanitizedErrorResponse is true', () => {
      const config = { enableSanitizedErrorResponse: true };
      const error = createSanitizedError(Parse.Error.OPERATION_FORBIDDEN, 'Detailed error message', config);
      expect(error.message).toBe('Permission denied');
    });

    it('should not crash with config undefined', () => {
      const error = createSanitizedError(Parse.Error.OPERATION_FORBIDDEN, 'Detailed error message', undefined);
      expect(error.message).toBe('Permission denied');
    });

    it('should return the detailed message when enableSanitizedErrorResponse is false', () => {
      const config = { enableSanitizedErrorResponse: false };
      const error = createSanitizedError(Parse.Error.OPERATION_FORBIDDEN, 'Detailed error message', config);
      expect(error.message).toBe('Detailed error message');
    });
  });

  describe('createSanitizedHttpError', () => {
    it('should return "Permission denied" when enableSanitizedErrorResponse is true', () => {
      const config = { enableSanitizedErrorResponse: true };
      const error = createSanitizedHttpError(403, 'Detailed error message', config);
      expect(error.message).toBe('Permission denied');
    });

    it('should not crash with config undefined', () => {
      const error = createSanitizedHttpError(403, 'Detailed error message', undefined);
      expect(error.message).toBe('Permission denied');
    });

    it('should return the detailed message when enableSanitizedErrorResponse is false', () => {
      const config = { enableSanitizedErrorResponse: false };
      const error = createSanitizedHttpError(403, 'Detailed error message', config);
      expect(error.message).toBe('Detailed error message');
    });
  });

  describe('isDate', () => {
    it('should return true for a Date', () => {
      expect(Utils.isDate(new Date())).toBe(true);
    });
    it('should return true for a cross-realm Date', () => {
      const crossRealmDate = vm.runInNewContext('new Date()');
      // eslint-disable-next-line no-restricted-syntax -- intentional: proving instanceof fails cross-realm
      expect(crossRealmDate instanceof Date).toBe(false);
      expect(Utils.isDate(crossRealmDate)).toBe(true);
    });
    it('should return false for non-Date values', () => {
      expect(Utils.isDate(null)).toBe(false);
      expect(Utils.isDate(undefined)).toBe(false);
      expect(Utils.isDate('2021-01-01')).toBe(false);
      expect(Utils.isDate(123)).toBe(false);
      expect(Utils.isDate({})).toBe(false);
    });
  });

  describe('isRegExp', () => {
    it('should return true for a RegExp', () => {
      expect(Utils.isRegExp(/test/)).toBe(true);
      expect(Utils.isRegExp(new RegExp('test'))).toBe(true);
    });
    it('should return true for a cross-realm RegExp', () => {
      const crossRealmRegExp = vm.runInNewContext('/test/');
      // eslint-disable-next-line no-restricted-syntax -- intentional: proving instanceof fails cross-realm
      expect(crossRealmRegExp instanceof RegExp).toBe(false);
      expect(Utils.isRegExp(crossRealmRegExp)).toBe(true);
    });
    it('should return false for non-RegExp values', () => {
      expect(Utils.isRegExp(null)).toBe(false);
      expect(Utils.isRegExp(undefined)).toBe(false);
      expect(Utils.isRegExp('/test/')).toBe(false);
      expect(Utils.isRegExp({})).toBe(false);
    });
  });

  describe('isMap', () => {
    it('should return true for a Map', () => {
      expect(Utils.isMap(new Map())).toBe(true);
    });
    it('should return true for a cross-realm Map', () => {
      const crossRealmMap = vm.runInNewContext('new Map()');
      // eslint-disable-next-line no-restricted-syntax -- intentional: proving instanceof fails cross-realm
      expect(crossRealmMap instanceof Map).toBe(false);
      expect(Utils.isMap(crossRealmMap)).toBe(true);
    });
    it('should return false for non-Map values', () => {
      expect(Utils.isMap(null)).toBe(false);
      expect(Utils.isMap(undefined)).toBe(false);
      expect(Utils.isMap({})).toBe(false);
      expect(Utils.isMap(new Set())).toBe(false);
    });
  });

  describe('isSet', () => {
    it('should return true for a Set', () => {
      expect(Utils.isSet(new Set())).toBe(true);
    });
    it('should return true for a cross-realm Set', () => {
      const crossRealmSet = vm.runInNewContext('new Set()');
      // eslint-disable-next-line no-restricted-syntax -- intentional: proving instanceof fails cross-realm
      expect(crossRealmSet instanceof Set).toBe(false);
      expect(Utils.isSet(crossRealmSet)).toBe(true);
    });
    it('should return false for non-Set values', () => {
      expect(Utils.isSet(null)).toBe(false);
      expect(Utils.isSet(undefined)).toBe(false);
      expect(Utils.isSet({})).toBe(false);
      expect(Utils.isSet(new Map())).toBe(false);
    });
  });

  describe('isNativeError', () => {
    it('should return true for an Error', () => {
      expect(Utils.isNativeError(new Error('test'))).toBe(true);
    });
    it('should return true for Error subclasses', () => {
      expect(Utils.isNativeError(new TypeError('test'))).toBe(true);
      expect(Utils.isNativeError(new RangeError('test'))).toBe(true);
    });
    it('should return true for a cross-realm Error', () => {
      const crossRealmError = vm.runInNewContext('new Error("test")');
      // eslint-disable-next-line no-restricted-syntax -- intentional: proving instanceof fails cross-realm
      expect(crossRealmError instanceof Error).toBe(false);
      expect(Utils.isNativeError(crossRealmError)).toBe(true);
    });
    it('should return false for non-Error values', () => {
      expect(Utils.isNativeError(null)).toBe(false);
      expect(Utils.isNativeError(undefined)).toBe(false);
      expect(Utils.isNativeError({ message: 'fake' })).toBe(false);
      expect(Utils.isNativeError('error')).toBe(false);
    });
  });

  describe('isPromise', () => {
    it('should return true for a Promise', () => {
      expect(Utils.isPromise(Promise.resolve())).toBe(true);
    });
    it('should return true for a cross-realm Promise', () => {
      const crossRealmPromise = vm.runInNewContext('Promise.resolve()');
      // eslint-disable-next-line no-restricted-syntax -- intentional: proving instanceof fails cross-realm
      expect(crossRealmPromise instanceof Promise).toBe(false);
      expect(Utils.isPromise(crossRealmPromise)).toBe(true);
    });
    it('should return true for a thenable', () => {
      expect(Utils.isPromise({ then: () => {} })).toBe(true);
    });
    it('should return false for non-Promise values', () => {
      expect(Utils.isPromise(null)).toBe(false);
      expect(Utils.isPromise(undefined)).toBe(false);
      expect(Utils.isPromise({})).toBe(false);
      expect(Utils.isPromise(42)).toBe(false);
    });
    it('should return false for plain objects when Object.prototype.then is polluted', () => {
      Object.prototype.then = () => {};
      try {
        expect(Utils.isPromise({})).toBe(false);
        expect(Utils.isPromise({ a: 1 })).toBe(false);
      } finally {
        delete Object.prototype.then;
      }
    });
    it('should return true for real thenables even when Object.prototype.then is polluted', () => {
      Object.prototype.then = () => {};
      try {
        expect(Utils.isPromise({ then: () => {} })).toBe(true);
        expect(Utils.isPromise(Promise.resolve())).toBe(true);
      } finally {
        delete Object.prototype.then;
      }
    });
  });

  describe('isObject', () => {
    it('should return true for plain objects', () => {
      expect(Utils.isObject({})).toBe(true);
      expect(Utils.isObject({ a: 1 })).toBe(true);
    });
    it('should return true for a cross-realm object', () => {
      const crossRealmObj = vm.runInNewContext('({ a: 1 })');
      // eslint-disable-next-line no-restricted-syntax -- intentional: proving instanceof fails cross-realm
      expect(crossRealmObj instanceof Object).toBe(false);
      expect(Utils.isObject(crossRealmObj)).toBe(true);
    });
    it('should return true for arrays and other objects', () => {
      expect(Utils.isObject([])).toBe(true);
      expect(Utils.isObject(new Date())).toBe(true);
    });
    it('should return false for non-object values', () => {
      expect(Utils.isObject(null)).toBe(false);
      expect(Utils.isObject(undefined)).toBe(false);
      expect(Utils.isObject(42)).toBe(false);
      expect(Utils.isObject('string')).toBe(false);
      expect(Utils.isObject(true)).toBe(false);
    });
  });

  describe('getFileExtension', () => {
    const cases = [
      ['file.txt', 'txt'],
      ['file.tar.gz', 'gz'],
      ['.hidden', 'hidden'],
      ['file.', ''],
      ['file..', ''],
      ['file', ''],
      ['', ''],
      [null, ''],
      [undefined, ''],
      ['poc.svg.', ''],
      ['archive.tar.gz.', ''],
    ];
    for (const [input, expected] of cases) {
      it(`returns ${JSON.stringify(expected)} for ${JSON.stringify(input)}`, () => {
        expect(Utils.getFileExtension(input)).toBe(expected);
      });
    }
  });

  describe('safeToJSON', () => {
    it('returns the serialized object', () => {
      const object = { toJSON: () => ({ a: 1 }) };
      expect(Utils.safeToJSON(object)).toEqual({ a: 1 });
    });

    it('returns undefined when serialization throws', () => {
      const object = {
        toJSON: () => {
          throw new Error('Cannot create a pointer to an unsaved ParseObject');
        },
      };
      expect(Utils.safeToJSON(object)).toBeUndefined();
    });
  });

  describe('memoizeAsync', () => {
    it('runs the function once per argument', async () => {
      const load = jasmine.createSpy('load').and.callFake(async key => `${key}-value`);
      const memoized = Utils.memoizeAsync(load);
      const results = await Promise.all([memoized('a'), memoized('a'), memoized('b')]);
      results.push(await memoized('a'));
      expect(results).toEqual(['a-value', 'a-value', 'b-value', 'a-value']);
      expect(load.calls.allArgs()).toEqual([['a'], ['b']]);
    });

    for (const failure of ['rejects', 'throws']) {
      it(`runs the function again after it ${failure}`, async () => {
        const error = new Error('failed');
        let calls = 0;
        const memoized = Utils.memoizeAsync(key => {
          calls++;
          if (calls > 1) {
            return Promise.resolve(`${key}-value`);
          }
          if (failure === 'throws') {
            throw error;
          }
          return Promise.reject(error);
        });
        await expectAsync(Promise.all([memoized('a'), memoized('a')])).toBeRejectedWith(error);
        expect(calls).toBe(1);
        expect(await memoized('a')).toBe('a-value');
        expect(await memoized('a')).toBe('a-value');
        expect(calls).toBe(2);
      });
    }
  });

  describe('isArrayIndex', () => {
    it('returns true for a non-negative integer in its shortest decimal form', () => {
      for (const key of ['0', '5', '10', '4294967294']) {
        expect(Utils.isArrayIndex(key)).withContext(key).toBe(true);
      }
    });

    it('returns false for a number above the largest array index', () => {
      for (const key of ['4294967295', '4294967296', '99999999999', '1'.repeat(400)]) {
        expect(Utils.isArrayIndex(key)).withContext(key).toBe(false);
      }
    });

    it('returns false for a number in another form', () => {
      for (const key of ['05', '00', '-1', '+1', '1.5', '1e3', '0x10', ' 5', '5 ', '5\n', '٥']) {
        expect(Utils.isArrayIndex(key)).withContext(JSON.stringify(key)).toBe(false);
      }
    });

    it('returns false for a key that is not a number', () => {
      for (const key of ['', 'length', 'a', 'NaN', 'Infinity']) {
        expect(Utils.isArrayIndex(key)).withContext(JSON.stringify(key)).toBe(false);
      }
    });

    it('returns false for a value that is not a string', () => {
      for (const key of [5, 0, null, undefined, true, ['5'], { 5: 5 }]) {
        expect(Utils.isArrayIndex(key)).withContext(JSON.stringify(key)).toBe(false);
      }
    });

    it('agrees with the indexes that grow an array', () => {
      for (const key of ['0', '7', '07', '-1', '1e1', '4294967294', '4294967295']) {
        const array = [];
        array[key] = 1;
        expect(Utils.isArrayIndex(key))
          .withContext(key)
          .toBe(array.length > 0);
      }
    });
  });

  describe('skippedArrayPositions', () => {
    it('returns the positions between the end of an array and an index', () => {
      expect(Utils.skippedArrayPositions([], '5')).toBe(5);
      expect(Utils.skippedArrayPositions([1, 2, 3], '10')).toBe(7);
      expect(Utils.skippedArrayPositions([], '4294967294')).toBe(4294967294);
    });

    it('returns 0 for an index within the array or right after its end', () => {
      expect(Utils.skippedArrayPositions([], '0')).toBe(0);
      expect(Utils.skippedArrayPositions([1, 2, 3], '1')).toBe(0);
      expect(Utils.skippedArrayPositions([1, 2, 3], '3')).toBe(0);
    });

    it('returns the positions that the key length adds', () => {
      expect(Utils.skippedArrayPositions([1, 2, 3], 'length', 10)).toBe(7);
      expect(Utils.skippedArrayPositions([1, 2, 3], 'length', '10')).toBe(7);
      expect(Utils.skippedArrayPositions([1, 2, 3], 'length', 2)).toBe(0);
    });

    it('returns 0 for a length that is not a number', () => {
      const throwing = {
        valueOf() {
          throw new Error('no value');
        },
      };
      for (const value of [undefined, null, 'x', {}, NaN, -5, Symbol('length'), throwing]) {
        expect(Utils.skippedArrayPositions([1, 2, 3], 'length', value)).toBe(0);
      }
    });

    it('returns 0 for a key that is not an array index', () => {
      for (const key of ['05', '-1', '1e3', 'x', '', '4294967295']) {
        expect(Utils.skippedArrayPositions([], key)).withContext(key).toBe(0);
      }
    });

    it('returns 0 for a container that is not an array', () => {
      for (const container of [{}, { length: 0 }, 'abc', null, undefined, 5]) {
        expect(Utils.skippedArrayPositions(container, '10')).toBe(0);
        expect(Utils.skippedArrayPositions(container, 'length', 10)).toBe(0);
      }
    });

    it('agrees with the positions by which the array grows', () => {
      for (const [array, key, value] of [
        [[1], '7', 'x'],
        [[1, 2, 3], 'length', 9],
        [[], '0', 1],
        [[1, 2], '1', 1],
        [[1, 2], 'length', 1],
      ]) {
        const copy = [...array];
        copy[key] = value;
        // An index sets one position itself
        const set = key === 'length' ? 0 : 1;
        expect(Utils.skippedArrayPositions(array, key, value))
          .withContext(key)
          .toBe(Math.max(copy.length - array.length - set, 0));
      }
    });
  });

  describe('containsArray', () => {
    it('returns true for an array', () => {
      for (const value of [[], [1], [[]], [{}]]) {
        expect(Utils.containsArray(value)).withContext(JSON.stringify(value)).toBe(true);
      }
    });

    it('returns true for an object that contains an array at any depth', () => {
      for (const value of [
        { a: [] },
        { a: 1, b: { c: { d: [1] } } },
        { a: { b: 1 }, c: { d: [] } },
      ]) {
        expect(Utils.containsArray(value)).withContext(JSON.stringify(value)).toBe(true);
      }
    });

    it('returns false for an object without an array', () => {
      for (const value of [
        {},
        { a: 1 },
        { a: { b: { c: 'x' } }, d: null },
        { length: 1, 0: 'a' },
      ]) {
        expect(Utils.containsArray(value)).withContext(JSON.stringify(value)).toBe(false);
      }
    });

    it('returns false for a value that is not an object', () => {
      for (const value of [undefined, null, 0, 1, '', 'abc', true, () => []]) {
        expect(Utils.containsArray(value)).withContext(String(value)).toBe(false);
      }
    });

    it('checks a deeply nested object', () => {
      const nest = leaf => {
        let value = leaf;
        for (let depth = 0; depth < 100000; depth++) {
          value = { a: value };
        }
        return value;
      };
      expect(Utils.containsArray(nest(1))).toBe(false);
      expect(Utils.containsArray(nest([]))).toBe(true);
    });

    it('checks an object with many keys', () => {
      const wide = Object.fromEntries(Array.from({ length: 300000 }, (_, i) => [`k${i}`, i]));
      expect(Utils.containsArray(wide)).toBe(false);
      expect(Utils.containsArray({ ...wide, last: [] })).toBe(true);
    });
  });
});
