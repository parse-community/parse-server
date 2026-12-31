const ParseServerRESTController =
  require('../lib/ParseServerRESTController').ParseServerRESTController;
const ParseServer = require('../lib/ParseServer').default;
const Parse = require('parse/node').Parse;
const request = require('../lib/request');

let RESTController;

describe('ParseServerRESTController', () => {
  let createSpy;
  beforeEach(() => {
    RESTController = ParseServerRESTController(
      Parse.applicationId,
      ParseServer.promiseRouter({ appId: Parse.applicationId })
    );
    createSpy = spyOn(databaseAdapter, 'createObject').and.callThrough();
  });

  it('should handle a get request', async () => {
    const res = await RESTController.request('GET', '/classes/MyObject');
    expect(res.results.length).toBe(0);
  });

  it('should handle a get request with full serverURL mount path', async () => {
    const res = await RESTController.request('GET', '/1/classes/MyObject');
    expect(res.results.length).toBe(0);
  });

  it('should handle a POST batch without transaction', async () => {
    const res = await RESTController.request('POST', 'batch', {
      requests: [
        {
          method: 'GET',
          path: '/classes/MyObject',
        },
        {
          method: 'POST',
          path: '/classes/MyObject',
          body: { key: 'value' },
        },
        {
          method: 'GET',
          path: '/classes/MyObject',
        },
      ],
    });
    expect(res.length).toBe(3);
  });

  it('should handle a POST batch with transaction=false', async () => {
    const res = await RESTController.request('POST', 'batch', {
      requests: [
        {
          method: 'GET',
          path: '/classes/MyObject',
        },
        {
          method: 'POST',
          path: '/classes/MyObject',
          body: { key: 'value' },
        },
        {
          method: 'GET',
          path: '/classes/MyObject',
        },
      ],
      transaction: false,
    });
    expect(res.length).toBe(3);
  });

  it('should handle response status', async () => {
    const router = ParseServer.promiseRouter({ appId: Parse.applicationId });
    spyOn(router, 'tryRouteRequest').and.callThrough();
    RESTController = ParseServerRESTController(Parse.applicationId, router);
    const resp = await RESTController.request('POST', '/classes/MyObject');
    const { status, response, location } = await router.tryRouteRequest.calls.all()[0].returnValue;

    expect(status).toBe(201);
    expect(response).toEqual(resp);
    expect(location).toBe(`http://localhost:8378/1/classes/MyObject/${resp.objectId}`);
  });

  it('should handle response status in batch', async () => {
    const router = ParseServer.promiseRouter({ appId: Parse.applicationId });
    spyOn(router, 'tryRouteRequest').and.callThrough();
    RESTController = ParseServerRESTController(Parse.applicationId, router);
    const resp = await RESTController.request(
      'POST',
      'batch',
      {
        requests: [
          {
            method: 'POST',
            path: '/classes/MyObject',
          },
          {
            method: 'POST',
            path: '/classes/MyObject',
          },
        ],
      },
      {
        returnStatus: true,
      }
    );
    expect(resp.length).toBe(2);
    expect(resp[0]._status).toBe(201);
    expect(resp[1]._status).toBe(201);
    expect(resp[0].success).toBeDefined();
    expect(resp[1].success).toBeDefined();
    expect(router.tryRouteRequest.calls.all().length).toBe(2);
  });

  it('properly handle existed', async done => {
    const restController = Parse.CoreManager.getRESTController();
    Parse.CoreManager.setRESTController(RESTController);
    Parse.Cloud.define('handleStatus', async () => {
      const obj = new Parse.Object('TestObject');
      expect(obj.existed()).toBe(false);
      await obj.save();
      expect(obj.existed()).toBe(false);

      const query = new Parse.Query('TestObject');
      const result = await query.get(obj.id);
      expect(result.existed()).toBe(true);
      Parse.CoreManager.setRESTController(restController);
      done();
    });
    await Parse.Cloud.run('handleStatus');
  });

  if (
    ['replicaset', 'replset'].includes(process.env.MONGODB_TOPOLOGY) ||
    process.env.PARSE_SERVER_TEST_DB === 'postgres'
  ) {
    describe('transactions', () => {
      it('should handle a batch request with transaction = true', async () => {
        const myObject = new Parse.Object('MyObject'); // This is important because transaction only works on pre-existing collections
        await myObject.save();
        await myObject.destroy();
        createSpy.calls.reset();
        const response = await RESTController.request('POST', 'batch', {
          requests: [
            {
              method: 'POST',
              path: '/1/classes/MyObject',
              body: { key: 'value1' },
            },
            {
              method: 'POST',
              path: '/1/classes/MyObject',
              body: { key: 'value2' },
            },
          ],
          transaction: true,
        });
        expect(response.length).toEqual(2);
        expect(response[0].success.objectId).toBeDefined();
        expect(response[0].success.createdAt).toBeDefined();
        expect(response[1].success.objectId).toBeDefined();
        expect(response[1].success.createdAt).toBeDefined();
        const query = new Parse.Query('MyObject');
        const results = await query.find();
        expect(createSpy.calls.count()).toBe(2);
        for (let i = 0; i + 1 < createSpy.calls.length; i = i + 2) {
          expect(createSpy.calls.argsFor(i)[3]).toBe(createSpy.calls.argsFor(i + 1)[3]);
        }
        expect(results.map(result => result.get('key')).sort()).toEqual(['value1', 'value2']);
      });

      it('should not save anything when one operation fails in a transaction', async () => {
        const myObject = new Parse.Object('MyObject'); // This is important because transaction only works on pre-existing collections
        await myObject.save({ key: 'stringField' });
        await myObject.destroy();
        createSpy.calls.reset();
        try {
          // Saving a number to a string field should fail
          await RESTController.request('POST', 'batch', {
            requests: [
              {
                method: 'POST',
                path: '/1/classes/MyObject',
                body: { key: 'value1' },
              },
              {
                method: 'POST',
                path: '/1/classes/MyObject',
                body: { key: 10 },
              },
              {
                method: 'POST',
                path: '/1/classes/MyObject',
                body: { key: 'value1' },
              },
              {
                method: 'POST',
                path: '/1/classes/MyObject',
                body: { key: 10 },
              },
              {
                method: 'POST',
                path: '/1/classes/MyObject',
                body: { key: 'value1' },
              },
              {
                method: 'POST',
                path: '/1/classes/MyObject',
                body: { key: 10 },
              },
              {
                method: 'POST',
                path: '/1/classes/MyObject',
                body: { key: 'value1' },
              },
              {
                method: 'POST',
                path: '/1/classes/MyObject',
                body: { key: 10 },
              },
              {
                method: 'POST',
                path: '/1/classes/MyObject',
                body: { key: 'value1' },
              },
              {
                method: 'POST',
                path: '/1/classes/MyObject',
                body: { key: 10 },
              },
              {
                method: 'POST',
                path: '/1/classes/MyObject',
                body: { key: 'value1' },
              },
              {
                method: 'POST',
                path: '/1/classes/MyObject',
                body: { key: 10 },
              },
              {
                method: 'POST',
                path: '/1/classes/MyObject',
                body: { key: 'value1' },
              },
              {
                method: 'POST',
                path: '/1/classes/MyObject',
                body: { key: 10 },
              },
              {
                method: 'POST',
                path: '/1/classes/MyObject',
                body: { key: 'value1' },
              },
              {
                method: 'POST',
                path: '/1/classes/MyObject',
                body: { key: 10 },
              },
              {
                method: 'POST',
                path: '/1/classes/MyObject',
                body: { key: 'value1' },
              },
              {
                method: 'POST',
                path: '/1/classes/MyObject',
                body: { key: 10 },
              },
            ],
            transaction: true,
          });
          fail();
        } catch (error) {
          expect(error).toBeDefined();
          const query = new Parse.Query('MyObject');
          const results = await query.find();
          expect(results.length).toBe(0);
        }
      });

      it('should generate separate session for each call', async () => {
        const myObject = new Parse.Object('MyObject'); // This is important because transaction only works on pre-existing collections
        await myObject.save({ key: 'stringField' });
        await myObject.destroy();

        const myObject2 = new Parse.Object('MyObject2'); // This is important because transaction only works on pre-existing collections
        await myObject2.save({ key: 'stringField' });
        await myObject2.destroy();

        createSpy.calls.reset();

        let myObjectCalls = 0;
        Parse.Cloud.beforeSave('MyObject', async () => {
          myObjectCalls++;
          if (myObjectCalls === 2) {
            try {
              // Saving a number to a string field should fail
              await RESTController.request('POST', 'batch', {
                requests: [
                  {
                    method: 'POST',
                    path: '/1/classes/MyObject2',
                    body: { key: 'value1' },
                  },
                  {
                    method: 'POST',
                    path: '/1/classes/MyObject2',
                    body: { key: 10 },
                  },
                  {
                    method: 'POST',
                    path: '/1/classes/MyObject2',
                    body: { key: 'value1' },
                  },
                  {
                    method: 'POST',
                    path: '/1/classes/MyObject2',
                    body: { key: 10 },
                  },
                  {
                    method: 'POST',
                    path: '/1/classes/MyObject2',
                    body: { key: 'value1' },
                  },
                  {
                    method: 'POST',
                    path: '/1/classes/MyObject2',
                    body: { key: 10 },
                  },
                  {
                    method: 'POST',
                    path: '/1/classes/MyObject2',
                    body: { key: 'value1' },
                  },
                  {
                    method: 'POST',
                    path: '/1/classes/MyObject2',
                    body: { key: 10 },
                  },
                  {
                    method: 'POST',
                    path: '/1/classes/MyObject2',
                    body: { key: 'value1' },
                  },
                  {
                    method: 'POST',
                    path: '/1/classes/MyObject2',
                    body: { key: 10 },
                  },
                  {
                    method: 'POST',
                    path: '/1/classes/MyObject2',
                    body: { key: 'value1' },
                  },
                  {
                    method: 'POST',
                    path: '/1/classes/MyObject2',
                    body: { key: 10 },
                  },
                  {
                    method: 'POST',
                    path: '/1/classes/MyObject2',
                    body: { key: 'value1' },
                  },
                  {
                    method: 'POST',
                    path: '/1/classes/MyObject2',
                    body: { key: 10 },
                  },
                  {
                    method: 'POST',
                    path: '/1/classes/MyObject2',
                    body: { key: 'value1' },
                  },
                  {
                    method: 'POST',
                    path: '/1/classes/MyObject2',
                    body: { key: 10 },
                  },
                  {
                    method: 'POST',
                    path: '/1/classes/MyObject2',
                    body: { key: 'value1' },
                  },
                  {
                    method: 'POST',
                    path: '/1/classes/MyObject2',
                    body: { key: 10 },
                  },
                ],
                transaction: true,
              });
              fail('should fail');
            } catch (e) {
              expect(e).toBeDefined();
            }
          }
        });

        const response = await RESTController.request('POST', 'batch', {
          requests: [
            {
              method: 'POST',
              path: '/1/classes/MyObject',
              body: { key: 'value1' },
            },
            {
              method: 'POST',
              path: '/1/classes/MyObject',
              body: { key: 'value2' },
            },
          ],
          transaction: true,
        });

        expect(response.length).toEqual(2);
        expect(response[0].success.objectId).toBeDefined();
        expect(response[0].success.createdAt).toBeDefined();
        expect(response[1].success.objectId).toBeDefined();
        expect(response[1].success.createdAt).toBeDefined();

        await RESTController.request('POST', 'batch', {
          requests: [
            {
              method: 'POST',
              path: '/1/classes/MyObject3',
              body: { key: 'value1' },
            },
            {
              method: 'POST',
              path: '/1/classes/MyObject3',
              body: { key: 'value2' },
            },
          ],
        });

        const query = new Parse.Query('MyObject');
        const results = await query.find();
        expect(results.map(result => result.get('key')).sort()).toEqual(['value1', 'value2']);

        const query2 = new Parse.Query('MyObject2');
        const results2 = await query2.find();
        expect(results2.length).toEqual(0);

        const query3 = new Parse.Query('MyObject3');
        const results3 = await query3.find();
        expect(results3.map(result => result.get('key')).sort()).toEqual(['value1', 'value2']);

        expect(createSpy.calls.count() >= 13).toEqual(true);
        let transactionalSession;
        let transactionalSession2;
        let myObjectDBCalls = 0;
        let myObject2DBCalls = 0;
        let myObject3DBCalls = 0;
        for (let i = 0; i < createSpy.calls.count(); i++) {
          const args = createSpy.calls.argsFor(i);
          switch (args[0]) {
            case 'MyObject':
              myObjectDBCalls++;
              if (!transactionalSession || (myObjectDBCalls - 1) % 2 === 0) {
                transactionalSession = args[3];
              } else {
                expect(transactionalSession).toBe(args[3]);
              }
              if (transactionalSession2) {
                expect(transactionalSession2).not.toBe(args[3]);
              }
              break;
            case 'MyObject2':
              myObject2DBCalls++;
              if (!transactionalSession2 || (myObject2DBCalls - 1) % 9 === 0) {
                transactionalSession2 = args[3];
              } else {
                expect(transactionalSession2).toBe(args[3]);
              }
              if (transactionalSession) {
                expect(transactionalSession).not.toBe(args[3]);
              }
              break;
            case 'MyObject3':
              myObject3DBCalls++;
              expect(args[3]).toEqual(null);
              break;
          }
        }
        expect(myObjectDBCalls % 2).toEqual(0);
        expect(myObjectDBCalls > 0).toEqual(true);
        expect(myObject2DBCalls % 9).toEqual(0);
        expect(myObject2DBCalls > 0).toEqual(true);
        expect(myObject3DBCalls % 2).toEqual(0);
        expect(myObject3DBCalls > 0).toEqual(true);
      });
    });
  }

  it('should handle a POST request', async () => {
    await RESTController.request('POST', '/classes/MyObject', { key: 'value' });
    const res = await RESTController.request('GET', '/classes/MyObject');
    expect(res.results.length).toBe(1);
    expect(res.results[0].key).toEqual('value');
  });

  it('should handle a POST request with context', async () => {
    Parse.Cloud.beforeSave('MyObject', req => {
      expect(req.context.a).toEqual('a');
    });
    Parse.Cloud.afterSave('MyObject', req => {
      expect(req.context.a).toEqual('a');
    });

    await RESTController.request(
      'POST',
      '/classes/MyObject',
      { key: 'value' },
      { context: { a: 'a' } }
    );
  });

  it('should deep copy context so mutations in beforeSave do not leak across requests', async () => {
    const sharedContext = { counter: 0, nested: { value: 'original' } };

    Parse.Cloud.beforeSave('ContextTestObject', req => {
      // Mutate the context in beforeSave
      req.context.counter = (req.context.counter || 0) + 1;
      req.context.nested.value = 'mutated';
      req.context.addedByHook = true;
    });

    // First save — this should not affect the original sharedContext
    await RESTController.request(
      'POST',
      '/classes/ContextTestObject',
      { key: 'value1' },
      { context: sharedContext }
    );

    // The original context object must remain unchanged
    expect(sharedContext.counter).toEqual(0);
    expect(sharedContext.nested.value).toEqual('original');
    expect(sharedContext.addedByHook).toBeUndefined();

    // Second save with the same context — should also start with the original values
    await RESTController.request(
      'POST',
      '/classes/ContextTestObject',
      { key: 'value2' },
      { context: sharedContext }
    );

    // The original context object must still remain unchanged
    expect(sharedContext.counter).toEqual(0);
    expect(sharedContext.nested.value).toEqual('original');
    expect(sharedContext.addedByHook).toBeUndefined();
  });

  it('should isolate context between concurrent requests', async () => {
    const contexts = [];

    Parse.Cloud.beforeSave('ConcurrentContextObject', req => {
      // Each request should see its own context, not a shared one
      req.context.requestId = req.object.get('requestId');
      contexts.push({ ...req.context });
    });

    const sharedContext = { shared: true };

    await Promise.all([
      RESTController.request(
        'POST',
        '/classes/ConcurrentContextObject',
        { requestId: 'req1' },
        { context: sharedContext }
      ),
      RESTController.request(
        'POST',
        '/classes/ConcurrentContextObject',
        { requestId: 'req2' },
        { context: sharedContext }
      ),
    ]);

    // Each hook should have seen its own requestId, not the other's
    const req1Context = contexts.find(c => c.requestId === 'req1');
    const req2Context = contexts.find(c => c.requestId === 'req2');
    expect(req1Context).toBeDefined();
    expect(req2Context).toBeDefined();
    expect(req1Context.requestId).toEqual('req1');
    expect(req2Context.requestId).toEqual('req2');
    // Original context must remain unchanged
    expect(sharedContext.requestId).toBeUndefined();
  });

  it('should reject with an error when context contains non-cloneable values', async () => {
    const nonCloneableContext = { fn: () => {} };
    try {
      await RESTController.request(
        'POST',
        '/classes/MyObject',
        { key: 'value' },
        { context: nonCloneableContext }
      );
      fail('should have rejected for non-cloneable context');
    } catch (error) {
      expect(error).toBeDefined();
      expect(error.code).toEqual(Parse.Error.INVALID_VALUE);
      expect(error.message).toContain('Context contains non-cloneable values');
    }
  });

  it('should strip undefined values from cloud function responses (with directAccess)', async () => {
    Parse.Cloud.define('returnUndefinedValues', () => {
      return {
        definedKey: 'value',
        undefinedKey: undefined,
        nested: { a: 1, b: undefined },
        arrayWithUndefined: [1, undefined, 3],
      };
    });

    const res = await RESTController.request(
      'POST',
      '/functions/returnUndefinedValues',
      {},
      { useMasterKey: true }
    );

    expect(res.result.definedKey).toEqual('value');
    expect(res.result.undefinedKey).toBeUndefined();
    expect(Object.hasOwnProperty.call(res.result, 'undefinedKey')).toBe(false);
    expect(res.result.nested.a).toEqual(1);
    expect(Object.hasOwnProperty.call(res.result.nested, 'b')).toBe(false);
    expect(res.result.arrayWithUndefined).toEqual([1, null, 3]);
  });

  it('should strip undefined values from cloud function responses (without directAccess)', async () => {
    Parse.Cloud.define('returnUndefinedValuesHTTP', () => {
      return {
        definedKey: 'value',
        undefinedKey: undefined,
        nested: { a: 1, b: undefined },
        arrayWithUndefined: [1, undefined, 3],
      };
    });

    const serverURL = 'http://localhost:8378/1';
    const headers = {
      'Content-Type': 'application/json',
      'X-Parse-Application-Id': Parse.applicationId,
      'X-Parse-Master-Key': Parse.masterKey,
    };

    const res = await request({
      method: 'POST',
      headers,
      url: `${serverURL}/functions/returnUndefinedValuesHTTP`,
      body: {},
    });

    const result = res.data.result;

    expect(result.definedKey).toEqual('value');
    expect(result.undefinedKey).toBeUndefined();
    expect(Object.hasOwnProperty.call(result, 'undefinedKey')).toBe(false);
    expect(result.nested.a).toEqual(1);
    expect(Object.hasOwnProperty.call(result.nested, 'b')).toBe(false);
    expect(result.arrayWithUndefined).toEqual([1, null, 3]);
  });

  it('should call toJSON() on cloud function results with a custom toJSON (with directAccess)', async () => {
    Parse.Cloud.define('returnCustomToJSON', () => {
      return {
        raw: 'should be replaced',
        undefinedKey: undefined,
        toJSON() {
          return { serialized: true, undefinedKey: undefined, nested: { b: undefined, c: 2 } };
        },
      };
    });

    const res = await RESTController.request(
      'POST',
      '/functions/returnCustomToJSON',
      {},
      { useMasterKey: true }
    );

    // toJSON() must be invoked (matching JSON.stringify in HTTP mode), not treated
    // as a plain record, and undefined keys inside its result must be stripped.
    expect(res.result.serialized).toEqual(true);
    expect(res.result.raw).toBeUndefined();
    expect(Object.hasOwnProperty.call(res.result, 'raw')).toBe(false);
    expect(Object.hasOwnProperty.call(res.result, 'undefinedKey')).toBe(false);
    expect(Object.hasOwnProperty.call(res.result, 'toJSON')).toBe(false);
    expect(res.result.nested.c).toEqual(2);
    expect(Object.hasOwnProperty.call(res.result.nested, 'b')).toBe(false);
  });

  it('should call toJSON() on cloud function results with a custom toJSON (without directAccess)', async () => {
    Parse.Cloud.define('returnCustomToJSONHTTP', () => {
      return {
        raw: 'should be replaced',
        undefinedKey: undefined,
        toJSON() {
          return { serialized: true, undefinedKey: undefined, nested: { b: undefined, c: 2 } };
        },
      };
    });

    const serverURL = 'http://localhost:8378/1';
    const headers = {
      'Content-Type': 'application/json',
      'X-Parse-Application-Id': Parse.applicationId,
      'X-Parse-Master-Key': Parse.masterKey,
    };

    const res = await request({
      method: 'POST',
      headers,
      url: `${serverURL}/functions/returnCustomToJSONHTTP`,
      body: {},
    });

    const result = res.data.result;
    expect(result.serialized).toEqual(true);
    expect(result.raw).toBeUndefined();
    expect(Object.hasOwnProperty.call(result, 'raw')).toBe(false);
    expect(Object.hasOwnProperty.call(result, 'undefinedKey')).toBe(false);
    expect(Object.hasOwnProperty.call(result, 'toJSON')).toBe(false);
    expect(result.nested.c).toEqual(2);
    expect(Object.hasOwnProperty.call(result.nested, 'b')).toBe(false);
  });

  it('should not recurse when toJSON returns its own object (with directAccess)', async () => {
    Parse.Cloud.define('returnSelfToJSON', () => ({
      value: 1,
      gone: undefined,
      toJSON() {
        return this;
      },
    }));
    const res = await RESTController.request('POST', '/functions/returnSelfToJSON', {});
    expect(res.result).toEqual({ value: 1 });
  });

  it('should omit nested values whose toJSON returns undefined (with directAccess)', async () => {
    const empty = { toJSON: () => undefined };
    Parse.Cloud.define('returnUndefinedToJSON', () => ({ a: 1, b: empty, list: [1, empty] }));
    const res = await RESTController.request('POST', '/functions/returnUndefinedToJSON', {});
    expect(res.result).toEqual({ a: 1, list: [1, null] });
    expect(Object.hasOwnProperty.call(res.result, 'b')).toBe(false);
  });

  it('should reject instead of hanging when a body cannot be normalized (with directAccess)', async () => {
    const body = {
      bad: {
        toJSON() {
          throw new Error('cannot serialize');
        },
      },
    };
    await expectAsync(
      RESTController.request('POST', '/classes/BadBodyObject', body)
    ).toBeRejectedWithError('cannot serialize');
  });

  it('should reject instead of hanging when a response cannot be normalized (with directAccess)', async () => {
    Parse.Cloud.define('returnThrowingToJSON', () => ({
      bad: {
        toJSON() {
          throw new Error('cannot serialize response');
        },
      },
    }));
    await expectAsync(
      RESTController.request('POST', '/functions/returnThrowingToJSON', {})
    ).toBeRejectedWithError('cannot serialize response');
  });

  it('should match JSON serialization for symbols and sparse arrays (with directAccess)', async () => {
    Parse.Cloud.define('returnJSONEdgeCases', () => ({
      a: 1,
      sym: Symbol('s'),
      // eslint-disable-next-line no-sparse-arrays
      sparse: [1, , 3],
    }));
    const res = await RESTController.request('POST', '/functions/returnJSONEdgeCases', {});
    expect(res.result).toEqual({ a: 1, sparse: [1, null, 3] });
    expect(Object.hasOwnProperty.call(res.result, 'sym')).toBe(false);
    expect(1 in res.result.sparse).toBe(true);
  });

  it('should store NaN and Infinity as null like HTTP mode (with directAccess)', async () => {
    const { objectId } = await RESTController.request('POST', '/classes/NumberObject', {
      a: 1,
      b: 2,
    });
    await RESTController.request('PUT', `/classes/NumberObject/${objectId}`, {
      a: NaN,
      b: Infinity,
    });
    const obj = await RESTController.request('GET', `/classes/NumberObject/${objectId}`);
    // Mongo returns null; Postgres omits null fields. Either way, not NaN/Infinity.
    expect(obj.a ?? null).toBeNull();
    expect(obj.b ?? null).toBeNull();
  });

  it('should only return enumerable properties of toJSON output, reading each once (with directAccess)', async () => {
    Parse.Cloud.define('returnHiddenToJSON', () => ({
      toJSON() {
        const out = { public: 1 };
        Object.defineProperty(out, 'secret', { value: 'hidden', enumerable: false });
        let reads = 0;
        Object.defineProperty(out, 'once', {
          enumerable: true,
          get() {
            if (++reads > 1) {
              throw new Error('read twice');
            }
            return 'ok';
          },
        });
        return out;
      },
    }));
    const res = await RESTController.request('POST', '/functions/returnHiddenToJSON', {});
    expect(res.result).toEqual({ public: 1, once: 'ok' });
    expect(Object.getOwnPropertyNames(res.result)).toEqual(['public', 'once']);
  });

  it('should read nested properties of toJSON output once (with directAccess)', async () => {
    const readOnce = () => {
      let reads = 0;
      return () => {
        if (++reads > 1) {
          throw new Error('read twice');
        }
        return 'ok';
      };
    };
    Parse.Cloud.define('returnNestedGetterToJSON', () => ({
      toJSON() {
        // The getter comes before the key that starts the copy.
        const obj = {};
        Object.defineProperty(obj, 'once', { enumerable: true, get: readOnce() });
        obj.omitted = undefined;
        const list = [];
        Object.defineProperty(list, 0, { enumerable: true, get: readOnce() });
        list[1] = undefined;
        return { obj, list };
      },
    }));
    const res = await RESTController.request('POST', '/functions/returnNestedGetterToJSON', {});
    expect(res.result).toEqual({ obj: { once: 'ok' }, list: ['ok', null] });
  });

  it('should not visit array elements appended while reading (with directAccess)', async () => {
    Parse.Cloud.define('returnGrowingArray', () => ({
      toJSON() {
        const list = [];
        Object.defineProperty(list, 0, {
          enumerable: true,
          configurable: true,
          get() {
            list.push('appended');
            return 'first';
          },
        });
        list.length = 1;
        return { list };
      },
    }));
    const res = await RESTController.request('POST', '/functions/returnGrowingArray', {});
    expect(res.result.list).toEqual(['first']);
  });

  describe('primitive wrappers returned by toJSON', () => {
    const defineWrappers = name =>
      Parse.Cloud.define(name, () => ({
        num: { toJSON: () => new Number(7) },
        nan: { toJSON: () => new Number(NaN) },
        str: { toJSON: () => new String('text') },
        bool: { toJSON: () => new Boolean(false) },
        boolOverride: { toJSON: () => Object.assign(new Boolean(false), { valueOf: () => true }) },
      }));
    const expected = { num: 7, nan: null, str: 'text', bool: false, boolOverride: false };

    it('are unboxed (with directAccess)', async () => {
      defineWrappers('returnWrappers');
      const res = await RESTController.request('POST', '/functions/returnWrappers', {});
      expect(res.result).toEqual(expected);
    });

    it('are unboxed (without directAccess)', async () => {
      defineWrappers('returnWrappersHTTP');
      const res = await request({
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Parse-Application-Id': Parse.applicationId,
          'X-Parse-Master-Key': Parse.masterKey,
        },
        url: 'http://localhost:8378/1/functions/returnWrappersHTTP',
        body: {},
      });
      expect(res.data.result).toEqual(expected);
    });
  });

  describe('BigInt values returned by toJSON', () => {
    const defineBigInt = (name, value) =>
      Parse.Cloud.define(name, () => ({ toJSON: () => ({ id: value }) }));

    it('are rejected (with directAccess)', async () => {
      defineBigInt('returnBigInt', 1n);
      defineBigInt('returnBoxedBigInt', Object(2n));
      await expectAsync(
        RESTController.request('POST', '/functions/returnBigInt', {})
      ).toBeRejectedWithError(TypeError);
      await expectAsync(
        RESTController.request('POST', '/functions/returnBoxedBigInt', {})
      ).toBeRejectedWithError(TypeError);
    });

    it('are rejected (without directAccess)', async () => {
      defineBigInt('returnBigIntHTTP', 1n);
      await expectAsync(
        request({
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Parse-Application-Id': Parse.applicationId,
            'X-Parse-Master-Key': Parse.masterKey,
          },
          url: 'http://localhost:8378/1/functions/returnBigIntHTTP',
          body: {},
        })
      ).toBeRejected();
    });
  });

  it('should call toJSON on function values (with directAccess)', async () => {
    Parse.Cloud.define('returnFunctionToJSON', () => ({
      kept: Object.assign(function () {}, { toJSON: () => 7 }),
      dropped: function () {},
    }));
    const res = await RESTController.request('POST', '/functions/returnFunctionToJSON', {});
    expect(res.result).toEqual({ kept: 7 });
  });

  it('should call toJSON on function values (without directAccess)', async () => {
    Parse.Cloud.define('returnFunctionToJSONHTTP', () => ({
      kept: Object.assign(function () {}, { toJSON: () => 7 }),
      dropped: function () {},
    }));
    const res = await request({
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Parse-Application-Id': Parse.applicationId,
        'X-Parse-Master-Key': Parse.masterKey,
      },
      url: 'http://localhost:8378/1/functions/returnFunctionToJSONHTTP',
      body: {},
    });
    expect(res.data.result).toEqual({ kept: 7 });
  });

  it('should pass the normalized body to the HTTP fallback (with directAccess)', async () => {
    const SDKRESTController = require('parse/lib/node/RESTController').default;
    const spy = spyOn(SDKRESTController, 'request').and.resolveTo({ ok: true });
    let calls = 0;
    const body = {
      value: {
        toJSON() {
          return { sequence: ++calls };
        },
      },
      absent: undefined,
    };
    const res = await RESTController.request('POST', '/notALocalRoute', body);
    expect(res).toEqual({ ok: true });
    expect(calls).toBe(1);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.calls.argsFor(0)[2]).toEqual({ value: { sequence: 1 } });
  });

  it('should normalize a transactional batch once across retries (with directAccess)', async () => {
    // Config.get() creates a new DatabaseController per call, so mock the prototype.
    const DatabaseController = require('../lib/Controllers/DatabaseController');
    const createSession = spyOn(
      DatabaseController.prototype,
      'createTransactionalSession'
    ).and.resolveTo();
    spyOn(DatabaseController.prototype, 'abortTransactionalSession').and.resolveTo();
    spyOn(DatabaseController.prototype, 'commitTransactionalSession').and.resolveTo();
    const routed = [];
    Parse.Cloud.beforeSave('BatchRetryObject', req => {
      routed.push([req.object.get('sequence'), req.object.get('counter')]);
      if (routed.length === 1) {
        throw new Parse.Error(251, 'retry transaction');
      }
    });
    let toJSONCalls = 0;
    let getterReads = 0;
    // The getter comes first, so a lazy copy started by `sequence` would re-read it.
    const body = {
      get counter() {
        return ++getterReads;
      },
      sequence: { toJSON: () => ++toJSONCalls },
    };
    await RESTController.request('POST', 'batch', {
      transaction: true,
      requests: [{ method: 'POST', path: '/classes/BatchRetryObject', body }],
    });
    expect(createSession).toHaveBeenCalledTimes(2);
    expect(toJSONCalls).toBe(1);
    expect(getterReads).toBe(1);
    expect(routed).toEqual([
      [1, 1],
      [1, 1],
    ]);
  });

  it('should read a toJSON getter once (with directAccess)', async () => {
    Parse.Cloud.define('returnToJSONGetter', () => ({
      toJSON() {
        let reads = 0;
        const child = {};
        Object.defineProperty(child, 'toJSON', {
          enumerable: false,
          get() {
            if (++reads > 1) {
              throw new Error('toJSON read twice');
            }
            return () => 7;
          },
        });
        return { child };
      },
    }));
    const res = await RESTController.request('POST', '/functions/returnToJSONGetter', {});
    expect(res.result).toEqual({ child: 7 });
  });

  it('should call toJSON with a shadowed call property (with directAccess)', async () => {
    Parse.Cloud.define('returnShadowedCallToJSON', () => ({
      toJSON: Object.assign(() => ({ value: 7 }), { call: null }),
    }));
    const res = await RESTController.request('POST', '/functions/returnShadowedCallToJSON', {});
    expect(res.result).toEqual({ value: 7 });
  });

  describe('raw JSON values returned by toJSON', () => {
    const defineRawJSON = name =>
      Parse.Cloud.define(name, () => ({
        toJSON: () => ({ amount: JSON.rawJSON('7'), label: JSON.rawJSON('"x"') }),
      }));

    beforeEach(() => {
      if (typeof JSON.rawJSON !== 'function') {
        pending('JSON.rawJSON is not available in this Node.js version');
      }
    });

    it('are unwrapped (with directAccess)', async () => {
      defineRawJSON('returnRawJSON');
      const res = await RESTController.request('POST', '/functions/returnRawJSON', {});
      expect(res.result).toEqual({ amount: 7, label: 'x' });
    });

    it('are unwrapped (without directAccess)', async () => {
      defineRawJSON('returnRawJSONHTTP');
      const res = await request({
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Parse-Application-Id': Parse.applicationId,
          'X-Parse-Master-Key': Parse.masterKey,
        },
        url: 'http://localhost:8378/1/functions/returnRawJSONHTTP',
        body: {},
      });
      expect(res.data.result).toEqual({ amount: 7, label: 'x' });
    });
  });

  it('should call toJSON once for GET requests (with directAccess)', async () => {
    let calls = 0;
    const where = {
      toJSON() {
        calls++;
        return {};
      },
    };
    await RESTController.request('GET', '/classes/ToJSONOnceObject', { where });
    expect(calls).toBe(1);
  });

  it('should reject a nested __proto__ key in the body (with directAccess)', async () => {
    const body = JSON.parse('{"nested": {"__proto__": {"polluted": true}}}');
    // An undefined key after __proto__ forces the copy path to carry __proto__ over.
    body.nested.after = undefined;
    await expectAsync(
      RESTController.request('POST', '/classes/ProtoObject', body)
    ).toBeRejectedWith(jasmine.objectContaining({ code: Parse.Error.INVALID_KEY_NAME }));
    expect(Object.prototype.polluted).toBeUndefined();
  });

  it('ensures sessionTokens are properly handled', async () => {
    const user = await Parse.User.signUp('user', 'pass');
    const sessionToken = user.getSessionToken();
    const res = await RESTController.request('GET', '/users/me', undefined, {
      sessionToken,
    });
    // Result is in JSON format
    expect(res.objectId).toEqual(user.id);
  });

  it('ensures masterKey is properly handled', async () => {
    const user = await Parse.User.signUp('user', 'pass');
    const userId = user.id;
    await Parse.User.logOut();
    const res = await RESTController.request('GET', '/classes/_User', undefined, {
      useMasterKey: true,
    });
    expect(res.results.length).toBe(1);
    expect(res.results[0].objectId).toEqual(userId);
  });

  it('ensures no user is created when passing an empty username', async () => {
    try {
      await RESTController.request('POST', '/classes/_User', {
        username: '',
        password: 'world',
      });
      fail('Success callback should not be called when passing an empty username.');
    } catch (err) {
      expect(err.code).toBe(Parse.Error.USERNAME_MISSING);
      expect(err.message).toBe('bad or missing username');
    }
  });

  it('ensures no user is created when passing an empty password', async () => {
    try {
      await RESTController.request('POST', '/classes/_User', {
        username: 'hello',
        password: '',
      });
      fail('Success callback should not be called when passing an empty password.');
    } catch (err) {
      expect(err.code).toBe(Parse.Error.PASSWORD_MISSING);
      expect(err.message).toBe('password is required');
    }
  });

  it('ensures no session token is created on creating users', async () => {
    const user = await RESTController.request('POST', '/classes/_User', {
      username: 'hello',
      password: 'world',
    });
    expect(user.sessionToken).toBeUndefined();
    const query = new Parse.Query('_Session');
    const sessions = await query.find({ useMasterKey: true });
    expect(sessions.length).toBe(0);
  });

  it('ensures a session token is created when passing installationId != cloud', async () => {
    const user = await RESTController.request(
      'POST',
      '/classes/_User',
      { username: 'hello', password: 'world' },
      { installationId: 'my-installation' }
    );
    expect(user.sessionToken).not.toBeUndefined();
    const query = new Parse.Query('_Session');
    const sessions = await query.find({ useMasterKey: true });
    expect(sessions.length).toBe(1);
    expect(sessions[0].get('installationId')).toBe('my-installation');
  });

  it('ensures logIn is saved with installationId', async () => {
    const installationId = 'installation123';
    const user = await RESTController.request(
      'POST',
      '/classes/_User',
      { username: 'hello', password: 'world' },
      { installationId }
    );
    expect(user.sessionToken).not.toBeUndefined();
    const query = new Parse.Query('_Session');
    let sessions = await query.find({ useMasterKey: true });

    expect(sessions.length).toBe(1);
    expect(sessions[0].get('installationId')).toBe(installationId);
    expect(sessions[0].get('sessionToken')).toBe(user.sessionToken);

    const loggedUser = await RESTController.request(
      'POST',
      '/login',
      { username: 'hello', password: 'world' },
      { installationId }
    );
    expect(loggedUser.sessionToken).not.toBeUndefined();
    sessions = await query.find({ useMasterKey: true });

    // Should clean up old sessions with this installationId
    expect(sessions.length).toBe(1);
    expect(sessions[0].get('installationId')).toBe(installationId);
    expect(sessions[0].get('sessionToken')).toBe(loggedUser.sessionToken);
  });

  it('returns a statusId when running jobs', async () => {
    Parse.Cloud.job('CloudJob', () => {
      return 'Cloud job completed';
    });
    const res = await RESTController.request(
      'POST',
      '/jobs/CloudJob',
      {},
      { useMasterKey: true, returnStatus: true }
    );
    const jobStatusId = res._headers['X-Parse-Job-Status-Id'];
    expect(jobStatusId).toBeDefined();
    const result = await Parse.Cloud.getJobStatus(jobStatusId);
    expect(result.id).toBe(jobStatusId);
  });

  it('returns a statusId when running push notifications', async () => {
    const payload = {
      data: { alert: 'We return status!' },
      where: { deviceType: 'ios' },
    };
    const res = await RESTController.request('POST', '/push', payload, {
      useMasterKey: true,
      returnStatus: true,
    });
    const pushStatusId = res._headers['X-Parse-Push-Status-Id'];
    expect(pushStatusId).toBeDefined();

    const result = await Parse.Push.getPushStatus(pushStatusId);
    expect(result.id).toBe(pushStatusId);
  });

  it('returns a statusId when running batch push notifications', async () => {
    const payload = {
      data: { alert: 'We return status!' },
      where: { deviceType: 'ios' },
    };
    const res = await RESTController.request(
      'POST',
      'batch',
      {
        requests: [
          {
            method: 'POST',
            path: '/push',
            body: payload,
          },
        ],
      },
      {
        useMasterKey: true,
        returnStatus: true,
      }
    );
    const pushStatusId = res[0]._headers['X-Parse-Push-Status-Id'];
    expect(pushStatusId).toBeDefined();

    const result = await Parse.Push.getPushStatus(pushStatusId);
    expect(result.id).toBe(pushStatusId);
  });

  it('should strip undefined values from GET query params with directAccess', async () => {
    let capturedWhere;
    Parse.Cloud.beforeFind('QueryStripObject', req => {
      capturedWhere = req.query.toJSON().where;
    });

    const uniqueValue = `directAccess_${Date.now()}`;
    await RESTController.request('POST', '/classes/QueryStripObject', {
      presentField: uniqueValue,
      absentField: undefined,
    });

    // If undefined values in "where" are not stripped, they would become null
    // and the query would filter for absentField: null, failing to match the object.
    const getRes = await RESTController.request('GET', '/classes/QueryStripObject', {
      where: { presentField: uniqueValue, absentField: undefined },
    });

    expect(getRes.results.length).toBe(1);
    expect(getRes.results[0].presentField).toBe(uniqueValue);
    expect(capturedWhere.presentField).toBe(uniqueValue);
    expect('absentField' in capturedWhere).toBe(false);
  });

  it('should strip undefined values from GET query params without directAccess (HTTP mode)', async () => {
    let capturedWhere;
    Parse.Cloud.beforeFind('QueryStripObjectHTTP', req => {
      capturedWhere = req.query.toJSON().where;
    });

    const serverURL = 'http://localhost:8378/1';
    const headers = {
      'Content-Type': 'application/json',
      'X-Parse-Application-Id': Parse.applicationId,
      'X-Parse-Master-Key': Parse.masterKey,
    };
    const uniqueValue = `httpMode_${Date.now()}`;

    await request({
      method: 'POST',
      headers,
      url: `${serverURL}/classes/QueryStripObjectHTTP`,
      body: { presentField: uniqueValue, absentField: undefined },
    });

    // In HTTP mode, JSON.stringify naturally strips undefined values from the where clause.
    const getRes = await request({
      method: 'GET',
      headers,
      url: `${serverURL}/classes/QueryStripObjectHTTP?where=${encodeURIComponent(JSON.stringify({ presentField: uniqueValue, absentField: undefined }))}`,
    });

    expect(getRes.data.results.length).toBe(1);
    expect(getRes.data.results[0].presentField).toBe(uniqueValue);
    expect(capturedWhere.presentField).toBe(uniqueValue);
    expect('absentField' in capturedWhere).toBe(false);
  });

  it('should not convert undefined values to null on update with directAccess', async () => {
    const createRes = await RESTController.request('POST', '/classes/MyObject', {
      presentField: 'hello',
    });
    expect(createRes.objectId).toBeDefined();

    await RESTController.request('PUT', `/classes/MyObject/${createRes.objectId}`, {
      presentField: 'updated',
      absentField: undefined,
      nested: { absentField: undefined, presentField: 'value' },
    });

    const getRes = await RESTController.request('GET', `/classes/MyObject/${createRes.objectId}`);

    expect(getRes.presentField).toBe('updated');
    expect(getRes.absentField).toBeUndefined();
    expect('absentField' in getRes).toBe(false);
    expect(getRes.nested).toBeDefined();
    expect(getRes.nested.presentField).toBe('value');
    expect('absentField' in getRes.nested).toBe(false);
  });

  it('should not convert undefined values to null on create with directAccess', async () => {
    const createRes = await RESTController.request('POST', '/classes/MyObject', {
      presentField: 'hello',
      absentField: undefined,
    });
    expect(createRes.objectId).toBeDefined();

    const getRes = await RESTController.request('GET', `/classes/MyObject/${createRes.objectId}`);

    expect(getRes.presentField).toBe('hello');
    expect(getRes.absentField).toBeUndefined();
    expect('absentField' in getRes).toBe(false);
  });

  it('should not throw when request body is frozen (directAccess)', async () => {
    const createRes = await RESTController.request('POST', '/classes/MyObject', {
      presentField: 'hello',
    });
    expect(createRes.objectId).toBeDefined();

    const body = Object.freeze({
      presentField: 'updated',
      absentField: undefined,
      nested: Object.freeze({ absentField: undefined, presentField: 'value' }),
      arrayWithUndefined: Object.freeze([1, undefined, 3]),
    });

    await RESTController.request('PUT', `/classes/MyObject/${createRes.objectId}`, body);

    const getRes = await RESTController.request('GET', `/classes/MyObject/${createRes.objectId}`);

    expect(getRes.presentField).toBe('updated');
    expect('absentField' in getRes).toBe(false);
    expect(getRes.nested.presentField).toBe('value');
    expect('absentField' in getRes.nested).toBe(false);
    expect(getRes.arrayWithUndefined).toEqual([1, null, 3]);
  });

  it('should not convert undefined values to null on update without directAccess (HTTP mode)', async () => {
    const serverURL = 'http://localhost:8378/1';
    const headers = {
      'Content-Type': 'application/json',
      'X-Parse-Application-Id': Parse.applicationId,
      'X-Parse-Master-Key': Parse.masterKey,
    };

    const createRes = await request({
      method: 'POST',
      headers,
      url: `${serverURL}/classes/MyObject`,
      body: { presentField: 'hello' },
    });
    expect(createRes.data.objectId).toBeDefined();

    await request({
      method: 'PUT',
      headers,
      url: `${serverURL}/classes/MyObject/${createRes.data.objectId}`,
      body: {
        presentField: 'updated',
        absentField: undefined,
        nested: { absentField: undefined, presentField: 'value' },
      },
    });

    const getRes = await request({
      method: 'GET',
      headers,
      url: `${serverURL}/classes/MyObject/${createRes.data.objectId}`,
    });

    expect(getRes.data.presentField).toBe('updated');
    expect(getRes.data.absentField).toBeUndefined();
    expect('absentField' in getRes.data).toBe(false);
    expect(getRes.data.nested).toBeDefined();
    expect(getRes.data.nested.presentField).toBe('value');
    expect('absentField' in getRes.data.nested).toBe(false);
  });

  it('should not convert undefined values to null on create without directAccess (HTTP mode)', async () => {
    const serverURL = 'http://localhost:8378/1';
    const headers = {
      'Content-Type': 'application/json',
      'X-Parse-Application-Id': Parse.applicationId,
      'X-Parse-Master-Key': Parse.masterKey,
    };

    const createRes = await request({
      method: 'POST',
      headers,
      url: `${serverURL}/classes/MyObject`,
      body: { presentField: 'hello', absentField: undefined },
    });
    expect(createRes.data.objectId).toBeDefined();

    const getRes = await request({
      method: 'GET',
      headers,
      url: `${serverURL}/classes/MyObject/${createRes.data.objectId}`,
    });

    expect(getRes.data.presentField).toBe('hello');
    expect(getRes.data.absentField).toBeUndefined();
    expect('absentField' in getRes.data).toBe(false);
  });

  it('handles an object ID without alphanumeric characters', async () => {
    await reconfigureServer({ allowCustomObjectId: true });
    await RESTController.request('POST', '/classes/TestObject', { objectId: '-', key: 'value' });
    const res = await RESTController.request('GET', '/classes/TestObject/-');
    expect(res.objectId).toBe('-');
    expect(res.key).toBe('value');
  });
});
