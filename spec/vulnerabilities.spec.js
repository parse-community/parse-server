const http = require('http');
const express = require('express');
const fetch = (...args) =>
  import('node-fetch').then(({ default: fetch }) => {
    const [url, options = {}] = args;
    return fetch(url, { agent: new http.Agent({ keepAlive: false }), ...options });
  });
const ws = require('ws');
const request = require('../lib/request');
const Config = require('../lib/Config');
const { ParseGraphQLServer } = require('../lib/GraphQL/ParseGraphQLServer');

describe('Vulnerabilities', () => {
  describe('(GHSA-8xq9-g7ch-35hg) Custom object ID allows to acquire role privilege', () => {
    beforeAll(async () => {
      await reconfigureServer({ allowCustomObjectId: true });
      Parse.allowCustomObjectId = true;
    });

    afterAll(async () => {
      await reconfigureServer({ allowCustomObjectId: false });
      Parse.allowCustomObjectId = false;
    });

    it('denies user creation with poisoned object ID', async () => {
      const logger = require('../lib/logger').default;
      const loggerErrorSpy = spyOn(logger, 'error').and.callThrough();
      loggerErrorSpy.calls.reset();
      await expectAsync(
        new Parse.User({ id: 'role:a', username: 'a', password: '123' }).save()
      ).toBeRejectedWith(new Parse.Error(Parse.Error.OPERATION_FORBIDDEN, 'Permission denied'));
      expect(loggerErrorSpy).toHaveBeenCalledWith('Sanitized error:', jasmine.stringContaining("Invalid object ID."));
    });

    describe('existing sessions for users with poisoned object ID', () => {
      /** @type {Parse.User} */
      let poisonedUser;
      /** @type {Parse.User} */
      let innocentUser;

      beforeAll(async () => {
        const parseServer = await global.reconfigureServer();
        const databaseController = parseServer.config.databaseController;
        [poisonedUser, innocentUser] = await Promise.all(
          ['role:abc', 'abc'].map(async id => {
            // Create the users directly on the db to bypass the user creation check
            await databaseController.create('_User', { objectId: id });
            // Use the master key to create a session for them to bypass the session check
            return Parse.User.loginAs(id);
          })
        );
      });

      it('refuses session token of user with poisoned object ID', async () => {
        await expectAsync(
          new Parse.Query(Parse.User).find({ sessionToken: poisonedUser.getSessionToken() })
        ).toBeRejectedWith(new Parse.Error(Parse.Error.INTERNAL_SERVER_ERROR, 'Invalid object ID.'));
        await new Parse.Query(Parse.User).find({ sessionToken: innocentUser.getSessionToken() });
      });

    });

    describe('legacy session upgrade for user with poisoned object ID', () => {
      // Legacy session tokens (_session_token on _User) are a MongoDB-only legacy feature
      it_only_db('mongo')('refuses legacy session upgrade for user with poisoned object ID', async () => {
        const parseServer = await global.reconfigureServer();
        const databaseController = parseServer.config.databaseController;
        const poisonedId = 'role:legacy';
        const legacyToken = 'legacy-poisoned-token';
        // Create user with poisoned ID and legacy session token directly in DB
        await databaseController.create('_User', {
          objectId: poisonedId,
          _session_token: legacyToken,
        });
        await expectAsync(
          request({
            method: 'POST',
            url: 'http://localhost:8378/1/upgradeToRevocableSession',
            headers: {
              'Content-Type': 'application/json',
              'X-Parse-Application-Id': 'test',
              'X-Parse-REST-API-Key': 'rest',
              'X-Parse-Session-Token': legacyToken,
            },
            body: JSON.stringify({}),
          })
        ).toBeRejected();
      });
    });
  });

  describe('Object prototype pollution', () => {
    it('denies object prototype to be polluted with keyword "constructor"', async () => {
      const headers = {
        'Content-Type': 'application/json',
        'X-Parse-Application-Id': 'test',
        'X-Parse-REST-API-Key': 'rest',
      };
      const response = await request({
        headers: headers,
        method: 'POST',
        url: 'http://localhost:8378/1/classes/PP',
        body: JSON.stringify({
          obj: {
            constructor: {
              prototype: {
                dummy: 0,
              },
            },
          },
        }),
      }).catch(e => e);
      expect(response.status).toBe(400);
      const text = JSON.parse(response.text);
      expect(text.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(text.error).toBe('Prohibited keyword in request data: {"key":"constructor"}.');
      expect(Object.prototype.dummy).toBeUndefined();
    });

    it('denies object prototype to be polluted with keypath string "constructor"', async () => {
      const headers = {
        'Content-Type': 'application/json',
        'X-Parse-Application-Id': 'test',
        'X-Parse-REST-API-Key': 'rest',
      };
      const objResponse = await request({
        headers: headers,
        method: 'POST',
        url: 'http://localhost:8378/1/classes/PP',
        body: JSON.stringify({
          obj: {},
        }),
      }).catch(e => e);
      const pollResponse = await request({
        headers: headers,
        method: 'PUT',
        url: `http://localhost:8378/1/classes/PP/${objResponse.data.objectId}`,
        body: JSON.stringify({
          'obj.constructor.prototype.dummy': {
            __op: 'Increment',
            amount: 1,
          },
        }),
      }).catch(e => e);
      expect(Object.prototype.dummy).toBeUndefined();
      expect(pollResponse.status).toBe(400);
      const text = JSON.parse(pollResponse.text);
      expect(text.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(text.error).toBe('Prohibited keyword in request data: {"key":"constructor"}.');
      expect(Object.prototype.dummy).toBeUndefined();
    });

    it('denies object prototype to be polluted with keyword "__proto__"', async () => {
      const headers = {
        'Content-Type': 'application/json',
        'X-Parse-Application-Id': 'test',
        'X-Parse-REST-API-Key': 'rest',
      };
      const response = await request({
        headers: headers,
        method: 'POST',
        url: 'http://localhost:8378/1/classes/PP',
        body: JSON.stringify({ 'obj.__proto__.dummy': 0 }),
      }).catch(e => e);
      expect(response.status).toBe(400);
      const text = JSON.parse(response.text);
      expect(text.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(text.error).toBe('Prohibited keyword in request data: {"key":"__proto__"}.');
      expect(Object.prototype.dummy).toBeUndefined();
    });
  });

  describe('(GHSA-5j86-7r7m-p8h6) Cloud function name prototype chain bypass', () => {
    const headers = {
      'Content-Type': 'application/json',
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
    };

    it('rejects "constructor" as cloud function name', async () => {
      const response = await request({
        headers,
        method: 'POST',
        url: 'http://localhost:8378/1/functions/constructor',
        body: JSON.stringify({}),
      }).catch(e => e);
      expect(response.status).toBe(400);
      const text = JSON.parse(response.text);
      expect(text.code).toBe(Parse.Error.SCRIPT_FAILED);
      expect(text.error).toContain('Invalid function');
    });

    it('rejects "toString" as cloud function name', async () => {
      const response = await request({
        headers,
        method: 'POST',
        url: 'http://localhost:8378/1/functions/toString',
        body: JSON.stringify({}),
      }).catch(e => e);
      expect(response.status).toBe(400);
      const text = JSON.parse(response.text);
      expect(text.code).toBe(Parse.Error.SCRIPT_FAILED);
      expect(text.error).toContain('Invalid function');
    });

    it('rejects "valueOf" as cloud function name', async () => {
      const response = await request({
        headers,
        method: 'POST',
        url: 'http://localhost:8378/1/functions/valueOf',
        body: JSON.stringify({}),
      }).catch(e => e);
      expect(response.status).toBe(400);
      const text = JSON.parse(response.text);
      expect(text.code).toBe(Parse.Error.SCRIPT_FAILED);
      expect(text.error).toContain('Invalid function');
    });

    it('rejects "hasOwnProperty" as cloud function name', async () => {
      const response = await request({
        headers,
        method: 'POST',
        url: 'http://localhost:8378/1/functions/hasOwnProperty',
        body: JSON.stringify({}),
      }).catch(e => e);
      expect(response.status).toBe(400);
      const text = JSON.parse(response.text);
      expect(text.code).toBe(Parse.Error.SCRIPT_FAILED);
      expect(text.error).toContain('Invalid function');
    });

    it('rejects "__proto__.toString" as cloud function name', async () => {
      const response = await request({
        headers,
        method: 'POST',
        url: 'http://localhost:8378/1/functions/__proto__.toString',
        body: JSON.stringify({}),
      }).catch(e => e);
      expect(response.status).toBe(400);
      const text = JSON.parse(response.text);
      expect(text.code).toBe(Parse.Error.SCRIPT_FAILED);
      expect(text.error).toContain('Invalid function');
    });

    it('still executes a legitimately defined cloud function', async () => {
      Parse.Cloud.define('legitimateFunction', () => 'hello');
      const response = await request({
        headers,
        method: 'POST',
        url: 'http://localhost:8378/1/functions/legitimateFunction',
        body: JSON.stringify({}),
      });
      expect(response.status).toBe(200);
      expect(JSON.parse(response.text).result).toBe('hello');
    });
  });

  describe('(GHSA-4263-jgmp-7pf4) Cloud function prototype chain dispatch via registered function', () => {
    const headers = {
      'Content-Type': 'application/json',
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
    };

    beforeEach(() => {
      Parse.Cloud.define('legitimateFunction', () => 'ok');
    });

    it('rejects prototype chain traversal from a registered function name', async () => {
      const response = await request({
        headers,
        method: 'POST',
        url: 'http://localhost:8378/1/functions/legitimateFunction.__proto__.__proto__.constructor',
        body: JSON.stringify({}),
      }).catch(e => e);
      expect(response.status).toBe(400);
      const text = JSON.parse(response.text);
      expect(text.code).toBe(Parse.Error.SCRIPT_FAILED);
      expect(text.error).toContain('Invalid function');
    });

    it('rejects prototype chain traversal via single __proto__ from a registered function', async () => {
      const response = await request({
        headers,
        method: 'POST',
        url: 'http://localhost:8378/1/functions/legitimateFunction.__proto__.constructor',
        body: JSON.stringify({}),
      }).catch(e => e);
      expect(response.status).toBe(400);
      const text = JSON.parse(response.text);
      expect(text.code).toBe(Parse.Error.SCRIPT_FAILED);
      expect(text.error).toContain('Invalid function');
    });

    it('does not crash the server when prototype chain traversal is attempted', async () => {
      const maliciousNames = [
        'legitimateFunction.__proto__.__proto__.constructor',
        'legitimateFunction.__proto__.constructor',
        'legitimateFunction.constructor',
        'legitimateFunction.__proto__',
      ];
      for (const name of maliciousNames) {
        const response = await request({
          headers,
          method: 'POST',
          url: `http://localhost:8378/1/functions/${encodeURIComponent(name)}`,
          body: JSON.stringify({}),
        }).catch(e => e);
        expect(response.status).toBe(400);
      }
      // Verify server is still responsive after all attempts
      const healthResponse = await request({
        headers,
        method: 'POST',
        url: 'http://localhost:8378/1/functions/legitimateFunction',
        body: JSON.stringify({}),
      });
      expect(healthResponse.status).toBe(200);
      expect(JSON.parse(healthResponse.text).result).toBe('ok');
    });
  });

  describe('(GHSA-vpj2-qq7w-5qq6) Cloud function validator bypass via prototype.constructor traversal', () => {
    const headers = {
      'Content-Type': 'application/json',
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
    };

    it('rejects prototype.constructor traversal on function keyword handler', async () => {
      Parse.Cloud.define('protectedFn', function () { return 'secret'; }, { requireUser: true });
      const response = await request({
        headers,
        method: 'POST',
        url: 'http://localhost:8378/1/functions/protectedFn.prototype.constructor',
        body: JSON.stringify({}),
      }).catch(e => e);
      expect(response.status).toBe(400);
      const text = JSON.parse(response.text);
      expect(text.code).toBe(Parse.Error.SCRIPT_FAILED);
      expect(text.error).toContain('Invalid function');
    });

    it('rejects prototype traversal without constructor suffix', async () => {
      Parse.Cloud.define('protectedFn2', function () { return 'secret'; }, { requireUser: true });
      const response = await request({
        headers,
        method: 'POST',
        url: 'http://localhost:8378/1/functions/protectedFn2.prototype',
        body: JSON.stringify({}),
      }).catch(e => e);
      expect(response.status).toBe(400);
      const text = JSON.parse(response.text);
      expect(text.code).toBe(Parse.Error.SCRIPT_FAILED);
      expect(text.error).toContain('Invalid function');
    });

    it('enforces validator when calling function normally', async () => {
      Parse.Cloud.define('protectedFn3', function () { return 'secret'; }, { requireUser: true });
      const response = await request({
        headers,
        method: 'POST',
        url: 'http://localhost:8378/1/functions/protectedFn3',
        body: JSON.stringify({}),
      }).catch(e => e);
      expect(response.status).toBe(400);
      const text = JSON.parse(response.text);
      expect(text.code).toBe(Parse.Error.VALIDATION_ERROR);
    });

    it('enforces requireMaster validator against prototype.constructor bypass', async () => {
      Parse.Cloud.define('masterOnlyFn', function () { return 'admin data'; }, { requireMaster: true });
      const response = await request({
        headers,
        method: 'POST',
        url: 'http://localhost:8378/1/functions/masterOnlyFn.prototype.constructor',
        body: JSON.stringify({}),
      }).catch(e => e);
      expect(response.status).toBe(400);
      const text = JSON.parse(response.text);
      expect(text.code).toBe(Parse.Error.SCRIPT_FAILED);
      expect(text.error).toContain('Invalid function');
    });
  });

  describe('(GHSA-3v4q-4q9g-x83q) Prototype pollution via application ID in trigger store', () => {
    const prototypeProperties = ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__'];

    for (const prop of prototypeProperties) {
      it(`rejects "${prop}" as application ID in cloud function call`, async () => {
        const response = await request({
          headers: {
            'Content-Type': 'application/json',
            'X-Parse-Application-Id': prop,
            'X-Parse-REST-API-Key': 'rest',
          },
          method: 'POST',
          url: 'http://localhost:8378/1/functions/testFunction',
          body: JSON.stringify({}),
        }).catch(e => e);
        expect(response.status).toBe(403);
      });

      it(`rejects "${prop}" as application ID with arbitrary API key in cloud function call`, async () => {
        const response = await request({
          headers: {
            'Content-Type': 'application/json',
            'X-Parse-Application-Id': prop,
            'X-Parse-REST-API-Key': 'ANY_KEY',
          },
          method: 'POST',
          url: 'http://localhost:8378/1/functions/testFunction',
          body: JSON.stringify({}),
        }).catch(e => e);
        expect(response.status).toBe(403);
      });

      it(`rejects "${prop}" as application ID in class query`, async () => {
        const response = await request({
          headers: {
            'Content-Type': 'application/json',
            'X-Parse-Application-Id': prop,
            'X-Parse-REST-API-Key': 'rest',
          },
          method: 'GET',
          url: 'http://localhost:8378/1/classes/TestClass',
        }).catch(e => e);
        expect(response.status).toBe(403);
      });
    }
  });

  describe('Request denylist', () => {
    describe('(GHSA-q342-9w2p-57fp) Denylist bypass via sibling nested objects', () => {
      it('denies _bsontype:Code after a sibling nested object', async () => {
        const headers = {
          'Content-Type': 'application/json',
          'X-Parse-Application-Id': 'test',
          'X-Parse-REST-API-Key': 'rest',
        };
        const response = await request({
          headers,
          method: 'POST',
          url: 'http://localhost:8378/1/classes/Bypass',
          body: JSON.stringify({
            obj: {
              metadata: {},
              _bsontype: 'Code',
              code: 'malicious',
            },
          }),
        }).catch(e => e);
        expect(response.status).toBe(400);
        const text = JSON.parse(response.text);
        expect(text.code).toBe(Parse.Error.INVALID_KEY_NAME);
        expect(text.error).toBe(
          'Prohibited keyword in request data: {"key":"_bsontype","value":"Code"}.'
        );
      });

      it('denies _bsontype:Code after a sibling nested array', async () => {
        const headers = {
          'Content-Type': 'application/json',
          'X-Parse-Application-Id': 'test',
          'X-Parse-REST-API-Key': 'rest',
        };
        const response = await request({
          headers,
          method: 'POST',
          url: 'http://localhost:8378/1/classes/Bypass',
          body: JSON.stringify({
            obj: {
              tags: ['safe'],
              _bsontype: 'Code',
              code: 'malicious',
            },
          }),
        }).catch(e => e);
        expect(response.status).toBe(400);
        const text = JSON.parse(response.text);
        expect(text.code).toBe(Parse.Error.INVALID_KEY_NAME);
        expect(text.error).toBe(
          'Prohibited keyword in request data: {"key":"_bsontype","value":"Code"}.'
        );
      });

      it('denies __proto__ after a sibling nested object', async () => {
        const headers = {
          'Content-Type': 'application/json',
          'X-Parse-Application-Id': 'test',
          'X-Parse-REST-API-Key': 'rest',
        };
        const response = await request({
          headers,
          method: 'POST',
          url: 'http://localhost:8378/1/classes/PP',
          body: JSON.stringify(
            JSON.parse('{"profile": {"name": "alice"}, "__proto__": {"isAdmin": true}}')
          ),
        }).catch(e => e);
        expect(response.status).toBe(400);
        const text = typeof response.data === 'string' ? JSON.parse(response.data) : response.data;
        expect(text.code).toBe(Parse.Error.INVALID_KEY_NAME);
        expect(text.error).toContain('__proto__');
      });

      it('denies constructor after a sibling nested object', async () => {
        const headers = {
          'Content-Type': 'application/json',
          'X-Parse-Application-Id': 'test',
          'X-Parse-REST-API-Key': 'rest',
        };
        const response = await request({
          headers,
          method: 'POST',
          url: 'http://localhost:8378/1/classes/Bypass',
          body: JSON.stringify({
            obj: {
              data: {},
              constructor: { prototype: { polluted: true } },
            },
          }),
        }).catch(e => e);
        expect(response.status).toBe(400);
        const text = JSON.parse(response.text);
        expect(text.code).toBe(Parse.Error.INVALID_KEY_NAME);
        expect(text.error).toBe(
          'Prohibited keyword in request data: {"key":"constructor"}.'
        );
      });

      it('denies _bsontype:Code nested inside a second sibling object', async () => {
        const headers = {
          'Content-Type': 'application/json',
          'X-Parse-Application-Id': 'test',
          'X-Parse-REST-API-Key': 'rest',
        };
        const response = await request({
          headers,
          method: 'POST',
          url: 'http://localhost:8378/1/classes/Bypass',
          body: JSON.stringify({
            field1: { safe: true },
            field2: { _bsontype: 'Code', code: 'malicious' },
          }),
        }).catch(e => e);
        expect(response.status).toBe(400);
        const text = JSON.parse(response.text);
        expect(text.code).toBe(Parse.Error.INVALID_KEY_NAME);
        expect(text.error).toBe(
          'Prohibited keyword in request data: {"key":"_bsontype","value":"Code"}.'
        );
      });

      it('handles circular references without infinite loop', () => {
        const Utils = require('../lib/Utils');
        const obj = { name: 'test', nested: { value: 1 } };
        obj.nested.self = obj;
        expect(Utils.objectContainsKeyValue(obj, 'nonexistent', undefined)).toBe(false);
      });

      it('denies _bsontype:Code in file metadata after a sibling nested object', async () => {
        const str = 'Hello World!';
        const data = [];
        for (let i = 0; i < str.length; i++) {
          data.push(str.charCodeAt(i));
        }
        const file = new Parse.File('hello.txt', data, 'text/plain');
        file.addMetadata('nested', { safe: true });
        file.addMetadata('_bsontype', 'Code');
        file.addMetadata('code', 'malicious');
        await expectAsync(file.save()).toBeRejectedWith(
          new Parse.Error(
            Parse.Error.INVALID_KEY_NAME,
            'Prohibited keyword in request data: {"key":"_bsontype","value":"Code"}.'
          )
        );
      });
    });

    it('denies BSON type code data in write request by default', async () => {
      const headers = {
        'Content-Type': 'application/json',
        'X-Parse-Application-Id': 'test',
        'X-Parse-REST-API-Key': 'rest',
      };
      const params = {
        headers: headers,
        method: 'POST',
        url: 'http://localhost:8378/1/classes/RCE',
        body: JSON.stringify({
          obj: {
            _bsontype: 'Code',
            code: 'delete Object.prototype.evalFunctions',
          },
        }),
      };
      const response = await request(params).catch(e => e);
      expect(response.status).toBe(400);
      const text = JSON.parse(response.text);
      expect(text.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(text.error).toBe(
        'Prohibited keyword in request data: {"key":"_bsontype","value":"Code"}.'
      );
    });

    it('denies expanding existing object with polluted keys', async () => {
      const obj = await new Parse.Object('RCE', { a: { foo: [] } }).save();
      await reconfigureServer({
        requestKeywordDenylist: ['foo'],
      });
      obj.addUnique('a.foo', 'abc');
      await expectAsync(obj.save()).toBeRejectedWith(
        new Parse.Error(Parse.Error.INVALID_KEY_NAME, `Prohibited keyword in request data: "foo".`)
      );
    });

    it('denies creating a cloud trigger with polluted data', async () => {
      Parse.Cloud.beforeSave('TestObject', ({ object }) => {
        object.set('obj', {
          constructor: {
            prototype: {
              dummy: 0,
            },
          },
        });
      });
      // The new Parse SDK handles prototype pollution prevention in .set()
      // so no error is thrown, but the object prototype should not be polluted
      await new Parse.Object('TestObject').save();
      expect(Object.prototype.dummy).toBeUndefined();
    });

    it('denies creating global config with polluted data', async () => {
      const headers = {
        'Content-Type': 'application/json',
        'X-Parse-Application-Id': 'test',
        'X-Parse-Master-Key': 'test',
      };
      const params = {
        method: 'PUT',
        url: 'http://localhost:8378/1/config',
        json: true,
        body: {
          params: {
            welcomeMesssage: 'Welcome to Parse',
            foo: { _bsontype: 'Code', code: 'shell' },
          },
        },
        headers,
      };
      const response = await request(params).catch(e => e);
      expect(response.status).toBe(400);
      const text = JSON.parse(response.text);
      expect(text.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(text.error).toBe(
        'Prohibited keyword in request data: {"key":"_bsontype","value":"Code"}.'
      );
    });

    it('denies direct database write wih prohibited keys', async () => {
      const Config = require('../lib/Config');
      const config = Config.get(Parse.applicationId);
      const user = {
        objectId: '1234567890',
        username: 'hello',
        password: 'pass',
        _session_token: 'abc',
        foo: { _bsontype: 'Code', code: 'shell' },
      };
      await expectAsync(config.database.create('_User', user)).toBeRejectedWith(
        new Parse.Error(
          Parse.Error.INVALID_KEY_NAME,
          'Prohibited keyword in request data: {"key":"_bsontype","value":"Code"}.'
        )
      );
    });

    it('denies direct database update wih prohibited keys', async () => {
      const Config = require('../lib/Config');
      const config = Config.get(Parse.applicationId);
      const user = {
        objectId: '1234567890',
        username: 'hello',
        password: 'pass',
        _session_token: 'abc',
        foo: { _bsontype: 'Code', code: 'shell' },
      };
      await expectAsync(
        config.database.update('_User', { _id: user.objectId }, user)
      ).toBeRejectedWith(
        new Parse.Error(
          Parse.Error.INVALID_KEY_NAME,
          'Prohibited keyword in request data: {"key":"_bsontype","value":"Code"}.'
        )
      );
    });

    it_id('e8b5f1e1-8326-4c70-b5f4-1e8678dfff8d')(it)('denies creating a hook with polluted data', async () => {
      const express = require('express');
      const port = 34567;
      const hookServerURL = 'http://localhost:' + port;
      const app = express();
      app.use(express.json({ type: '*/*' }));
      const server = await new Promise(resolve => {
        const res = app.listen(port, undefined, () => resolve(res));
      });
      app.post('/BeforeSave', function (req, res) {
        const object = Parse.Object.fromJSON(req.body.object);
        object.set('hello', 'world');
        object.set('obj', {
          constructor: {
            prototype: {
              dummy: 0,
            },
          },
        });
        res.json({ success: object });
      });
      await Parse.Hooks.createTrigger('TestObject', 'beforeSave', hookServerURL + '/BeforeSave');
      // The new Parse SDK handles prototype pollution prevention in .set()
      // so no error is thrown, but the object prototype should not be polluted
      await new Parse.Object('TestObject').save();
      expect(Object.prototype.dummy).toBeUndefined();
      await new Promise(resolve => server.close(resolve));
    });

    it('denies write request with custom denylist of key/value', async () => {
      await reconfigureServer({
        requestKeywordDenylist: [{ key: 'a[K]ey', value: 'aValue[123]*' }],
      });
      const headers = {
        'Content-Type': 'application/json',
        'X-Parse-Application-Id': 'test',
        'X-Parse-REST-API-Key': 'rest',
      };
      const params = {
        headers: headers,
        method: 'POST',
        url: 'http://localhost:8378/1/classes/RCE',
        body: JSON.stringify({
          obj: {
            aKey: 'aValue321',
            code: 'delete Object.prototype.evalFunctions',
          },
        }),
      };
      const response = await request(params).catch(e => e);
      expect(response.status).toBe(400);
      const text = JSON.parse(response.text);
      expect(text.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(text.error).toBe(
        'Prohibited keyword in request data: {"key":"a[K]ey","value":"aValue[123]*"}.'
      );
    });

    it('denies write request with custom denylist of nested key/value', async () => {
      await reconfigureServer({
        requestKeywordDenylist: [{ key: 'a[K]ey', value: 'aValue[123]*' }],
      });
      const headers = {
        'Content-Type': 'application/json',
        'X-Parse-Application-Id': 'test',
        'X-Parse-REST-API-Key': 'rest',
      };
      const params = {
        headers: headers,
        method: 'POST',
        url: 'http://localhost:8378/1/classes/RCE',
        body: JSON.stringify({
          obj: {
            nested: {
              aKey: 'aValue321',
              code: 'delete Object.prototype.evalFunctions',
            },
          },
        }),
      };
      const response = await request(params).catch(e => e);
      expect(response.status).toBe(400);
      const text = JSON.parse(response.text);
      expect(text.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(text.error).toBe(
        'Prohibited keyword in request data: {"key":"a[K]ey","value":"aValue[123]*"}.'
      );
    });

    it('denies write request with custom denylist of key/value in array', async () => {
      await reconfigureServer({
        requestKeywordDenylist: [{ key: 'a[K]ey', value: 'aValue[123]*' }],
      });
      const headers = {
        'Content-Type': 'application/json',
        'X-Parse-Application-Id': 'test',
        'X-Parse-REST-API-Key': 'rest',
      };
      const params = {
        headers: headers,
        method: 'POST',
        url: 'http://localhost:8378/1/classes/RCE',
        body: JSON.stringify({
          obj: [
            {
              aKey: 'aValue321',
              code: 'delete Object.prototype.evalFunctions',
            },
          ],
        }),
      };
      const response = await request(params).catch(e => e);
      expect(response.status).toBe(400);
      const text = JSON.parse(response.text);
      expect(text.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(text.error).toBe(
        'Prohibited keyword in request data: {"key":"a[K]ey","value":"aValue[123]*"}.'
      );
    });

    it('denies write request with custom denylist of key', async () => {
      await reconfigureServer({
        requestKeywordDenylist: [{ key: 'a[K]ey' }],
      });
      const headers = {
        'Content-Type': 'application/json',
        'X-Parse-Application-Id': 'test',
        'X-Parse-REST-API-Key': 'rest',
      };
      const params = {
        headers: headers,
        method: 'POST',
        url: 'http://localhost:8378/1/classes/RCE',
        body: JSON.stringify({
          obj: {
            aKey: 'aValue321',
            code: 'delete Object.prototype.evalFunctions',
          },
        }),
      };
      const response = await request(params).catch(e => e);
      expect(response.status).toBe(400);
      const text = JSON.parse(response.text);
      expect(text.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(text.error).toBe('Prohibited keyword in request data: {"key":"a[K]ey"}.');
    });

    it('denies write request with custom denylist of value', async () => {
      await reconfigureServer({
        requestKeywordDenylist: [{ value: 'aValue[123]*' }],
      });
      const headers = {
        'Content-Type': 'application/json',
        'X-Parse-Application-Id': 'test',
        'X-Parse-REST-API-Key': 'rest',
      };
      const params = {
        headers: headers,
        method: 'POST',
        url: 'http://localhost:8378/1/classes/RCE',
        body: JSON.stringify({
          obj: {
            aKey: 'aValue321',
            code: 'delete Object.prototype.evalFunctions',
          },
        }),
      };
      const response = await request(params).catch(e => e);
      expect(response.status).toBe(400);
      const text = JSON.parse(response.text);
      expect(text.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(text.error).toBe('Prohibited keyword in request data: {"value":"aValue[123]*"}.');
    });

    it('denies BSON type code data in file metadata', async () => {
      const str = 'Hello World!';
      const data = [];
      for (let i = 0; i < str.length; i++) {
        data.push(str.charCodeAt(i));
      }
      const file = new Parse.File('hello.txt', data, 'text/plain');
      file.addMetadata('obj', {
        _bsontype: 'Code',
        code: 'delete Object.prototype.evalFunctions',
      });
      await expectAsync(file.save()).toBeRejectedWith(
        new Parse.Error(
          Parse.Error.INVALID_KEY_NAME,
          `Prohibited keyword in request data: {"key":"_bsontype","value":"Code"}.`
        )
      );
    });

    it('denies BSON type code data in file tags', async () => {
      const str = 'Hello World!';
      const data = [];
      for (let i = 0; i < str.length; i++) {
        data.push(str.charCodeAt(i));
      }
      const file = new Parse.File('hello.txt', data, 'text/plain');
      file.addTag('obj', {
        _bsontype: 'Code',
        code: 'delete Object.prototype.evalFunctions',
      });
      await expectAsync(file.save()).toBeRejectedWith(
        new Parse.Error(
          Parse.Error.INVALID_KEY_NAME,
          `Prohibited keyword in request data: {"key":"_bsontype","value":"Code"}.`
        )
      );
    });
  });

  describe('Ignore non-matches', () => {
    it('ignores write request that contains only fraction of denied keyword', async () => {
      await reconfigureServer({
        requestKeywordDenylist: [{ key: 'abc' }],
      });
      // Initially saving an object executes the keyword detection in RestWrite.js
      const obj = new TestObject({ a: { b: { c: 0 } } });
      await expectAsync(obj.save()).toBeResolved();
      // Modifying a nested key executes the keyword detection in DatabaseController.js
      obj.increment('a.b.c');
      await expectAsync(obj.save()).toBeResolved();
    });
  });

  describe('(GHSA-mmg8-87c5-jrc2) LiveQuery protected-field guard bypass via array-like $or/$and/$nor', () => {
    const { sleep } = require('../lib/TestUtils');
    let obj;

    beforeEach(async () => {
      Parse.CoreManager.getLiveQueryController().setDefaultLiveQueryClient(null);
      await reconfigureServer({
        liveQuery: { classNames: ['SecretClass'] },
        startLiveQueryServer: true,
        verbose: false,
        silent: true,
      });
      const config = Config.get(Parse.applicationId);
      const schemaController = await config.database.loadSchema();
      await schemaController.addClassIfNotExists(
        'SecretClass',
        { secretObj: { type: 'Object' }, publicField: { type: 'String' } },
      );
      await schemaController.updateClass(
        'SecretClass',
        {},
        {
          find: { '*': true },
          get: { '*': true },
          create: { '*': true },
          update: { '*': true },
          delete: { '*': true },
          addField: {},
          protectedFields: { '*': ['secretObj'] },
        }
      );

      obj = new Parse.Object('SecretClass');
      obj.set('secretObj', { apiKey: 'SENSITIVE_KEY_123', score: 42 });
      obj.set('publicField', 'visible');
      await obj.save(null, { useMasterKey: true });
    });

    afterEach(async () => {
      const client = await Parse.CoreManager.getLiveQueryController().getDefaultLiveQueryClient();
      if (client) {
        await client.close();
      }
    });

    it('should reject subscription with array-like $or containing protected field', async () => {
      const query = new Parse.Query('SecretClass');
      query._where = {
        $or: { '0': { 'secretObj.apiKey': 'SENSITIVE_KEY_123' }, length: 1 },
      };
      await expectAsync(query.subscribe()).toBeRejectedWith(
        jasmine.objectContaining({ code: Parse.Error.INVALID_QUERY })
      );
    });

    it('should reject subscription with array-like $and containing protected field', async () => {
      const query = new Parse.Query('SecretClass');
      query._where = {
        $and: { '0': { 'secretObj.apiKey': 'SENSITIVE_KEY_123' }, '1': { publicField: 'visible' }, length: 2 },
      };
      await expectAsync(query.subscribe()).toBeRejectedWith(
        jasmine.objectContaining({ code: Parse.Error.INVALID_QUERY })
      );
    });

    it('should reject subscription with array-like $nor containing protected field', async () => {
      const query = new Parse.Query('SecretClass');
      query._where = {
        $nor: { '0': { 'secretObj.apiKey': 'SENSITIVE_KEY_123' }, length: 1 },
      };
      await expectAsync(query.subscribe()).toBeRejectedWith(
        jasmine.objectContaining({ code: Parse.Error.INVALID_QUERY })
      );
    });

    it('should reject subscription with array-like $or even on non-protected fields', async () => {
      const query = new Parse.Query('SecretClass');
      query._where = {
        $or: { '0': { publicField: 'visible' }, length: 1 },
      };
      await expectAsync(query.subscribe()).toBeRejectedWith(
        jasmine.objectContaining({ code: Parse.Error.INVALID_QUERY })
      );
    });

    it('should not create oracle via array-like $or bypass on protected fields', async () => {
      const query = new Parse.Query('SecretClass');
      query._where = {
        $or: { '0': { 'secretObj.apiKey': 'SENSITIVE_KEY_123' }, length: 1 },
      };

      // Subscription must be rejected; no event oracle should be possible
      let subscriptionError;
      let subscription;
      try {
        subscription = await query.subscribe();
      } catch (e) {
        subscriptionError = e;
      }

      if (!subscriptionError) {
        const updateSpy = jasmine.createSpy('update');
        subscription.on('create', updateSpy);
        subscription.on('update', updateSpy);

        // Trigger an object change
        obj.set('publicField', 'changed');
        await obj.save(null, { useMasterKey: true });
        await sleep(500);

        // If subscription somehow accepted, verify no events fired (evaluator defense)
        expect(updateSpy).not.toHaveBeenCalled();
        fail('Expected subscription to be rejected');
      }
      expect(subscriptionError).toEqual(
        jasmine.objectContaining({ code: Parse.Error.INVALID_QUERY })
      );
    });
  });

  describe('Malformed $regex information disclosure', () => {
    it('should not leak database error internals for invalid regex pattern in class query', async () => {
      const logger = require('../lib/logger').default;
      const loggerErrorSpy = spyOn(logger, 'error').and.callThrough();
      const obj = new Parse.Object('TestObject');
      await obj.save({ field: 'value' });

      try {
        await request({
          method: 'GET',
          url: `http://localhost:8378/1/classes/TestObject`,
          headers: {
            'Content-Type': 'application/json',
            'X-Parse-Application-Id': 'test',
            'X-Parse-REST-API-Key': 'rest',
          },
          qs: {
            where: JSON.stringify({ field: { $regex: '[abc' } }),
          },
        });
        fail('Request should have failed');
      } catch (e) {
        expect(e.data.code).toBe(Parse.Error.INTERNAL_SERVER_ERROR);
        expect(e.data.error).toBe('An internal server error occurred');
        expect(typeof e.data.error).toBe('string');
        expect(JSON.stringify(e.data)).not.toContain('errmsg');
        expect(JSON.stringify(e.data)).not.toContain('codeName');
        expect(JSON.stringify(e.data)).not.toContain('errorResponse');
        expect(loggerErrorSpy).toHaveBeenCalledWith(
          'Sanitized error:',
          jasmine.stringMatching(/[Rr]egular expression/i)
        );
      }
    });

    it('should not leak database error internals for invalid regex pattern in role query', async () => {
      const logger = require('../lib/logger').default;
      const loggerErrorSpy = spyOn(logger, 'error').and.callThrough();
      const role = new Parse.Role('testrole', new Parse.ACL());
      await role.save(null, { useMasterKey: true });
      try {
        await request({
          method: 'GET',
          url: `http://localhost:8378/1/roles`,
          headers: {
            'Content-Type': 'application/json',
            'X-Parse-Application-Id': 'test',
            'X-Parse-REST-API-Key': 'rest',
          },
          qs: {
            where: JSON.stringify({ name: { $regex: '[abc' } }),
          },
        });
        fail('Request should have failed');
      } catch (e) {
        expect(e.data.code).toBe(Parse.Error.INTERNAL_SERVER_ERROR);
        expect(e.data.error).toBe('An internal server error occurred');
        expect(typeof e.data.error).toBe('string');
        expect(JSON.stringify(e.data)).not.toContain('errmsg');
        expect(JSON.stringify(e.data)).not.toContain('codeName');
        expect(JSON.stringify(e.data)).not.toContain('errorResponse');
        expect(loggerErrorSpy).toHaveBeenCalledWith(
          'Sanitized error:',
          jasmine.stringMatching(/[Rr]egular expression/i)
        );
      }
    });
  });

  describe('Postgres regex sanitizater', () => {
    it('sanitizes the regex correctly to prevent Injection', async () => {
      const user = new Parse.User();
      user.set('username', 'username');
      user.set('password', 'password');
      user.set('email', 'email@example.com');
      await user.signUp();

      const response = await request({
        method: 'GET',
        url:
          "http://localhost:8378/1/classes/_User?where[username][$regex]=A'B'%3BSELECT+PG_SLEEP(3)%3B--",
        headers: {
          'Content-Type': 'application/json',
          'X-Parse-Application-Id': 'test',
          'X-Parse-REST-API-Key': 'rest',
        },
      });

      expect(response.status).toBe(200);
      expect(response.data.results).toEqual(jasmine.any(Array));
      expect(response.data.results.length).toBe(0);
    });
  });

  describe('(GHSA-mf3j-86qx-cq5j) ReDoS via $regex in LiveQuery subscription', () => {
    it('does not block event loop with catastrophic backtracking regex in LiveQuery', async () => {
      await reconfigureServer({
        liveQuery: { classNames: ['TestObject'] },
        startLiveQueryServer: true,
      });
      const client = new Parse.LiveQueryClient({
        applicationId: 'test',
        serverURL: 'ws://localhost:1337',
        javascriptKey: 'test',
      });
      client.open();
      const query = new Parse.Query('TestObject');
      // Set a catastrophic backtracking regex pattern directly
      query._addCondition('field', '$regex', '(a+)+b');
      const subscription = await client.subscribe(query);
      // Create an object that would trigger regex evaluation
      const obj = new Parse.Object('TestObject');
      // With 30 'a's followed by 'c', an unprotected regex would hang for seconds
      obj.set('field', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaac');
      // Set a timeout to detect if the event loop is blocked
      const timeout = 5000;
      const start = Date.now();
      const savePromise = obj.save();
      const eventPromise = new Promise(resolve => {
        subscription.on('create', () => resolve('matched'));
        setTimeout(() => resolve('timeout'), timeout);
      });
      await savePromise;
      const result = await eventPromise;
      const elapsed = Date.now() - start;
      // The regex should be rejected (not match), and the operation should complete quickly
      expect(result).toBe('timeout');
      expect(elapsed).toBeLessThan(timeout + 1000);
      client.close();
    });
  });

  describe('(GHSA-qpr4-jrj4-6f27) SQL Injection via sort dot-notation field name', () => {
    const headers = {
      'Content-Type': 'application/json',
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
    };

    it_only_db('postgres')('does not execute injected SQL via sort order dot-notation', async () => {
      const obj = new Parse.Object('InjectionTest');
      obj.set('data', { key: 'value' });
      obj.set('name', 'original');
      await obj.save();

      // This payload would execute a stacked query if single quotes are not escaped
      await request({
        method: 'GET',
        url: 'http://localhost:8378/1/classes/InjectionTest',
        headers,
        qs: {
          order: "data.x' ASC; UPDATE \"InjectionTest\" SET name = 'hacked' WHERE true--",
        },
      }).catch(() => {});

      // Verify the data was not modified by injected SQL
      const verify = await new Parse.Query('InjectionTest').get(obj.id);
      expect(verify.get('name')).toBe('original');
    });

    it_only_db('postgres')('does not execute injected SQL via sort order with pg_sleep', async () => {
      const obj = new Parse.Object('InjectionTest');
      obj.set('data', { key: 'value' });
      await obj.save();

      const start = Date.now();
      await request({
        method: 'GET',
        url: 'http://localhost:8378/1/classes/InjectionTest',
        headers,
        qs: {
          order: "data.x' ASC; SELECT pg_sleep(3)--",
        },
      }).catch(() => {});
      const elapsed = Date.now() - start;

      // If injection succeeded, query would take >= 3 seconds
      expect(elapsed).toBeLessThan(3000);
    });

    it_only_db('postgres')('does not execute injection via dollar-sign quoting bypass', async () => {
      // PostgreSQL supports $$string$$ as alternative to 'string'
      const obj = new Parse.Object('InjectionTest');
      obj.set('data', { key: 'value' });
      obj.set('name', 'original');
      await obj.save();

      await request({
        method: 'GET',
        url: 'http://localhost:8378/1/classes/InjectionTest',
        headers,
        qs: {
          order: "data.x' ASC; UPDATE \"InjectionTest\" SET name = $$hacked$$ WHERE true--",
        },
      }).catch(() => {});

      const verify = await new Parse.Query('InjectionTest').get(obj.id);
      expect(verify.get('name')).toBe('original');
    });

    it_only_db('postgres')('does not execute injection via tagged dollar quoting bypass', async () => {
      // PostgreSQL supports $tag$string$tag$ as alternative to 'string'
      const obj = new Parse.Object('InjectionTest');
      obj.set('data', { key: 'value' });
      obj.set('name', 'original');
      await obj.save();

      await request({
        method: 'GET',
        url: 'http://localhost:8378/1/classes/InjectionTest',
        headers,
        qs: {
          order: "data.x' ASC; UPDATE \"InjectionTest\" SET name = $t$hacked$t$ WHERE true--",
        },
      }).catch(() => {});

      const verify = await new Parse.Query('InjectionTest').get(obj.id);
      expect(verify.get('name')).toBe('original');
    });

    it_only_db('postgres')('does not execute injection via CHR() concatenation bypass', async () => {
      // CHR(104)||CHR(97)||... builds 'hacked' without quotes
      const obj = new Parse.Object('InjectionTest');
      obj.set('data', { key: 'value' });
      obj.set('name', 'original');
      await obj.save();

      await request({
        method: 'GET',
        url: 'http://localhost:8378/1/classes/InjectionTest',
        headers,
        qs: {
          order: "data.x' ASC; UPDATE \"InjectionTest\" SET name = CHR(104)||CHR(97)||CHR(99)||CHR(107) WHERE true--",
        },
      }).catch(() => {});

      const verify = await new Parse.Query('InjectionTest').get(obj.id);
      expect(verify.get('name')).toBe('original');
    });

    it_only_db('postgres')('does not execute injection via backslash escape bypass', async () => {
      // Backslash before quote could interact with '' escaping in some configurations
      const obj = new Parse.Object('InjectionTest');
      obj.set('data', { key: 'value' });
      obj.set('name', 'original');
      await obj.save();

      await request({
        method: 'GET',
        url: 'http://localhost:8378/1/classes/InjectionTest',
        headers,
        qs: {
          order: "data.x\\' ASC; UPDATE \"InjectionTest\" SET name = 'hacked' WHERE true--",
        },
      }).catch(() => {});

      const verify = await new Parse.Query('InjectionTest').get(obj.id);
      expect(verify.get('name')).toBe('original');
    });

    it('allows valid dot-notation sort on object field', async () => {
      const obj = new Parse.Object('InjectionTest');
      obj.set('data', { key: 'value' });
      await obj.save();

      const response = await request({
        method: 'GET',
        url: 'http://localhost:8378/1/classes/InjectionTest',
        headers,
        qs: {
          order: 'data.key',
        },
      });
      expect(response.status).toBe(200);
    });

    it('allows valid dot-notation with special characters in sub-field', async () => {
      const obj = new Parse.Object('InjectionTest');
      obj.set('data', { 'my-field': 'value' });
      await obj.save();

      const response = await request({
        method: 'GET',
        url: 'http://localhost:8378/1/classes/InjectionTest',
        headers,
        qs: {
          order: 'data.my-field',
        },
      });
      expect(response.status).toBe(200);
    });
  });

  describe('(GHSA-v5hf-f4c3-m5rv) Stored XSS via .svgz, .xht, .xml, .xsl, .xslt file upload', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
    };

    beforeEach(async () => {
      await reconfigureServer({
        fileUpload: {
          enableForPublic: true,
        },
      });
    });

    it('blocks .svgz file upload by default', async () => {
      const svgContent = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
      ).toString('base64');
      for (const extension of ['svgz', 'SVGZ', 'Svgz']) {
        await expectAsync(
          request({
            method: 'POST',
            headers,
            url: `http://localhost:8378/1/files/malicious.${extension}`,
            body: JSON.stringify({
              _ApplicationId: 'test',
              _JavaScriptKey: 'test',
              _ContentType: 'image/svg+xml',
              base64: svgContent,
            }),
          }).catch(e => {
            throw new Error(e.data.error);
          })
        ).toBeRejectedWith(
          new Parse.Error(
            Parse.Error.FILE_SAVE_ERROR,
            `File upload of extension ${extension} is disabled.`
          )
        );
      }
    });

    it('blocks .xht file upload by default', async () => {
      const xhtContent = Buffer.from(
        '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body><script>alert(1)</script></body></html>'
      ).toString('base64');
      for (const extension of ['xht', 'XHT', 'Xht']) {
        await expectAsync(
          request({
            method: 'POST',
            headers,
            url: `http://localhost:8378/1/files/malicious.${extension}`,
            body: JSON.stringify({
              _ApplicationId: 'test',
              _JavaScriptKey: 'test',
              _ContentType: 'application/xhtml+xml',
              base64: xhtContent,
            }),
          }).catch(e => {
            throw new Error(e.data.error);
          })
        ).toBeRejectedWith(
          new Parse.Error(
            Parse.Error.FILE_SAVE_ERROR,
            `File upload of extension ${extension} is disabled.`
          )
        );
      }
    });

    it('blocks .xml file upload by default', async () => {
      const xmlContent = Buffer.from(
        '<?xml version="1.0"?><root><data>test</data></root>'
      ).toString('base64');
      for (const extension of ['xml', 'XML', 'Xml']) {
        await expectAsync(
          request({
            method: 'POST',
            headers,
            url: `http://localhost:8378/1/files/malicious.${extension}`,
            body: JSON.stringify({
              _ApplicationId: 'test',
              _JavaScriptKey: 'test',
              _ContentType: 'application/xml',
              base64: xmlContent,
            }),
          }).catch(e => {
            throw new Error(e.data.error);
          })
        ).toBeRejectedWith(
          new Parse.Error(
            Parse.Error.FILE_SAVE_ERROR,
            `File upload of extension ${extension} is disabled.`
          )
        );
      }
    });

    it('blocks .xsl file upload by default', async () => {
      const xslContent = Buffer.from(
        '<?xml version="1.0"?><xsl:stylesheet xmlns:xsl="http://www.w3.org/1999/XSL/Transform" version="1.0"></xsl:stylesheet>'
      ).toString('base64');
      for (const extension of ['xsl', 'XSL', 'Xsl']) {
        await expectAsync(
          request({
            method: 'POST',
            headers,
            url: `http://localhost:8378/1/files/malicious.${extension}`,
            body: JSON.stringify({
              _ApplicationId: 'test',
              _JavaScriptKey: 'test',
              _ContentType: 'application/xml',
              base64: xslContent,
            }),
          }).catch(e => {
            throw new Error(e.data.error);
          })
        ).toBeRejectedWith(
          new Parse.Error(
            Parse.Error.FILE_SAVE_ERROR,
            `File upload of extension ${extension} is disabled.`
          )
        );
      }
    });

    it('blocks .xslt file upload by default', async () => {
      const xsltContent = Buffer.from(
        '<?xml version="1.0"?><xsl:stylesheet xmlns:xsl="http://www.w3.org/1999/XSL/Transform" version="1.0"></xsl:stylesheet>'
      ).toString('base64');
      for (const extension of ['xslt', 'XSLT', 'Xslt']) {
        await expectAsync(
          request({
            method: 'POST',
            headers,
            url: `http://localhost:8378/1/files/malicious.${extension}`,
            body: JSON.stringify({
              _ApplicationId: 'test',
              _JavaScriptKey: 'test',
              _ContentType: 'application/xslt+xml',
              base64: xsltContent,
            }),
          }).catch(e => {
            throw new Error(e.data.error);
          })
        ).toBeRejectedWith(
          new Parse.Error(
            Parse.Error.FILE_SAVE_ERROR,
            `File upload of extension ${extension} is disabled.`
          )
        );
      }
    });

    // Headers are intentionally omitted below so that the middleware parses _ContentType
    // from the JSON body and sets it as the content-type header. When X-Parse-Application-Id
    // is sent as a header, the middleware skips body parsing and _ContentType is ignored.
    it('blocks extensionless upload with application/xhtml+xml content type', async () => {
      const xhtContent = Buffer.from(
        '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body><script>alert(1)</script></body></html>'
      ).toString('base64');
      await expectAsync(
        request({
          method: 'POST',
          url: 'http://localhost:8378/1/files/payload',
          body: JSON.stringify({
            _ApplicationId: 'test',
            _JavaScriptKey: 'test',
            _ContentType: 'application/xhtml+xml',
            base64: xhtContent,
          }),
        }).catch(e => {
          throw new Error(e.data.error);
        })
      ).toBeRejectedWith(
        new Parse.Error(
          Parse.Error.FILE_SAVE_ERROR,
          'File upload of extension xhtml+xml is disabled.'
        )
      );
    });

    it('blocks extensionless upload with application/xslt+xml content type', async () => {
      const xsltContent = Buffer.from(
        '<?xml version="1.0"?><xsl:stylesheet xmlns:xsl="http://www.w3.org/1999/XSL/Transform" version="1.0"></xsl:stylesheet>'
      ).toString('base64');
      await expectAsync(
        request({
          method: 'POST',
          url: 'http://localhost:8378/1/files/payload',
          body: JSON.stringify({
            _ApplicationId: 'test',
            _JavaScriptKey: 'test',
            _ContentType: 'application/xslt+xml',
            base64: xsltContent,
          }),
        }).catch(e => {
          throw new Error(e.data.error);
        })
      ).toBeRejectedWith(
        new Parse.Error(
          Parse.Error.FILE_SAVE_ERROR,
          'File upload of extension xslt+xml is disabled.'
        )
      );
    });

    it('still allows common file types', async () => {
      for (const type of ['txt', 'png', 'jpg', 'gif', 'pdf', 'doc']) {
        const file = new Parse.File(`file.${type}`, { base64: 'ParseA==' });
        await file.save();
      }
    });
  });

  describe('(GHSA-42ph-pf9q-cr72) Stored XSS filter bypass via parameterized Content-Type and additional XML extensions', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
    };

    beforeEach(async () => {
      await reconfigureServer({
        fileUpload: {
          enableForPublic: true,
        },
      });
    });

    for (const { ext, contentType } of [
      { ext: 'xsd', contentType: 'application/xml' },
      { ext: 'rng', contentType: 'application/xml' },
      { ext: 'rdf', contentType: 'application/rdf+xml' },
      { ext: 'owl', contentType: 'application/rdf+xml' },
      { ext: 'mathml', contentType: 'application/mathml+xml' },
    ]) {
      it(`blocks .${ext} file upload by default`, async () => {
        const content = Buffer.from(
          '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body><script>alert(1)</script></body></html>'
        ).toString('base64');
        for (const extension of [ext, ext.toUpperCase(), ext[0].toUpperCase() + ext.slice(1)]) {
          await expectAsync(
            request({
              method: 'POST',
              headers,
              url: `http://localhost:8378/1/files/malicious.${extension}`,
              body: JSON.stringify({
                _ApplicationId: 'test',
                _JavaScriptKey: 'test',
                _ContentType: contentType,
                base64: content,
              }),
            }).catch(e => {
              throw new Error(e.data.error);
            })
          ).toBeRejectedWith(
            new Parse.Error(
              Parse.Error.FILE_SAVE_ERROR,
              `File upload of extension ${extension} is disabled.`
            )
          );
        }
      });
    }

    it('blocks extensionless upload with parameterized Content-Type that bypasses regex', async () => {
      const content = Buffer.from(
        '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body><script>alert(1)</script></body></html>'
      ).toString('base64');
      // MIME parameters like ;charset=utf-8 should not bypass the extension filter
      const dangerousContentTypes = [
        'application/xhtml+xml;charset=utf-8',
        'application/xhtml+xml; charset=utf-8',
        'application/xhtml+xml\t;charset=utf-8',
        'image/svg+xml;charset=utf-8',
        'application/xml;charset=utf-8',
        'text/html;charset=utf-8',
        'application/xslt+xml;charset=utf-8',
        'application/rdf+xml;charset=utf-8',
        'application/mathml+xml;charset=utf-8',
      ];
      for (const contentType of dangerousContentTypes) {
        await expectAsync(
          request({
            method: 'POST',
            url: 'http://localhost:8378/1/files/payload',
            body: JSON.stringify({
              _ApplicationId: 'test',
              _JavaScriptKey: 'test',
              _ContentType: contentType,
              base64: content,
            }),
          }).catch(e => {
            throw new Error(e.data.error);
          })
        ).toBeRejectedWith(jasmine.objectContaining({
          message: jasmine.stringMatching(/File upload of extension .+ is disabled/),
        }));
      }
    });
  });

  describe('(GHSA-3jmq-rrxf-gqrg) Stored XSS via file serving', () => {
    it('sets X-Content-Type-Options: nosniff on file GET response', async () => {
      const file = new Parse.File('hello.txt', [1, 2, 3], 'text/plain');
      await file.save({ useMasterKey: true });
      const response = await request({
        url: file.url(),
        headers: {
          'X-Parse-Application-Id': 'test',
          'X-Parse-REST-API-Key': 'rest',
        },
      });
      expect(response.headers['x-content-type-options']).toBe('nosniff');
    });

    it('sets X-Content-Type-Options: nosniff on streaming file GET response', async () => {
      const file = new Parse.File('hello.txt', [1, 2, 3], 'text/plain');
      await file.save({ useMasterKey: true });
      const response = await request({
        url: file.url(),
        headers: {
          'X-Parse-Application-Id': 'test',
          'X-Parse-REST-API-Key': 'rest',
          'Range': 'bytes=0-2',
        },
      });
      expect(response.headers['x-content-type-options']).toBe('nosniff');
    });
  });

  describe('(GHSA-vr5f-2r24-w5hc) Stored XSS via Content-Type and file extension mismatch', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
    };

    it('overrides mismatched Content-Type with extension-derived MIME type on buffered upload', async () => {
      const adapter = Config.get('test').filesController.adapter;
      const spy = spyOn(adapter, 'createFile').and.callThrough();
      const content = Buffer.from('<script>alert(1)</script>').toString('base64');
      await request({
        method: 'POST',
        url: 'http://localhost:8378/1/files/evil.txt',
        body: JSON.stringify({
          _ApplicationId: 'test',
          _JavaScriptKey: 'test',
          _ContentType: 'text/html',
          base64: content,
        }),
        headers,
      });
      expect(spy).toHaveBeenCalled();
      const contentTypeArg = spy.calls.mostRecent().args[2];
      expect(contentTypeArg).toBe('text/plain');
    });

    it('overrides mismatched Content-Type with extension-derived MIME type on stream upload', async () => {
      const adapter = Config.get('test').filesController.adapter;
      const spy = spyOn(adapter, 'createFile').and.callThrough();
      const body = '<script>alert(1)</script>';
      await request({
        method: 'POST',
        url: 'http://localhost:8378/1/files/evil.txt',
        headers: {
          ...headers,
          'Content-Type': 'text/html',
          'X-Parse-Upload-Mode': 'stream',
        },
        body,
      });
      expect(spy).toHaveBeenCalled();
      const contentTypeArg = spy.calls.mostRecent().args[2];
      expect(contentTypeArg).toBe('text/plain');
    });

    it('preserves Content-Type when no file extension is present', async () => {
      const adapter = Config.get('test').filesController.adapter;
      const spy = spyOn(adapter, 'createFile').and.callThrough();
      await request({
        method: 'POST',
        url: 'http://localhost:8378/1/files/noextension',
        headers: {
          ...headers,
          'Content-Type': 'image/png',
        },
        body: Buffer.from('fake png content'),
      });
      expect(spy).toHaveBeenCalled();
      const contentTypeArg = spy.calls.mostRecent().args[2];
      expect(contentTypeArg).toBe('image/png');
    });

    it('infers Content-Type from extension when none is provided', async () => {
      const adapter = Config.get('test').filesController.adapter;
      const spy = spyOn(adapter, 'createFile').and.callThrough();
      const content = Buffer.from('test content').toString('base64');
      await request({
        method: 'POST',
        url: 'http://localhost:8378/1/files/data.txt',
        body: JSON.stringify({
          _ApplicationId: 'test',
          _JavaScriptKey: 'test',
          base64: content,
        }),
        headers,
      });
      expect(spy).toHaveBeenCalled();
      const contentTypeArg = spy.calls.mostRecent().args[2];
      expect(contentTypeArg).toBe('text/plain');
    });
  });

  describe('(GHSA-7wqv-xjf3-x35v) Stored XSS via trailing-dot filename bypassing file extension blocklist', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
    };

    beforeEach(async () => {
      await reconfigureServer({
        fileUpload: {
          enableForPublic: true,
        },
      });
    });

    it('blocks trailing-dot SVG filename with dangerous _ContentType on JSON-body upload', async () => {
      const svgContent = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
      ).toString('base64');
      // No X-Parse-Application-Id header — must be in JSON body to trigger
      // _ContentType extraction via the fileViaJSON middleware path.
      await expectAsync(
        request({
          method: 'POST',
          url: 'http://localhost:8378/1/files/poc.svg.',
          body: JSON.stringify({
            _ApplicationId: 'test',
            _JavaScriptKey: 'test',
            _ContentType: 'image/svg+xml',
            base64: svgContent,
          }),
        }).catch(e => {
          throw new Error(e.data.error);
        })
      ).toBeRejectedWith(jasmine.objectContaining({
        message: jasmine.stringMatching(/File upload of extension .+ is disabled/),
      }));
    });

    it('blocks trailing-dot SVG filename with dangerous Content-Type on binary upload', async () => {
      await expectAsync(
        request({
          method: 'POST',
          headers: {
            ...headers,
            'Content-Type': 'image/svg+xml',
          },
          url: 'http://localhost:8378/1/files/poc.svg.',
          body: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
        }).catch(e => {
          throw new Error(e.data.error);
        })
      ).toBeRejectedWith(jasmine.objectContaining({
        message: jasmine.stringMatching(/File upload of extension .+ is disabled/),
      }));
    });

    it('blocks filename with mixed trailing dots and whitespace', async () => {
      for (const filename of ['poc.svg..', 'poc.svg. ', 'poc.svg . ']) {
        await expectAsync(
          request({
            method: 'POST',
            headers: {
              ...headers,
              'Content-Type': 'image/svg+xml',
            },
            url: `http://localhost:8378/1/files/${encodeURIComponent(filename)}`,
            body: '<svg/>',
          }).catch(e => {
            throw new Error(e.data.error);
          })
        ).toBeRejectedWith(jasmine.objectContaining({
          message: jasmine.stringMatching(/File upload of extension .+ is disabled/),
        }));
      }
    });

    it('still allows trailing-dot filename with allowed Content-Type', async () => {
      const adapter = Config.get('test').filesController.adapter;
      const spy = spyOn(adapter, 'createFile').and.callThrough();
      const response = await request({
        method: 'POST',
        url: 'http://localhost:8378/1/files/notes.txt.',
        body: JSON.stringify({
          _ApplicationId: 'test',
          _JavaScriptKey: 'test',
          _ContentType: 'text/plain',
          base64: Buffer.from('hello').toString('base64'),
        }),
        headers,
      });
      expect(response.status).toBe(201);
      expect(spy).toHaveBeenCalled();
    });

    it('FilesController treats trailing-dot filename as extensionless when appending derived extension via master key upload', async () => {
      await reconfigureServer({
        fileUpload: {
          enableForPublic: true,
        },
        preserveFileName: true,
      });
      const adapter = Config.get('test').filesController.adapter;
      const spy = spyOn(adapter, 'createFile').and.callThrough();
      const response = await request({
        method: 'POST',
        url: 'http://localhost:8378/1/files/poc.svg.',
        headers: {
          'X-Parse-Application-Id': 'test',
          'X-Parse-Master-Key': 'test',
          'Content-Type': 'image/svg+xml',
        },
        body: '<svg/>',
      });
      expect(response.status).toBe(201);
      expect(spy).toHaveBeenCalled();
      const filenameArg = spy.calls.mostRecent().args[0];
      const contentTypeArg = spy.calls.mostRecent().args[2];
      // Trailing-dot filename is treated as extensionless: derived extension appended without doubling the dot
      expect(filenameArg).toBe('poc.svg.svg');
      // Caller-supplied Content-Type is preserved on the extensionless path
      expect(contentTypeArg).toBe('image/svg+xml');
    });

    it('allows trailing-dot filename when no Content-Type is supplied (no XSS path)', async () => {
      // Trailing-dot filename with no caller-supplied Content-Type: the
      // blocklist gate skips because no extension can be determined, but no
      // attacker-controlled Content-Type reaches the storage adapter — only
      // the SDK's benign default — so no stored XSS is possible.
      const adapter = Config.get('test').filesController.adapter;
      const spy = spyOn(adapter, 'createFile').and.callThrough();
      const response = await request({
        method: 'POST',
        headers: {
          'X-Parse-Application-Id': 'test',
          'X-Parse-REST-API-Key': 'rest',
        },
        url: 'http://localhost:8378/1/files/poc.svg.',
        body: '<svg/>',
      });
      expect(response.status).toBe(201);
      expect(spy).toHaveBeenCalled();
      const contentTypeArg = spy.calls.mostRecent().args[2];
      expect(contentTypeArg).not.toMatch(/svg|html|xml|xhtml|xslt|mathml/i);
    });

    it('falls back to raw Content-Type when Content-Type is malformed (no slash)', async () => {
      // Exercises the last-resort branch: when both the filename has no usable
      // extension AND the Content-Type lacks a "/" subtype to parse, the raw
      // Content-Type is used as the extension so a malformed header that
      // matches a blocked pattern still trips the blocklist.
      await expectAsync(
        request({
          method: 'POST',
          headers: {
            ...headers,
            'Content-Type': 'svg',
          },
          url: 'http://localhost:8378/1/files/poc',
          body: '<svg/>',
        }).catch(e => {
          throw new Error(e.data.error);
        })
      ).toBeRejectedWith(jasmine.objectContaining({
        message: jasmine.stringMatching(/File upload of extension svg is disabled/),
      }));
    });
  });

  describe('(GHSA-6pj4-rp6r-fj7w) Stored XSS via file name without extension when file names are preserved', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
    };
    const storedNames = ['html', 'svg', 'xhtml', 'image.png', 'page.html'];

    const upload = (name, contentType, extraHeaders = headers) =>
      request({
        method: 'POST',
        headers: { ...extraHeaders, 'Content-Type': contentType },
        url: `http://localhost:8378/1/files/${name}`,
        body: '<html><body><script>alert(1)</script></body></html>',
      });

    const download = (url, range) => request({ url, headers: range ? { Range: range } : {} });

    beforeEach(async () => {
      await reconfigureServer({
        fileUpload: {
          enableForPublic: true,
        },
        preserveFileName: true,
      });
    });

    afterEach(async () => {
      const adapter = Config.get('test').filesController.adapter;
      for (const name of storedNames) {
        await adapter.deleteFile(name).catch(() => {});
      }
    });

    it('does not serve a file name without extension with the content type of that name', async () => {
      for (const name of ['html', 'svg', 'xhtml']) {
        const { data } = await upload(name, 'foo/bar');
        expect(data.name).toBe(name);
        for (const range of [undefined, 'bytes=0-']) {
          const response = await download(data.url, range);
          expect(response.headers['content-type']).not.toMatch(/html|svg|xml/i);
        }
      }
    });

    it('does not serve a file name without extension with the content type of that name if an allowlist is set', async () => {
      await reconfigureServer({
        fileUpload: {
          enableForPublic: true,
          fileExtensions: ['jpg', 'png'],
        },
        preserveFileName: true,
      });
      const { data } = await upload('html', 'image/jpg');
      expect(data.name).toBe('html');
      const response = await download(data.url);
      expect(response.headers['content-type']).not.toMatch(/html/i);
    });

    it('does not serve a file name without extension named by beforeFind with the content type of that name', async () => {
      await upload('html', 'foo/bar');
      const { data } = await upload('image.png', 'image/png');
      Parse.Cloud.beforeFind(Parse.File, () => ({ file: new Parse.File('html') }));
      for (const range of [undefined, 'bytes=0-']) {
        const response = await download(data.url, range);
        expect(response.text).toContain('<script>');
        expect(response.headers['content-type']).not.toMatch(/html/i);
      }
    });

    it('does not serve a file name without extension with the content type of that name if beforeFind returns no file', async () => {
      const { data } = await upload('html', 'foo/bar');
      Parse.Cloud.beforeFind(Parse.File, () => ({}));
      for (const range of [undefined, 'bytes=0-']) {
        const response = await download(data.url, range);
        expect(response.text).toContain('<script>');
        expect(response.headers['content-type']).not.toMatch(/html/i);
      }
    });

    it('does not serve a file name without extension returned by afterFind with the content type of that name', async () => {
      const { data } = await upload('image.png', 'image/png');
      Parse.Cloud.afterFind(Parse.File, () => ({
        file: new Parse.File('html', Buffer.from('<script>alert(1)</script>')),
      }));
      const response = await download(data.url);
      expect(response.text).toBe('<script>alert(1)</script>');
      expect(response.headers['content-type']).not.toMatch(/html/i);
    });

    it('serves a file name with extension with the content type of the extension', async () => {
      const png = await upload('image.png', 'image/png');
      const html = await upload('page.html', 'text/html', {
        'X-Parse-Application-Id': 'test',
        'X-Parse-Master-Key': 'test',
      });
      for (const range of [undefined, 'bytes=0-']) {
        const pngResponse = await download(png.data.url, range);
        const htmlResponse = await download(html.data.url, range);
        expect(pngResponse.headers['content-type']).toMatch(/^image\/png/);
        expect(htmlResponse.headers['content-type']).toMatch(/^text\/html/);
      }
    });
  });

  describe('(GHSA-q3vj-96h2-gwvg) SQL Injection via Increment amount on nested Object field', () => {
    const headers = {
      'Content-Type': 'application/json',
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
    };

    it('rejects non-number Increment amount on nested object field', async () => {
      const obj = new Parse.Object('IncrTest');
      obj.set('stats', { counter: 0 });
      await obj.save();

      const response = await request({
        method: 'PUT',
        url: `http://localhost:8378/1/classes/IncrTest/${obj.id}`,
        headers,
        body: JSON.stringify({
          'stats.counter': { __op: 'Increment', amount: '1' },
        }),
      }).catch(e => e);

      expect(response.status).toBe(400);
      const text = JSON.parse(response.text);
      expect(text.code).toBe(Parse.Error.INVALID_JSON);
    });

    it_only_db('postgres')('does not execute injected SQL via Increment amount with pg_sleep', async () => {
      const obj = new Parse.Object('IncrTest');
      obj.set('stats', { counter: 0 });
      await obj.save();

      const start = Date.now();
      await request({
        method: 'PUT',
        url: `http://localhost:8378/1/classes/IncrTest/${obj.id}`,
        headers,
        body: JSON.stringify({
          'stats.counter': { __op: 'Increment', amount: '0+(SELECT 1 FROM pg_sleep(3))' },
        }),
      }).catch(() => {});
      const elapsed = Date.now() - start;

      // If injection succeeded, query would take >= 3 seconds
      expect(elapsed).toBeLessThan(3000);
    });

    it_only_db('postgres')('does not execute injected SQL via Increment amount for data exfiltration', async () => {
      const obj = new Parse.Object('IncrTest');
      obj.set('stats', { counter: 0 });
      await obj.save();

      await request({
        method: 'PUT',
        url: `http://localhost:8378/1/classes/IncrTest/${obj.id}`,
        headers,
        body: JSON.stringify({
          'stats.counter': {
            __op: 'Increment',
            amount: '0+(SELECT ascii(substr(current_database(),1,1)))',
          },
        }),
      }).catch(() => {});

      // Verify counter was not modified by injected SQL
      const verify = await new Parse.Query('IncrTest').get(obj.id);
      expect(verify.get('stats').counter).toBe(0);
    });

    it('allows valid numeric Increment on nested object field', async () => {
      const obj = new Parse.Object('IncrTest');
      obj.set('stats', { counter: 5 });
      await obj.save();

      const response = await request({
        method: 'PUT',
        url: `http://localhost:8378/1/classes/IncrTest/${obj.id}`,
        headers,
        body: JSON.stringify({
          'stats.counter': { __op: 'Increment', amount: 3 },
        }),
      });

      expect(response.status).toBe(200);
      const verify = await new Parse.Query('IncrTest').get(obj.id);
      expect(verify.get('stats').counter).toBe(8);
    });
  });

  describe('(GHSA-gqpp-xgvh-9h7h) SQL Injection via dot-notation sub-key name in Increment operation', () => {
    const headers = {
      'Content-Type': 'application/json',
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
    };

    it_only_db('postgres')('does not execute injected SQL via single quote in sub-key name', async () => {
      const obj = new Parse.Object('SubKeyTest');
      obj.set('stats', { counter: 0 });
      await obj.save();

      const start = Date.now();
      await request({
        method: 'PUT',
        url: `http://localhost:8378/1/classes/SubKeyTest/${obj.id}`,
        headers,
        body: JSON.stringify({
          "stats.x' || (SELECT pg_sleep(3))::text || '": { __op: 'Increment', amount: 1 },
        }),
      }).catch(() => {});
      const elapsed = Date.now() - start;

      // If injection succeeded, query would take >= 3 seconds
      expect(elapsed).toBeLessThan(3000);
      // The escaped payload becomes a harmless literal key; original data is untouched
      const verify = await new Parse.Query('SubKeyTest').get(obj.id);
      expect(verify.get('stats').counter).toBe(0);
    });

    it_only_db('postgres')('does not execute injected SQL via double quote in sub-key name', async () => {
      const obj = new Parse.Object('SubKeyTest');
      obj.set('stats', { counter: 0 });
      await obj.save();

      const start = Date.now();
      await request({
        method: 'PUT',
        url: `http://localhost:8378/1/classes/SubKeyTest/${obj.id}`,
        headers,
        body: JSON.stringify({
          'stats.x" || (SELECT pg_sleep(3))::text || "': { __op: 'Increment', amount: 1 },
        }),
      }).catch(() => {});
      const elapsed = Date.now() - start;

      // Double quotes are escaped in the JSON context, producing a harmless literal key
      // name. No SQL injection occurs. If injection succeeded, the query would take
      // >= 3 seconds due to pg_sleep.
      expect(elapsed).toBeLessThan(3000);
      const verify = await new Parse.Query('SubKeyTest').get(obj.id);
      // Original counter is untouched
      expect(verify.get('stats').counter).toBe(0);
    });

    it_only_db('postgres')('does not inject additional JSONB keys via double quote crafted as valid JSONB in sub-key name', async () => {
      const obj = new Parse.Object('SubKeyTest');
      obj.set('stats', { counter: 0 });
      await obj.save();

      // This payload attempts to craft a sub-key that produces valid JSONB with
      // injected keys (e.g. '{"x":0,"evil":1}'). Double quotes are escaped in the
      // JSON context, so the payload becomes a harmless literal key name instead.
      await request({
        method: 'PUT',
        url: `http://localhost:8378/1/classes/SubKeyTest/${obj.id}`,
        headers,
        body: JSON.stringify({
          'stats.x":0,"pg_sleep(3)': { __op: 'Increment', amount: 1 },
        }),
      }).catch(() => {});

      const verify = await new Parse.Query('SubKeyTest').get(obj.id);
      // Original counter is untouched
      expect(verify.get('stats').counter).toBe(0);
      // No injected key exists — the payload is treated as a single literal key name
      expect(verify.get('stats')['pg_sleep(3)']).toBeUndefined();
    });

    it_only_db('postgres')('allows valid Increment on nested object field with normal sub-key', async () => {
      const obj = new Parse.Object('SubKeyTest');
      obj.set('stats', { counter: 5 });
      await obj.save();

      const response = await request({
        method: 'PUT',
        url: `http://localhost:8378/1/classes/SubKeyTest/${obj.id}`,
        headers,
        body: JSON.stringify({
          'stats.counter': { __op: 'Increment', amount: 2 },
        }),
      });

      expect(response.status).toBe(200);
      const verify = await new Parse.Query('SubKeyTest').get(obj.id);
      expect(verify.get('stats').counter).toBe(7);
    });
  });

  describe('(GHSA-r2m8-pxm9-9c4g) Protected fields WHERE clause bypass via dot-notation on object-type fields', () => {
    let obj;

    beforeEach(async () => {
      const schema = new Parse.Schema('SecretClass');
      schema.addObject('secretObj');
      schema.addString('publicField');
      schema.setCLP({
        find: { '*': true },
        get: { '*': true },
        create: { '*': true },
        update: { '*': true },
        delete: { '*': true },
        addField: {},
        protectedFields: { '*': ['secretObj'] },
      });
      await schema.save();

      obj = new Parse.Object('SecretClass');
      obj.set('secretObj', { apiKey: 'SENSITIVE_KEY_123', score: 42 });
      obj.set('publicField', 'visible');
      await obj.save(null, { useMasterKey: true });
    });

    it('should deny query with dot-notation on protected field in where clause', async () => {
      const res = await request({
        method: 'GET',
        url: `${Parse.serverURL}/classes/SecretClass`,
        headers: {
          'X-Parse-Application-Id': Parse.applicationId,
          'X-Parse-REST-API-Key': 'rest',
        },
        qs: { where: JSON.stringify({ 'secretObj.apiKey': 'SENSITIVE_KEY_123' }) },
      }).catch(e => e);
      expect(res.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      expect(res.data.error).toBe('Permission denied');
    });

    it('should deny query with dot-notation on protected field in $or', async () => {
      const res = await request({
        method: 'GET',
        url: `${Parse.serverURL}/classes/SecretClass`,
        headers: {
          'X-Parse-Application-Id': Parse.applicationId,
          'X-Parse-REST-API-Key': 'rest',
        },
        qs: {
          where: JSON.stringify({
            $or: [{ 'secretObj.apiKey': 'SENSITIVE_KEY_123' }, { 'secretObj.apiKey': 'other' }],
          }),
        },
      }).catch(e => e);
      expect(res.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      expect(res.data.error).toBe('Permission denied');
    });

    it('should deny query with dot-notation on protected field in $and', async () => {
      const res = await request({
        method: 'GET',
        url: `${Parse.serverURL}/classes/SecretClass`,
        headers: {
          'X-Parse-Application-Id': Parse.applicationId,
          'X-Parse-REST-API-Key': 'rest',
        },
        qs: {
          where: JSON.stringify({
            $and: [{ 'secretObj.apiKey': 'SENSITIVE_KEY_123' }, { publicField: 'visible' }],
          }),
        },
      }).catch(e => e);
      expect(res.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      expect(res.data.error).toBe('Permission denied');
    });

    it('should deny query with dot-notation on protected field in $nor', async () => {
      const res = await request({
        method: 'GET',
        url: `${Parse.serverURL}/classes/SecretClass`,
        headers: {
          'X-Parse-Application-Id': Parse.applicationId,
          'X-Parse-REST-API-Key': 'rest',
        },
        qs: {
          where: JSON.stringify({
            $nor: [{ 'secretObj.apiKey': 'WRONG' }],
          }),
        },
      }).catch(e => e);
      expect(res.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      expect(res.data.error).toBe('Permission denied');
    });

    it('should deny query with deeply nested dot-notation on protected field', async () => {
      const res = await request({
        method: 'GET',
        url: `${Parse.serverURL}/classes/SecretClass`,
        headers: {
          'X-Parse-Application-Id': Parse.applicationId,
          'X-Parse-REST-API-Key': 'rest',
        },
        qs: { where: JSON.stringify({ 'secretObj.nested.deep.key': 'value' }) },
      }).catch(e => e);
      expect(res.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      expect(res.data.error).toBe('Permission denied');
    });

    it('should deny sort on protected field via dot-notation', async () => {
      const res = await request({
        method: 'GET',
        url: `${Parse.serverURL}/classes/SecretClass`,
        headers: {
          'X-Parse-Application-Id': Parse.applicationId,
          'X-Parse-REST-API-Key': 'rest',
        },
        qs: { order: 'secretObj.score' },
      }).catch(e => e);
      expect(res.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      expect(res.data.error).toBe('Permission denied');
    });

    it('should deny sort on protected field directly', async () => {
      const res = await request({
        method: 'GET',
        url: `${Parse.serverURL}/classes/SecretClass`,
        headers: {
          'X-Parse-Application-Id': Parse.applicationId,
          'X-Parse-REST-API-Key': 'rest',
        },
        qs: { order: 'secretObj' },
      }).catch(e => e);
      expect(res.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      expect(res.data.error).toBe('Permission denied');
    });

    it('should deny descending sort on protected field via dot-notation', async () => {
      const res = await request({
        method: 'GET',
        url: `${Parse.serverURL}/classes/SecretClass`,
        headers: {
          'X-Parse-Application-Id': Parse.applicationId,
          'X-Parse-REST-API-Key': 'rest',
        },
        qs: { order: '-secretObj.score' },
      }).catch(e => e);
      expect(res.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      expect(res.data.error).toBe('Permission denied');
    });

    it('should still allow queries on non-protected fields', async () => {
      const response = await request({
        method: 'GET',
        url: `${Parse.serverURL}/classes/SecretClass`,
        headers: {
          'X-Parse-Application-Id': Parse.applicationId,
          'X-Parse-REST-API-Key': 'rest',
        },
        qs: { where: JSON.stringify({ publicField: 'visible' }) },
      });
      expect(response.data.results.length).toBe(1);
      expect(response.data.results[0].publicField).toBe('visible');
      expect(response.data.results[0].secretObj).toBeUndefined();
    });

    it('should still allow sort on non-protected fields', async () => {
      const response = await request({
        method: 'GET',
        url: `${Parse.serverURL}/classes/SecretClass`,
        headers: {
          'X-Parse-Application-Id': Parse.applicationId,
          'X-Parse-REST-API-Key': 'rest',
        },
        qs: { order: 'publicField' },
      });
      expect(response.data.results.length).toBe(1);
    });

    it('should still allow master key to query protected fields with dot-notation', async () => {
      const response = await request({
        method: 'GET',
        url: `${Parse.serverURL}/classes/SecretClass`,
        headers: {
          'X-Parse-Application-Id': Parse.applicationId,
          'X-Parse-Master-Key': Parse.masterKey,
        },
        qs: { where: JSON.stringify({ 'secretObj.apiKey': 'SENSITIVE_KEY_123' }) },
      });
      expect(response.data.results.length).toBe(1);
    });

    it('should still block direct query on protected field (existing behavior)', async () => {
      const res = await request({
        method: 'GET',
        url: `${Parse.serverURL}/classes/SecretClass`,
        headers: {
          'X-Parse-Application-Id': Parse.applicationId,
          'X-Parse-REST-API-Key': 'rest',
        },
        qs: { where: JSON.stringify({ secretObj: { apiKey: 'SENSITIVE_KEY_123' } }) },
      }).catch(e => e);
      expect(res.status).toBe(400);
    });
  });

  describe('(GHSA-wmwx-jr2p-4j4r) $relatedTo bypasses protectedFields and parent ACL for Relation fields', () => {
    let childLinked;
    let parentProtectedKey;
    let parentPrivate;
    let parentPublic;

    const relatedToWhere = (parentId, key, extra = {}) => ({
      $relatedTo: {
        object: { __type: 'Pointer', className: 'RelParent', objectId: parentId },
        key,
      },
      ...extra,
    });

    const queryChild = (where, headers = {}) =>
      request({
        method: 'GET',
        url: `${Parse.serverURL}/classes/RelChild`,
        headers: {
          'X-Parse-Application-Id': Parse.applicationId,
          'X-Parse-REST-API-Key': 'rest',
          ...headers,
        },
        qs: { where: JSON.stringify(where) },
      }).catch(e => e);

    beforeEach(async () => {
      const schema = new Parse.Schema('RelParent');
      schema.addString('name');
      schema.addRelation('secretRel', 'RelChild');
      schema.addRelation('openRel', 'RelChild');
      schema.setCLP({
        find: { '*': true },
        get: { '*': true },
        create: { '*': true },
        update: { '*': true },
        delete: { '*': true },
        addField: {},
        // secretRel is a protected Relation field for public clients
        protectedFields: { '*': ['secretRel'] },
      });
      await schema.save();

      childLinked = new Parse.Object('RelChild', { value: 'linked child' });
      await childLinked.save(null, { useMasterKey: true });

      const publicAcl = new Parse.ACL();
      publicAcl.setPublicReadAccess(true);

      const privateAcl = new Parse.ACL();
      privateAcl.setPublicReadAccess(false);
      privateAcl.setPublicWriteAccess(false);

      // Publicly readable parent whose relation key is protected (isolates the
      // protectedFields facet).
      parentProtectedKey = new Parse.Object('RelParent', { name: 'protected-key parent' });
      parentProtectedKey.setACL(publicAcl);
      parentProtectedKey.relation('secretRel').add(childLinked);
      await parentProtectedKey.save(null, { useMasterKey: true });

      // Parent that is not readable by the public, queried via a non-protected
      // relation key (isolates the parent-ACL facet).
      parentPrivate = new Parse.Object('RelParent', { name: 'private parent' });
      parentPrivate.setACL(privateAcl);
      parentPrivate.relation('openRel').add(childLinked);
      await parentPrivate.save(null, { useMasterKey: true });

      // Publicly readable parent with a non-protected relation key (legitimate
      // use that must keep working).
      parentPublic = new Parse.Object('RelParent', { name: 'public parent' });
      parentPublic.setACL(publicAcl);
      parentPublic.relation('openRel').add(childLinked);
      await parentPublic.save(null, { useMasterKey: true });
    });

    it('denies $relatedTo query that references a protected relation field', async () => {
      const res = await queryChild(relatedToWhere(parentProtectedKey.id, 'secretRel'));
      expect(res.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      expect(res.data.error).toBe('Permission denied');
    });

    it('denies $relatedTo on a protected relation field nested in $or', async () => {
      const res = await queryChild({
        $or: [relatedToWhere(parentProtectedKey.id, 'secretRel')],
      });
      expect(res.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      expect(res.data.error).toBe('Permission denied');
    });

    it('denies $relatedTo on a protected relation field nested in $and', async () => {
      const res = await queryChild({
        $and: [relatedToWhere(parentProtectedKey.id, 'secretRel')],
      });
      expect(res.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      expect(res.data.error).toBe('Permission denied');
    });

    it('denies $relatedTo on a protected relation field nested in $nor', async () => {
      const res = await queryChild({
        $nor: [relatedToWhere(parentProtectedKey.id, 'secretRel')],
      });
      expect(res.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      expect(res.data.error).toBe('Permission denied');
    });

    it('returns no results when the owning object is not readable by the caller', async () => {
      const res = await queryChild(relatedToWhere(parentPrivate.id, 'openRel'));
      expect(res.data.results).toEqual([]);
    });

    it('does not act as a membership oracle for an unreadable owning object', async () => {
      const res = await queryChild(
        relatedToWhere(parentPrivate.id, 'openRel', { objectId: childLinked.id })
      );
      expect(res.data.results).toEqual([]);
    });

    it('still returns related objects for a readable parent and non-protected key', async () => {
      const res = await queryChild(relatedToWhere(parentPublic.id, 'openRel'));
      expect(res.data.results.length).toBe(1);
      expect(res.data.results[0].objectId).toBe(childLinked.id);
    });

    it('allows master key to query a protected relation and an unreadable parent', async () => {
      const masterHeaders = { 'X-Parse-Master-Key': Parse.masterKey };
      const resProtected = await queryChild(
        relatedToWhere(parentProtectedKey.id, 'secretRel'),
        masterHeaders
      );
      expect(resProtected.data.results.length).toBe(1);
      const resPrivate = await queryChild(
        relatedToWhere(parentPrivate.id, 'openRel'),
        masterHeaders
      );
      expect(resPrivate.data.results.length).toBe(1);
    });

    it('respects user-level read access to the owning object', async () => {
      const userA = await Parse.User.signUp('relUserA', 'pw');
      const userB = await Parse.User.signUp('relUserB', 'pw');

      const acl = new Parse.ACL();
      acl.setReadAccess(userA, true);
      const parent = new Parse.Object('RelParent', { name: 'user-scoped parent' });
      parent.setACL(acl);
      parent.relation('openRel').add(childLinked);
      await parent.save(null, { useMasterKey: true });

      const resA = await queryChild(relatedToWhere(parent.id, 'openRel'), {
        'X-Parse-Session-Token': userA.getSessionToken(),
      });
      expect(resA.data.results.length).toBe(1);

      const resB = await queryChild(relatedToWhere(parent.id, 'openRel'), {
        'X-Parse-Session-Token': userB.getSessionToken(),
      });
      expect(resB.data.results).toEqual([]);
    });

    it('returns no results when the owning class denies get permission (CLP)', async () => {
      // Owning class denies public `get`, so the owning-object read throws
      // OPERATION_FORBIDDEN; the relation must then return no results.
      const schema = new Parse.Schema('RelParentNoGet');
      schema.addRelation('members', 'RelChild');
      schema.setCLP({
        find: { '*': true },
        get: {},
        create: { '*': true },
        update: { '*': true },
        delete: { '*': true },
        addField: {},
      });
      await schema.save();

      const acl = new Parse.ACL();
      acl.setPublicReadAccess(true);
      const parent = new Parse.Object('RelParentNoGet', { name: 'no-get parent' });
      parent.setACL(acl);
      parent.relation('members').add(childLinked);
      await parent.save(null, { useMasterKey: true });

      const res = await request({
        method: 'GET',
        url: `${Parse.serverURL}/classes/RelChild`,
        headers: {
          'X-Parse-Application-Id': Parse.applicationId,
          'X-Parse-REST-API-Key': 'rest',
        },
        qs: {
          where: JSON.stringify({
            $relatedTo: {
              object: { __type: 'Pointer', className: 'RelParentNoGet', objectId: parent.id },
              key: 'members',
            },
          }),
        },
      }).catch(e => e);
      expect(res.data.results).toEqual([]);
    });
  });

  describe('(GHSA-rmhf-xv62-rm99) $relatedTo count query omits caller auth for protectedFields', () => {
    let childLinked;
    let parent;
    let roleUser;
    let otherUser;

    const relatedToWhere = (parentId, key, extra = {}) => ({
      $relatedTo: {
        object: { __type: 'Pointer', className: 'RelParent', objectId: parentId },
        key,
      },
      ...extra,
    });

    const queryChild = (where, qs = {}, headers = {}) =>
      request({
        method: 'GET',
        url: `${Parse.serverURL}/classes/RelChild`,
        headers: {
          'X-Parse-Application-Id': Parse.applicationId,
          'X-Parse-REST-API-Key': 'rest',
          ...headers,
        },
        qs: { where: JSON.stringify(where), ...qs },
      }).catch(e => e);

    // Mirrors the JS SDK `query.count()` request: `count=1&limit=0` skips the
    // find path entirely, so only the count path is exercised.
    const countChild = (where, headers = {}) => queryChild(where, { count: 1, limit: 0 }, headers);
    const findChild = (where, headers = {}) => queryChild(where, {}, headers);

    const setProtectedFields = async protectedFields => {
      const schema = new Parse.Schema('RelParent');
      schema.setCLP({
        find: { '*': true },
        get: { '*': true },
        count: { '*': true },
        create: { '*': true },
        update: { '*': true },
        delete: { '*': true },
        addField: {},
        protectedFields,
      });
      await schema.update();
    };

    beforeEach(async () => {
      const schema = new Parse.Schema('RelParent');
      schema.addString('name');
      schema.addRelation('secretRel', 'RelChild');
      schema.setCLP({
        find: { '*': true },
        get: { '*': true },
        count: { '*': true },
        create: { '*': true },
        update: { '*': true },
        delete: { '*': true },
        addField: {},
        // Protected only for members of the Guest role, with no '*' entry, so
        // the guard has to resolve the caller's identity to enforce it.
        protectedFields: { 'role:Guest': ['secretRel'] },
      });
      await schema.save();

      roleUser = await Parse.User.signUp('relCountRoleUser', 'pw');
      otherUser = await Parse.User.signUp('relCountOtherUser', 'pw');

      const roleAcl = new Parse.ACL();
      roleAcl.setPublicReadAccess(true);
      const role = new Parse.Role('Guest', roleAcl);
      role.getUsers().add(roleUser);
      await role.save(null, { useMasterKey: true });

      childLinked = new Parse.Object('RelChild', { value: 'linked child' });
      await childLinked.save(null, { useMasterKey: true });

      // Publicly readable parent, so the owning-object read passes and only the
      // protected relation key decides the outcome.
      const publicAcl = new Parse.ACL();
      publicAcl.setPublicReadAccess(true);
      parent = new Parse.Object('RelParent', { name: 'protected-key parent' });
      parent.setACL(publicAcl);
      parent.relation('secretRel').add(childLinked);
      await parent.save(null, { useMasterKey: true });
    });

    it('denies count with $relatedTo on a relation protected for the caller role', async () => {
      const headers = { 'X-Parse-Session-Token': roleUser.getSessionToken() };
      const find = await findChild(relatedToWhere(parent.id, 'secretRel'), headers);
      expect(find.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      expect(find.data.error).toBe('Permission denied');

      const count = await countChild(relatedToWhere(parent.id, 'secretRel'), headers);
      expect(count.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      expect(count.data.error).toBe('Permission denied');
    });

    it('does not act as a membership oracle via count with an objectId constraint', async () => {
      const res = await countChild(
        relatedToWhere(parent.id, 'secretRel', { objectId: childLinked.id }),
        { 'X-Parse-Session-Token': roleUser.getSessionToken() }
      );
      expect(res.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      expect(res.data.error).toBe('Permission denied');
    });

    it('allows count for a user outside the protected role', async () => {
      const res = await countChild(relatedToWhere(parent.id, 'secretRel'), {
        'X-Parse-Session-Token': otherUser.getSessionToken(),
      });
      expect(res.data.count).toBe(1);
    });

    it('denies count with $relatedTo on a relation protected for authenticated users', async () => {
      await setProtectedFields({ authenticated: ['secretRel'] });
      const res = await countChild(relatedToWhere(parent.id, 'secretRel'), {
        'X-Parse-Session-Token': otherUser.getSessionToken(),
      });
      expect(res.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      expect(res.data.error).toBe('Permission denied');

      // The `authenticated` group does not apply to unauthenticated callers.
      const publicRes = await countChild(relatedToWhere(parent.id, 'secretRel'));
      expect(publicRes.data.count).toBe(1);
    });

    it('denies count with $relatedTo on a relation protected for a specific user', async () => {
      await setProtectedFields({ [roleUser.id]: ['secretRel'] });
      const res = await countChild(relatedToWhere(parent.id, 'secretRel'), {
        'X-Parse-Session-Token': roleUser.getSessionToken(),
      });
      expect(res.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      expect(res.data.error).toBe('Permission denied');

      const other = await countChild(relatedToWhere(parent.id, 'secretRel'), {
        'X-Parse-Session-Token': otherUser.getSessionToken(),
      });
      expect(other.data.count).toBe(1);
    });

    it('denies count with $relatedTo on a relation protected for the public', async () => {
      await setProtectedFields({ '*': ['secretRel'] });
      const res = await countChild(relatedToWhere(parent.id, 'secretRel'));
      expect(res.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      expect(res.data.error).toBe('Permission denied');
    });

    it('allows master key count on a protected relation', async () => {
      await setProtectedFields({ '*': ['secretRel'] });
      const res = await countChild(relatedToWhere(parent.id, 'secretRel'), {
        'X-Parse-Master-Key': Parse.masterKey,
      });
      expect(res.data.count).toBe(1);
    });

    it('allows maintenance key count on a protected relation', async () => {
      await setProtectedFields({ '*': ['secretRel'] });
      const res = await countChild(relatedToWhere(parent.id, 'secretRel'), {
        'X-Parse-Maintenance-Key': 'testing',
      });
      expect(res.data.count).toBe(1);
    });
  });

  describe('(GHSA-58m4-cqvw-4vgh) $relatedTo owning objectId accepts query operators', () => {
    let childPublic;
    let childPrivateLink;
    let parentPublic;
    let parentPrivate;

    const relatedToWhere = (object, key, extra = {}) => ({
      $relatedTo: { object, key },
      ...extra,
    });

    const pointer = objectId => ({ __type: 'Pointer', className: 'RelParent', objectId });

    const queryChild = (where, qs = {}, headers = {}) =>
      request({
        method: 'GET',
        url: `${Parse.serverURL}/classes/RelChild`,
        headers: {
          'X-Parse-Application-Id': Parse.applicationId,
          'X-Parse-REST-API-Key': 'rest',
          ...headers,
        },
        qs: { where: JSON.stringify(where), ...qs },
      }).catch(e => e);

    beforeEach(async () => {
      const schema = new Parse.Schema('RelParent');
      schema.addString('name');
      schema.addRelation('members', 'RelChild');
      schema.setCLP({
        find: { '*': true },
        get: { '*': true },
        count: { '*': true },
        create: { '*': true },
        update: { '*': true },
        delete: { '*': true },
        addField: {},
      });
      await schema.save();

      // Both children are publicly readable, so the target-class ACL never hides
      // them; the only thing protecting childPrivateLink's membership is the
      // private owning object's ACL.
      const publicAcl = new Parse.ACL();
      publicAcl.setPublicReadAccess(true);

      childPublic = new Parse.Object('RelChild', { value: 'public child' });
      childPublic.setACL(publicAcl);
      childPrivateLink = new Parse.Object('RelChild', { value: 'private-linked child' });
      childPrivateLink.setACL(publicAcl);
      await Parse.Object.saveAll([childPublic, childPrivateLink], { useMasterKey: true });

      // Publicly readable owning object linked to childPublic.
      parentPublic = new Parse.Object('RelParent', { name: 'public parent' });
      parentPublic.setACL(publicAcl);
      parentPublic.relation('members').add(childPublic);
      await parentPublic.save(null, { useMasterKey: true });

      // Owner-only owning object linked to childPrivateLink. A public caller
      // cannot read this parent, so it must never learn childPrivateLink is a
      // member of it.
      const privateAcl = new Parse.ACL();
      privateAcl.setPublicReadAccess(false);
      privateAcl.setPublicWriteAccess(false);
      parentPrivate = new Parse.Object('RelParent', { name: 'private parent' });
      parentPrivate.setACL(privateAcl);
      parentPrivate.relation('members').add(childPrivateLink);
      await parentPrivate.save(null, { useMasterKey: true });
    });

    it('rejects a $relatedTo whose owning objectId is a query operator', async () => {
      const res = await queryChild(relatedToWhere(pointer({ $gt: '' }), 'members'));
      expect(res.data.code).toBe(Parse.Error.INVALID_QUERY);
      // The membership of the unreadable private parent must not leak.
      expect(res.data.results).toBeUndefined();
    });

    it('rejects a $relatedTo whose owning objectId uses $ne', async () => {
      const res = await queryChild(relatedToWhere(pointer({ $ne: 'does-not-exist' }), 'members'));
      expect(res.data.code).toBe(Parse.Error.INVALID_QUERY);
    });

    it('rejects an operator owning objectId on the count oracle variant', async () => {
      const res = await queryChild(relatedToWhere(pointer({ $gt: '' }), 'members'), {
        count: 1,
        limit: 0,
      });
      expect(res.data.code).toBe(Parse.Error.INVALID_QUERY);
      expect(res.data.count).toBeUndefined();
    });

    it('rejects an operator owning objectId nested in $or', async () => {
      const res = await queryChild({ $or: [relatedToWhere(pointer({ $gt: '' }), 'members')] });
      expect(res.data.code).toBe(Parse.Error.INVALID_QUERY);
    });

    it('rejects a $relatedTo whose owning className is not a string', async () => {
      const res = await queryChild(
        relatedToWhere(
          { __type: 'Pointer', className: { $gt: '' }, objectId: parentPublic.id },
          'members'
        )
      );
      expect(res.data.code).toBe(Parse.Error.INVALID_QUERY);
    });

    it('rejects a $relatedTo whose relation key is not a string', async () => {
      const res = await queryChild(relatedToWhere(pointer(parentPublic.id), { $gt: '' }));
      expect(res.data.code).toBe(Parse.Error.INVALID_QUERY);
    });

    it('still returns related objects for a well-formed owning objectId', async () => {
      const res = await queryChild(relatedToWhere(pointer(parentPublic.id), 'members'));
      expect(res.data.results.length).toBe(1);
      expect(res.data.results[0].objectId).toBe(childPublic.id);
    });

    it('rejects an operator owning objectId even for the master key', async () => {
      const res = await queryChild(relatedToWhere(pointer({ $gt: '' }), 'members'), {}, {
        'X-Parse-Master-Key': Parse.masterKey,
      });
      expect(res.data.code).toBe(Parse.Error.INVALID_QUERY);
      expect(res.data.results).toBeUndefined();
    });
  });

  describe('(GHSA-j7mm-f4rv-6q6q) Protected fields bypass via LiveQuery dot-notation WHERE', () => {
    let obj;

    beforeEach(async () => {
      Parse.CoreManager.getLiveQueryController().setDefaultLiveQueryClient(null);
      await reconfigureServer({
        liveQuery: { classNames: ['SecretClass'] },
        startLiveQueryServer: true,
        verbose: false,
        silent: true,
      });
      const config = Config.get(Parse.applicationId);
      const schemaController = await config.database.loadSchema();
      await schemaController.addClassIfNotExists(
        'SecretClass',
        { secretObj: { type: 'Object' }, publicField: { type: 'String' } },
      );
      await schemaController.updateClass(
        'SecretClass',
        {},
        {
          find: { '*': true },
          get: { '*': true },
          create: { '*': true },
          update: { '*': true },
          delete: { '*': true },
          addField: {},
          protectedFields: { '*': ['secretObj'] },
        }
      );

      obj = new Parse.Object('SecretClass');
      obj.set('secretObj', { apiKey: 'SENSITIVE_KEY_123', score: 42 });
      obj.set('publicField', 'visible');
      await obj.save(null, { useMasterKey: true });
    });

    afterEach(async () => {
      const client = await Parse.CoreManager.getLiveQueryController().getDefaultLiveQueryClient();
      if (client) {
        await client.close();
      }
    });

    it('should reject LiveQuery subscription with dot-notation on protected field in where clause', async () => {
      const query = new Parse.Query('SecretClass');
      query._addCondition('secretObj.apiKey', '$eq', 'SENSITIVE_KEY_123');
      await expectAsync(query.subscribe()).toBeRejectedWith(
        new Parse.Error(Parse.Error.OPERATION_FORBIDDEN, 'Permission denied')
      );
    });

    it('should reject LiveQuery subscription with protected field directly in where clause', async () => {
      const query = new Parse.Query('SecretClass');
      query.exists('secretObj');
      await expectAsync(query.subscribe()).toBeRejectedWith(
        new Parse.Error(Parse.Error.OPERATION_FORBIDDEN, 'Permission denied')
      );
    });

    it('should reject LiveQuery subscription with protected field in $or', async () => {
      const q1 = new Parse.Query('SecretClass');
      q1._addCondition('secretObj.apiKey', '$eq', 'SENSITIVE_KEY_123');
      const q2 = new Parse.Query('SecretClass');
      q2._addCondition('secretObj.apiKey', '$eq', 'other');
      const query = Parse.Query.or(q1, q2);
      await expectAsync(query.subscribe()).toBeRejectedWith(
        new Parse.Error(Parse.Error.OPERATION_FORBIDDEN, 'Permission denied')
      );
    });

    it('should reject LiveQuery subscription with protected field in $and', async () => {
      // Build $and manually since Parse SDK doesn't expose it directly
      const query = new Parse.Query('SecretClass');
      query._where = { $and: [{ 'secretObj.apiKey': 'SENSITIVE_KEY_123' }, { publicField: 'visible' }] };
      await expectAsync(query.subscribe()).toBeRejectedWith(
        new Parse.Error(Parse.Error.OPERATION_FORBIDDEN, 'Permission denied')
      );
    });

    it('should reject LiveQuery subscription with protected field in $nor', async () => {
      // Build $nor manually since Parse SDK doesn't expose it directly
      const query = new Parse.Query('SecretClass');
      query._where = { $nor: [{ 'secretObj.apiKey': 'SENSITIVE_KEY_123' }] };
      await expectAsync(query.subscribe()).toBeRejectedWith(
        new Parse.Error(Parse.Error.OPERATION_FORBIDDEN, 'Permission denied')
      );
    });

    it('should reject LiveQuery subscription with $regex on protected field (boolean oracle)', async () => {
      const query = new Parse.Query('SecretClass');
      query._addCondition('secretObj.apiKey', '$regex', '^S');
      await expectAsync(query.subscribe()).toBeRejectedWith(
        new Parse.Error(Parse.Error.OPERATION_FORBIDDEN, 'Permission denied')
      );
    });

    it('should reject LiveQuery subscription with deeply nested dot-notation on protected field', async () => {
      const query = new Parse.Query('SecretClass');
      query._addCondition('secretObj.nested.deep.key', '$eq', 'value');
      await expectAsync(query.subscribe()).toBeRejectedWith(
        new Parse.Error(Parse.Error.OPERATION_FORBIDDEN, 'Permission denied')
      );
    });

    it('should allow LiveQuery subscription on non-protected fields and strip protected fields from response', async () => {
      const query = new Parse.Query('SecretClass');
      query.exists('publicField');
      const subscription = await query.subscribe();
      await Promise.all([
        new Promise(resolve => {
          subscription.on('update', object => {
            expect(object.get('secretObj')).toBeUndefined();
            expect(object.get('publicField')).toBe('updated');
            resolve();
          });
        }),
        obj.save({ publicField: 'updated' }, { useMasterKey: true }),
      ]);
    });

    it('should reject admin user querying protected field when both * and role protect it', async () => {
      // Common case: protectedFields has both '*' and 'role:admin' entries.
      // Even without resolving user roles, the '*' protection applies and blocks the query.
      // This validates that role-based exemptions are irrelevant when '*' covers the field.
      const config = Config.get(Parse.applicationId);
      const schemaController = await config.database.loadSchema();
      await schemaController.updateClass(
        'SecretClass',
        {},
        {
          find: { '*': true },
          get: { '*': true },
          create: { '*': true },
          update: { '*': true },
          delete: { '*': true },
          addField: {},
          protectedFields: { '*': ['secretObj'], 'role:admin': ['secretObj'] },
        }
      );

      const user = new Parse.User();
      user.setUsername('adminuser');
      user.setPassword('password');
      await user.signUp();

      const roleACL = new Parse.ACL();
      roleACL.setPublicReadAccess(true);
      const role = new Parse.Role('admin', roleACL);
      role.getUsers().add(user);
      await role.save(null, { useMasterKey: true });

      const query = new Parse.Query('SecretClass');
      query._addCondition('secretObj.apiKey', '$eq', 'SENSITIVE_KEY_123');
      await expectAsync(query.subscribe(user.getSessionToken())).toBeRejectedWith(
        new Parse.Error(Parse.Error.OPERATION_FORBIDDEN, 'Permission denied')
      );
    });

    it('should reject when role-only protection exists without a * entry', async () => {
      // Edge case: protectedFields only has a role entry, no '*'. The subscriber's
      // roles are resolved (GHSA-9jpp-xhh6-75mf), so the role entry applies and the
      // WHERE clause on the protected field is rejected for members of that role.
      const config = Config.get(Parse.applicationId);
      const schemaController = await config.database.loadSchema();
      await schemaController.updateClass(
        'SecretClass',
        {},
        {
          find: { '*': true },
          get: { '*': true },
          create: { '*': true },
          update: { '*': true },
          delete: { '*': true },
          addField: {},
          protectedFields: { 'role:admin': ['secretObj'] },
        }
      );

      const user = new Parse.User();
      user.setUsername('adminuser2');
      user.setPassword('password');
      await user.signUp();

      const roleACL = new Parse.ACL();
      roleACL.setPublicReadAccess(true);
      const role = new Parse.Role('admin', roleACL);
      role.getUsers().add(user);
      await role.save(null, { useMasterKey: true });

      const query = new Parse.Query('SecretClass');
      query._addCondition('secretObj.apiKey', '$eq', 'SENSITIVE_KEY_123');
      await expectAsync(query.subscribe(user.getSessionToken())).toBeRejectedWith(
        new Parse.Error(Parse.Error.OPERATION_FORBIDDEN, 'Permission denied')
      );
    });

    // Note: master key bypass is inherently tested by the `!client.hasMasterKey` guard
    // in the implementation. Testing master key LiveQuery requires configuring keyPairs
    // in the LiveQuery server config, which is not part of the default test setup.
  });

  describe('(GHSA-w54v-hf9p-8856) User enumeration via email verification endpoint', () => {
    const { resolvingPromise } = require('../lib/TestUtils');
    let sendVerificationEmail;

    // Resolves when the email is sent
    function verificationEmailSent() {
      const sendPromise = resolvingPromise();
      sendVerificationEmail.and.callFake(() => sendPromise.resolve());
      return sendPromise;
    }

    async function createTestUsers() {
      let sendPromise = verificationEmailSent();
      const user = new Parse.User();
      user.setUsername('testuser');
      user.setPassword('password123');
      user.set('email', 'unverified@example.com');
      await user.signUp();
      await sendPromise;

      sendPromise = verificationEmailSent();
      const user2 = new Parse.User();
      user2.setUsername('verifieduser');
      user2.setPassword('password123');
      user2.set('email', 'verified@example.com');
      await user2.signUp();
      await sendPromise;
      const config = Config.get(Parse.applicationId);
      await config.database.update(
        '_User',
        { username: 'verifieduser' },
        { emailVerified: true }
      );
    }

    describe('default (emailVerifySuccessOnInvalidEmail: true)', () => {
      beforeEach(async () => {
        sendVerificationEmail = jasmine.createSpy('sendVerificationEmail');
        await reconfigureServer({
          appName: 'test',
          publicServerURL: 'http://localhost:8378/1',
          verifyUserEmails: true,
          emailAdapter: {
            sendVerificationEmail,
            sendPasswordResetEmail: () => Promise.resolve(),
            sendMail: () => {},
          },
        });
        await createTestUsers();
      });
      it('returns success for non-existent email', async () => {
        const response = await request({
          url: 'http://localhost:8378/1/verificationEmailRequest',
          method: 'POST',
          body: { email: 'nonexistent@example.com' },
          headers: {
            'X-Parse-Application-Id': Parse.applicationId,
            'X-Parse-REST-API-Key': 'rest',
            'Content-Type': 'application/json',
          },
        });
        expect(response.status).toBe(200);
        expect(response.data).toEqual({});
      });

      it('returns success for already verified email', async () => {
        const response = await request({
          url: 'http://localhost:8378/1/verificationEmailRequest',
          method: 'POST',
          body: { email: 'verified@example.com' },
          headers: {
            'X-Parse-Application-Id': Parse.applicationId,
            'X-Parse-REST-API-Key': 'rest',
            'Content-Type': 'application/json',
          },
        });
        expect(response.status).toBe(200);
        expect(response.data).toEqual({});
      });

      it('returns success for unverified email', async () => {
        sendVerificationEmail.calls.reset();
        const sendPromise = verificationEmailSent();
        const response = await request({
          url: 'http://localhost:8378/1/verificationEmailRequest',
          method: 'POST',
          body: { email: 'unverified@example.com' },
          headers: {
            'X-Parse-Application-Id': Parse.applicationId,
            'X-Parse-REST-API-Key': 'rest',
            'Content-Type': 'application/json',
          },
        });
        expect(response.status).toBe(200);
        expect(response.data).toEqual({});
        await sendPromise;
        expect(sendVerificationEmail).toHaveBeenCalledTimes(1);
      });

      it('does not send verification email for non-existent email', async () => {
        sendVerificationEmail.calls.reset();
        await request({
          url: 'http://localhost:8378/1/verificationEmailRequest',
          method: 'POST',
          body: { email: 'nonexistent@example.com' },
          headers: {
            'X-Parse-Application-Id': Parse.applicationId,
            'X-Parse-REST-API-Key': 'rest',
            'Content-Type': 'application/json',
          },
        });
        expect(sendVerificationEmail).not.toHaveBeenCalled();
      });

      it('does not send verification email for already verified email', async () => {
        sendVerificationEmail.calls.reset();
        await request({
          url: 'http://localhost:8378/1/verificationEmailRequest',
          method: 'POST',
          body: { email: 'verified@example.com' },
          headers: {
            'X-Parse-Application-Id': Parse.applicationId,
            'X-Parse-REST-API-Key': 'rest',
            'Content-Type': 'application/json',
          },
        });
        expect(sendVerificationEmail).not.toHaveBeenCalled();
      });
    });

    describe('opt-out (emailVerifySuccessOnInvalidEmail: false)', () => {
      beforeEach(async () => {
        sendVerificationEmail = jasmine.createSpy('sendVerificationEmail');
        await reconfigureServer({
          appName: 'test',
          publicServerURL: 'http://localhost:8378/1',
          verifyUserEmails: true,
          emailVerifySuccessOnInvalidEmail: false,
          emailAdapter: {
            sendVerificationEmail,
            sendPasswordResetEmail: () => Promise.resolve(),
            sendMail: () => {},
          },
        });
        await createTestUsers();
      });

      it('returns error for non-existent email', async () => {
        const response = await request({
          url: 'http://localhost:8378/1/verificationEmailRequest',
          method: 'POST',
          body: { email: 'nonexistent@example.com' },
          headers: {
            'X-Parse-Application-Id': Parse.applicationId,
            'X-Parse-REST-API-Key': 'rest',
            'Content-Type': 'application/json',
          },
        }).catch(e => e);
        expect(response.data.code).toBe(Parse.Error.EMAIL_NOT_FOUND);
      });

      it('returns error for already verified email', async () => {
        const response = await request({
          url: 'http://localhost:8378/1/verificationEmailRequest',
          method: 'POST',
          body: { email: 'verified@example.com' },
          headers: {
            'X-Parse-Application-Id': Parse.applicationId,
            'X-Parse-REST-API-Key': 'rest',
            'Content-Type': 'application/json',
          },
        }).catch(e => e);
        expect(response.data.code).toBe(Parse.Error.OTHER_CAUSE);
        expect(response.data.error).toBe('Email verified@example.com is already verified.');
      });

      it('sends verification email for unverified email', async () => {
        sendVerificationEmail.calls.reset();
        const sendPromise = verificationEmailSent();
        await request({
          url: 'http://localhost:8378/1/verificationEmailRequest',
          method: 'POST',
          body: { email: 'unverified@example.com' },
          headers: {
            'X-Parse-Application-Id': Parse.applicationId,
            'X-Parse-REST-API-Key': 'rest',
            'Content-Type': 'application/json',
          },
        });
        await sendPromise;
        expect(sendVerificationEmail).toHaveBeenCalledTimes(1);
      });
    });

    it('rejects invalid emailVerifySuccessOnInvalidEmail values', async () => {
      const invalidValues = [[], {}, 0, 1, '', 'string'];
      for (const value of invalidValues) {
        await expectAsync(
          reconfigureServer({
            appName: 'test',
            publicServerURL: 'http://localhost:8378/1',
            verifyUserEmails: true,
            emailVerifySuccessOnInvalidEmail: value,
            emailAdapter: {
              sendVerificationEmail: () => {},
              sendPasswordResetEmail: () => Promise.resolve(),
              sendMail: () => {},
            },
          })
        ).toBeRejectedWith('emailVerifySuccessOnInvalidEmail must be a boolean value');
      }
    });
  });

  describe('(GHSA-4m9m-p9j9-5hjw) User enumeration via signup endpoint', () => {
    async function updateCLP(permissions) {
      const response = await fetch(Parse.serverURL + '/schemas/_User', {
        method: 'PUT',
        headers: {
          'X-Parse-Application-Id': Parse.applicationId,
          'X-Parse-Master-Key': Parse.masterKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ classLevelPermissions: permissions }),
      });
      const body = await response.json();
      if (body.error) {
        throw body;
      }
    }

    it('does not reveal existing username when public create CLP is disabled', async () => {
      const user = new Parse.User();
      user.setUsername('existingUser');
      user.setPassword('password123');
      await user.signUp();
      await Parse.User.logOut();

      await updateCLP({
        get: { '*': true },
        find: { '*': true },
        create: {},
        update: { '*': true },
        delete: { '*': true },
        addField: {},
      });

      const response = await request({
        url: 'http://localhost:8378/1/classes/_User',
        method: 'POST',
        body: { username: 'existingUser', password: 'otherpassword' },
        headers: {
          'X-Parse-Application-Id': Parse.applicationId,
          'X-Parse-REST-API-Key': 'rest',
          'Content-Type': 'application/json',
        },
      }).catch(e => e);
      expect(response.data.code).not.toBe(Parse.Error.USERNAME_TAKEN);
      expect(response.data.error).not.toContain('Account already exists');
      expect(response.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
    });

    it('does not reveal existing email when public create CLP is disabled', async () => {
      const user = new Parse.User();
      user.setUsername('emailUser');
      user.setPassword('password123');
      user.setEmail('existing@example.com');
      await user.signUp();
      await Parse.User.logOut();

      await updateCLP({
        get: { '*': true },
        find: { '*': true },
        create: {},
        update: { '*': true },
        delete: { '*': true },
        addField: {},
      });

      const response = await request({
        url: 'http://localhost:8378/1/classes/_User',
        method: 'POST',
        body: { username: 'newUser', password: 'otherpassword', email: 'existing@example.com' },
        headers: {
          'X-Parse-Application-Id': Parse.applicationId,
          'X-Parse-REST-API-Key': 'rest',
          'Content-Type': 'application/json',
        },
      }).catch(e => e);
      expect(response.data.code).not.toBe(Parse.Error.EMAIL_TAKEN);
      expect(response.data.error).not.toContain('Account already exists');
      expect(response.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
    });

    it('still returns username taken error when public create CLP is enabled', async () => {
      const user = new Parse.User();
      user.setUsername('existingUser');
      user.setPassword('password123');
      await user.signUp();
      await Parse.User.logOut();

      const response = await request({
        url: 'http://localhost:8378/1/classes/_User',
        method: 'POST',
        body: { username: 'existingUser', password: 'otherpassword' },
        headers: {
          'X-Parse-Application-Id': Parse.applicationId,
          'X-Parse-REST-API-Key': 'rest',
          'Content-Type': 'application/json',
        },
      }).catch(e => e);
      expect(response.data.code).toBe(Parse.Error.USERNAME_TAKEN);
    });
  });

  describe('(GHSA-p49q-9w65-f9p7) User update runs checks against the target account before authorization', () => {
    const restHeaders = extra => ({
      'X-Parse-Application-Id': Parse.applicationId,
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
      ...extra,
    });

    // Resolves with the HTTP response for both success and error so callers can compare them
    const updateUser = (objectId, body, extraHeaders = {}) =>
      request({
        url: `http://localhost:8378/1/users/${objectId}`,
        method: 'PUT',
        body,
        headers: restHeaders(extraHeaders),
      }).then(
        response => response,
        error => error
      );

    // Signs up a user and returns its id and a live session token (no logout, which would revoke it)
    const createUser = async (username, password) => {
      const user = new Parse.User();
      user.setUsername(username);
      user.setPassword(password);
      await user.signUp();
      return { id: user.id, sessionToken: user.getSessionToken() };
    };

    // Comparable response signature: an oracle exists if two guesses answer differently
    const signature = response => `${response.status}:${response.data && response.data.code}`;

    describe('maxPasswordHistory', () => {
      beforeEach(async () => {
        await reconfigureServer({ passwordPolicy: { maxPasswordHistory: 3 } });
      });

      it('unauthenticated update does not reveal whether a guessed password matches the target', async () => {
        const victim = await createUser('victimHistory', 'VictimSecret123');
        const match = await updateUser(victim.id, { password: 'VictimSecret123' });
        const wrong = await updateUser(victim.id, { password: 'WrongGuess999' });
        expect(match.data.code).toBe(Parse.Error.SESSION_MISSING);
        expect(wrong.data.code).toBe(Parse.Error.SESSION_MISSING);
        expect(match.data.error).not.toContain('should not be the same');
        expect(signature(match)).toBe(signature(wrong));
      });

      it('authenticated cross-user update does not reveal whether a guessed password matches the target', async () => {
        const victim = await createUser('victimHistory', 'VictimSecret123');
        const attacker = await createUser('attackerHistory', 'AttackerPass123');
        const auth = { 'X-Parse-Session-Token': attacker.sessionToken };
        const match = await updateUser(victim.id, { password: 'VictimSecret123' }, auth);
        const wrong = await updateUser(victim.id, { password: 'WrongGuess999' }, auth);
        expect(match.data.code).toBe(Parse.Error.SESSION_MISSING);
        expect(wrong.data.code).toBe(Parse.Error.SESSION_MISSING);
        expect(match.data.error).not.toContain('should not be the same');
        expect(signature(match)).toBe(signature(wrong));
      });

      it('authenticated update cannot retarget the check to another user via a body objectId', async () => {
        const victim = await createUser('victimHistory', 'VictimSecret123');
        const attacker = await createUser('attackerHistory', 'AttackerPass123');
        const auth = { 'X-Parse-Session-Token': attacker.sessionToken };
        // The URL addresses the attacker's own record; the body objectId points at the victim
        const match = await updateUser(
          attacker.id,
          { objectId: victim.id, password: 'VictimSecret123' },
          auth
        );
        const wrong = await updateUser(
          attacker.id,
          { objectId: victim.id, password: 'WrongGuess999' },
          auth
        );
        expect(match.data.code).toBe(Parse.Error.SESSION_MISSING);
        expect(wrong.data.code).toBe(Parse.Error.SESSION_MISSING);
        expect(signature(match)).toBe(signature(wrong));
      });

      it('does not answer a nonexistent target with an internal server error', async () => {
        const unauthenticated = await updateUser('doesNotExist0', { password: 'Anything123' });
        expect(unauthenticated.status).not.toBe(500);
        expect(unauthenticated.data.code).toBe(Parse.Error.SESSION_MISSING);
        const attacker = await createUser('attackerHistory', 'AttackerPass123');
        const authenticated = await updateUser(
          'doesNotExist0',
          { password: 'Anything123' },
          { 'X-Parse-Session-Token': attacker.sessionToken }
        );
        expect(authenticated.status).not.toBe(500);
        expect(authenticated.data.code).toBe(Parse.Error.SESSION_MISSING);
      });

      it('still enforces the password history for the owner', async () => {
        const owner = await createUser('ownerHistory', 'OwnerPass123');
        const auth = { 'X-Parse-Session-Token': owner.sessionToken };
        const repeat = await updateUser(owner.id, { password: 'OwnerPass123' }, auth);
        expect(repeat.data.code).toBe(Parse.Error.VALIDATION_ERROR);
        expect(repeat.data.error).toContain('should not be the same');
        const fresh = await updateUser(owner.id, { password: 'FreshPass456' }, auth);
        expect(fresh.status).toBe(200);
      });

      it('still enforces the password history for the master key', async () => {
        const target = await createUser('targetHistory', 'TargetPass123');
        const master = { 'X-Parse-Master-Key': Parse.masterKey };
        const repeat = await updateUser(target.id, { password: 'TargetPass123' }, master);
        expect(repeat.data.code).toBe(Parse.Error.VALIDATION_ERROR);
        const fresh = await updateUser(target.id, { password: 'FreshPass456' }, master);
        expect(fresh.status).toBe(200);
      });

      it('still enforces the password history for the maintenance key', async () => {
        const target = await createUser('targetHistory', 'TargetPass123');
        const maintenance = { 'X-Parse-Maintenance-Key': 'testing' };
        const repeat = await updateUser(target.id, { password: 'TargetPass123' }, maintenance);
        expect(repeat.data.code).toBe(Parse.Error.VALIDATION_ERROR);
        const fresh = await updateUser(target.id, { password: 'FreshPass456' }, maintenance);
        expect(fresh.status).toBe(200);
      });

      it('answers a nonexistent target with OBJECT_NOT_FOUND for the master and maintenance keys', async () => {
        for (const headers of [
          { 'X-Parse-Master-Key': Parse.masterKey },
          { 'X-Parse-Maintenance-Key': 'testing' },
        ]) {
          const response = await updateUser('doesNotExist0', { password: 'Anything123' }, headers);
          expect(response.status).not.toBe(500);
          expect(response.data.code).toBe(Parse.Error.OBJECT_NOT_FOUND);
        }
      });

      it('answers a user deleted during the update with OBJECT_NOT_FOUND', async () => {
        const DatabaseController = require('../lib/Controllers/DatabaseController');
        const target = await createUser('targetHistory', 'TargetPass123');
        const find = DatabaseController.prototype.find;
        let historyReads = 0;
        // Simulate the user being deleted between the history check and the history save
        spyOn(DatabaseController.prototype, 'find').and.callFake(function (className, query, options, ...rest) {
          if (className === '_User' && options?.keys?.includes('_password_history')) {
            historyReads++;
            if (historyReads === 2) {
              return Promise.resolve([]);
            }
          }
          return find.call(this, className, query, options, ...rest);
        });
        const response = await updateUser(
          target.id,
          { password: 'FreshPass456' },
          { 'X-Parse-Master-Key': Parse.masterKey }
        );
        expect(historyReads).toBe(2);
        expect(response.status).not.toBe(500);
        expect(response.data.code).toBe(Parse.Error.OBJECT_NOT_FOUND);
      });

      it('lets a user with write access through the ACL change the password', async () => {
        const target = await createUser('targetHistory', 'TargetPass123');
        const writer = await createUser('writerHistory', 'WriterPass123');
        const acl = new Parse.ACL();
        acl.setReadAccess(target.id, true);
        acl.setWriteAccess(target.id, true);
        acl.setReadAccess(writer.id, true);
        acl.setWriteAccess(writer.id, true);
        const targetUser = Parse.User.createWithoutData(target.id);
        targetUser.setACL(acl);
        await targetUser.save(null, { useMasterKey: true });
        const auth = { 'X-Parse-Session-Token': writer.sessionToken };
        const repeat = await updateUser(target.id, { password: 'TargetPass123' }, auth);
        expect(repeat.data.code).toBe(Parse.Error.VALIDATION_ERROR);
        expect(repeat.data.error).toContain('should not be the same');
        const fresh = await updateUser(target.id, { password: 'FreshPass456' }, auth);
        expect(fresh.status).toBe(200);
      });

      it('lets a user with write access through a role change the password', async () => {
        const target = await createUser('targetHistory', 'TargetPass123');
        const writer = await createUser('writerHistory', 'WriterPass123');
        const role = new Parse.Role('userAdmins', new Parse.ACL());
        role.getUsers().add(Parse.User.createWithoutData(writer.id));
        await role.save(null, { useMasterKey: true });
        const acl = new Parse.ACL();
        acl.setReadAccess(target.id, true);
        acl.setWriteAccess(target.id, true);
        acl.setRoleReadAccess('userAdmins', true);
        acl.setRoleWriteAccess('userAdmins', true);
        const targetUser = Parse.User.createWithoutData(target.id);
        targetUser.setACL(acl);
        await targetUser.save(null, { useMasterKey: true });
        const auth = { 'X-Parse-Session-Token': writer.sessionToken };
        const repeat = await updateUser(target.id, { password: 'TargetPass123' }, auth);
        expect(repeat.data.code).toBe(Parse.Error.VALIDATION_ERROR);
        const fresh = await updateUser(target.id, { password: 'FreshPass456' }, auth);
        expect(fresh.status).toBe(200);
      });
    });

    describe('doNotAllowUsername', () => {
      beforeEach(async () => {
        await reconfigureServer({ passwordPolicy: { doNotAllowUsername: true } });
      });

      it('unauthenticated update does not reveal the target username', async () => {
        const victim = await createUser('hiddenname', 'VictimSecret123');
        const contains = await updateUser(victim.id, { password: 'xhiddennamex9' });
        const free = await updateUser(victim.id, { password: 'nothinghere9' });
        expect(contains.data.code).toBe(Parse.Error.SESSION_MISSING);
        expect(free.data.code).toBe(Parse.Error.SESSION_MISSING);
        expect(contains.data.error).not.toContain('cannot contain your username');
        expect(signature(contains)).toBe(signature(free));
      });

      it('authenticated cross-user update does not reveal the target username', async () => {
        const victim = await createUser('hiddenname', 'VictimSecret123');
        const attacker = await createUser('attackerName', 'AttackerPass123');
        const auth = { 'X-Parse-Session-Token': attacker.sessionToken };
        const contains = await updateUser(victim.id, { password: 'xhiddennamex9' }, auth);
        const free = await updateUser(victim.id, { password: 'nothinghere9' }, auth);
        expect(contains.data.code).toBe(Parse.Error.SESSION_MISSING);
        expect(free.data.code).toBe(Parse.Error.SESSION_MISSING);
        expect(contains.data.error).not.toContain('cannot contain your username');
        expect(signature(contains)).toBe(signature(free));
      });

      it('does not answer a nonexistent target with an internal server error', async () => {
        const response = await updateUser('doesNotExist0', { password: 'Anything123' });
        expect(response.status).not.toBe(500);
        expect(response.data.code).toBe(Parse.Error.SESSION_MISSING);
      });

      it('answers a nonexistent target with OBJECT_NOT_FOUND for the master key', async () => {
        const response = await updateUser(
          'doesNotExist0',
          { password: 'Anything123' },
          { 'X-Parse-Master-Key': Parse.masterKey }
        );
        expect(response.status).not.toBe(500);
        expect(response.data.code).toBe(Parse.Error.OBJECT_NOT_FOUND);
      });

      it('still rejects a password containing the username for the owner', async () => {
        const owner = await createUser('ownername', 'OwnerPass123');
        const auth = { 'X-Parse-Session-Token': owner.sessionToken };
        const contains = await updateUser(owner.id, { password: 'xownernamex9' }, auth);
        expect(contains.data.code).toBe(Parse.Error.VALIDATION_ERROR);
        expect(contains.data.error).toContain('cannot contain your username');
        const free = await updateUser(owner.id, { password: 'FreshPass456' }, auth);
        expect(free.status).toBe(200);
      });
    });

    describe('without a password policy', () => {
      beforeEach(async () => {
        await reconfigureServer();
      });

      it('rejects an unauthenticated user update before the username uniqueness check', async () => {
        await createUser('takenName', 'OtherPass123');
        const victim = await createUser('plainVictim', 'VictimSecret123');
        const response = await updateUser(victim.id, { username: 'takenName' });
        expect(response.data.code).toBe(Parse.Error.SESSION_MISSING);
      });

      it('authenticated cross-user update does not reveal whether a username is taken', async () => {
        await createUser('takenName', 'OtherPass123');
        const victim = await createUser('plainVictim', 'VictimSecret123');
        const attacker = await createUser('plainAttacker', 'AttackerPass123');
        const auth = { 'X-Parse-Session-Token': attacker.sessionToken };
        const taken = await updateUser(victim.id, { username: 'takenName' }, auth);
        const free = await updateUser(victim.id, { username: 'freeName' }, auth);
        expect(taken.data.code).toBe(Parse.Error.SESSION_MISSING);
        expect(free.data.code).toBe(Parse.Error.SESSION_MISSING);
        expect(signature(taken)).toBe(signature(free));
      });

      it('authenticated cross-user update does not reveal whether an email is taken', async () => {
        const other = new Parse.User();
        other.set({ username: 'emailOwner', password: 'OtherPass123', email: 'taken@example.com' });
        await other.signUp();
        const victim = await createUser('plainVictim', 'VictimSecret123');
        const attacker = await createUser('plainAttacker', 'AttackerPass123');
        const auth = { 'X-Parse-Session-Token': attacker.sessionToken };
        const taken = await updateUser(victim.id, { email: 'taken@example.com' }, auth);
        const free = await updateUser(victim.id, { email: 'free@example.com' }, auth);
        expect(taken.data.code).toBe(Parse.Error.SESSION_MISSING);
        expect(free.data.code).toBe(Parse.Error.SESSION_MISSING);
        expect(signature(taken)).toBe(signature(free));
      });

      it('rejects a body objectId that addresses another user', async () => {
        const other = await createUser('plainOther', 'OtherPass123');
        const owner = await createUser('plainOwner', 'OwnerPass123');
        const response = await updateUser(
          owner.id,
          { objectId: other.id, nickname: 'me' },
          { 'X-Parse-Session-Token': owner.sessionToken }
        );
        expect(response.data.code).toBe(Parse.Error.SESSION_MISSING);
      });

      it('rejects a cross-user update carrying authData before reading the target authData', async () => {
        const Auth = require('../lib/Auth');
        const victim = await createUser('plainVictim', 'VictimSecret123');
        const attacker = await createUser('plainAttacker', 'AttackerPass123');
        const spy = spyOn(Auth, 'findUsersWithAuthData').and.callThrough();
        const body = { authData: { anonymous: { id: '00000000-0000-4000-8000-000000000000' } } };
        const unauthenticated = await updateUser(victim.id, body);
        const authenticated = await updateUser(victim.id, body, {
          'X-Parse-Session-Token': attacker.sessionToken,
        });
        expect(unauthenticated.data.code).toBe(Parse.Error.SESSION_MISSING);
        expect(authenticated.data.code).toBe(Parse.Error.SESSION_MISSING);
        expect(spy).not.toHaveBeenCalled();
      });

      it('runs the _User beforeSave trigger only for an authorized update', async () => {
        let calls = 0;
        Parse.Cloud.beforeSave(Parse.User, () => {
          calls++;
        });
        const victim = await createUser('plainVictim', 'VictimSecret123');
        const attacker = await createUser('plainAttacker', 'AttackerPass123');
        calls = 0;
        const denied = await updateUser(
          victim.id,
          { nickname: 'x' },
          { 'X-Parse-Session-Token': attacker.sessionToken }
        );
        expect(denied.data.code).toBe(Parse.Error.SESSION_MISSING);
        expect(calls).toBe(0);
        const allowed = await updateUser(
          victim.id,
          { nickname: 'x' },
          { 'X-Parse-Session-Token': victim.sessionToken }
        );
        expect(allowed.status).toBe(200);
        expect(calls).toBe(1);
      });

      it('does not add a write-access read when the owner updates the own record', async () => {
        const DatabaseController = require('../lib/Controllers/DatabaseController');
        const owner = await createUser('plainOwner', 'OwnerPass123');
        const spy = spyOn(DatabaseController.prototype, 'update').and.callThrough();
        const response = await updateUser(
          owner.id,
          { nickname: 'me' },
          { 'X-Parse-Session-Token': owner.sessionToken }
        );
        expect(response.status).toBe(200);
        const validateOnlyCalls = spy.calls
          .allArgs()
          .filter(args => args[0] === '_User' && args[5] === true);
        expect(validateOnlyCalls.length).toBe(0);
      });

      it('still lets the owner update the own record', async () => {
        const owner = await createUser('plainOwner', 'OwnerPass123');
        const response = await updateUser(
          owner.id,
          { nickname: 'me' },
          { 'X-Parse-Session-Token': owner.sessionToken }
        );
        expect(response.status).toBe(200);
      });
    });
  });

  describe('(GHSA-c442-97qw-j6c6) SQL Injection via $regex query operator field name in PostgreSQL adapter', () => {
    const headers = {
      'Content-Type': 'application/json',
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'X-Parse-Master-Key': 'test',
    };
    const serverURL = 'http://localhost:8378/1';

    beforeEach(async () => {
      const obj = new Parse.Object('TestClass');
      obj.set('playerName', 'Alice');
      obj.set('score', 100);
      await obj.save(null, { useMasterKey: true });
    });

    it('rejects field names containing double quotes in $regex query with master key', async () => {
      const maliciousField = 'playerName" OR 1=1 --';
      const response = await request({
        method: 'GET',
        url: `${serverURL}/classes/TestClass`,
        headers,
        qs: {
          where: JSON.stringify({
            [maliciousField]: { $regex: 'x' },
          }),
        },
      }).catch(e => e);
      expect(response.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
    });

    it('rejects field names containing single quotes in $regex query with master key', async () => {
      const maliciousField = "playerName' OR '1'='1";
      const response = await request({
        method: 'GET',
        url: `${serverURL}/classes/TestClass`,
        headers,
        qs: {
          where: JSON.stringify({
            [maliciousField]: { $regex: 'x' },
          }),
        },
      }).catch(e => e);
      expect(response.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
    });

    it('rejects field names containing semicolons in $regex query with master key', async () => {
      const maliciousField = 'playerName; DROP TABLE "TestClass" --';
      const response = await request({
        method: 'GET',
        url: `${serverURL}/classes/TestClass`,
        headers,
        qs: {
          where: JSON.stringify({
            [maliciousField]: { $regex: 'x' },
          }),
        },
      }).catch(e => e);
      expect(response.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
    });

    it('rejects field names containing parentheses in $regex query with master key', async () => {
      const maliciousField = 'playerName" ~ \'x\' OR (SELECT 1) --';
      const response = await request({
        method: 'GET',
        url: `${serverURL}/classes/TestClass`,
        headers,
        qs: {
          where: JSON.stringify({
            [maliciousField]: { $regex: 'x' },
          }),
        },
      }).catch(e => e);
      expect(response.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
    });

    it('allows legitimate $regex query with master key', async () => {
      const response = await request({
        method: 'GET',
        url: `${serverURL}/classes/TestClass`,
        headers,
        qs: {
          where: JSON.stringify({
            playerName: { $regex: 'Ali' },
          }),
        },
      });
      expect(response.data.results.length).toBe(1);
      expect(response.data.results[0].playerName).toBe('Alice');
    });

    it('allows legitimate $regex query with dot notation and master key', async () => {
      const obj = new Parse.Object('TestClass');
      obj.set('metadata', { tag: 'hello-world' });
      await obj.save(null, { useMasterKey: true });
      const response = await request({
        method: 'GET',
        url: `${serverURL}/classes/TestClass`,
        headers,
        qs: {
          where: JSON.stringify({
            'metadata.tag': { $regex: 'hello' },
          }),
        },
      });
      expect(response.data.results.length).toBe(1);
      expect(response.data.results[0].metadata.tag).toBe('hello-world');
    });

    it('allows legitimate $regex query without master key', async () => {
      const response = await request({
        method: 'GET',
        url: `${serverURL}/classes/TestClass`,
        headers: {
          'Content-Type': 'application/json',
          'X-Parse-Application-Id': 'test',
          'X-Parse-REST-API-Key': 'rest',
        },
        qs: {
          where: JSON.stringify({
            playerName: { $regex: 'Ali' },
          }),
        },
      });
      expect(response.data.results.length).toBe(1);
      expect(response.data.results[0].playerName).toBe('Alice');
    });

    it('rejects field names with SQL injection via non-$regex operators with master key', async () => {
      const maliciousField = 'playerName" OR 1=1 --';
      const response = await request({
        method: 'GET',
        url: `${serverURL}/classes/TestClass`,
        headers,
        qs: {
          where: JSON.stringify({
            [maliciousField]: { $exists: true },
          }),
        },
      }).catch(e => e);
      expect(response.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
    });

    describe('validateQuery key name enforcement', () => {
      const maliciousField = 'field"; DROP TABLE test --';
      const noMasterHeaders = {
        'Content-Type': 'application/json',
        'X-Parse-Application-Id': 'test',
        'X-Parse-REST-API-Key': 'rest',
      };

      it('rejects malicious field name in find without master key', async () => {
        const response = await request({
          method: 'GET',
          url: `${serverURL}/classes/TestClass`,
          headers: noMasterHeaders,
          qs: {
            where: JSON.stringify({ [maliciousField]: 'value' }),
          },
        }).catch(e => e);
        expect(response.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
      });

      it('rejects malicious field name in find with master key', async () => {
        const response = await request({
          method: 'GET',
          url: `${serverURL}/classes/TestClass`,
          headers,
          qs: {
            where: JSON.stringify({ [maliciousField]: 'value' }),
          },
        }).catch(e => e);
        expect(response.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
      });

      it('allows master key to query whitelisted internal field _email_verify_token', async () => {
        await reconfigureServer({
          verifyUserEmails: true,
          emailAdapter: {
            sendVerificationEmail: () => Promise.resolve(),
            sendPasswordResetEmail: () => Promise.resolve(),
            sendMail: () => {},
          },
          appName: 'test',
          publicServerURL: 'http://localhost:8378/1',
        });
        const user = new Parse.User();
        user.setUsername('testuser');
        user.setPassword('testpass');
        user.setEmail('test@example.com');
        await user.signUp();
        const response = await request({
          method: 'GET',
          url: `${serverURL}/classes/_User`,
          headers,
          qs: {
            where: JSON.stringify({ _email_verify_token: { $exists: true } }),
          },
        });
        expect(response.data.results.length).toBeGreaterThan(0);
      });

      it('rejects non-master key querying internal field _email_verify_token', async () => {
        const response = await request({
          method: 'GET',
          url: `${serverURL}/classes/_User`,
          headers: noMasterHeaders,
          qs: {
            where: JSON.stringify({ _email_verify_token: { $exists: true } }),
          },
        }).catch(e => e);
        expect(response.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
      });

      describe('non-master key cannot update internal fields', () => {
        const internalFields = [
          '_rperm',
          '_wperm',
          '_hashed_password',
          '_email_verify_token',
          '_perishable_token',
          '_perishable_token_expires_at',
          '_email_verify_token_expires_at',
          '_failed_login_count',
          '_account_lockout_expires_at',
          '_password_changed_at',
          '_password_history',
          '_tombstone',
          '_session_token',
        ];

        for (const field of internalFields) {
          it(`rejects non-master key updating ${field}`, async () => {
            const user = new Parse.User();
            user.setUsername(`updatetest_${field}`);
            user.setPassword('password123');
            await user.signUp();
            const response = await request({
              method: 'PUT',
              url: `${serverURL}/classes/_User/${user.id}`,
              headers: {
                'Content-Type': 'application/json',
                'X-Parse-Application-Id': 'test',
                'X-Parse-REST-API-Key': 'rest',
                'X-Parse-Session-Token': user.getSessionToken(),
              },
              body: JSON.stringify({ [field]: 'malicious_value' }),
            }).catch(e => e);
            expect(response.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
          });
        }
      });
    });

    describe('(GHSA-2cjm-2gwv-m892) OAuth2 adapter singleton shares mutable state across providers', () => {
      it('should return isolated adapter instances for different OAuth2 providers', () => {
        const { loadAuthAdapter } = require('../lib/Adapters/Auth/index');

        const authOptions = {
          providerA: {
            oauth2: true,
            tokenIntrospectionEndpointUrl: 'https://a.example.com/introspect',
            useridField: 'sub',
            appidField: 'aud',
            appIds: ['appA'],
          },
          providerB: {
            oauth2: true,
            tokenIntrospectionEndpointUrl: 'https://b.example.com/introspect',
            useridField: 'sub',
            appidField: 'aud',
            appIds: ['appB'],
          },
        };

        const resultA = loadAuthAdapter('providerA', authOptions);
        const resultB = loadAuthAdapter('providerB', authOptions);

        // Adapters must be different instances to prevent cross-contamination
        expect(resultA.adapter).not.toBe(resultB.adapter);

        // After loading providerB, providerA's config must still be intact
        expect(resultA.adapter.tokenIntrospectionEndpointUrl).toBe('https://a.example.com/introspect');
        expect(resultA.adapter.appIds).toEqual(['appA']);
        expect(resultB.adapter.tokenIntrospectionEndpointUrl).toBe('https://b.example.com/introspect');
        expect(resultB.adapter.appIds).toEqual(['appB']);
      });

      it('should not allow concurrent OAuth2 auth requests to cross-contaminate provider config', async () => {
        await reconfigureServer({
          auth: {
            oauthProviderA: {
              oauth2: true,
              tokenIntrospectionEndpointUrl: 'https://a.example.com/introspect',
              useridField: 'sub',
              appidField: 'aud',
              appIds: ['appA'],
            },
            oauthProviderB: {
              oauth2: true,
              tokenIntrospectionEndpointUrl: 'https://b.example.com/introspect',
              useridField: 'sub',
              appidField: 'aud',
              appIds: ['appB'],
            },
          },
        });

        // Provider A: valid token with appA audience
        // Provider B: valid token with appB audience
        mockFetch([
          {
            url: 'https://a.example.com/introspect',
            method: 'POST',
            response: {
              ok: true,
              json: () => Promise.resolve({ active: true, sub: 'user1', aud: 'appA' }),
            },
          },
          {
            url: 'https://b.example.com/introspect',
            method: 'POST',
            response: {
              ok: true,
              json: () => Promise.resolve({ active: true, sub: 'user2', aud: 'appB' }),
            },
          },
        ]);

        // Both providers should authenticate independently without cross-contamination
        const [userA, userB] = await Promise.all([
          Parse.User.logInWith('oauthProviderA', {
            authData: { id: 'user1', access_token: 'tokenA' },
          }),
          Parse.User.logInWith('oauthProviderB', {
            authData: { id: 'user2', access_token: 'tokenB' },
          }),
        ]);

        expect(userA.id).toBeDefined();
        expect(userB.id).toBeDefined();
      });
    });

    describe('(GHSA-p2x3-8689-cwpg) GraphQL WebSocket middleware bypass', () => {
      let httpServer;
      const gqlPort = 13399;

      const gqlHeaders = {
        'X-Parse-Application-Id': 'test',
        'X-Parse-Javascript-Key': 'test',
        'Content-Type': 'application/json',
      };

      async function setupGraphQLServer(serverOptions = {}, graphQLOptions = {}) {
        if (httpServer) {
          await new Promise(resolve => httpServer.close(resolve));
        }
        const server = await reconfigureServer(serverOptions);
        const expressApp = express();
        httpServer = http.createServer(expressApp);
        expressApp.use('/parse', server.app);
        const parseGraphQLServer = new ParseGraphQLServer(server, {
          graphQLPath: '/graphql',
          ...graphQLOptions,
        });
        parseGraphQLServer.applyGraphQL(expressApp);
        await new Promise(resolve => httpServer.listen({ port: gqlPort }, resolve));
        return parseGraphQLServer;
      }

      async function gqlRequest(query, headers = gqlHeaders) {
        const response = await fetch(`http://localhost:${gqlPort}/graphql`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ query }),
        });
        return { status: response.status, body: await response.json().catch(() => null) };
      }

      afterEach(async () => {
        if (httpServer) {
          await new Promise(resolve => httpServer.close(resolve));
          httpServer = null;
        }
      });

      it('should not have createSubscriptions method', async () => {
        const pgServer = await setupGraphQLServer();
        expect(pgServer.createSubscriptions).toBeUndefined();
      });

      it('should not accept WebSocket connections on /subscriptions path', async () => {
        await setupGraphQLServer();
        const connectionResult = await new Promise((resolve) => {
          const socket = new ws(`ws://localhost:${gqlPort}/subscriptions`);
          socket.on('open', () => {
            socket.close();
            resolve('connected');
          });
          socket.on('error', () => {
            resolve('refused');
          });
          setTimeout(() => {
            socket.close();
            resolve('timeout');
          }, 2000);
        });
        expect(connectionResult).not.toBe('connected');
      });

      it('HTTP GraphQL should still work with API key', async () => {
        await setupGraphQLServer();
        const result = await gqlRequest('{ health }');
        expect(result.status).toBe(200);
        expect(result.body?.data?.health).toBeTruthy();
      });

      it('HTTP GraphQL should still reject requests without API key', async () => {
        await setupGraphQLServer();
        const result = await gqlRequest('{ health }', { 'Content-Type': 'application/json' });
        expect(result.status).toBe(403);
      });

      it('HTTP introspection control should still work', async () => {
        await setupGraphQLServer({}, { graphQLPublicIntrospection: false });
        const result = await gqlRequest('{ __schema { types { name } } }');
        expect(result.body?.errors).toBeDefined();
        expect(result.body.errors[0].message).toContain('Introspection is not allowed');
      });

      it('HTTP complexity limits should still work', async () => {
        await setupGraphQLServer({ requestComplexity: { graphQLFields: 5 } });
        const fields = Array.from({ length: 10 }, (_, i) => `f${i}: health`).join(' ');
        const result = await gqlRequest(`{ ${fields} }`);
        expect(result.body?.errors).toBeDefined();
        expect(result.body.errors[0].message).toMatch(/exceeds maximum allowed/);
      });
    });

    describe('(GHSA-9ccr-fpp6-78qf) Schema poisoning via __proto__ bypassing requestKeywordDenylist and addField CLP', () => {
      const headers = {
        'Content-Type': 'application/json',
        'X-Parse-Application-Id': 'test',
        'X-Parse-REST-API-Key': 'rest',
      };

      it('rejects __proto__ in request body via HTTP', async () => {
        const response = await request({
          headers,
          method: 'POST',
          url: 'http://localhost:8378/1/classes/ProtoTest',
          body: JSON.stringify(JSON.parse('{"name":"test","__proto__":{"injected":"value"}}')),
        }).catch(e => e);
        expect(response.status).toBe(400);
        const text = typeof response.data === 'string' ? JSON.parse(response.data) : response.data;
        expect(text.code).toBe(Parse.Error.INVALID_KEY_NAME);
        expect(text.error).toContain('__proto__');
      });

      it('does not add fields to a locked schema via __proto__', async () => {
        const schema = new Parse.Schema('LockedSchema');
        schema.addString('name');
        schema.setCLP({
          find: { '*': true },
          get: { '*': true },
          create: { '*': true },
          update: { '*': true },
          delete: { '*': true },
          addField: {},
        });
        await schema.save();

        // Attempt to inject a field via __proto__
        const response = await request({
          headers,
          method: 'POST',
          url: 'http://localhost:8378/1/classes/LockedSchema',
          body: JSON.stringify(JSON.parse('{"name":"test","__proto__":{"newField":"bypassed"}}')),
        }).catch(e => e);

        // Should be rejected by denylist
        expect(response.status).toBe(400);

        // Verify schema was not modified
        const schemaResponse = await request({
          headers: {
            'X-Parse-Application-Id': 'test',
            'X-Parse-Master-Key': 'test',
          },
          method: 'GET',
          url: 'http://localhost:8378/1/schemas/LockedSchema',
        });
        const fields = schemaResponse.data.fields;
        expect(fields.newField).toBeUndefined();
      });

      it('does not cause schema type conflict via __proto__', async () => {
        const schema = new Parse.Schema('TypeConflict');
        schema.addString('name');
        schema.addString('score');
        schema.setCLP({
          find: { '*': true },
          get: { '*': true },
          create: { '*': true },
          update: { '*': true },
          delete: { '*': true },
          addField: {},
        });
        await schema.save();

        // Attempt to inject 'score' as Number via __proto__
        const response = await request({
          headers,
          method: 'POST',
          url: 'http://localhost:8378/1/classes/TypeConflict',
          body: JSON.stringify(JSON.parse('{"name":"test","__proto__":{"score":42}}')),
        }).catch(e => e);

        // Should be rejected by denylist
        expect(response.status).toBe(400);

        // Verify 'score' field is still String type
        const obj = new Parse.Object('TypeConflict');
        obj.set('name', 'valid');
        obj.set('score', 'string-value');
        await obj.save();
        expect(obj.get('score')).toBe('string-value');
      });
    });
  });

  describe('(GHSA-9xp9-j92r-p88v) Stack overflow process crash via deeply nested query operators', () => {
    it('rejects deeply nested $or query when queryDepth is set', async () => {
      await reconfigureServer({
        requestComplexity: { queryDepth: 10 },
      });
      const auth = require('../lib/Auth');
      const rest = require('../lib/rest');
      const config = Config.get('test');
      let where = { username: 'test' };
      for (let i = 0; i < 15; i++) {
        where = { $or: [where, { username: 'test' }] };
      }
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeRejectedWith(
        jasmine.objectContaining({
          message: jasmine.stringMatching(/Query condition nesting depth exceeds maximum allowed depth/),
        })
      );
    });

    it('rejects deeply nested query before transform pipeline processes it', async () => {
      await reconfigureServer({
        requestComplexity: { queryDepth: 10 },
      });
      const auth = require('../lib/Auth');
      const rest = require('../lib/rest');
      const config = Config.get('test');
      // Depth 50 bypasses the fix because RestQuery.js transform pipeline
      // recursively traverses the structure before validateQuery() is reached
      let where = { username: 'test' };
      for (let i = 0; i < 50; i++) {
        where = { $and: [where] };
      }
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeRejectedWith(
        jasmine.objectContaining({
          message: jasmine.stringMatching(/Query condition nesting depth exceeds maximum allowed depth/),
        })
      );
    });

    it('rejects deeply nested query via REST API without authentication', async () => {
      await reconfigureServer({
        requestComplexity: { queryDepth: 10 },
      });
      let where = { username: 'test' };
      for (let i = 0; i < 50; i++) {
        where = { $or: [where] };
      }
      await expectAsync(
        request({
          method: 'GET',
          url: `${Parse.serverURL}/classes/_User`,
          headers: {
            'X-Parse-Application-Id': Parse.applicationId,
            'X-Parse-REST-API-Key': 'rest',
          },
          qs: { where: JSON.stringify(where) },
        })
      ).toBeRejectedWith(
        jasmine.objectContaining({
          data: jasmine.objectContaining({
            code: Parse.Error.INVALID_QUERY,
          }),
        })
      );
    });

    it('rejects deeply nested $nor query before transform pipeline', async () => {
      await reconfigureServer({
        requestComplexity: { queryDepth: 10 },
      });
      const auth = require('../lib/Auth');
      const rest = require('../lib/rest');
      const config = Config.get('test');
      let where = { username: 'test' };
      for (let i = 0; i < 50; i++) {
        where = { $nor: [where] };
      }
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeRejectedWith(
        jasmine.objectContaining({
          message: jasmine.stringMatching(/Query condition nesting depth exceeds maximum allowed depth/),
        })
      );
    });

    it('allows queries within the depth limit', async () => {
      await reconfigureServer({
        requestComplexity: { queryDepth: 10 },
      });
      const auth = require('../lib/Auth');
      const rest = require('../lib/rest');
      const config = Config.get('test');
      let where = { username: 'test' };
      for (let i = 0; i < 5; i++) {
        where = { $or: [where] };
      }
      const result = await rest.find(config, auth.nobody(config), '_User', where);
      expect(result.results).toBeDefined();
    });
  });

  describe('(GHSA-fjxm-vhvc-gcmj) LiveQuery Operator Type Confusion', () => {
    const matchesQuery = require('../lib/LiveQuery/QueryTools').matchesQuery;

    // Unit tests: matchesQuery receives the raw where clause (not {className, where})
    // just as _matchesSubscription passes subscription.query (the where clause)
    describe('matchesQuery with type-confused operators', () => {
      it('$in with object instead of array throws', () => {
        const object = { className: 'TestObject', objectId: 'obj1', name: 'abc' };
        const where = { name: { $in: { x: 1 } } };
        expect(() => matchesQuery(object, where)).toThrow();
      });

      it('$nin with object instead of array throws', () => {
        const object = { className: 'TestObject', objectId: 'obj1', name: 'abc' };
        const where = { name: { $nin: { x: 1 } } };
        expect(() => matchesQuery(object, where)).toThrow();
      });

      it('$containedBy with object instead of array throws', () => {
        const object = { className: 'TestObject', objectId: 'obj1', name: ['abc'] };
        const where = { name: { $containedBy: { x: 1 } } };
        expect(() => matchesQuery(object, where)).toThrow();
      });

      it('$containedBy with missing field throws', () => {
        const object = { className: 'TestObject', objectId: 'obj1' };
        const where = { name: { $containedBy: ['abc', 'xyz'] } };
        expect(() => matchesQuery(object, where)).toThrow();
      });

      it('$all with object field value throws', () => {
        const object = { className: 'TestObject', objectId: 'obj1', name: { x: 1 } };
        const where = { name: { $all: ['abc'] } };
        expect(() => matchesQuery(object, where)).toThrow();
      });

      it('$in with valid array does not throw', () => {
        const object = { className: 'TestObject', objectId: 'obj1', name: 'abc' };
        const where = { name: { $in: ['abc', 'xyz'] } };
        expect(() => matchesQuery(object, where)).not.toThrow();
        expect(matchesQuery(object, where)).toBe(true);
      });
    });

    // Integration test: verify that a LiveQuery subscription with type-confused
    // operators does not crash the server and other subscriptions continue working
    describe('LiveQuery integration', () => {
      beforeEach(async () => {
        Parse.CoreManager.getLiveQueryController().setDefaultLiveQueryClient(null);
        await reconfigureServer({
          liveQuery: { classNames: ['TestObject'] },
          startLiveQueryServer: true,
          verbose: false,
          silent: true,
        });
      });

      afterEach(async () => {
        const client = await Parse.CoreManager.getLiveQueryController().getDefaultLiveQueryClient();
        if (client) {
          await client.close();
        }
      });

      it('server does not crash and other subscriptions work when type-confused subscription exists', async () => {
        // First subscribe with a malformed query via manual client
        const malClient = new Parse.LiveQueryClient({
          applicationId: 'test',
          serverURL: 'ws://localhost:1337',
          javascriptKey: 'test',
        });
        malClient.open();
        const malformedQuery = new Parse.Query('TestObject');
        malformedQuery._where = { name: { $in: { x: 1 } } };
        await malClient.subscribe(malformedQuery);

        // Then subscribe with a valid query using the default client
        const validQuery = new Parse.Query('TestObject');
        validQuery.equalTo('name', 'test');
        const validSubscription = await validQuery.subscribe();

        try {
          const createPromise = new Promise(resolve => {
            validSubscription.on('create', object => {
              expect(object.get('name')).toBe('test');
              resolve();
            });
          });

          const obj = new Parse.Object('TestObject');
          obj.set('name', 'test');
          await obj.save();
          await createPromise;
        } finally {
          malClient.close();
        }
      });
    });

    describe('(GHSA-wjqw-r9x4-j59v) Empty authData session issuance bypass', () => {
      const signupHeaders = {
        'Content-Type': 'application/json',
        'X-Parse-Application-Id': 'test',
        'X-Parse-REST-API-Key': 'rest',
      };

      it('rejects signup with empty authData and no credentials', async () => {
        await reconfigureServer({ enableAnonymousUsers: false });
        const res = await request({
          method: 'POST',
          url: 'http://localhost:8378/1/users',
          headers: signupHeaders,
          body: JSON.stringify({ authData: {} }),
        }).catch(e => e);
        expect(res.status).toBe(400);
        expect(res.data.code).toBe(Parse.Error.USERNAME_MISSING);
      });

      it('rejects signup with empty authData and no credentials when anonymous users enabled', async () => {
        await reconfigureServer({ enableAnonymousUsers: true });
        const res = await request({
          method: 'POST',
          url: 'http://localhost:8378/1/users',
          headers: signupHeaders,
          body: JSON.stringify({ authData: {} }),
        }).catch(e => e);
        expect(res.status).toBe(400);
        expect(res.data.code).toBe(Parse.Error.USERNAME_MISSING);
      });

      it('rejects signup with authData containing only empty provider data and no credentials', async () => {
        const res = await request({
          method: 'POST',
          url: 'http://localhost:8378/1/users',
          headers: signupHeaders,
          body: JSON.stringify({ authData: { bogus: {} } }),
        }).catch(e => e);
        expect(res.status).toBe(400);
        expect(res.data.code).toBe(Parse.Error.USERNAME_MISSING);
      });

      it('rejects signup with authData containing null provider data and no credentials', async () => {
        const res = await request({
          method: 'POST',
          url: 'http://localhost:8378/1/users',
          headers: signupHeaders,
          body: JSON.stringify({ authData: { bogus: null } }),
        }).catch(e => e);
        expect(res.status).toBe(400);
        expect(res.data.code).toBe(Parse.Error.USERNAME_MISSING);
      });

      it('rejects signup with non-object authData provider value even when credentials are provided', async () => {
        const res = await request({
          method: 'POST',
          url: 'http://localhost:8378/1/users',
          headers: signupHeaders,
          body: JSON.stringify({ username: 'bogusauth', password: 'pass1234', authData: { bogus: 'x' } }),
        }).catch(e => e);
        expect(res.status).toBe(400);
        expect(res.data.code).toBe(Parse.Error.UNSUPPORTED_SERVICE);
      });

      it('allows signup with empty authData when username and password are provided', async () => {
        const res = await request({
          method: 'POST',
          url: 'http://localhost:8378/1/users',
          headers: signupHeaders,
          body: JSON.stringify({ username: 'emptyauth', password: 'pass1234', authData: {} }),
        });
        expect(res.data.objectId).toBeDefined();
        expect(res.data.sessionToken).toBeDefined();
      });
    });

    describe('(GHSA-r3xq-68wh-gwvh) Password reset single-use token bypass via concurrent requests', () => {
      let sendPasswordResetEmail;

      beforeAll(async () => {
        sendPasswordResetEmail = jasmine.createSpy('sendPasswordResetEmail');
        await reconfigureServer({
          appName: 'test',
          publicServerURL: 'http://localhost:8378/1',
          emailAdapter: {
            sendVerificationEmail: () => Promise.resolve(),
            sendPasswordResetEmail,
            sendMail: () => {},
          },
        });
      });

      it('rejects concurrent password resets using the same token', async () => {
        const user = new Parse.User();
        user.setUsername('resetuser');
        user.setPassword('originalPass1!');
        user.setEmail('resetuser@example.com');
        await user.signUp();

        await Parse.User.requestPasswordReset('resetuser@example.com');

        // Get the perishable token directly from the database
        const config = Config.get('test');
        const results = await config.database.adapter.find(
          '_User',
          { fields: {} },
          { username: 'resetuser' },
          { limit: 1 }
        );
        const token = results[0]._perishable_token;
        expect(token).toBeDefined();

        // Send two concurrent password reset requests with different passwords
        const resetRequest = password =>
          request({
            method: 'POST',
            url: 'http://localhost:8378/1/apps/test/request_password_reset',
            body: `new_password=${encodeURIComponent(password)}&token=${encodeURIComponent(token)}`,
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              'X-Requested-With': 'XMLHttpRequest',
            },
            followRedirects: false,
          });

        const [resultA, resultB] = await Promise.allSettled([
          resetRequest('PasswordA1!'),
          resetRequest('PasswordB1!'),
        ]);

        // Exactly one request should succeed and one should fail
        const succeeded = [resultA, resultB].filter(r => r.status === 'fulfilled');
        const failed = [resultA, resultB].filter(r => r.status === 'rejected');
        expect(succeeded.length).toBe(1);
        expect(failed.length).toBe(1);

        // The failed request should indicate invalid token
        expect(failed[0].reason.text).toContain(
          'Failed to reset password: username / email / token is invalid'
        );

        // The token should be consumed
        const afterResults = await config.database.adapter.find(
          '_User',
          { fields: {} },
          { username: 'resetuser' },
          { limit: 1 }
        );
        expect(afterResults[0]._perishable_token).toBeUndefined();

        // Verify login works with the winning password
        const winningPassword =
          succeeded[0] === resultA ? 'PasswordA1!' : 'PasswordB1!';
        const loggedIn = await Parse.User.logIn('resetuser', winningPassword);
        expect(loggedIn.getUsername()).toBe('resetuser');
      });
    });
  });

  describe('(GHSA-5hmj-jcgp-6hff) Protected fields leak via LiveQuery afterEvent trigger', () => {
    let obj;

    beforeEach(async () => {
      Parse.CoreManager.getLiveQueryController().setDefaultLiveQueryClient(null);
      await reconfigureServer({
        liveQuery: { classNames: ['SecretClass'] },
        startLiveQueryServer: true,
        verbose: false,
        silent: true,
      });
      Parse.Cloud.afterLiveQueryEvent('SecretClass', () => {});
      const config = Config.get(Parse.applicationId);
      const schemaController = await config.database.loadSchema();
      await schemaController.addClassIfNotExists('SecretClass', {
        secretField: { type: 'String' },
        publicField: { type: 'String' },
      });
      await schemaController.updateClass(
        'SecretClass',
        {},
        {
          find: { '*': true },
          get: { '*': true },
          create: { '*': true },
          update: { '*': true },
          delete: { '*': true },
          addField: {},
          protectedFields: { '*': ['secretField'] },
        }
      );
      obj = new Parse.Object('SecretClass');
      obj.set('secretField', 'SENSITIVE_DATA');
      obj.set('publicField', 'visible');
      await obj.save(null, { useMasterKey: true });
    });

    afterEach(async () => {
      const client = await Parse.CoreManager.getLiveQueryController().getDefaultLiveQueryClient();
      if (client) {
        await client.close();
      }
    });

    it('should not leak protected fields on update event when afterEvent trigger is registered', async () => {
      const query = new Parse.Query('SecretClass');
      const subscription = await query.subscribe();
      await Promise.all([
        new Promise(resolve => {
          subscription.on('update', (object, original) => {
            expect(object.get('secretField')).toBeUndefined();
            expect(object.get('publicField')).toBe('updated');
            expect(original.get('secretField')).toBeUndefined();
            expect(original.get('publicField')).toBe('visible');
            resolve();
          });
        }),
        obj.save({ publicField: 'updated' }, { useMasterKey: true }),
      ]);
    });

    it('should not leak protected fields on create event when afterEvent trigger is registered', async () => {
      const query = new Parse.Query('SecretClass');
      const subscription = await query.subscribe();
      await Promise.all([
        new Promise(resolve => {
          subscription.on('create', object => {
            expect(object.get('secretField')).toBeUndefined();
            expect(object.get('publicField')).toBe('new');
            resolve();
          });
        }),
        new Parse.Object('SecretClass').save(
          { secretField: 'SECRET', publicField: 'new' },
          { useMasterKey: true }
        ),
      ]);
    });

    it('should not leak protected fields on delete event when afterEvent trigger is registered', async () => {
      const query = new Parse.Query('SecretClass');
      const subscription = await query.subscribe();
      await Promise.all([
        new Promise(resolve => {
          subscription.on('delete', object => {
            expect(object.get('secretField')).toBeUndefined();
            expect(object.get('publicField')).toBe('visible');
            resolve();
          });
        }),
        obj.destroy({ useMasterKey: true }),
      ]);
    });

    it('should not leak protected fields on enter event when afterEvent trigger is registered', async () => {
      const query = new Parse.Query('SecretClass');
      query.equalTo('publicField', 'match');
      const subscription = await query.subscribe();
      await Promise.all([
        new Promise(resolve => {
          subscription.on('enter', (object, original) => {
            expect(object.get('secretField')).toBeUndefined();
            expect(object.get('publicField')).toBe('match');
            expect(original.get('secretField')).toBeUndefined();
            resolve();
          });
        }),
        obj.save({ publicField: 'match' }, { useMasterKey: true }),
      ]);
    });

    it('should not leak protected fields on leave event when afterEvent trigger is registered', async () => {
      const query = new Parse.Query('SecretClass');
      query.equalTo('publicField', 'visible');
      const subscription = await query.subscribe();
      await Promise.all([
        new Promise(resolve => {
          subscription.on('leave', (object, original) => {
            expect(object.get('secretField')).toBeUndefined();
            expect(object.get('publicField')).toBe('changed');
            expect(original.get('secretField')).toBeUndefined();
            expect(original.get('publicField')).toBe('visible');
            resolve();
          });
        }),
        obj.save({ publicField: 'changed' }, { useMasterKey: true }),
      ]);
    });

    describe('(GHSA-m983-v2ff-wq65) LiveQuery shared mutable state race across concurrent subscribers', () => {
      // Helper: create a LiveQuery client, wait for open, subscribe, wait for subscription ACK
      async function createSubscribedClient({ className, masterKey, installationId }) {
        const opts = {
          applicationId: 'test',
          serverURL: 'ws://localhost:8378',
          javascriptKey: 'test',
        };
        if (masterKey) {
          opts.masterKey = 'test';
        }
        if (installationId) {
          opts.installationId = installationId;
        }
        const client = new Parse.LiveQueryClient(opts);
        client.open();
        const query = new Parse.Query(className);
        const sub = client.subscribe(query);
        await new Promise(resolve => sub.on('open', resolve));
        return { client, sub };
      }

      async function setupProtectedClass(className) {
        const config = Config.get(Parse.applicationId);
        const schemaController = await config.database.loadSchema();
        await schemaController.addClassIfNotExists(className, {
          secretField: { type: 'String' },
          publicField: { type: 'String' },
        });
        await schemaController.updateClass(
          className,
          {},
          {
            find: { '*': true },
            get: { '*': true },
            create: { '*': true },
            update: { '*': true },
            delete: { '*': true },
            addField: {},
            protectedFields: { '*': ['secretField'] },
          }
        );
      }

      it('should deliver protected fields to master key LiveQuery client', async () => {
        const className = 'MasterKeyProtectedClass';
        Parse.CoreManager.getLiveQueryController().setDefaultLiveQueryClient(null);
        await reconfigureServer({
          liveQuery: { classNames: [className] },
          liveQueryServerOptions: {
            keyPairs: { masterKey: 'test', javascriptKey: 'test' },
          },
          verbose: false,
          silent: true,
        });
        Parse.Cloud.afterLiveQueryEvent(className, () => {});
        await setupProtectedClass(className);

        const { client: masterClient, sub: masterSub } = await createSubscribedClient({
          className,
          masterKey: true,
        });

        try {
          const result = new Promise(resolve => {
            masterSub.on('create', object => {
              resolve({
                secretField: object.get('secretField'),
                publicField: object.get('publicField'),
              });
            });
          });

          const obj = new Parse.Object(className);
          obj.set('secretField', 'MASTER_VISIBLE');
          obj.set('publicField', 'public');
          await obj.save(null, { useMasterKey: true });

          const received = await result;

          // Master key client must see protected fields
          expect(received.secretField).toBe('MASTER_VISIBLE');
          expect(received.publicField).toBe('public');
        } finally {
          masterClient.close();
        }
      });

      it('should not leak protected fields to regular client when master key client subscribes concurrently on update', async () => {
        const className = 'RaceUpdateClass';
        Parse.CoreManager.getLiveQueryController().setDefaultLiveQueryClient(null);
        await reconfigureServer({
          liveQuery: { classNames: [className] },
          liveQueryServerOptions: {
            keyPairs: { masterKey: 'test', javascriptKey: 'test' },
          },
          verbose: false,
          silent: true,
        });
        Parse.Cloud.afterLiveQueryEvent(className, () => {});
        await setupProtectedClass(className);

        const { client: masterClient, sub: masterSub } = await createSubscribedClient({
          className,
          masterKey: true,
        });
        const { client: regularClient, sub: regularSub } = await createSubscribedClient({
          className,
          masterKey: false,
        });

        try {
          const obj = new Parse.Object(className);
          obj.set('secretField', 'TOP_SECRET');
          obj.set('publicField', 'visible');
          await obj.save(null, { useMasterKey: true });

          const masterResult = new Promise(resolve => {
            masterSub.on('update', object => {
              resolve({
                secretField: object.get('secretField'),
                publicField: object.get('publicField'),
              });
            });
          });
          const regularResult = new Promise(resolve => {
            regularSub.on('update', object => {
              resolve({
                secretField: object.get('secretField'),
                publicField: object.get('publicField'),
              });
            });
          });

          await obj.save({ publicField: 'updated' }, { useMasterKey: true });
          const [master, regular] = await Promise.all([masterResult, regularResult]);
          // Regular client must NOT see the secret field
          expect(regular.secretField).toBeUndefined();
          expect(regular.publicField).toBe('updated');
          // Master client must see the secret field
          expect(master.secretField).toBe('TOP_SECRET');
          expect(master.publicField).toBe('updated');
        } finally {
          masterClient.close();
          regularClient.close();
        }
      });

      it('should not leak protected fields to regular client when master key client subscribes concurrently on create', async () => {
        const className = 'RaceCreateClass';
        Parse.CoreManager.getLiveQueryController().setDefaultLiveQueryClient(null);
        await reconfigureServer({
          liveQuery: { classNames: [className] },
          liveQueryServerOptions: {
            keyPairs: { masterKey: 'test', javascriptKey: 'test' },
          },
          verbose: false,
          silent: true,
        });
        Parse.Cloud.afterLiveQueryEvent(className, () => {});
        await setupProtectedClass(className);

        const { client: masterClient, sub: masterSub } = await createSubscribedClient({
          className,
          masterKey: true,
        });
        const { client: regularClient, sub: regularSub } = await createSubscribedClient({
          className,
          masterKey: false,
        });

        try {
          const masterResult = new Promise(resolve => {
            masterSub.on('create', object => {
              resolve({
                secretField: object.get('secretField'),
                publicField: object.get('publicField'),
              });
            });
          });
          const regularResult = new Promise(resolve => {
            regularSub.on('create', object => {
              resolve({
                secretField: object.get('secretField'),
                publicField: object.get('publicField'),
              });
            });
          });

          const newObj = new Parse.Object(className);
          newObj.set('secretField', 'SECRET');
          newObj.set('publicField', 'public');
          await newObj.save(null, { useMasterKey: true });

          const [master, regular] = await Promise.all([masterResult, regularResult]);

          expect(regular.secretField).toBeUndefined();
          expect(regular.publicField).toBe('public');
          expect(master.secretField).toBe('SECRET');
          expect(master.publicField).toBe('public');
        } finally {
          masterClient.close();
          regularClient.close();
        }
      });

      it('should not leak protected fields to regular client when master key client subscribes concurrently on delete', async () => {
        const className = 'RaceDeleteClass';
        Parse.CoreManager.getLiveQueryController().setDefaultLiveQueryClient(null);
        await reconfigureServer({
          liveQuery: { classNames: [className] },
          liveQueryServerOptions: {
            keyPairs: { masterKey: 'test', javascriptKey: 'test' },
          },
          verbose: false,
          silent: true,
        });
        Parse.Cloud.afterLiveQueryEvent(className, () => {});
        await setupProtectedClass(className);

        const { client: masterClient, sub: masterSub } = await createSubscribedClient({
          className,
          masterKey: true,
        });
        const { client: regularClient, sub: regularSub } = await createSubscribedClient({
          className,
          masterKey: false,
        });

        try {
          const obj = new Parse.Object(className);
          obj.set('secretField', 'SECRET');
          obj.set('publicField', 'public');
          await obj.save(null, { useMasterKey: true });

          const masterResult = new Promise(resolve => {
            masterSub.on('delete', object => {
              resolve({
                secretField: object.get('secretField'),
                publicField: object.get('publicField'),
              });
            });
          });
          const regularResult = new Promise(resolve => {
            regularSub.on('delete', object => {
              resolve({
                secretField: object.get('secretField'),
                publicField: object.get('publicField'),
              });
            });
          });

          await obj.destroy({ useMasterKey: true });
          const [master, regular] = await Promise.all([masterResult, regularResult]);

          expect(regular.secretField).toBeUndefined();
          expect(regular.publicField).toBe('public');
          expect(master.secretField).toBe('SECRET');
          expect(master.publicField).toBe('public');
        } finally {
          masterClient.close();
          regularClient.close();
        }
      });

      it('should not corrupt object when afterEvent trigger modifies res.object for one client', async () => {
        const className = 'TriggerRaceClass';
        Parse.CoreManager.getLiveQueryController().setDefaultLiveQueryClient(null);
        await reconfigureServer({
          liveQuery: { classNames: [className] },
          startLiveQueryServer: true,
          verbose: false,
          silent: true,
        });
        Parse.Cloud.afterLiveQueryEvent(className, req => {
          if (req.object) {
            req.object.set('injected', `for-${req.installationId}`);
          }
        });
        const config = Config.get(Parse.applicationId);
        const schemaController = await config.database.loadSchema();
        await schemaController.addClassIfNotExists(className, {
          data: { type: 'String' },
          injected: { type: 'String' },
        });

        const { client: client1, sub: sub1 } = await createSubscribedClient({
          className,
          masterKey: false,
          installationId: 'client-1',
        });
        const { client: client2, sub: sub2 } = await createSubscribedClient({
          className,
          masterKey: false,
          installationId: 'client-2',
        });

        try {
          const result1 = new Promise(resolve => {
            sub1.on('create', object => {
              resolve({ data: object.get('data'), injected: object.get('injected') });
            });
          });
          const result2 = new Promise(resolve => {
            sub2.on('create', object => {
              resolve({ data: object.get('data'), injected: object.get('injected') });
            });
          });

          const newObj = new Parse.Object(className);
          newObj.set('data', 'value');
          await newObj.save(null, { useMasterKey: true });

          const [r1, r2] = await Promise.all([result1, result2]);

          expect(r1.data).toBe('value');
          expect(r2.data).toBe('value');
          expect(r1.injected).toBe('for-client-1');
          expect(r2.injected).toBe('for-client-2');
          expect(r1.injected).not.toBe(r2.injected);
        } finally {
          client1.close();
          client2.close();
        }
      });
    });

    describe('(GHSA-pfj7-wv7c-22pr) AuthData subset validation bypass with allowExpiredAuthDataToken', () => {
      let validatorSpy;

      const testAdapter = {
        validateAppId: () => Promise.resolve(),
        validateAuthData: () => Promise.resolve(),
      };

      beforeEach(async () => {
        validatorSpy = spyOn(testAdapter, 'validateAuthData').and.resolveTo({});
        await reconfigureServer({
          auth: { testAdapter },
          allowExpiredAuthDataToken: true,
        });
      });

      it('validates authData on login when incoming data is a strict subset of stored data', async () => {
        // Sign up a user with full authData (id + access_token)
        const user = new Parse.User();
        await user.save({
          authData: { testAdapter: { id: 'user123', access_token: 'valid_token' } },
        });
        validatorSpy.calls.reset();

        // Attempt to log in with only the id field (subset of stored data)
        const res = await request({
          method: 'POST',
          url: 'http://localhost:8378/1/users',
          headers: {
            'Content-Type': 'application/json',
            'X-Parse-Application-Id': 'test',
            'X-Parse-REST-API-Key': 'rest',
          },
          body: JSON.stringify({
            authData: { testAdapter: { id: 'user123' } },
          }),
        });
        expect(res.data.objectId).toBe(user.id);
        // The adapter MUST be called to validate the login attempt
        expect(validatorSpy).toHaveBeenCalled();
      });

      it('prevents account takeover via partial authData when allowExpiredAuthDataToken is enabled', async () => {
        // Sign up a user with full authData
        const user = new Parse.User();
        await user.save({
          authData: { testAdapter: { id: 'victim123', access_token: 'secret_token' } },
        });
        validatorSpy.calls.reset();

        // Simulate an attacker sending only the provider ID (no access_token)
        // The adapter should reject this because the token is missing
        validatorSpy.and.rejectWith(
          new Parse.Error(Parse.Error.SCRIPT_FAILED, 'Invalid credentials')
        );

        const res = await request({
          method: 'POST',
          url: 'http://localhost:8378/1/users',
          headers: {
            'Content-Type': 'application/json',
            'X-Parse-Application-Id': 'test',
            'X-Parse-REST-API-Key': 'rest',
          },
          body: JSON.stringify({
            authData: { testAdapter: { id: 'victim123' } },
          }),
        }).catch(e => e);

        // Login must be rejected — adapter validation must not be skipped
        expect(res.status).toBe(400);
        expect(validatorSpy).toHaveBeenCalled();
      });

      it('validates authData on login even when authData is identical', async () => {
        // Sign up with full authData
        const user = new Parse.User();
        await user.save({
          authData: { testAdapter: { id: 'user456', access_token: 'expired_token' } },
        });
        validatorSpy.calls.reset();

        // Log in with the exact same authData (all keys present, same values)
        const res = await request({
          method: 'POST',
          url: 'http://localhost:8378/1/users',
          headers: {
            'Content-Type': 'application/json',
            'X-Parse-Application-Id': 'test',
            'X-Parse-REST-API-Key': 'rest',
          },
          body: JSON.stringify({
            authData: { testAdapter: { id: 'user456', access_token: 'expired_token' } },
          }),
        });
        expect(res.data.objectId).toBe(user.id);
        // Auth providers are always validated on login regardless of allowExpiredAuthDataToken
        expect(validatorSpy).toHaveBeenCalled();
      });

      it('rejects login with identical but expired authData when adapter rejects', async () => {
        // Sign up with authData that is initially valid
        const user = new Parse.User();
        await user.save({
          authData: { testAdapter: { id: 'user_expired', access_token: 'token_now_expired' } },
        });
        validatorSpy.calls.reset();

        // Simulate the token expiring on the provider side: the adapter now
        // rejects the same token that was valid at signup time
        validatorSpy.and.rejectWith(
          new Parse.Error(Parse.Error.SCRIPT_FAILED, 'Token expired')
        );

        // Attempt login with the exact same (now-expired) authData
        const res = await request({
          method: 'POST',
          url: 'http://localhost:8378/1/users',
          headers: {
            'Content-Type': 'application/json',
            'X-Parse-Application-Id': 'test',
            'X-Parse-REST-API-Key': 'rest',
          },
          body: JSON.stringify({
            authData: { testAdapter: { id: 'user_expired', access_token: 'token_now_expired' } },
          }),
        }).catch(e => e);

        // Login must be rejected even though authData is identical to what's stored
        expect(res.status).toBe(400);
        expect(validatorSpy).toHaveBeenCalled();
      });

      it('skips validation on update when authData is a subset of stored data', async () => {
        // Sign up with full authData
        const user = new Parse.User();
        await user.save({
          authData: { testAdapter: { id: 'user789', access_token: 'valid_token' } },
        });
        validatorSpy.calls.reset();

        // Update the user with a subset of authData (simulates afterFind stripping fields)
        await request({
          method: 'PUT',
          url: `http://localhost:8378/1/users/${user.id}`,
          headers: {
            'Content-Type': 'application/json',
            'X-Parse-Application-Id': 'test',
            'X-Parse-REST-API-Key': 'rest',
            'X-Parse-Session-Token': user.getSessionToken(),
          },
          body: JSON.stringify({
            authData: { testAdapter: { id: 'user789' } },
          }),
        });
        // On update with allowExpiredAuthDataToken: true, subset data skips validation
        expect(validatorSpy).not.toHaveBeenCalled();
      });
    });
  });

  describe('(GHSA-fph2-r4qg-9576) LiveQuery bypasses CLP pointer permission enforcement', () => {
    const { sleep } = require('../lib/TestUtils');

    beforeEach(() => {
      Parse.CoreManager.getLiveQueryController().setDefaultLiveQueryClient(null);
    });

    afterEach(async () => {
      try {
        const client = await Parse.CoreManager.getLiveQueryController().getDefaultLiveQueryClient();
        if (client) {
          await client.close();
        }
      } catch (e) {
        // Ignore cleanup errors when client is not initialized
      }
    });

    async function updateCLP(className, permissions) {
      const response = await fetch(Parse.serverURL + '/schemas/' + className, {
        method: 'PUT',
        headers: {
          'X-Parse-Application-Id': Parse.applicationId,
          'X-Parse-Master-Key': Parse.masterKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ classLevelPermissions: permissions }),
      });
      const body = await response.json();
      if (body.error) {
        throw body;
      }
      return body;
    }

    it('should not deliver LiveQuery events to user not in readUserFields pointer', async () => {
      await reconfigureServer({
        liveQuery: { classNames: ['PrivateMessage'] },
        startLiveQueryServer: true,
        verbose: false,
        silent: true,
      });

      // Create users using master key to avoid session management issues
      const userA = new Parse.User();
      userA.setUsername('userA_pointer');
      userA.setPassword('password123');
      await userA.signUp();
      await Parse.User.logOut();

      // User B stays logged in for the subscription
      const userB = new Parse.User();
      userB.setUsername('userB_pointer');
      userB.setPassword('password456');
      await userB.signUp();

      // Create schema by saving an object with owner pointer, then set CLP
      const seed = new Parse.Object('PrivateMessage');
      seed.set('owner', userA);
      await seed.save(null, { useMasterKey: true });
      await seed.destroy({ useMasterKey: true });

      await updateCLP('PrivateMessage', {
        create: { '*': true },
        find: {},
        get: {},
        readUserFields: ['owner'],
      });

      // User B subscribes — should NOT receive events for User A's objects
      const query = new Parse.Query('PrivateMessage');
      const subscription = await query.subscribe(userB.getSessionToken());

      const createSpy = jasmine.createSpy('create');
      const enterSpy = jasmine.createSpy('enter');
      subscription.on('create', createSpy);
      subscription.on('enter', enterSpy);

      // Create a message owned by User A
      const msg = new Parse.Object('PrivateMessage');
      msg.set('content', 'secret message');
      msg.set('owner', userA);
      await msg.save(null, { useMasterKey: true });

      await sleep(500);

      // User B should NOT have received the create event
      expect(createSpy).not.toHaveBeenCalled();
      expect(enterSpy).not.toHaveBeenCalled();
    });

    it('should deliver LiveQuery events to user in readUserFields pointer', async () => {
      await reconfigureServer({
        liveQuery: { classNames: ['PrivateMessage2'] },
        startLiveQueryServer: true,
        verbose: false,
        silent: true,
      });

      // User A stays logged in for the subscription
      const userA = new Parse.User();
      userA.setUsername('userA_owner');
      userA.setPassword('password123');
      await userA.signUp();

      // Create schema by saving an object with owner pointer
      const seed = new Parse.Object('PrivateMessage2');
      seed.set('owner', userA);
      await seed.save(null, { useMasterKey: true });
      await seed.destroy({ useMasterKey: true });

      await updateCLP('PrivateMessage2', {
        create: { '*': true },
        find: {},
        get: {},
        readUserFields: ['owner'],
      });

      // User A subscribes — SHOULD receive events for their own objects
      const query = new Parse.Query('PrivateMessage2');
      const subscription = await query.subscribe(userA.getSessionToken());

      const createSpy = jasmine.createSpy('create');
      subscription.on('create', createSpy);

      // Create a message owned by User A
      const msg = new Parse.Object('PrivateMessage2');
      msg.set('content', 'my own message');
      msg.set('owner', userA);
      await msg.save(null, { useMasterKey: true });

      await sleep(500);

      // User A SHOULD have received the create event
      expect(createSpy).toHaveBeenCalledTimes(1);
    });

    it('should not deliver LiveQuery events when find uses pointerFields', async () => {
      await reconfigureServer({
        liveQuery: { classNames: ['PrivateDoc'] },
        startLiveQueryServer: true,
        verbose: false,
        silent: true,
      });

      const userA = new Parse.User();
      userA.setUsername('userA_doc');
      userA.setPassword('password123');
      await userA.signUp();
      await Parse.User.logOut();

      // User B stays logged in for the subscription
      const userB = new Parse.User();
      userB.setUsername('userB_doc');
      userB.setPassword('password456');
      await userB.signUp();

      // Create schema by saving an object with recipient pointer
      const seed = new Parse.Object('PrivateDoc');
      seed.set('recipient', userA);
      await seed.save(null, { useMasterKey: true });
      await seed.destroy({ useMasterKey: true });

      // Set CLP with pointerFields instead of readUserFields
      await updateCLP('PrivateDoc', {
        create: { '*': true },
        find: { pointerFields: ['recipient'] },
        get: { pointerFields: ['recipient'] },
      });

      // User B subscribes
      const query = new Parse.Query('PrivateDoc');
      const subscription = await query.subscribe(userB.getSessionToken());

      const createSpy = jasmine.createSpy('create');
      subscription.on('create', createSpy);

      // Create doc with recipient = User A (not User B)
      const doc = new Parse.Object('PrivateDoc');
      doc.set('title', 'confidential');
      doc.set('recipient', userA);
      await doc.save(null, { useMasterKey: true });

      await sleep(500);

      // User B should NOT receive events for User A's document
      expect(createSpy).not.toHaveBeenCalled();
    });

    it('should not deliver LiveQuery events to unauthenticated users for pointer-protected classes', async () => {
      await reconfigureServer({
        liveQuery: { classNames: ['SecureItem'] },
        startLiveQueryServer: true,
        verbose: false,
        silent: true,
      });

      const userA = new Parse.User();
      userA.setUsername('userA_secure');
      userA.setPassword('password123');
      await userA.signUp();
      await Parse.User.logOut();

      // Create schema
      const seed = new Parse.Object('SecureItem');
      seed.set('owner', userA);
      await seed.save(null, { useMasterKey: true });
      await seed.destroy({ useMasterKey: true });

      await updateCLP('SecureItem', {
        create: { '*': true },
        find: {},
        get: {},
        readUserFields: ['owner'],
      });

      // Unauthenticated subscription
      const query = new Parse.Query('SecureItem');
      const subscription = await query.subscribe();

      const createSpy = jasmine.createSpy('create');
      subscription.on('create', createSpy);

      const item = new Parse.Object('SecureItem');
      item.set('data', 'private');
      item.set('owner', userA);
      await item.save(null, { useMasterKey: true });

      await sleep(500);

      expect(createSpy).not.toHaveBeenCalled();
    });

    it('should handle readUserFields with array of pointers', async () => {
      await reconfigureServer({
        liveQuery: { classNames: ['SharedDoc'] },
        startLiveQueryServer: true,
        verbose: false,
        silent: true,
      });

      const userA = new Parse.User();
      userA.setUsername('userA_shared');
      userA.setPassword('password123');
      await userA.signUp();
      await Parse.User.logOut();

      // User B — don't log out, session must remain valid
      const userB = new Parse.User();
      userB.setUsername('userB_shared');
      userB.setPassword('password456');
      await userB.signUp();
      const userBSessionToken = userB.getSessionToken();

      // User C — signUp changes current user to C, but B's session stays valid
      const userC = new Parse.User();
      userC.setUsername('userC_shared');
      userC.setPassword('password789');
      await userC.signUp();
      const userCSessionToken = userC.getSessionToken();

      // Create schema with array field
      const seed = new Parse.Object('SharedDoc');
      seed.set('collaborators', [userA]);
      await seed.save(null, { useMasterKey: true });
      await seed.destroy({ useMasterKey: true });

      await updateCLP('SharedDoc', {
        create: { '*': true },
        find: {},
        get: {},
        readUserFields: ['collaborators'],
      });

      // User B subscribes — is in the collaborators array
      const queryB = new Parse.Query('SharedDoc');
      const subscriptionB = await queryB.subscribe(userBSessionToken);
      const createSpyB = jasmine.createSpy('createB');
      subscriptionB.on('create', createSpyB);

      // User C subscribes — is NOT in the collaborators array
      const queryC = new Parse.Query('SharedDoc');
      const subscriptionC = await queryC.subscribe(userCSessionToken);
      const createSpyC = jasmine.createSpy('createC');
      subscriptionC.on('create', createSpyC);

      // Create doc with collaborators = [userA, userB] (not userC)
      const doc = new Parse.Object('SharedDoc');
      doc.set('title', 'team doc');
      doc.set('collaborators', [userA, userB]);
      await doc.save(null, { useMasterKey: true });

      await sleep(500);

      // User B SHOULD receive the event (in collaborators array)
      expect(createSpyB).toHaveBeenCalledTimes(1);
      // User C should NOT receive the event
      expect(createSpyC).not.toHaveBeenCalled();
    });
  });

  describe('(GHSA-qpc3-fg4j-8hgm) Protected field change detection oracle via LiveQuery watch parameter', () => {
    const { sleep } = require('../lib/TestUtils');
    let obj;

    beforeEach(async () => {
      Parse.CoreManager.getLiveQueryController().setDefaultLiveQueryClient(null);
      await reconfigureServer({
        liveQuery: { classNames: ['SecretClass'] },
        startLiveQueryServer: true,
        verbose: false,
        silent: true,
      });
      const config = Config.get(Parse.applicationId);
      const schemaController = await config.database.loadSchema();
      await schemaController.addClassIfNotExists('SecretClass', {
        secretObj: { type: 'Object' },
        publicField: { type: 'String' },
      });
      await schemaController.updateClass(
        'SecretClass',
        {},
        {
          find: { '*': true },
          get: { '*': true },
          create: { '*': true },
          update: { '*': true },
          delete: { '*': true },
          addField: {},
          protectedFields: { '*': ['secretObj'] },
        }
      );

      obj = new Parse.Object('SecretClass');
      obj.set('secretObj', { apiKey: 'SENSITIVE_KEY_123', score: 42 });
      obj.set('publicField', 'visible');
      await obj.save(null, { useMasterKey: true });
    });

    afterEach(async () => {
      const client = await Parse.CoreManager.getLiveQueryController().getDefaultLiveQueryClient();
      if (client) {
        await client.close();
      }
    });

    it('should reject LiveQuery subscription with protected field in watch', async () => {
      const query = new Parse.Query('SecretClass');
      query.watch('secretObj');
      await expectAsync(query.subscribe()).toBeRejectedWith(
        new Parse.Error(Parse.Error.OPERATION_FORBIDDEN, 'Permission denied')
      );
    });

    it('should reject LiveQuery subscription with dot-notation on protected field in watch', async () => {
      const query = new Parse.Query('SecretClass');
      query.watch('secretObj.apiKey');
      await expectAsync(query.subscribe()).toBeRejectedWith(
        new Parse.Error(Parse.Error.OPERATION_FORBIDDEN, 'Permission denied')
      );
    });

    it('should reject LiveQuery subscription with deeply nested dot-notation on protected field in watch', async () => {
      const query = new Parse.Query('SecretClass');
      query.watch('secretObj.nested.deep.key');
      await expectAsync(query.subscribe()).toBeRejectedWith(
        new Parse.Error(Parse.Error.OPERATION_FORBIDDEN, 'Permission denied')
      );
    });

    it('should allow LiveQuery subscription with non-protected field in watch', async () => {
      const query = new Parse.Query('SecretClass');
      query.watch('publicField');
      const subscription = await query.subscribe();
      await Promise.all([
        new Promise(resolve => {
          subscription.on('update', object => {
            expect(object.get('secretObj')).toBeUndefined();
            expect(object.get('publicField')).toBe('updated');
            resolve();
          });
        }),
        obj.save({ publicField: 'updated' }, { useMasterKey: true }),
      ]);
    });

    it('should not deliver update event when only non-watched field changes', async () => {
      const query = new Parse.Query('SecretClass');
      query.watch('publicField');
      const subscription = await query.subscribe();
      const updateSpy = jasmine.createSpy('update');
      subscription.on('update', updateSpy);

      // Change a field that is NOT in the watch list
      obj.set('secretObj', { apiKey: 'ROTATED_KEY', score: 99 });
      await obj.save(null, { useMasterKey: true });
      await sleep(500);
      expect(updateSpy).not.toHaveBeenCalled();
    });

    describe('(GHSA-8pjv-59c8-44p8) SSRF via Webhook URL requires master key', () => {
      const expectMasterKeyRequired = async promise => {
        try {
          await promise;
          fail('Expected request to be rejected');
        } catch (error) {
          expect(error.status).toBe(403);
        }
      };

      it('rejects registering a webhook function with internal URL without master key', async () => {
        await expectMasterKeyRequired(
          request({
            method: 'POST',
            url: Parse.serverURL + '/hooks/functions',
            headers: {
              'X-Parse-Application-Id': Parse.applicationId,
              'X-Parse-REST-API-Key': 'rest',
            },
            body: JSON.stringify({
              functionName: 'ssrf_probe',
              url: 'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
            }),
          })
        );
      });

      it('rejects updating a webhook function URL to internal address without master key', async () => {
        // Seed a legitimate webhook first so the PUT hits auth, not "not found"
        await request({
          method: 'POST',
          url: Parse.serverURL + '/hooks/functions',
          headers: {
            'X-Parse-Application-Id': Parse.applicationId,
            'X-Parse-Master-Key': Parse.masterKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            functionName: 'ssrf_probe',
            url: 'https://example.com/webhook',
          }),
        });
        await expectMasterKeyRequired(
          request({
            method: 'PUT',
            url: Parse.serverURL + '/hooks/functions/ssrf_probe',
            headers: {
              'X-Parse-Application-Id': Parse.applicationId,
              'X-Parse-REST-API-Key': 'rest',
            },
            body: JSON.stringify({
              url: 'http://169.254.169.254/latest/meta-data/',
            }),
          })
        );
      });

      it('rejects registering a webhook trigger with internal URL without master key', async () => {
        await expectMasterKeyRequired(
          request({
            method: 'POST',
            url: Parse.serverURL + '/hooks/triggers',
            headers: {
              'X-Parse-Application-Id': Parse.applicationId,
              'X-Parse-REST-API-Key': 'rest',
            },
            body: JSON.stringify({
              className: 'TestClass',
              triggerName: 'beforeSave',
              url: 'http://127.0.0.1:8080/admin/status',
            }),
          })
        );
      });

      it('rejects registering a webhook with internal URL using JavaScript key', async () => {
        await expectMasterKeyRequired(
          request({
            method: 'POST',
            url: Parse.serverURL + '/hooks/functions',
            headers: {
              'X-Parse-Application-Id': Parse.applicationId,
              'X-Parse-JavaScript-Key': 'test',
            },
            body: JSON.stringify({
              functionName: 'ssrf_probe',
              url: 'http://10.0.0.1:3000/internal-api',
            }),
          })
        );
      });
    });

  });

  describe('(GHSA-6qh5-m6g3-xhq6) LiveQuery query depth DoS via deeply nested subscription', () => {
    afterEach(async () => {
      const client = await Parse.CoreManager.getLiveQueryController().getDefaultLiveQueryClient();
      if (client) {
        await client.close();
      }
    });

    it('should reject LiveQuery subscription with deeply nested $or when queryDepth is set', async () => {
      Parse.CoreManager.getLiveQueryController().setDefaultLiveQueryClient(null);
      await reconfigureServer({
        liveQuery: { classNames: ['TestClass'] },
        startLiveQueryServer: true,
        verbose: false,
        silent: true,
        requestComplexity: { queryDepth: 10 },
      });
      const query = new Parse.Query('TestClass');
      let where = { field: 'value' };
      for (let i = 0; i < 15; i++) {
        where = { $or: [where] };
      }
      query._where = where;
      await expectAsync(query.subscribe()).toBeRejectedWith(
        jasmine.objectContaining({
          code: Parse.Error.INVALID_QUERY,
          message: jasmine.stringMatching(/Query condition nesting depth exceeds maximum allowed depth/),
        })
      );
    });

    it('should reject LiveQuery subscription with deeply nested $and when queryDepth is set', async () => {
      Parse.CoreManager.getLiveQueryController().setDefaultLiveQueryClient(null);
      await reconfigureServer({
        liveQuery: { classNames: ['TestClass'] },
        startLiveQueryServer: true,
        verbose: false,
        silent: true,
        requestComplexity: { queryDepth: 10 },
      });
      const query = new Parse.Query('TestClass');
      let where = { field: 'value' };
      for (let i = 0; i < 50; i++) {
        where = { $and: [where] };
      }
      query._where = where;
      await expectAsync(query.subscribe()).toBeRejectedWith(
        jasmine.objectContaining({
          code: Parse.Error.INVALID_QUERY,
          message: jasmine.stringMatching(/Query condition nesting depth exceeds maximum allowed depth/),
        })
      );
    });

    it('should reject LiveQuery subscription with deeply nested $nor when queryDepth is set', async () => {
      Parse.CoreManager.getLiveQueryController().setDefaultLiveQueryClient(null);
      await reconfigureServer({
        liveQuery: { classNames: ['TestClass'] },
        startLiveQueryServer: true,
        verbose: false,
        silent: true,
        requestComplexity: { queryDepth: 10 },
      });
      const query = new Parse.Query('TestClass');
      let where = { field: 'value' };
      for (let i = 0; i < 50; i++) {
        where = { $nor: [where] };
      }
      query._where = where;
      await expectAsync(query.subscribe()).toBeRejectedWith(
        jasmine.objectContaining({
          code: Parse.Error.INVALID_QUERY,
          message: jasmine.stringMatching(/Query condition nesting depth exceeds maximum allowed depth/),
        })
      );
    });

    it('should allow LiveQuery subscription within the depth limit', async () => {
      Parse.CoreManager.getLiveQueryController().setDefaultLiveQueryClient(null);
      await reconfigureServer({
        liveQuery: { classNames: ['TestClass'] },
        startLiveQueryServer: true,
        verbose: false,
        silent: true,
        requestComplexity: { queryDepth: 10 },
      });
      const query = new Parse.Query('TestClass');
      let where = { field: 'value' };
      for (let i = 0; i < 5; i++) {
        where = { $or: [where] };
      }
      query._where = where;
      const subscription = await query.subscribe();
      expect(subscription).toBeDefined();
    });

    it('should allow LiveQuery subscription when queryDepth is disabled', async () => {
      Parse.CoreManager.getLiveQueryController().setDefaultLiveQueryClient(null);
      await reconfigureServer({
        liveQuery: { classNames: ['TestClass'] },
        startLiveQueryServer: true,
        verbose: false,
        silent: true,
        requestComplexity: { queryDepth: -1 },
      });
      const query = new Parse.Query('TestClass');
      let where = { field: 'value' };
      for (let i = 0; i < 15; i++) {
        where = { $or: [where] };
      }
      query._where = where;
      const subscription = await query.subscribe();
      expect(subscription).toBeDefined();
    });
  });

  describe('(GHSA-g4cf-xj29-wqqr) DoS via unindexed database query for unconfigured auth providers', () => {
    it('should not query database for unconfigured auth provider on signup', async () => {
      const databaseAdapter = Config.get(Parse.applicationId).database.adapter;
      const spy = spyOn(databaseAdapter, 'find').and.callThrough();
      await expectAsync(
        new Parse.User().save({ authData: { nonExistentProvider: { id: 'test123' } } })
      ).toBeRejectedWith(
        new Parse.Error(Parse.Error.UNSUPPORTED_SERVICE, 'This authentication method is unsupported.')
      );
      const authDataQueries = spy.calls.all().filter(call => {
        const query = call.args[2];
        return query?.$or?.some(q => q['authData.nonExistentProvider.id']);
      });
      expect(authDataQueries.length).toBe(0);
    });

    it('should not query database for unconfigured auth provider on challenge', async () => {
      const databaseAdapter = Config.get(Parse.applicationId).database.adapter;
      const spy = spyOn(databaseAdapter, 'find').and.callThrough();
      await expectAsync(
        request({
          method: 'POST',
          url: Parse.serverURL + '/challenge',
          headers: {
            'X-Parse-Application-Id': Parse.applicationId,
            'X-Parse-REST-API-Key': 'rest',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            authData: { nonExistentProvider: { id: 'test123' } },
            challengeData: { nonExistentProvider: { token: 'abc' } },
          }),
        })
      ).toBeRejected();
      const authDataQueries = spy.calls.all().filter(call => {
        const query = call.args[2];
        return query?.$or?.some(q => q['authData.nonExistentProvider.id']);
      });
      expect(authDataQueries.length).toBe(0);
    });

    it('should still query database for configured auth provider', async () => {
      await reconfigureServer({
        auth: {
          myConfiguredProvider: {
            module: {
              validateAppId: () => Promise.resolve(),
              validateAuthData: () => Promise.resolve(),
            },
          },
        },
      });
      const databaseAdapter = Config.get(Parse.applicationId).database.adapter;
      const spy = spyOn(databaseAdapter, 'find').and.callThrough();
      const user = new Parse.User();
      await user.save({ authData: { myConfiguredProvider: { id: 'validId', token: 'validToken' } } });
      const authDataQueries = spy.calls.all().filter(call => {
        const query = call.args[2];
        return query?.$or?.some(q => q['authData.myConfiguredProvider.id']);
      });
      expect(authDataQueries.length).toBeGreaterThan(0);
    });
  });

  describe('(GHSA-2299-ghjr-6vjp) MFA recovery code reuse via concurrent requests', () => {
    const mfaHeaders = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };

    beforeEach(async () => {
      await reconfigureServer({
        auth: {
          mfa: {
            enabled: true,
            options: ['TOTP'],
            algorithm: 'SHA1',
            digits: 6,
            period: 30,
          },
        },
      });
    });

    it('rejects concurrent logins using the same MFA recovery code', async () => {
      const OTPAuth = require('otpauth');
      const user = await Parse.User.signUp('mfauser', 'password123');
      const secret = new OTPAuth.Secret();
      const totp = new OTPAuth.TOTP({
        algorithm: 'SHA1',
        digits: 6,
        period: 30,
        secret,
      });
      const token = totp.generate();
      await user.save(
        { authData: { mfa: { secret: secret.base32, token } } },
        { sessionToken: user.getSessionToken() }
      );

      // Get recovery codes from stored auth data
      await user.fetch({ useMasterKey: true });
      const recoveryCode = user.get('authData').mfa.recovery[0];
      expect(recoveryCode).toBeDefined();

      // Send concurrent login requests with the same recovery code
      const loginWithRecovery = () =>
        request({
          method: 'POST',
          url: 'http://localhost:8378/1/login',
          headers: mfaHeaders,
          body: JSON.stringify({
            username: 'mfauser',
            password: 'password123',
            authData: {
              mfa: {
                token: recoveryCode,
              },
            },
          }),
        });

      const results = await Promise.allSettled(Array(10).fill().map(() => loginWithRecovery()));

      const succeeded = results.filter(r => r.status === 'fulfilled');
      const failed = results.filter(r => r.status === 'rejected');

      // Exactly one request should succeed; all others should fail
      expect(succeeded.length).toBe(1);
      expect(failed.length).toBe(9);

      // Verify the recovery code has been consumed
      await user.fetch({ useMasterKey: true });
      const remainingRecovery = user.get('authData').mfa.recovery;
      expect(remainingRecovery).not.toContain(recoveryCode);
    });
  });

  describe('(GHSA-w73w-g5xw-rwhf) MFA recovery code reuse via concurrent authData-only login', () => {
    const mfaHeaders = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };

    let fakeProvider;

    beforeEach(async () => {
      fakeProvider = {
        validateAppId: () => Promise.resolve(),
        validateAuthData: () => Promise.resolve(),
      };
      await reconfigureServer({
        auth: {
          fakeProvider,
          mfa: {
            enabled: true,
            options: ['TOTP'],
            algorithm: 'SHA1',
            digits: 6,
            period: 30,
          },
        },
      });
    });

    it('rejects concurrent authData-only logins using the same MFA recovery code', async () => {
      const OTPAuth = require('otpauth');

      // Create user via authData login with fake provider
      const user = await Parse.User.logInWith('fakeProvider', {
        authData: { id: 'user1', token: 'fakeToken' },
      });

      // Enable MFA for this user
      const secret = new OTPAuth.Secret();
      const totp = new OTPAuth.TOTP({
        algorithm: 'SHA1',
        digits: 6,
        period: 30,
        secret,
      });
      const token = totp.generate();
      await user.save(
        { authData: { mfa: { secret: secret.base32, token } } },
        { sessionToken: user.getSessionToken() }
      );

      // Get recovery codes from stored auth data
      await user.fetch({ useMasterKey: true });
      const recoveryCode = user.get('authData').mfa.recovery[0];
      expect(recoveryCode).toBeDefined();

      // Send concurrent authData-only login requests with the same recovery code
      const loginWithRecovery = () =>
        request({
          method: 'POST',
          url: 'http://localhost:8378/1/users',
          headers: mfaHeaders,
          body: JSON.stringify({
            authData: {
              fakeProvider: { id: 'user1', token: 'fakeToken' },
              mfa: { token: recoveryCode },
            },
          }),
        });

      const results = await Promise.allSettled(Array(10).fill().map(() => loginWithRecovery()));

      const succeeded = results.filter(r => r.status === 'fulfilled');
      const failed = results.filter(r => r.status === 'rejected');

      // Exactly one request should succeed; all others should fail
      expect(succeeded.length).toBe(1);
      expect(failed.length).toBe(9);

      // Verify the recovery code has been consumed
      await user.fetch({ useMasterKey: true });
      const remainingRecovery = user.get('authData').mfa.recovery;
      expect(remainingRecovery).not.toContain(recoveryCode);
    });
  });

  describe('(GHSA-jpq4-7fmq-q5fj) SMS MFA single-use token reuse via concurrent requests', () => {
    const mfaHeaders = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };

    let sentToken;

    beforeEach(async () => {
      sentToken = null;
      await reconfigureServer({
        auth: {
          mfa: {
            enabled: true,
            options: ['SMS'],
            algorithm: 'SHA1',
            digits: 6,
            period: 30,
            sendSMS: token => {
              sentToken = token;
            },
          },
        },
      });
    });

    async function setupSmsMfaUser() {
      const user = await Parse.User.signUp('smsmfauser', 'password123');
      // Enroll SMS MFA
      await request({
        method: 'PUT',
        url: `http://localhost:8378/1/users/${user.id}`,
        headers: {
          ...mfaHeaders,
          'X-Parse-Session-Token': user.getSessionToken(),
        },
        body: JSON.stringify({
          authData: { mfa: { mobile: '+15551234567' } },
        }),
      });
      const enrollToken = sentToken;
      // Confirm enrollment with the received OTP
      await request({
        method: 'PUT',
        url: `http://localhost:8378/1/users/${user.id}`,
        headers: {
          ...mfaHeaders,
          'X-Parse-Session-Token': user.getSessionToken(),
        },
        body: JSON.stringify({
          authData: { mfa: { mobile: '+15551234567', token: enrollToken } },
        }),
      });
      sentToken = null;
      return user;
    }

    async function requestLoginOtp(username, password) {
      try {
        await request({
          method: 'POST',
          url: 'http://localhost:8378/1/login',
          headers: mfaHeaders,
          body: JSON.stringify({
            username,
            password,
            authData: { mfa: { token: 'request' } },
          }),
        });
      } catch (_err) {
        // Expected: adapter throws "Please enter the token"
      }
      return sentToken;
    }

    it('rejects concurrent logins using the same SMS MFA OTP', async () => {
      const user = await setupSmsMfaUser();
      const otp = await requestLoginOtp('smsmfauser', 'password123');
      expect(otp).toBeDefined();

      const loginWithOtp = () =>
        request({
          method: 'POST',
          url: 'http://localhost:8378/1/login',
          headers: mfaHeaders,
          body: JSON.stringify({
            username: 'smsmfauser',
            password: 'password123',
            authData: { mfa: { token: otp } },
          }),
        });

      const results = await Promise.allSettled(Array(10).fill().map(() => loginWithOtp()));

      const succeeded = results.filter(r => r.status === 'fulfilled');
      const failed = results.filter(r => r.status === 'rejected');

      // Exactly one request should succeed; all others should fail
      expect(succeeded.length).toBe(1);
      expect(failed.length).toBe(9);

      // Verify the OTP has been consumed
      await user.fetch({ useMasterKey: true });
      const mfa = user.get('authData').mfa;
      expect(mfa.token).toBeUndefined();
    });
  });

  describe('(GHSA-p2w6-rmh7-w8q3) SQL Injection via aggregate and distinct field names in PostgreSQL adapter', () => {
    const headers = {
      'Content-Type': 'application/json',
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'X-Parse-Master-Key': 'test',
    };
    const serverURL = 'http://localhost:8378/1';

    beforeEach(async () => {
      const obj = new Parse.Object('TestClass');
      obj.set('playerName', 'Alice');
      obj.set('score', 100);
      obj.set('metadata', { tag: 'hello' });
      await obj.save(null, { useMasterKey: true });
    });

    describe('aggregate $group._id SQL injection', () => {
      it_only_db('postgres')('rejects $group._id field value containing double quotes', async () => {
        const response = await request({
          method: 'GET',
          url: `${serverURL}/aggregate/TestClass`,
          headers,
          qs: {
            pipeline: JSON.stringify([
              {
                $group: {
                  _id: {
                    alias: '$playerName" OR 1=1 --',
                  },
                },
              },
            ]),
          },
        }).catch(e => e);
        expect(response.data?.code).toBe(Parse.Error.INVALID_KEY_NAME);
      });

      it_only_db('postgres')('rejects $group._id field value containing semicolons', async () => {
        const response = await request({
          method: 'GET',
          url: `${serverURL}/aggregate/TestClass`,
          headers,
          qs: {
            pipeline: JSON.stringify([
              {
                $group: {
                  _id: {
                    alias: '$playerName"; DROP TABLE "TestClass" --',
                  },
                },
              },
            ]),
          },
        }).catch(e => e);
        expect(response.data?.code).toBe(Parse.Error.INVALID_KEY_NAME);
      });

      it_only_db('postgres')('rejects $group._id date operation field value containing double quotes', async () => {
        const response = await request({
          method: 'GET',
          url: `${serverURL}/aggregate/TestClass`,
          headers,
          qs: {
            pipeline: JSON.stringify([
              {
                $group: {
                  _id: {
                    day: { $dayOfMonth: '$createdAt" OR 1=1 --' },
                  },
                },
              },
            ]),
          },
        }).catch(e => e);
        expect(response.data?.code).toBe(Parse.Error.INVALID_KEY_NAME);
      });

      it_only_db('postgres')('allows legitimate $group._id with field reference', async () => {
        const response = await request({
          method: 'GET',
          url: `${serverURL}/aggregate/TestClass`,
          headers,
          qs: {
            pipeline: JSON.stringify([
              {
                $group: {
                  _id: {
                    name: '$playerName',
                  },
                  count: { $sum: 1 },
                },
              },
            ]),
          },
        });
        expect(response.data?.results?.length).toBeGreaterThan(0);
      });

      it_only_db('postgres')('allows legitimate $group._id with date extraction', async () => {
        const response = await request({
          method: 'GET',
          url: `${serverURL}/aggregate/TestClass`,
          headers,
          qs: {
            pipeline: JSON.stringify([
              {
                $group: {
                  _id: {
                    day: { $dayOfMonth: '$_created_at' },
                  },
                  count: { $sum: 1 },
                },
              },
            ]),
          },
        });
        expect(response.data?.results?.length).toBeGreaterThan(0);
      });
    });

    describe('distinct dot-notation SQL injection', () => {
      it_only_db('postgres')('rejects distinct field name containing double quotes in dot notation', async () => {
        const response = await request({
          method: 'GET',
          url: `${serverURL}/aggregate/TestClass`,
          headers,
          qs: {
            distinct: 'metadata" FROM pg_tables; --.tag',
          },
        }).catch(e => e);
        expect(response.data?.code).toBe(Parse.Error.INVALID_KEY_NAME);
      });

      it_only_db('postgres')('rejects distinct field name containing semicolons in dot notation', async () => {
        const response = await request({
          method: 'GET',
          url: `${serverURL}/aggregate/TestClass`,
          headers,
          qs: {
            distinct: 'metadata; DROP TABLE "TestClass" --.tag',
          },
        }).catch(e => e);
        expect(response.data?.code).toBe(Parse.Error.INVALID_KEY_NAME);
      });

      it_only_db('postgres')('rejects distinct field name containing single quotes in dot notation', async () => {
        const response = await request({
          method: 'GET',
          url: `${serverURL}/aggregate/TestClass`,
          headers,
          qs: {
            distinct: "metadata' OR '1'='1.tag",
          },
        }).catch(e => e);
        expect(response.data?.code).toBe(Parse.Error.INVALID_KEY_NAME);
      });

      it_only_db('postgres')('allows legitimate distinct with dot notation', async () => {
        const response = await request({
          method: 'GET',
          url: `${serverURL}/aggregate/TestClass`,
          headers,
          qs: {
            distinct: 'metadata.tag',
          },
        });
        expect(response.data?.results).toEqual(['hello']);
      });

      it_only_db('postgres')('allows legitimate distinct without dot notation', async () => {
        const response = await request({
          method: 'GET',
          url: `${serverURL}/aggregate/TestClass`,
          headers,
          qs: {
            distinct: 'playerName',
          },
        });
        expect(response.data?.results).toEqual(['Alice']);
      });
    });

    describe('(GHSA-37mj-c2wf-cx96) /users/me leaks raw authData via master context', () => {
      const headers = {
        'X-Parse-Application-Id': 'test',
        'X-Parse-REST-API-Key': 'rest',
        'Content-Type': 'application/json',
      };

      it('does not leak raw MFA authData via /users/me', async () => {
        await reconfigureServer({
          auth: {
            mfa: {
              enabled: true,
              options: ['TOTP'],
              algorithm: 'SHA1',
              digits: 6,
              period: 30,
            },
          },
        });
        const user = await Parse.User.signUp('username', 'password');
        const sessionToken = user.getSessionToken();
        const OTPAuth = require('otpauth');
        const secret = new OTPAuth.Secret();
        const totp = new OTPAuth.TOTP({
          algorithm: 'SHA1',
          digits: 6,
          period: 30,
          secret,
        });
        const token = totp.generate();
        // Enable MFA
        await user.save(
          { authData: { mfa: { secret: secret.base32, token } } },
          { sessionToken }
        );
        // Verify MFA data is stored (master key)
        await user.fetch({ useMasterKey: true });
        expect(user.get('authData').mfa.secret).toBe(secret.base32);
        expect(user.get('authData').mfa.recovery).toBeDefined();
        // GET /users/me should NOT include raw MFA data
        const response = await request({
          headers: {
            ...headers,
            'X-Parse-Session-Token': sessionToken,
          },
          method: 'GET',
          url: 'http://localhost:8378/1/users/me',
        });
        expect(response.data.authData?.mfa?.secret).toBeUndefined();
        expect(response.data.authData?.mfa?.recovery).toBeUndefined();
        expect(response.data.authData?.mfa).toEqual({ status: 'enabled' });
      });

      it('returns same authData from /users/me and /users/:id', async () => {
        await reconfigureServer({
          auth: {
            mfa: {
              enabled: true,
              options: ['TOTP'],
              algorithm: 'SHA1',
              digits: 6,
              period: 30,
            },
          },
        });
        const user = await Parse.User.signUp('username', 'password');
        const sessionToken = user.getSessionToken();
        const OTPAuth = require('otpauth');
        const secret = new OTPAuth.Secret();
        const totp = new OTPAuth.TOTP({
          algorithm: 'SHA1',
          digits: 6,
          period: 30,
          secret,
        });
        await user.save(
          { authData: { mfa: { secret: secret.base32, token: totp.generate() } } },
          { sessionToken }
        );
        // Fetch via /users/me
        const meResponse = await request({
          headers: {
            ...headers,
            'X-Parse-Session-Token': sessionToken,
          },
          method: 'GET',
          url: 'http://localhost:8378/1/users/me',
        });
        // Fetch via /users/:id
        const idResponse = await request({
          headers: {
            ...headers,
            'X-Parse-Session-Token': sessionToken,
          },
          method: 'GET',
          url: `http://localhost:8378/1/users/${user.id}`,
        });
        // Both should return the same sanitized authData
        expect(meResponse.data.authData).toEqual(idResponse.data.authData);
        expect(meResponse.data.authData?.mfa).toEqual({ status: 'enabled' });
      });
    });

    describe('(GHSA-wp76-gg32-8258) /verifyPassword leaks raw authData via missing afterFind', () => {
      const headers = {
        'X-Parse-Application-Id': 'test',
        'X-Parse-REST-API-Key': 'rest',
        'Content-Type': 'application/json',
      };

      it('does not leak raw MFA authData via /verifyPassword', async () => {
        await reconfigureServer({
          auth: {
            mfa: {
              enabled: true,
              options: ['TOTP'],
              algorithm: 'SHA1',
              digits: 6,
              period: 30,
            },
          },
          verifyUserEmails: false,
        });
        const user = await Parse.User.signUp('username', 'password');
        const sessionToken = user.getSessionToken();
        const OTPAuth = require('otpauth');
        const secret = new OTPAuth.Secret();
        const totp = new OTPAuth.TOTP({
          algorithm: 'SHA1',
          digits: 6,
          period: 30,
          secret,
        });
        const token = totp.generate();
        // Enable MFA
        await user.save(
          { authData: { mfa: { secret: secret.base32, token } } },
          { sessionToken }
        );
        // Verify MFA data is stored (master key)
        await user.fetch({ useMasterKey: true });
        expect(user.get('authData').mfa.secret).toBe(secret.base32);
        expect(user.get('authData').mfa.recovery).toBeDefined();
        // POST /verifyPassword should NOT include raw MFA data
        const response = await request({
          headers,
          method: 'POST',
          url: 'http://localhost:8378/1/verifyPassword',
          body: JSON.stringify({ username: 'username', password: 'password' }),
        });
        expect(response.data.authData?.mfa?.secret).toBeUndefined();
        expect(response.data.authData?.mfa?.recovery).toBeUndefined();
        expect(response.data.authData?.mfa).toEqual({ status: 'enabled' });
      });

      it('does not leak raw MFA authData via GET /verifyPassword', async () => {
        await reconfigureServer({
          auth: {
            mfa: {
              enabled: true,
              options: ['TOTP'],
              algorithm: 'SHA1',
              digits: 6,
              period: 30,
            },
          },
          verifyUserEmails: false,
        });
        const user = await Parse.User.signUp('username', 'password');
        const sessionToken = user.getSessionToken();
        const OTPAuth = require('otpauth');
        const secret = new OTPAuth.Secret();
        const totp = new OTPAuth.TOTP({
          algorithm: 'SHA1',
          digits: 6,
          period: 30,
          secret,
        });
        await user.save(
          { authData: { mfa: { secret: secret.base32, token: totp.generate() } } },
          { sessionToken }
        );
        // GET /verifyPassword should NOT include raw MFA data
        const response = await request({
          headers,
          method: 'GET',
          url: `http://localhost:8378/1/verifyPassword?username=username&password=password`,
        });
        expect(response.data.authData?.mfa?.secret).toBeUndefined();
        expect(response.data.authData?.mfa?.recovery).toBeUndefined();
        expect(response.data.authData?.mfa).toEqual({ status: 'enabled' });
      });
    });

    describe('(GHSA-q3p6-g7c4-829c) GraphQL endpoint ignores allowOrigin server option', () => {
      let httpServer;
      const gqlPort = 13398;

      const gqlHeaders = {
        'X-Parse-Application-Id': 'test',
        'X-Parse-Javascript-Key': 'test',
        'Content-Type': 'application/json',
      };

      async function setupGraphQLServer(serverOptions = {}) {
        if (httpServer) {
          await new Promise(resolve => httpServer.close(resolve));
        }
        const server = await reconfigureServer(serverOptions);
        const expressApp = express();
        httpServer = http.createServer(expressApp);
        expressApp.use('/parse', server.app);
        const parseGraphQLServer = new ParseGraphQLServer(server, {
          graphQLPath: '/graphql',
        });
        parseGraphQLServer.applyGraphQL(expressApp);
        await new Promise(resolve => httpServer.listen({ port: gqlPort }, resolve));
        return parseGraphQLServer;
      }

      afterEach(async () => {
        if (httpServer) {
          await new Promise(resolve => httpServer.close(resolve));
          httpServer = null;
        }
      });

      it('should reflect allowed origin when allowOrigin is configured', async () => {
        await setupGraphQLServer({ allowOrigin: 'https://example.com' });
        const response = await fetch(`http://localhost:${gqlPort}/graphql`, {
          method: 'POST',
          headers: { ...gqlHeaders, Origin: 'https://example.com' },
          body: JSON.stringify({ query: '{ health }' }),
        });
        expect(response.status).toBe(200);
        expect(response.headers.get('access-control-allow-origin')).toBe('https://example.com');
      });

      it('should not reflect unauthorized origin when allowOrigin is configured', async () => {
        await setupGraphQLServer({ allowOrigin: 'https://example.com' });
        const response = await fetch(`http://localhost:${gqlPort}/graphql`, {
          method: 'POST',
          headers: { ...gqlHeaders, Origin: 'https://unauthorized.example.net' },
          body: JSON.stringify({ query: '{ health }' }),
        });
        expect(response.headers.get('access-control-allow-origin')).not.toBe('https://unauthorized.example.net');
        expect(response.headers.get('access-control-allow-origin')).toBe('https://example.com');
      });

      it('should support multiple allowed origins', async () => {
        await setupGraphQLServer({ allowOrigin: ['https://a.example.com', 'https://b.example.com'] });
        const responseA = await fetch(`http://localhost:${gqlPort}/graphql`, {
          method: 'POST',
          headers: { ...gqlHeaders, Origin: 'https://a.example.com' },
          body: JSON.stringify({ query: '{ health }' }),
        });
        expect(responseA.headers.get('access-control-allow-origin')).toBe('https://a.example.com');

        const responseB = await fetch(`http://localhost:${gqlPort}/graphql`, {
          method: 'POST',
          headers: { ...gqlHeaders, Origin: 'https://b.example.com' },
          body: JSON.stringify({ query: '{ health }' }),
        });
        expect(responseB.headers.get('access-control-allow-origin')).toBe('https://b.example.com');

        const responseUnauthorized = await fetch(`http://localhost:${gqlPort}/graphql`, {
          method: 'POST',
          headers: { ...gqlHeaders, Origin: 'https://unauthorized.example.net' },
          body: JSON.stringify({ query: '{ health }' }),
        });
        expect(responseUnauthorized.headers.get('access-control-allow-origin')).not.toBe('https://unauthorized.example.net');
        expect(responseUnauthorized.headers.get('access-control-allow-origin')).toBe('https://a.example.com');
      });

      it('should default to wildcard when allowOrigin is not configured', async () => {
        await setupGraphQLServer();
        const response = await fetch(`http://localhost:${gqlPort}/graphql`, {
          method: 'POST',
          headers: { ...gqlHeaders, Origin: 'https://example.com' },
          body: JSON.stringify({ query: '{ health }' }),
        });
        expect(response.headers.get('access-control-allow-origin')).toBe('*');
      });

      it('should handle OPTIONS preflight with configured allowOrigin', async () => {
        await setupGraphQLServer({ allowOrigin: 'https://example.com' });
        const response = await fetch(`http://localhost:${gqlPort}/graphql`, {
          method: 'OPTIONS',
          headers: {
            Origin: 'https://example.com',
            'Access-Control-Request-Method': 'POST',
            'Access-Control-Request-Headers': 'X-Parse-Application-Id, Content-Type',
          },
        });
        expect(response.status).toBe(200);
        expect(response.headers.get('access-control-allow-origin')).toBe('https://example.com');
      });

      it('should not reflect unauthorized origin in OPTIONS preflight', async () => {
        await setupGraphQLServer({ allowOrigin: 'https://example.com' });
        const response = await fetch(`http://localhost:${gqlPort}/graphql`, {
          method: 'OPTIONS',
          headers: {
            Origin: 'https://unauthorized.example.net',
            'Access-Control-Request-Method': 'POST',
            'Access-Control-Request-Headers': 'X-Parse-Application-Id, Content-Type',
          },
        });
        expect(response.headers.get('access-control-allow-origin')).not.toBe('https://unauthorized.example.net');
        expect(response.headers.get('access-control-allow-origin')).toBe('https://example.com');
      });
    });
  });

  describe('(GHSA-445j-ww4h-339m) Cloud Code trigger context prototype poisoning via X-Parse-Cloud-Context header', () => {
    const headers = {
      'Content-Type': 'application/json',
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
    };

    it('accepts __proto__ in X-Parse-Cloud-Context header', async () => {
      // Context is client-controlled metadata for Cloud Code triggers and is not subject
      // to requestKeywordDenylist. The __proto__ key is allowed but must not cause
      // prototype pollution (verified by separate tests below).
      Parse.Cloud.beforeSave('ContextTest', () => {});
      const response = await request({
        headers: {
          ...headers,
          'X-Parse-Cloud-Context': JSON.stringify(
            JSON.parse('{"__proto__": {"isAdmin": true}}')
          ),
        },
        method: 'POST',
        url: 'http://localhost:8378/1/classes/ContextTest',
        body: JSON.stringify({ foo: 'bar' }),
      }).catch(e => e);
      expect(response.status).toBe(201);
    });

    it('accepts constructor in X-Parse-Cloud-Context header', async () => {
      Parse.Cloud.beforeSave('ContextTest', () => {});
      const response = await request({
        headers: {
          ...headers,
          'X-Parse-Cloud-Context': JSON.stringify({ constructor: { prototype: { dummy: 0 } } }),
        },
        method: 'POST',
        url: 'http://localhost:8378/1/classes/ContextTest',
        body: JSON.stringify({ foo: 'bar' }),
      }).catch(e => e);
      expect(response.status).toBe(201);
      expect(Object.prototype.dummy).toBeUndefined();
    });

    it('accepts __proto__ in _context body field', async () => {
      Parse.Cloud.beforeSave('ContextTest', () => {});
      const response = await request({
        method: 'POST',
        url: 'http://localhost:8378/1/classes/ContextTest',
        headers: {
          'X-Parse-REST-API-Key': 'rest',
        },
        body: {
          foo: 'bar',
          _ApplicationId: 'test',
          _context: JSON.stringify(JSON.parse('{"__proto__": {"isAdmin": true}}')),
        },
      }).catch(e => e);
      expect(response.status).toBe(201);
    });

    it('does not pollute request.context prototype via X-Parse-Cloud-Context header', async () => {
      let contextInTrigger;
      Parse.Cloud.beforeSave('ContextTest', req => {
        contextInTrigger = req.context;
      });
      const response = await request({
        headers: {
          ...headers,
          'X-Parse-Cloud-Context': JSON.stringify(
            JSON.parse('{"__proto__": {"isAdmin": true}}')
          ),
        },
        method: 'POST',
        url: 'http://localhost:8378/1/classes/ContextTest',
        body: JSON.stringify({ foo: 'bar' }),
      }).catch(e => e);
      expect(response.status).toBe(201);
      expect(contextInTrigger).toBeDefined();
      expect(contextInTrigger.isAdmin).toBeUndefined();
      expect(Object.getPrototypeOf(contextInTrigger)).not.toEqual(
        jasmine.objectContaining({ isAdmin: true })
      );
    });

    it('does not pollute request.context prototype via _context body field', async () => {
      let contextInTrigger;
      Parse.Cloud.beforeSave('ContextTest', req => {
        contextInTrigger = req.context;
      });
      const response = await request({
        method: 'POST',
        url: 'http://localhost:8378/1/classes/ContextTest',
        headers: {
          'X-Parse-REST-API-Key': 'rest',
        },
        body: {
          foo: 'bar',
          _ApplicationId: 'test',
          _context: JSON.stringify(JSON.parse('{"__proto__": {"isAdmin": true}}')),
        },
      }).catch(e => e);
      expect(response.status).toBe(201);
      expect(contextInTrigger).toBeDefined();
      expect(contextInTrigger.isAdmin).toBeUndefined();
      expect(Object.getPrototypeOf(contextInTrigger)).not.toEqual(
        jasmine.objectContaining({ isAdmin: true })
      );
    });

    it('does not allow prototype-polluted properties to survive deletion in trigger context', async () => {
      // This test verifies that __proto__ pollution cannot bypass context property deletion.
      // When a developer deletes a context property, prototype-polluted properties would
      // survive the deletion (unlike directly set properties), creating a security gap.
      let contextAfterDelete;
      Parse.Cloud.beforeSave('ContextTest', req => {
        delete req.context.isAdmin;
        contextAfterDelete = { isAdmin: req.context.isAdmin };
      });
      const response = await request({
        headers: {
          ...headers,
          'X-Parse-Cloud-Context': JSON.stringify(
            JSON.parse('{"__proto__": {"isAdmin": true}}')
          ),
        },
        method: 'POST',
        url: 'http://localhost:8378/1/classes/ContextTest',
        body: JSON.stringify({ foo: 'bar' }),
      }).catch(e => e);
      expect(response.status).toBe(201);
      expect(contextAfterDelete).toBeDefined();
      expect(contextAfterDelete.isAdmin).toBeUndefined();
    });

    it('does not expose Object.prototype on beforeFind trigger context', async () => {
      // getRequestQueryObject builds the beforeFind trigger request. Its context must be
      // prototype-isolated like every other trigger path (getRequestObject), so a polluted
      // Object.prototype cannot leak into the request.context read by Cloud Code.
      let contextProto;
      let contextValue;
      Parse.Cloud.beforeFind('ContextTest', req => {
        contextProto = Object.getPrototypeOf(req.context);
        contextValue = req.context.foo;
      });
      const query = new Parse.Query('ContextTest');
      await query.find({ context: { foo: 'bar' } });
      expect(contextValue).toBe('bar');
      expect(contextProto).toBeNull();
    });

    it('isolates beforeFind trigger context from Object.prototype pollution', async () => {
      // Simulate a separate prototype-pollution issue elsewhere in the process and verify the
      // beforeFind trigger context does not inherit the polluted property.
      const probe = '__parseServerBeforeFindContextProbe';
      let inheritedProbe;
      Parse.Cloud.beforeFind('ContextTest', req => {
        inheritedProbe = req.context[probe];
      });
      Object.defineProperty(Object.prototype, probe, {
        value: true,
        configurable: true,
        enumerable: false,
        writable: true,
      });
      try {
        const query = new Parse.Query('ContextTest');
        await query.find({ context: { foo: 'bar' } });
      } finally {
        delete Object.prototype[probe];
      }
      expect(inheritedProbe).toBeUndefined();
    });

    it('propagates beforeFind context mutations to afterFind with prototype isolation', async () => {
      // Regression guard for the copy + write-back fix: beforeFind and afterFind must still
      // share context mutations (as documented), and both trigger contexts must be isolated.
      let beforeFindProto;
      let afterFindProto;
      let afterFindValue;
      Parse.Cloud.beforeFind('ContextTest', req => {
        beforeFindProto = Object.getPrototypeOf(req.context);
        req.context.injected = 'from-beforeFind';
      });
      Parse.Cloud.afterFind('ContextTest', req => {
        afterFindProto = Object.getPrototypeOf(req.context);
        afterFindValue = req.context.injected;
      });
      const query = new Parse.Query('ContextTest');
      await query.find({ context: { foo: 'bar' } });
      expect(beforeFindProto).toBeNull();
      expect(afterFindProto).toBeNull();
      expect(afterFindValue).toBe('from-beforeFind');
    });
  });

  describe('(GHSA-hpm8-9qx6-jvwv) Ranged file download bypasses afterFind(Parse.File) trigger and validators', () => {
    it_only_db('mongo')('enforces afterFind requireUser validator on streaming file download', async () => {
      const file = new Parse.File('secret.txt', [1, 2, 3], 'text/plain');
      await file.save({ useMasterKey: true });
      Parse.Cloud.afterFind(Parse.File, () => {}, { requireUser: true });
      const response = await request({
        url: file.url(),
        headers: {
          'X-Parse-Application-Id': 'test',
          'X-Parse-REST-API-Key': 'rest',
          'Range': 'bytes=0-2',
        },
      }).catch(e => e);
      expect(response.status).toBe(403);
    });

    it('enforces afterFind requireUser validator on non-streaming file download', async () => {
      const file = new Parse.File('secret.txt', [1, 2, 3], 'text/plain');
      await file.save({ useMasterKey: true });
      Parse.Cloud.afterFind(Parse.File, () => {}, { requireUser: true });
      const response = await request({
        url: file.url(),
        headers: {
          'X-Parse-Application-Id': 'test',
          'X-Parse-REST-API-Key': 'rest',
        },
      }).catch(e => e);
      expect(response.status).toBe(403);
    });

    it_only_db('mongo')('allows streaming file download when afterFind requireUser validator passes', async () => {
      const file = new Parse.File('secret.txt', [1, 2, 3], 'text/plain');
      await file.save({ useMasterKey: true });
      const user = await Parse.User.signUp('username', 'password');
      Parse.Cloud.afterFind(Parse.File, () => {}, { requireUser: true });
      const response = await request({
        url: file.url(),
        headers: {
          'X-Parse-Application-Id': 'test',
          'X-Parse-REST-API-Key': 'rest',
          'X-Parse-Session-Token': user.getSessionToken(),
          'Range': 'bytes=0-2',
        },
      }).catch(e => e);
      expect(response.status).toBe(206);
    });

    it_only_db('mongo')('enforces afterFind custom authorization on streaming file download', async () => {
      const file = new Parse.File('secret.txt', [1, 2, 3], 'text/plain');
      await file.save({ useMasterKey: true });
      Parse.Cloud.afterFind(Parse.File, () => {
        throw new Parse.Error(Parse.Error.OPERATION_FORBIDDEN, 'Access denied');
      });
      const response = await request({
        url: file.url(),
        headers: {
          'X-Parse-Application-Id': 'test',
          'X-Parse-REST-API-Key': 'rest',
          'Range': 'bytes=0-2',
        },
      }).catch(e => e);
      expect(response.status).toBe(403);
    });
  });

  describe('(GHSA-g4v2-qx3q-4p64) /sessions/me bypasses _Session protectedFields', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };

    it('should not return protected fields on GET /sessions/me', async () => {
      await reconfigureServer({
        protectedFields: {
          _Session: { '*': ['createdWith'] },
        },
      });
      const user = new Parse.User();
      user.setUsername('session-pf-user');
      user.setPassword('password123');
      user.set('email', 'session-pf@example.com');
      await user.signUp();
      const sessionToken = user.getSessionToken();

      // Normal GET /sessions should strip createdWith
      const sessionsResponse = await request({
        method: 'GET',
        url: 'http://localhost:8378/1/sessions',
        headers: { ...headers, 'X-Parse-Session-Token': sessionToken },
      });
      expect(sessionsResponse.data.results[0].createdWith).toBeUndefined();

      // GET /sessions/me should also strip createdWith
      const meResponse = await request({
        method: 'GET',
        url: 'http://localhost:8378/1/sessions/me',
        headers: { ...headers, 'X-Parse-Session-Token': sessionToken },
      });
      expect(meResponse.data.createdWith).toBeUndefined();
    });

    it('should return non-protected fields on GET /sessions/me', async () => {
      await reconfigureServer({
        protectedFields: {
          _Session: { '*': ['createdWith'] },
        },
      });
      const user = new Parse.User();
      user.setUsername('session-pf-user2');
      user.setPassword('password123');
      user.set('email', 'session-pf2@example.com');
      await user.signUp();
      const sessionToken = user.getSessionToken();

      const meResponse = await request({
        method: 'GET',
        url: 'http://localhost:8378/1/sessions/me',
        headers: { ...headers, 'X-Parse-Session-Token': sessionToken },
      });
      expect(meResponse.data.sessionToken).toBe(sessionToken);
      expect(meResponse.data.objectId).toBeDefined();
      expect(meResponse.data.user).toBeDefined();
    });

    it('should return protected fields on GET /sessions/me with master key', async () => {
      await reconfigureServer({
        protectedFields: {
          _Session: { '*': ['createdWith'] },
        },
      });
      const user = new Parse.User();
      user.setUsername('session-pf-mk');
      user.setPassword('password123');
      user.set('email', 'session-pf-mk@example.com');
      await user.signUp();
      const sessionToken = user.getSessionToken();

      const meResponse = await request({
        method: 'GET',
        url: 'http://localhost:8378/1/sessions/me',
        headers: {
          ...headers,
          'X-Parse-Session-Token': sessionToken,
          'X-Parse-Master-Key': 'test',
        },
      });
      expect(meResponse.data.createdWith).toBeDefined();
      expect(meResponse.data.sessionToken).toBe(sessionToken);
    });
  });

  describe('(GHSA-38m6-82c8-4xfm) Pre-auth polynomial ReDoS via client version parsing', () => {
    const middlewares = require('../lib/middlewares');
    const AppCache = require('../lib/cache').AppCache;

    const AppCachePut = (appId, config) =>
      AppCache.put(appId, {
        ...config,
        maintenanceKeyIpsStore: new Map(),
        masterKeyIpsStore: new Map(),
        readOnlyMasterKeyIpsStore: new Map(),
      });

    const buildFakeReq = ({ headers = {}, body = {} } = {}) => {
      const req = {
        ip: '127.0.0.1',
        originalUrl: 'http://example.com/parse/',
        url: 'http://example.com/',
        body: { _ApplicationId: 'FakeAppId', ...body },
        headers,
        get: key => req.headers[key.toLowerCase()],
      };
      return req;
    };

    beforeEach(() => {
      AppCachePut('FakeAppId', {
        masterKeyIps: ['0.0.0.0/0'],
      });
    });

    afterEach(() => {
      AppCache.del('FakeAppId');
    });

    it('does not capture client version from X-Parse-Client-Version header into req.info', async () => {
      const req = buildFakeReq({ headers: { 'x-parse-client-version': 'js5.0.0' } });
      const res = jasmine.createSpyObj('res', ['end', 'status']);
      let nextCalled = false;
      await middlewares.handleParseHeaders(req, res, () => {
        nextCalled = true;
      });
      expect(nextCalled).toBe(true);
      expect(res.status).not.toHaveBeenCalled();
      expect(req.info.clientVersion).toBeUndefined();
      expect(req.info.clientSDK).toBeUndefined();
    });

    it('does not capture client version from _ClientVersion body field into req.info', async () => {
      const req = buildFakeReq({ body: { _ClientVersion: 'js5.0.0' } });
      const res = jasmine.createSpyObj('res', ['end', 'status']);
      let nextCalled = false;
      await middlewares.handleParseHeaders(req, res, () => {
        nextCalled = true;
      });
      expect(nextCalled).toBe(true);
      expect(res.status).not.toHaveBeenCalled();
      expect(req.info.clientVersion).toBeUndefined();
      expect(req.info.clientSDK).toBeUndefined();
      expect(req.body._ClientVersion).toBeUndefined();
    });

    it('does not invoke any regex on adversarial X-Parse-Client-Version header (16 KB of dashes)', async () => {
      const adversarial = '-'.repeat(16000);
      const req = buildFakeReq({ headers: { 'x-parse-client-version': adversarial } });
      const res = jasmine.createSpyObj('res', ['end', 'status']);
      await middlewares.handleParseHeaders(req, res, () => {});
      expect(req.info.clientVersion).toBeUndefined();
      expect(req.info.clientSDK).toBeUndefined();
    });

    it('does not invoke any regex on adversarial _ClientVersion body field (200 KB of dashes)', async () => {
      const adversarial = '-'.repeat(200000);
      const req = buildFakeReq({ body: { _ClientVersion: adversarial } });
      const res = jasmine.createSpyObj('res', ['end', 'status']);
      const t0 = process.hrtime.bigint();
      await middlewares.handleParseHeaders(req, res, () => {});
      const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
      expect(elapsedMs).toBeLessThan(3000);
      expect(req.info.clientVersion).toBeUndefined();
      expect(req.info.clientSDK).toBeUndefined();
      expect(req.body._ClientVersion).toBeUndefined();
    });

    it('strips _ClientVersion from req.body even when value is non-string (no rejection, no capture)', async () => {
      const req = buildFakeReq({ body: { _ClientVersion: { toLowerCase: 'evil' } } });
      const res = jasmine.createSpyObj('res', ['end', 'status']);
      let nextCalled = false;
      await middlewares.handleParseHeaders(req, res, () => {
        nextCalled = true;
      });
      expect(nextCalled).toBe(true);
      expect(res.status).not.toHaveBeenCalled();
      expect(req.body._ClientVersion).toBeUndefined();
      expect(req.info.clientVersion).toBeUndefined();
      expect(req.info.clientSDK).toBeUndefined();
    });
  });

  describe('(GHSA-75v4-m273-5j49) _User CLP refetch fallback leaks raw MFA secrets and protected fields', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };

    const denyGetCLP = {
      get: {},
      find: {},
      create: { '*': true },
      update: { '*': true },
      delete: {},
    };

    const updateUserCLP = classLevelPermissions =>
      request({
        method: 'PUT',
        url: Parse.serverURL + '/schemas/_User',
        headers: {
          'X-Parse-Application-Id': 'test',
          'X-Parse-Master-Key': 'test',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ classLevelPermissions }),
      });

    async function setupMfaUser() {
      const OTPAuth = require('otpauth');
      const user = await Parse.User.signUp('victim', 'password');
      const sessionToken = user.getSessionToken();
      user.set('phone', '555-1234');
      await user.save(null, { sessionToken });
      const secret = new OTPAuth.Secret();
      const totp = new OTPAuth.TOTP({ algorithm: 'SHA1', digits: 6, period: 30, secret });
      await user.save(
        { authData: { mfa: { secret: secret.base32, token: totp.generate() } } },
        { sessionToken }
      );
      return { user, totp, secret };
    }

    beforeEach(async () => {
      await reconfigureServer({
        auth: {
          mfa: { enabled: true, options: ['TOTP'], algorithm: 'SHA1', digits: 6, period: 30 },
        },
        protectedFields: { _User: { '*': ['phone'] } },
        protectedFieldsOwnerExempt: false,
      });
    });

    it('does not leak raw MFA secrets or protected fields from /verifyPassword when _User get CLP denies the re-fetch', async () => {
      await setupMfaUser();
      await updateUserCLP(denyGetCLP);

      const response = await request({
        method: 'POST',
        url: Parse.serverURL + '/verifyPassword',
        headers,
        body: JSON.stringify({ username: 'victim', password: 'password' }),
      });

      expect(response.status).toBe(200);
      expect(response.data.objectId).toBeDefined();
      // Access control denied the re-fetch, so no stored fields may be disclosed
      expect(response.data.authData).toBeUndefined();
      expect(response.data.phone).toBeUndefined();
    });

    it('does not leak raw MFA secrets or protected fields from /login when _User get CLP denies the re-fetch', async () => {
      const { totp } = await setupMfaUser();
      await updateUserCLP(denyGetCLP);

      const response = await request({
        method: 'POST',
        url: Parse.serverURL + '/login',
        headers,
        body: JSON.stringify({
          username: 'victim',
          password: 'password',
          authData: { mfa: { token: totp.generate() } },
        }),
      });

      expect(response.status).toBe(200);
      // Login still succeeds and issues a session for the authenticated user
      expect(response.data.objectId).toBeDefined();
      expect(response.data.sessionToken).toBeDefined();
      // But discloses no stored fields the caller may not read
      expect(response.data.authData).toBeUndefined();
      expect(response.data.phone).toBeUndefined();
    });

    it('sanitizes MFA secrets and protected fields on /verifyPassword when get CLP permits the re-fetch', async () => {
      await setupMfaUser();

      const response = await request({
        method: 'POST',
        url: Parse.serverURL + '/verifyPassword',
        headers,
        body: JSON.stringify({ username: 'victim', password: 'password' }),
      });

      expect(response.status).toBe(200);
      expect(response.data.objectId).toBeDefined();
      // afterFind replaces raw MFA material with a status flag
      expect(response.data.authData.mfa.status).toBe('enabled');
      expect(response.data.authData.mfa.secret).toBeUndefined();
      expect(response.data.authData.mfa.recovery).toBeUndefined();
      // protectedFieldsOwnerExempt:false strips protected fields even for the owner
      expect(response.data.phone).toBeUndefined();
    });

    it('returns the full user to a master-key /verifyPassword even when get CLP is denied', async () => {
      await setupMfaUser();
      await updateUserCLP(denyGetCLP);

      const response = await request({
        method: 'POST',
        url: Parse.serverURL + '/verifyPassword',
        headers: {
          'X-Parse-Application-Id': 'test',
          'X-Parse-Master-Key': 'test',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ username: 'victim', password: 'password' }),
      });

      expect(response.status).toBe(200);
      expect(response.data.objectId).toBeDefined();
      // Master bypasses CLP and protectedFields by design, so it still receives
      // the full record (auth hierarchy preserved); the minimal denied-path
      // response only applies to non-master callers.
      expect(response.data.phone).toBe('555-1234');
    });
  });

  describe('(GHSA-9jpp-xhh6-75mf) LiveQuery does not apply role-scoped protectedFields', () => {
    const { sleep } = require('../lib/TestUtils');
    const roleName = 'LqProtectedRole';
    let member;
    let memberToken;
    let outsider;
    let outsiderToken;
    let doc;
    let extraClients = [];

    async function updateCLP(className, permissions) {
      const response = await fetch(Parse.serverURL + '/schemas/' + className, {
        method: 'PUT',
        headers: {
          'X-Parse-Application-Id': Parse.applicationId,
          'X-Parse-Master-Key': Parse.masterKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ classLevelPermissions: permissions }),
      });
      const body = await response.json();
      if (body.error) {
        throw body;
      }
      return body;
    }

    // `keyPairs` is opt-in per test: the default LiveQueryClient always sends the
    // master key in its connect frame, so enabling key pairs globally would turn
    // every subscription in this suite into a master-key subscription.
    async function setup(protectedFields, { keyPairs = false } = {}) {
      Parse.CoreManager.getLiveQueryController().setDefaultLiveQueryClient(null);
      extraClients = [];
      await reconfigureServer({
        liveQuery: { classNames: ['RoleProtectedDoc'] },
        startLiveQueryServer: true,
        ...(keyPairs
          ? { liveQueryServerOptions: { keyPairs: { masterKey: 'test', javascriptKey: 'test' } } }
          : {}),
        verbose: false,
        silent: true,
      });

      member = new Parse.User();
      member.setUsername('lq_role_member');
      member.setPassword('password123');
      await member.signUp();
      memberToken = member.getSessionToken();

      outsider = new Parse.User();
      outsider.setUsername('lq_role_outsider');
      outsider.setPassword('password456');
      await outsider.signUp();
      outsiderToken = outsider.getSessionToken();
      await Parse.User.logOut();

      const roleACL = new Parse.ACL();
      roleACL.setPublicReadAccess(true);
      const role = new Parse.Role(roleName, roleACL);
      role.getUsers().add(member);
      await role.save(null, { useMasterKey: true });

      // Create the object first so the class schema exists, then apply the CLP
      doc = new Parse.Object('RoleProtectedDoc');
      doc.set('ssn', '999-88-7777');
      doc.set('name', 'bob');
      await doc.save(null, { useMasterKey: true });

      await updateCLP('RoleProtectedDoc', {
        find: { '*': true },
        get: { '*': true },
        create: { '*': true },
        update: { '*': true },
        delete: { '*': true },
        addField: {},
        protectedFields,
      });
    }

    afterEach(async () => {
      for (const client of extraClients) {
        await client.close();
      }
      extraClients = [];
      try {
        const client = await Parse.CoreManager.getLiveQueryController().getDefaultLiveQueryClient();
        if (client) {
          await client.close();
        }
      } catch (e) {
        // Ignore cleanup errors when the client was never initialized
      }
    });

    it('strips a role-scoped protected field from a REST get for a role member', async () => {
      await setup({ [`role:${roleName}`]: ['ssn'] });

      const response = await request({
        method: 'GET',
        url: `${Parse.serverURL}/classes/RoleProtectedDoc/${doc.id}`,
        headers: {
          'X-Parse-Application-Id': Parse.applicationId,
          'X-Parse-REST-API-Key': 'rest',
          'X-Parse-Session-Token': memberToken,
        },
      });

      expect(response.status).toBe(200);
      expect(response.data.ssn).toBeUndefined();
      expect(response.data.name).toBe('bob');
    });

    it('strips a role-scoped protected field from a LiveQuery update event for a role member', async () => {
      await setup({ [`role:${roleName}`]: ['ssn'] });

      const subscription = await new Parse.Query('RoleProtectedDoc').subscribe(
        memberToken
      );

      await Promise.all([
        new Promise(resolve => {
          subscription.on('update', object => {
            expect(object.get('ssn')).toBeUndefined();
            expect(object.get('name')).toBe('bob2');
            resolve();
          });
        }),
        doc.save({ name: 'bob2' }, { useMasterKey: true }),
      ]);
    });

    it('strips a role-scoped protected field from a LiveQuery create event for a role member', async () => {
      await setup({ [`role:${roleName}`]: ['ssn'] });

      const subscription = await new Parse.Query('RoleProtectedDoc').subscribe(
        memberToken
      );

      const created = new Parse.Object('RoleProtectedDoc');
      created.set('ssn', '111-22-3333');
      created.set('name', 'alice');

      await Promise.all([
        new Promise(resolve => {
          subscription.on('create', object => {
            expect(object.get('ssn')).toBeUndefined();
            expect(object.get('name')).toBe('alice');
            resolve();
          });
        }),
        created.save(null, { useMasterKey: true }),
      ]);
    });

    it('delivers a role-scoped protected field to a LiveQuery subscriber outside the role', async () => {
      await setup({ [`role:${roleName}`]: ['ssn'] });

      const subscription = await new Parse.Query('RoleProtectedDoc').subscribe(
        outsiderToken
      );

      await Promise.all([
        new Promise(resolve => {
          subscription.on('update', object => {
            expect(object.get('ssn')).toBe('999-88-7777');
            expect(object.get('name')).toBe('bob2');
            resolve();
          });
        }),
        doc.save({ name: 'bob2' }, { useMasterKey: true }),
      ]);
    });

    it('delivers a role-scoped protected field to a LiveQuery subscriber using the master key', async () => {
      await setup({ [`role:${roleName}`]: ['ssn'] }, { keyPairs: true });

      const subscription = await subscribeWithMasterKey('RoleProtectedDoc');

      await Promise.all([
        new Promise(resolve => {
          subscription.on('update', object => {
            expect(object.get('ssn')).toBe('999-88-7777');
            resolve();
          });
        }),
        doc.save({ name: 'bob2' }, { useMasterKey: true }),
      ]);
    });

    it('delivers a public protected field to a LiveQuery subscriber using the master key', async () => {
      // Only a genuine master-key client receives a field protected for '*';
      // any non-master subscriber has it stripped, so this asserts that the
      // master-key path is really exercised.
      await setup({ '*': ['ssn'] }, { keyPairs: true });

      const subscription = await subscribeWithMasterKey('RoleProtectedDoc');

      await Promise.all([
        new Promise(resolve => {
          subscription.on('update', object => {
            expect(object.get('ssn')).toBe('999-88-7777');
            resolve();
          });
        }),
        doc.save({ name: 'bob2' }, { useMasterKey: true }),
      ]);
    });

    it('rejects a LiveQuery subscription with a role-scoped protected field in where', async () => {
      await setup({ [`role:${roleName}`]: ['ssn'] });

      const query = new Parse.Query('RoleProtectedDoc');
      query.equalTo('ssn', '999-88-7777');
      await expectAsync(query.subscribe(memberToken)).toBeRejectedWith(
        new Parse.Error(Parse.Error.OPERATION_FORBIDDEN, 'Permission denied')
      );
    });

    it('rejects a LiveQuery subscription with a role-scoped protected field in watch', async () => {
      await setup({ [`role:${roleName}`]: ['ssn'] });

      const query = new Parse.Query('RoleProtectedDoc');
      query.watch('ssn');
      await expectAsync(query.subscribe(memberToken)).toBeRejectedWith(
        new Parse.Error(Parse.Error.OPERATION_FORBIDDEN, 'Permission denied')
      );
    });

    it('allows a LiveQuery subscription with a role-scoped protected field in where for a user outside the role', async () => {
      await setup({ [`role:${roleName}`]: ['ssn'] });

      const query = new Parse.Query('RoleProtectedDoc');
      query.equalTo('ssn', '999-88-7777');
      const subscription = await query.subscribe(outsiderToken);

      await Promise.all([
        new Promise(resolve => {
          subscription.on('update', object => {
            expect(object.get('ssn')).toBe('999-88-7777');
            resolve();
          });
        }),
        doc.save({ name: 'bob2' }, { useMasterKey: true }),
      ]);
    });

    // `query.subscribe(Parse.masterKey)` sends the master key as the subscription
    // session token, which never sets `client.hasMasterKey` - that is derived from
    // the connect frame (`_hasMasterKey` in ParseLiveQueryServer). A master-key
    // subscriber must therefore be built as its own LiveQueryClient.
    async function subscribeWithMasterKey(className) {
      const client = new Parse.LiveQueryClient({
        applicationId: Parse.applicationId,
        serverURL: 'ws://localhost:8378',
        javascriptKey: 'test',
        masterKey: Parse.masterKey,
      });
      extraClients.push(client);
      client.open();
      const subscription = client.subscribe(new Parse.Query(className));
      await new Promise(resolve => subscription.on('open', resolve));
      return subscription;
    }

    async function subscribeWithoutSubscriptionToken(className) {
      // Mirrors Parse.Query.subscribe() but omits the per-subscription session
      // token, so only the connect frame carries it. `client.subscribe(query)`
      // without the optional second argument is public SDK API.
      const query = new Parse.Query(className);
      const client = await Parse.CoreManager.getLiveQueryController().getDefaultLiveQueryClient();
      if (client.shouldOpen()) {
        client.open();
      }
      const subscription = client.subscribe(query);
      await subscription.subscribePromise;
      return subscription;
    }

    it('strips a role-scoped protected field when the subscription carries no session token', async () => {
      await setup({ [`role:${roleName}`]: ['ssn'] });
      // The connect frame carries the member's token, the subscribe frame does not
      await Parse.User.logIn('lq_role_member', 'password123');
      const subscription = await subscribeWithoutSubscriptionToken('RoleProtectedDoc');

      await Promise.all([
        new Promise(resolve => {
          subscription.on('update', object => {
            expect(object.get('ssn')).toBeUndefined();
            expect(object.get('name')).toBe('bob2');
            resolve();
          });
        }),
        doc.save({ name: 'bob2' }, { useMasterKey: true }),
      ]);
    });

    it('strips an authenticated-scoped protected field when the subscription carries no session token', async () => {
      await setup({ authenticated: ['ssn'] });
      await Parse.User.logIn('lq_role_member', 'password123');
      const subscription = await subscribeWithoutSubscriptionToken('RoleProtectedDoc');

      await Promise.all([
        new Promise(resolve => {
          subscription.on('update', object => {
            expect(object.get('ssn')).toBeUndefined();
            expect(object.get('name')).toBe('bob2');
            resolve();
          });
        }),
        doc.save({ name: 'bob2' }, { useMasterKey: true }),
      ]);
    });

    it('allows a LiveQuery subscription when a role-scoped exemption clears a public protected field', async () => {
      // The '*' group protects the field, the role group exempts members via the
      // intersection. Resolving roles relaxes the guard here: before the fix the
      // role member was rejected because only the '*' group was ever applied.
      await setup({ '*': ['ssn'], [`role:${roleName}`]: [] });

      const query = new Parse.Query('RoleProtectedDoc');
      query.equalTo('ssn', '999-88-7777');
      const subscription = await query.subscribe(memberToken);

      await Promise.all([
        new Promise(resolve => {
          subscription.on('update', object => {
            expect(object.get('ssn')).toBe('999-88-7777');
            resolve();
          });
        }),
        doc.save({ name: 'bob2' }, { useMasterKey: true }),
      ]);
    });

    it('keeps stripping a public protected field on LiveQuery events', async () => {
      await setup({ '*': ['ssn'] });

      const subscription = await new Parse.Query('RoleProtectedDoc').subscribe(
        memberToken
      );

      await Promise.all([
        new Promise(resolve => {
          subscription.on('update', object => {
            expect(object.get('ssn')).toBeUndefined();
            expect(object.get('name')).toBe('bob2');
            resolve();
          });
        }),
        doc.save({ name: 'bob2' }, { useMasterKey: true }),
      ]);
    });

    it('intersects a public and a role-scoped protected field set on LiveQuery events', async () => {
      // '*' protects both fields, the role set protects only one; the
      // intersection leaves 'ssn' protected and exposes 'name' to role members
      await setup({ '*': ['ssn', 'name'], [`role:${roleName}`]: ['ssn'] });

      const subscription = await new Parse.Query('RoleProtectedDoc').subscribe(
        memberToken
      );

      await Promise.all([
        new Promise(resolve => {
          subscription.on('update', object => {
            expect(object.get('ssn')).toBeUndefined();
            expect(object.get('name')).toBe('bob2');
            resolve();
          });
        }),
        doc.save({ name: 'bob2' }, { useMasterKey: true }),
      ]);
      await sleep(0);
    });
  });

  describe('(GHSA-cc6h-c8m4-hgrx) NoSQL injection via _Installation deviceToken deduplication', () => {
    const serverURL = 'http://localhost:8378/1';
    const publicHeaders = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    const attackerInstallationId = 'attacker-uuid-0000-0000-000000000000';

    const postInstallation = body =>
      request({
        method: 'POST',
        headers: publicHeaders,
        url: `${serverURL}/installations`,
        body: JSON.stringify(body),
      }).catch(e => e);

    const putInstallation = (objectId, body) =>
      request({
        method: 'PUT',
        headers: publicHeaders,
        url: `${serverURL}/installations/${objectId}`,
        body: JSON.stringify(body),
      }).catch(e => e);

    const allInstallations = async () => {
      const query = new Parse.Query(Parse.Installation);
      query.limit(1000);
      const results = await query.find({ useMasterKey: true });
      return results.map(r => r.get('installationId')).sort();
    };

    // Registers `count` unrelated installations, each with its own installationId and
    // deviceToken, exactly as a device SDK would.
    const seedVictimInstallations = async count => {
      for (let i = 0; i < count; i++) {
        const response = await postInstallation({
          installationId: `victim-uuid-0000-0000-00000000000${i}`,
          deviceType: 'ios',
          deviceToken: `victimtoken${i}`,
        });
        expect(response.status).toBe(201);
      }
    };

    // Doubles as a positive control: proves the unauthenticated client really reaches the
    // application, so a later "nothing was deleted" result cannot be a broken harness.
    const registerAttackerInstallation = async () => {
      const response = await postInstallation({
        installationId: attackerInstallationId,
        deviceType: 'android',
      });
      expect(response.status).toBe(201);
    };

    it('does not delete other installations when deviceToken is an operator object', async () => {
      await seedVictimInstallations(4);
      await registerAttackerInstallation();
      expect((await allInstallations()).length).toBe(5);

      const response = await postInstallation({
        installationId: attackerInstallationId,
        deviceToken: { $ne: null },
      });

      expect(response.status).toBe(400);
      expect(response.data.code).toBe(Parse.Error.INCORRECT_TYPE);
      expect((await allInstallations()).length).toBe(5);
    });

    it('does not delete other installations when deviceToken is an operator object and no installation matches the installationId', async () => {
      await seedVictimInstallations(4);
      expect((await allInstallations()).length).toBe(4);

      // No prior registration, so the request reaches the deduplication branch that runs
      // when no row matches the installationId.
      const response = await postInstallation({
        installationId: 'unregistered-uuid-0000-0000-0000',
        deviceType: 'android',
        deviceToken: { $ne: null },
      });

      expect(response.status).toBe(400);
      expect(response.data.code).toBe(Parse.Error.INCORRECT_TYPE);
      expect((await allInstallations()).length).toBe(4);
    });

    it('does not delete targeted installations when deviceToken is a regex operator', async () => {
      await seedVictimInstallations(4);
      await registerAttackerInstallation();

      const response = await postInstallation({
        installationId: attackerInstallationId,
        deviceToken: { $regex: '^victimtoken' },
      });

      expect(response.status).toBe(400);
      expect(response.data.code).toBe(Parse.Error.INCORRECT_TYPE);
      expect((await allInstallations()).length).toBe(5);
    });

    it('does not clear device tokens when deviceToken is an operator object and the duplicate action is update', async () => {
      await reconfigureServer({ installation: { duplicateDeviceTokenAction: 'update' } });
      await seedVictimInstallations(4);
      await registerAttackerInstallation();

      const response = await postInstallation({
        installationId: attackerInstallationId,
        deviceToken: { $ne: null },
      });

      expect(response.status).toBe(400);
      expect(response.data.code).toBe(Parse.Error.INCORRECT_TYPE);
      const query = new Parse.Query(Parse.Installation);
      query.exists('deviceToken');
      expect(await query.count({ useMasterKey: true })).toBe(4);
    });

    it('does not delete other installations when deviceToken is an operator object on update', async () => {
      await seedVictimInstallations(4);
      const created = await postInstallation({
        installationId: attackerInstallationId,
        deviceType: 'android',
      });
      expect(created.status).toBe(201);

      const response = await putInstallation(created.data.objectId, {
        deviceToken: { $ne: null },
      });

      expect(response.status).toBe(400);
      expect(response.data.code).toBe(Parse.Error.INCORRECT_TYPE);
      expect((await allInstallations()).length).toBe(5);
    });

    it('does not delete other installations when appIdentifier is an operator object', async () => {
      await seedVictimInstallations(4);
      await registerAttackerInstallation();

      const response = await postInstallation({
        installationId: attackerInstallationId,
        deviceToken: 'victimtoken0',
        appIdentifier: { $ne: null },
      });

      expect(response.status).toBe(400);
      expect(response.data.code).toBe(Parse.Error.INCORRECT_TYPE);
      expect((await allInstallations()).length).toBe(5);
    });

    it('rejects a non-string installationId with a client error', async () => {
      await seedVictimInstallations(1);

      const response = await postInstallation({
        installationId: { $ne: null },
        deviceType: 'android',
        deviceToken: 'sometoken',
      });

      expect(response.status).toBe(400);
      expect(response.data.code).toBe(Parse.Error.INCORRECT_TYPE);
      expect((await allInstallations()).length).toBe(1);
    });

    it('still allows appIdentifier to be unset with a Delete operation', async () => {
      const created = await postInstallation({
        installationId: 'device-uuid-0000-0000-000000000009',
        deviceType: 'ios',
        deviceToken: 'unsettoken',
        appIdentifier: 'com.example.app',
      });
      expect(created.status).toBe(201);

      // `appIdentifier` only narrows the deduplication query, so unsetting it is a valid
      // operation that must survive the type validation above.
      const response = await putInstallation(created.data.objectId, {
        appIdentifier: { __op: 'Delete' },
      });

      expect(response.status).toBe(200);
      const query = new Parse.Query(Parse.Installation);
      query.equalTo('objectId', created.data.objectId);
      const [installation] = await query.find({ useMasterKey: true });
      expect(installation.get('appIdentifier')).toBeUndefined();
    });

    it('does not clean up installations of other applications when appIdentifier is unset', async () => {
      const victim = await postInstallation({
        installationId: 'victim-uuid-0000-0000-00000000009',
        deviceType: 'ios',
        deviceToken: 'contested-token',
        appIdentifier: 'com.example.victimapp',
      });
      expect(victim.status).toBe(201);
      const attacker = await postInstallation({
        installationId: attackerInstallationId,
        deviceType: 'android',
        deviceToken: 'attacker-token',
        appIdentifier: 'com.example.attackerapp',
      });
      expect(attacker.status).toBe(201);

      // Claiming the other application's device token while unsetting `appIdentifier` must
      // not drop the constraint that scopes the cleanup to the caller's own application.
      const response = await postInstallation({
        installationId: attackerInstallationId,
        deviceToken: 'contested-token',
        appIdentifier: { __op: 'Delete' },
      });
      expect(response.status).toBe(200);

      expect(await allInstallations()).toEqual(
        ['victim-uuid-0000-0000-00000000009', attackerInstallationId].sort()
      );
    });

    it('reports the received type when a deviceToken is an array', async () => {
      await seedVictimInstallations(1);
      await registerAttackerInstallation();

      const response = await postInstallation({
        installationId: attackerInstallationId,
        deviceToken: ['victimtoken0'],
      });

      expect(response.status).toBe(400);
      expect(response.data.code).toBe(Parse.Error.INCORRECT_TYPE);
      expect(response.data.error).toBe(
        'schema mismatch for _Installation.deviceToken; expected String but got Array'
      );
      expect((await allInstallations()).length).toBe(2);
    });

    it('skips the cleanup when appIdentifier is unset and the matched installation has none', async () => {
      const victim = await postInstallation({
        installationId: 'victim-uuid-0000-0000-00000000010',
        deviceType: 'ios',
        deviceToken: 'unscoped-token',
        appIdentifier: 'com.example.victimapp',
      });
      expect(victim.status).toBe(201);
      // The caller's own installation carries no application scope to fall back to.
      const attacker = await postInstallation({
        installationId: attackerInstallationId,
        deviceType: 'android',
        deviceToken: 'attacker-token',
      });
      expect(attacker.status).toBe(201);

      const response = await postInstallation({
        installationId: attackerInstallationId,
        deviceToken: 'unscoped-token',
        appIdentifier: { __op: 'Delete' },
      });

      expect(response.status).toBe(200);
      expect(await allInstallations()).toEqual(
        ['victim-uuid-0000-0000-00000000010', attackerInstallationId].sort()
      );
    });

    it('skips the cleanup when appIdentifier is unset and no installation matches', async () => {
      const first = await postInstallation({
        installationId: 'victim-uuid-0000-0000-00000000011',
        deviceType: 'ios',
        deviceToken: 'collide-token',
        appIdentifier: 'com.example.appone',
      });
      expect(first.status).toBe(201);
      const second = await postInstallation({
        installationId: 'victim-uuid-0000-0000-00000000012',
        deviceType: 'ios',
        deviceToken: 'collide-token-2',
        appIdentifier: 'com.example.apptwo',
      });
      expect(second.status).toBe(201);

      // An unregistered installationId reaches the branch that runs when nothing matches.
      const response = await postInstallation({
        installationId: 'unregistered-uuid-0000-0000-0001',
        deviceType: 'android',
        deviceToken: 'collide-token',
        appIdentifier: { __op: 'Delete' },
      });

      expect(response.status).toBe(201);
      expect(await allInstallations()).toEqual(
        [
          'victim-uuid-0000-0000-00000000011',
          'victim-uuid-0000-0000-00000000012',
          'unregistered-uuid-0000-0000-0001',
        ].sort()
      );
    });

    it('guards every _Installation field that the schema declares as String and the deduplication queries use', () => {
      // The guard in `handleInstallation` hardcodes `String` because the schema's own type
      // check runs too late in the write pipeline to be reused. This pins the two together:
      // if a field is renamed or redeclared, this fails rather than leaving a stale guard.
      const { defaultColumns } = require('../lib/Controllers/SchemaController');
      for (const fieldName of ['deviceToken', 'installationId', 'appIdentifier']) {
        expect(defaultColumns._Installation[fieldName]).toEqual({ type: 'String' });
      }
    });

    it('still deduplicates installations that share a string deviceToken', async () => {
      const first = await postInstallation({
        installationId: 'device-uuid-0000-0000-000000000001',
        deviceType: 'ios',
        deviceToken: 'sharedtoken',
      });
      expect(first.status).toBe(201);

      // The same physical device re-registers under a new installationId: the stale row
      // holding the device token must still be cleaned up.
      const second = await postInstallation({
        installationId: 'device-uuid-0000-0000-000000000002',
        deviceType: 'ios',
        deviceToken: 'sharedtoken',
      });
      expect(second.status).toBe(201);

      expect(await allInstallations()).toEqual(['device-uuid-0000-0000-000000000002']);
    });
  });

  describe('(GHSA-mr43-w6c2-mvjq) Unverified provider identity accepted on password login for code-based auth adapters', () => {
    const tokenUrl = 'https://github.com/login/oauth/access_token';
    const userUrl = 'https://api.github.com/user';
    const victimProviderId = '13370001';
    const headers = {
      'Content-Type': 'application/json',
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
    };

    // Stands in for the provider: the code exchange succeeds and resolves to `providerId`.
    const mockProvider = providerId =>
      mockFetch([
        {
          url: tokenUrl,
          method: 'POST',
          response: { ok: true, json: () => Promise.resolve({ access_token: 'provider-token' }) },
        },
        {
          url: userUrl,
          method: 'GET',
          response: { ok: true, json: () => Promise.resolve({ id: providerId, login: 'login' }) },
        },
      ]);

    const passwordLogin = (username, password, authData) =>
      request({
        method: 'POST',
        url: 'http://localhost:8378/1/login',
        headers,
        body: JSON.stringify({ username, password, authData }),
      }).catch(e => e);

    const challenge = body =>
      request({
        method: 'POST',
        url: 'http://localhost:8378/1/challenge',
        headers,
        body: JSON.stringify(body),
      }).catch(e => e);

    // Reads the row directly so the adapter's afterFind cannot mask what was persisted.
    const storedProviderData = async objectId => {
      const [row] = await Config.get('test').database.find('_User', { objectId });
      return row.authData?.github;
    };

    let attacker;

    beforeEach(async () => {
      await reconfigureServer({
        auth: { github: { clientId: 'clientId', clientSecret: 'clientSecret' } },
      });
      attacker = new Parse.User();
      await attacker.signUp({ username: 'attacker', password: 'attacker-password' });
    });

    it('rejects a provider id on password login when no authorization code is supplied', async () => {
      mockFetch();

      const response = await passwordLogin('attacker', 'attacker-password', {
        github: { id: victimProviderId },
      });

      const body = JSON.parse(response.text);
      expect(body.code).toBe(Parse.Error.VALIDATION_ERROR);
      expect(body.error).toBe('GitHub code is required.');
      expect(global.fetch.calls.count()).toBe(0);
      expect(await storedProviderData(attacker.id)).toBeUndefined();
    });

    it('links a provider on password login with the identity the provider returns for the code', async () => {
      mockProvider('attacker-provider-id');

      const response = await passwordLogin('attacker', 'attacker-password', {
        github: { code: 'valid-code' },
      });

      expect(response.status).toBe(200);
      expect(global.fetch.calls.count()).toBe(2);
      const stored = await storedProviderData(attacker.id);
      expect(stored.id).toBe('attacker-provider-id');
      expect(stored.code).toBeUndefined();
    });

    it('rejects a provider id on password login that differs from the identity the provider returns', async () => {
      mockProvider('attacker-provider-id');

      const response = await passwordLogin('attacker', 'attacker-password', {
        github: { code: 'valid-code', id: victimProviderId },
      });

      const body = JSON.parse(response.text);
      expect(body.code).toBe(Parse.Error.OBJECT_NOT_FOUND);
      expect(await storedProviderData(attacker.id)).toBeUndefined();
    });

    it("does not let a planted provider id capture the provider account owner's later sign-in", async () => {
      mockFetch();
      await passwordLogin('attacker', 'attacker-password', { github: { id: victimProviderId } });

      mockProvider(victimProviderId);
      const victim = await Parse.User.logInWith('github', { authData: { code: 'victim-code' } });

      expect(victim.id).not.toBe(attacker.id);
      expect((await storedProviderData(victim.id)).id).toBe(victimProviderId);
      expect(await storedProviderData(attacker.id)).toBeUndefined();
    });

    it('rejects linking a provider identity on password login that is already linked to another user', async () => {
      mockProvider(victimProviderId);
      const victim = await Parse.User.logInWith('github', { authData: { code: 'victim-code' } });

      mockProvider(victimProviderId);
      const response = await passwordLogin('attacker', 'attacker-password', {
        github: { code: 'leaked-code' },
      });

      const body = JSON.parse(response.text);
      expect(body.code).toBe(Parse.Error.ACCOUNT_ALREADY_LINKED);
      expect(await storedProviderData(attacker.id)).toBeUndefined();
      expect((await storedProviderData(victim.id)).id).toBe(victimProviderId);
    });

    describe('challenge endpoint', () => {
      beforeEach(async () => {
        mockProvider(victimProviderId);
        await Parse.User.logInWith('github', { authData: { code: 'victim-code' } });
      });

      it('rejects a provider id without an authorization code', async () => {
        mockFetch();

        const response = await challenge({
          authData: { github: { id: victimProviderId } },
          challengeData: { github: {} },
        });

        const body = JSON.parse(response.text);
        expect(body.code).toBe(Parse.Error.OBJECT_NOT_FOUND);
        expect(body.error).toBe('User not found.');
        expect(global.fetch.calls.count()).toBe(0);
      });

      it('resolves the user by a valid authorization code', async () => {
        mockProvider(victimProviderId);

        const response = await challenge({
          authData: { github: { code: 'victim-code' } },
          challengeData: { github: {} },
        });

        expect(response.status).toBe(200);
        expect(global.fetch.calls.count()).toBe(2);
      });
    });
  });

  describe('(GHSA-gpr6-gr9g-pfw6) Save with a file pointer without URL', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    const file = { __type: 'File', name: 'x.jpg' };

    let unhandled;
    const onUnhandled = reason => unhandled.push(reason);
    beforeEach(() => {
      unhandled = [];
      process.on('unhandledRejection', onUnhandled);
    });
    afterEach(() => {
      process.removeListener('unhandledRejection', onUnhandled);
    });

    const post = (className, body) =>
      request({
        method: 'POST',
        url: `http://localhost:8378/1/classes/${className}`,
        headers,
        body,
      });

    it('provides file URL to beforeSave trigger', async () => {
      let url;
      Parse.Cloud.beforeSave('Item', req => {
        url = req.object.get('file').url();
      });
      const res = await post('Item', { file });
      expect(res.status).toBe(201);
      expect(url).toBe('http://localhost:8378/1/files/test/x.jpg');
      const obj = await new Parse.Query('Item').get(res.data.objectId);
      expect(obj.get('file').name()).toBe('x.jpg');
    });

    it('provides file URL to beforeSave trigger for nested file', async () => {
      let urls;
      Parse.Cloud.beforeSave('Item', req => {
        urls = [req.object.get('nested').file.url(), req.object.get('list')[0].url()];
      });
      const res = await post('Item', { nested: { file }, list: [file] });
      expect(res.status).toBe(201);
      expect(urls).toEqual([
        'http://localhost:8378/1/files/test/x.jpg',
        'http://localhost:8378/1/files/test/x.jpg',
      ]);
      const obj = await new Parse.Query('Item').get(res.data.objectId);
      expect(obj.get('nested').file.name()).toBe('x.jpg');
      expect(obj.get('list')[0].name()).toBe('x.jpg');
    });

    it('provides file URL to afterSave trigger for file pointer set in beforeSave trigger', async () => {
      Parse.Cloud.beforeSave('Item', req => {
        req.object.set('raw', { __type: 'File', name: 'y.jpg' });
      });
      let url;
      Parse.Cloud.afterSave('Item', req => {
        url = req.object.get('raw').url();
      });
      const res = await post('Item', {});
      expect(res.status).toBe(201);
      expect(url).toBe('http://localhost:8378/1/files/test/y.jpg');
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(unhandled).toEqual([]);
    });

    it('provides file URL to afterSave trigger', async () => {
      let url;
      Parse.Cloud.afterSave('Item', req => {
        url = req.object.get('file').url();
      });
      const res = await post('Item', { file });
      expect(res.status).toBe(201);
      expect(url).toBe('http://localhost:8378/1/files/test/x.jpg');
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(unhandled).toEqual([]);
    });

    it('provides file URL to beforeSave trigger on update with array operation', async () => {
      const res = await post('Item', {});
      let url;
      Parse.Cloud.beforeSave('Item', req => {
        url = req.object.get('list')[0].url();
      });
      const update = await request({
        method: 'PUT',
        url: `http://localhost:8378/1/classes/Item/${res.data.objectId}`,
        headers,
        body: { list: { __op: 'Add', objects: [file] } },
      });
      expect(update.status).toBe(200);
      expect(url).toBe('http://localhost:8378/1/files/test/x.jpg');
    });

    it('provides file URL to beforeSave trigger on user sign-up', async () => {
      let url;
      Parse.Cloud.beforeSave(Parse.User, req => {
        url = req.object.get('file').url();
      });
      const res = await post('_User', { username: 'u', password: 'p', file });
      expect(res.status).toBe(201);
      expect(url).toBe('http://localhost:8378/1/files/test/x.jpg');
    });

    for (const invalid of [{ __type: 'File' }, { __type: 'File', name: 5 }]) {
      it(`rejects invalid file pointer ${JSON.stringify(invalid)}`, async () => {
        Parse.Cloud.beforeSave('Item', () => {});
        for (const body of [{ file: invalid }, { list: [invalid] }, { nested: { invalid } }]) {
          const res = await post('Item', body).catch(e => e);
          expect(res.status).toBe(400);
          expect(res.data.code).toBe(Parse.Error.INCORRECT_TYPE);
        }
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(unhandled).toEqual([]);
      });
    }

    describe('stored in array without URL', () => {
      let objectId;
      beforeEach(async () => {
        const res = await post('Item', { list: [file], nested: { file } });
        objectId = res.data.objectId;
      });

      const expectUrls = object => {
        expect(object.get('list')[0].url()).toBe('http://localhost:8378/1/files/test/x.jpg');
        expect(object.get('nested').file.url()).toBe('http://localhost:8378/1/files/test/x.jpg');
      };

      it('provides file URL to beforeSave trigger on update', async () => {
        let original;
        Parse.Cloud.beforeSave('Item', req => {
          original = req.original;
          expectUrls(req.object);
        });
        const res = await request({
          method: 'PUT',
          url: `http://localhost:8378/1/classes/Item/${objectId}`,
          headers,
          body: { foo: 'bar' },
        });
        expect(res.status).toBe(200);
        expectUrls(original);
      });

      it('provides file URL to afterSave trigger on update', async () => {
        let object;
        Parse.Cloud.afterSave('Item', req => {
          object = req.object;
        });
        const res = await request({
          method: 'PUT',
          url: `http://localhost:8378/1/classes/Item/${objectId}`,
          headers,
          body: { foo: 'bar' },
        });
        expect(res.status).toBe(200);
        expectUrls(object);
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(unhandled).toEqual([]);
      });

      it('provides file URL to afterFind trigger', async () => {
        let object;
        Parse.Cloud.afterFind('Item', req => {
          object = req.objects[0];
        });
        const res = await request({
          url: `http://localhost:8378/1/classes/Item/${objectId}`,
          headers,
        });
        expect(res.status).toBe(200);
        expectUrls(object);
        expect(res.data.list[0].url).toBe('http://localhost:8378/1/files/test/x.jpg');
      });

      it('provides file URL to beforeDelete and afterDelete triggers', async () => {
        const objects = [];
        Parse.Cloud.beforeDelete('Item', req => {
          objects.push(req.object);
        });
        Parse.Cloud.afterDelete('Item', req => {
          objects.push(req.object);
        });
        const res = await request({
          method: 'DELETE',
          url: `http://localhost:8378/1/classes/Item/${objectId}`,
          headers,
        });
        expect(res.status).toBe(200);
        expect(objects.length).toBe(2);
        objects.forEach(expectUrls);
      });
    });

    it('does not cause unhandled rejection on LiveQuery publish', async () => {
      await reconfigureServer({
        liveQuery: { classNames: ['Chat'] },
        startLiveQueryServer: true,
      });
      const res = await post('Chat', { file });
      expect(res.status).toBe(201);
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(unhandled).toEqual([]);
    });

    it('publishes LiveQuery update for object with stored file without URL', async () => {
      Parse.CoreManager.getLiveQueryController().setDefaultLiveQueryClient(null);
      await reconfigureServer({
        liveQuery: { classNames: ['Chat'] },
        startLiveQueryServer: true,
      });
      const res = await post('Chat', { list: [file] });
      const client = await Parse.CoreManager.getLiveQueryController().getDefaultLiveQueryClient();
      try {
        const subscription = await new Parse.Query('Chat').subscribe();
        const updated = new Promise(resolve => subscription.on('update', resolve));
        await request({
          method: 'PUT',
          url: `http://localhost:8378/1/classes/Chat/${res.data.objectId}`,
          headers,
          body: { foo: 'bar' },
        });
        const object = await updated;
        expect(object.get('list')[0].url()).toBe('http://localhost:8378/1/files/test/x.jpg');
        expect(unhandled).toEqual([]);
      } finally {
        await client.close();
      }
    });
  });

  describe('(GHSA-jhh9-hrgh-c9gv) Transactional batch request can roll back or block writes of other clients', () => {
    const AppCache = require('../lib/cache').AppCache;
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    const post = (path, body) =>
      request({
        method: 'POST',
        url: `http://localhost:8378/1${path}`,
        headers,
        body,
      });
    const get = path =>
      request({
        url: `http://localhost:8378/1${path}`,
        headers,
      });
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const expectSeparateDatabaseControllers = () => {
      expect(Config.get('test').database).not.toBe(Config.get('test').database);
    };
    const expectServerConfigInCache = () => {
      const cachedConfig = AppCache.get('test');
      expect(cachedConfig.databaseController).toBeDefined();
      expect(cachedConfig.database).toBeUndefined();
    };

    it('does not share the database controller after the master key is loaded from a function', async () => {
      await reconfigureServer({ masterKey: () => 'test' });
      await post('/classes/TestObject', { key: 'value' });
      expect(Config.get('test').masterKeyCache.masterKey).toBe('test');
      expectServerConfigInCache();
      expectSeparateDatabaseControllers();
    });

    it('does not share the database controller after the master key is reloaded', async () => {
      await reconfigureServer({ masterKey: () => 'test', masterKeyTtl: 1000 });
      await post('/classes/TestObject', { key: 'value' });
      Config.get('test').masterKeyCache.expiresAt = new Date(0);
      await post('/classes/TestObject', { key: 'value' });
      expect(Config.get('test').masterKeyCache.expiresAt.getTime()).toBeGreaterThan(Date.now());
      expectServerConfigInCache();
      expectSeparateDatabaseControllers();
    });

    it('does not share the database controller after a Cloud Code rate limit is registered', async () => {
      Parse.Cloud.define('rateLimitedFunction', () => 'ok', {
        rateLimit: { requestTimeWindow: 10000, requestCount: 1 },
      });
      expectSeparateDatabaseControllers();
    });

    it('does not share the database controller after the server config is set via Parse.Server', async () => {
      const config = Parse.Server;
      config.silent = false;
      Parse.Server = config;
      expectSeparateDatabaseControllers();
    });

    it('rejects a transactional session while another one is active on the same database controller', async () => {
      const database = Config.get('test').database;
      spyOn(database.adapter, 'createTransactionalSession').and.resolveTo({});
      await database.createTransactionalSession();
      await expectAsync(database.createTransactionalSession()).toBeRejectedWithError(
        'There is already an active transactional session'
      );
      expect(database.adapter.createTransactionalSession).toHaveBeenCalledTimes(1);
    });

    it('rejects concurrent transactional sessions on the same database controller', async () => {
      const database = Config.get('test').database;
      spyOn(database.adapter, 'createTransactionalSession').and.resolveTo({});
      const results = await Promise.allSettled([
        database.createTransactionalSession(),
        database.createTransactionalSession(),
      ]);
      expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected']);
      expect(results[1].reason.message).toBe('There is already an active transactional session');
      expect(database.adapter.createTransactionalSession).toHaveBeenCalledTimes(1);
    });

    it('allows a transactional session after the creation of a transactional session failed', async () => {
      const database = Config.get('test').database;
      spyOn(database.adapter, 'createTransactionalSession').and.returnValues(
        Promise.reject(new Error('creation failed')),
        Promise.resolve({})
      );
      await expectAsync(database.createTransactionalSession()).toBeRejectedWithError(
        'creation failed'
      );
      await expectAsync(database.createTransactionalSession()).toBeResolved();
    });

    it('allows a transactional session after the creation of a transactional session threw', async () => {
      const database = Config.get('test').database;
      let calls = 0;
      spyOn(database.adapter, 'createTransactionalSession').and.callFake(() => {
        if (++calls === 1) {
          throw new Error('creation threw');
        }
        return Promise.resolve({});
      });
      await expectAsync(database.createTransactionalSession()).toBeRejectedWithError(
        'creation threw'
      );
      await expectAsync(database.createTransactionalSession()).toBeResolved();
    });

    if (
      ['replicaset', 'replset'].includes(process.env.MONGODB_TOPOLOGY) ||
      process.env.PARSE_SERVER_TEST_DB === 'postgres'
    ) {
      describe('transactions', () => {
        beforeEach(async () => {
          await reconfigureServer({ masterKey: () => 'test' });
          // Transactions only work on existing classes
          for (const className of ['SlowObject', 'FailingObject', 'OtherObject']) {
            await post(`/classes/${className}`, { key: 'value' });
          }
          Parse.Cloud.beforeSave('SlowObject', () => sleep(500));
        });

        it('keeps a write of another client that runs during a failing transactional batch', async () => {
          const batch = expectAsync(
            post('/batch', {
              transaction: true,
              requests: [
                { method: 'POST', path: '/1/classes/SlowObject', body: { key: 'value' } },
                { method: 'POST', path: '/1/classes/FailingObject', body: { key: 10 } },
              ],
            })
          ).toBeRejected();
          await sleep(150);
          const response = await post('/classes/OtherObject', { key: 'other client' });
          await batch;
          const object = await get(`/classes/OtherObject/${response.data.objectId}`);
          expect(object.data.key).toBe('other client');
        });

        it('completes concurrent transactional batches', async () => {
          const batch = () =>
            post('/batch', {
              transaction: true,
              requests: [
                { method: 'POST', path: '/1/classes/SlowObject', body: { key: 'value' } },
                { method: 'POST', path: '/1/classes/OtherObject', body: { key: 'value' } },
              ],
            });
          const first = batch();
          await sleep(100);
          const responses = await Promise.all([first, batch()]);
          for (const response of responses) {
            expect(response.data.length).toBe(2);
            expect(response.data.every(result => result.success)).toBeTrue();
          }
          const objects = await get('/classes/OtherObject');
          expect(objects.data.results.length).toBe(3);
        });

        it('does not fail writes of other clients after a failing transactional batch', async () => {
          await expectAsync(
            post('/batch', {
              transaction: true,
              requests: [
                { method: 'POST', path: '/1/classes/OtherObject', body: { key: 'value' } },
                { method: 'POST', path: '/1/classes/FailingObject', body: { key: 10 } },
              ],
            })
          ).toBeRejected();
          const response = await post('/classes/OtherObject', { key: 'other client' });
          expect(response.data.objectId).toBeDefined();
        });
      });
    }
  });

  describe('(GHSA-46jj-qw3p-48fc) Error when sending verification or password reset email', () => {
    const { resolvingPromise, sleep } = require('../lib/TestUtils');
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    const post = (path, body) =>
      request({
        method: 'POST',
        url: `http://localhost:8378/1${path}`,
        headers,
        body,
      });
    const signUp = () =>
      post('/users', { username: 'user', password: 'password', email: 'user@example.com' });
    const error = new Error('mail provider error');

    let unhandled;
    let loggerErrorSpy;
    const onUnhandled = reason => unhandled.push(reason);
    beforeEach(() => {
      unhandled = [];
      process.on('unhandledRejection', onUnhandled);
    });
    afterEach(() => {
      process.removeListener('unhandledRejection', onUnhandled);
    });

    const reconfigure = async options => {
      await reconfigureServer({
        appName: 'test',
        publicServerURL: 'http://localhost:8378/1',
        ...options,
      });
      loggerErrorSpy = spyOn(require('../lib/logger').default, 'error').and.callFake(() => {});
    };
    const errorLogged = message =>
      loggerErrorSpy.calls.allArgs().some(args => args[0] === message);
    const expectErrorLogged = async (message, loggedError) => {
      for (let i = 0; i < 100 && !unhandled.length && !errorLogged(message); i++) {
        await sleep(10);
      }
      expect(unhandled).toEqual([]);
      expect(loggerErrorSpy).toHaveBeenCalledWith(message, { error: loggedError });
    };
    const errorWithRequestData = () => {
      const e = new Error('mail provider error');
      e.config = { headers: { Authorization: 'Bearer secret-api-key' } };
      return e;
    };
    const expectRequestDataNotLogged = () => {
      expect(JSON.stringify(loggerErrorSpy.calls.allArgs())).not.toContain('secret-api-key');
    };

    describe('verification email', () => {
      const message = 'Failed to send verification email';

      it('handles rejection of email adapter on sign-up', async () => {
        await reconfigure({
          verifyUserEmails: true,
          emailAdapter: {
            sendVerificationEmail: () => Promise.reject(error),
            sendPasswordResetEmail: () => Promise.resolve(),
            sendMail: () => Promise.resolve(),
          },
        });
        const res = await signUp();
        expect(res.status).toBe(201);
        await expectErrorLogged(message, error.stack);
      });

      it('handles synchronous error of email adapter on sign-up', async () => {
        await reconfigure({
          verifyUserEmails: true,
          emailAdapter: {
            sendVerificationEmail: () => {
              throw error;
            },
            sendPasswordResetEmail: () => Promise.resolve(),
            sendMail: () => Promise.resolve(),
          },
        });
        const res = await signUp();
        expect(res.status).toBe(201);
        await expectErrorLogged(message, error.stack);
      });

      it('handles rejection of email adapter sendMail on sign-up', async () => {
        await reconfigure({
          verifyUserEmails: true,
          emailAdapter: {
            sendMail: () => Promise.reject(error),
          },
        });
        const res = await signUp();
        expect(res.status).toBe(201);
        await expectErrorLogged(message, error.stack);
      });

      it('handles error of sendUserEmailVerification on sign-up', async () => {
        await reconfigure({
          verifyUserEmails: true,
          sendUserEmailVerification: () => {
            throw error;
          },
          emailAdapter: {
            sendVerificationEmail: () => Promise.resolve(),
            sendPasswordResetEmail: () => Promise.resolve(),
            sendMail: () => Promise.resolve(),
          },
        });
        const res = await signUp();
        expect(res.status).toBe(201);
        await expectErrorLogged(message, error.stack);
      });

      it('handles user deleted before verification email is sent', async () => {
        await reconfigure({
          verifyUserEmails: true,
          emailAdapter: {
            sendVerificationEmail: () => Promise.resolve(),
            sendPasswordResetEmail: () => Promise.resolve(),
            sendMail: () => Promise.resolve(),
          },
        });
        const userController = Config.get('test').userController;
        const getUserIfNeeded = userController.getUserIfNeeded.bind(userController);
        const userDeleted = resolvingPromise();
        spyOn(userController, 'getUserIfNeeded').and.callFake(async user => {
          await userDeleted;
          return getUserIfNeeded(user);
        });
        const res = await signUp();
        expect(res.status).toBe(201);
        await request({
          method: 'DELETE',
          url: `http://localhost:8378/1/users/${res.data.objectId}`,
          headers: { ...headers, 'X-Parse-Master-Key': 'test' },
        });
        userDeleted.resolve();
        await expectErrorLogged(message, 'undefined');
      });

      it('does not log properties of email adapter error', async () => {
        const adapterError = errorWithRequestData();
        await reconfigure({
          verifyUserEmails: true,
          emailAdapter: {
            sendVerificationEmail: () => Promise.reject(adapterError),
            sendPasswordResetEmail: () => Promise.resolve(),
            sendMail: () => Promise.resolve(),
          },
        });
        await signUp();
        await expectErrorLogged(message, adapterError.stack);
        expectRequestDataNotLogged();
      });

      it('does not log properties of sendUserEmailVerification error', async () => {
        const callbackError = errorWithRequestData();
        await reconfigure({
          verifyUserEmails: true,
          sendUserEmailVerification: () => {
            throw callbackError;
          },
          emailAdapter: {
            sendVerificationEmail: () => Promise.resolve(),
            sendPasswordResetEmail: () => Promise.resolve(),
            sendMail: () => Promise.resolve(),
          },
        });
        await signUp();
        await expectErrorLogged(message, callbackError.stack);
        expectRequestDataNotLogged();
      });

      describe('resend', () => {
        let firstSend;
        beforeEach(async () => {
          firstSend = resolvingPromise();
          let sendCount = 0;
          await reconfigure({
            verifyUserEmails: true,
            emailAdapter: {
              sendVerificationEmail: () => {
                sendCount++;
                if (sendCount === 1) {
                  firstSend.resolve();
                  return Promise.resolve();
                }
                return Promise.reject(error);
              },
              sendPasswordResetEmail: () => Promise.resolve(),
              sendMail: () => Promise.resolve(),
            },
          });
          await signUp();
          await firstSend;
        });

        it('handles rejection of email adapter on verification email request', async () => {
          const res = await post('/verificationEmailRequest', { email: 'user@example.com' });
          expect(res.status).toBe(200);
          expect(res.data).toEqual({});
          await expectErrorLogged(message, error.stack);
        });

        it('handles rejection of email adapter on resend verification email page', async () => {
          const res = await request({
            method: 'POST',
            url: 'http://localhost:8378/1/apps/test/resend_verification_email',
            followRedirects: false,
            body: { username: 'user' },
          });
          expect(res.status).toBe(303);
          expect(res.text).toContain('email_verification_send_success.html');
          await expectErrorLogged(message, error.stack);
        });
      });
    });

    describe('password reset email', () => {
      const message = 'Failed to send password reset email';

      const requestPasswordReset = async emailAdapter => {
        await reconfigure({ emailAdapter });
        await signUp();
        const res = await post('/requestPasswordReset', { email: 'user@example.com' });
        expect(res.status).toBe(200);
        expect(res.data).toEqual({});
      };

      it('handles rejection of email adapter', async () => {
        await requestPasswordReset({
          sendVerificationEmail: () => Promise.resolve(),
          sendPasswordResetEmail: () => Promise.reject(error),
          sendMail: () => Promise.resolve(),
        });
        await expectErrorLogged(message, error.stack);
      });

      it('handles synchronous error of email adapter', async () => {
        await requestPasswordReset({
          sendVerificationEmail: () => Promise.resolve(),
          sendPasswordResetEmail: () => {
            throw error;
          },
          sendMail: () => Promise.resolve(),
        });
        await expectErrorLogged(message, error.stack);
      });

      it('handles rejection of email adapter sendMail', async () => {
        await requestPasswordReset({
          sendMail: () => Promise.reject(error),
        });
        await expectErrorLogged(message, error.stack);
      });

      it('does not log properties of email adapter error', async () => {
        const adapterError = errorWithRequestData();
        await requestPasswordReset({
          sendVerificationEmail: () => Promise.resolve(),
          sendPasswordResetEmail: () => Promise.reject(adapterError),
          sendMail: () => Promise.resolve(),
        });
        await expectErrorLogged(message, adapterError.stack);
        expectRequestDataNotLogged();
      });
    });
  });

  describe('(GHSA-gj37-5hg5-p729) Session creation bypasses _Session create and addField class-level permissions', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    const masterHeaders = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-Master-Key': 'test',
      'Content-Type': 'application/json',
    };
    const publicCLP = {
      find: { '*': true },
      count: { '*': true },
      get: { '*': true },
      create: { '*': true },
      update: { '*': true },
      delete: { '*': true },
      addField: { '*': true },
      protectedFields: { '*': [] },
    };
    const setSessionCLP = permissions =>
      request({
        method: 'PUT',
        url: 'http://localhost:8378/1/schemas/_Session',
        headers: masterHeaders,
        body: { classLevelPermissions: { ...publicCLP, ...permissions } },
      });
    const createSession = (sessionToken, body = {}, path = '/sessions') =>
      request({
        method: 'POST',
        url: `http://localhost:8378/1${path}`,
        headers: { ...headers, 'X-Parse-Session-Token': sessionToken },
        body,
      }).catch(e => e);
    const countSessions = user =>
      new Parse.Query('_Session').equalTo('user', user).count({ useMasterKey: true });
    const getSessionFields = async () => {
      const response = await request({
        url: 'http://localhost:8378/1/schemas/_Session',
        headers: masterHeaders,
      });
      return Object.keys(response.data.fields);
    };

    describe('create', () => {
      it('rejects POST /sessions without creating a session', async () => {
        const user = await Parse.User.signUp('user', 'password');
        await setSessionCLP({ create: {} });
        const count = await countSessions(user);
        const response = await createSession(user.getSessionToken());
        expect(response.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
        expect(await countSessions(user)).toBe(count);
      });

      it('rejects POST /classes/_Session without creating a session', async () => {
        const user = await Parse.User.signUp('user', 'password');
        await setSessionCLP({ create: {} });
        const count = await countSessions(user);
        const response = await createSession(user.getSessionToken(), {}, '/classes/_Session');
        expect(response.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
        expect(await countSessions(user)).toBe(count);
      });

      it('rejects session creation in a batch request without creating a session', async () => {
        const user = await Parse.User.signUp('user', 'password');
        await setSessionCLP({ create: {} });
        const count = await countSessions(user);
        const response = await createSession(user.getSessionToken(), {
          requests: [{ method: 'POST', path: '/1/sessions', body: {} }],
        }, '/batch');
        expect(response.data[0].error.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
        expect(await countSessions(user)).toBe(count);
      });

      it('rejects a user outside the role permitted to create sessions', async () => {
        const user = await Parse.User.signUp('user', 'password');
        const role = new Parse.Role('SessionProvisioner', new Parse.ACL());
        await role.save(null, { useMasterKey: true });
        await setSessionCLP({ create: { 'role:SessionProvisioner': true } });
        const count = await countSessions(user);
        const response = await createSession(user.getSessionToken());
        expect(response.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
        expect(await countSessions(user)).toBe(count);
      });

      it('allows a user in the role permitted to create sessions', async () => {
        const user = await Parse.User.signUp('user', 'password');
        const role = new Parse.Role('SessionProvisioner', new Parse.ACL());
        role.getUsers().add(user);
        await role.save(null, { useMasterKey: true });
        await setSessionCLP({ create: { 'role:SessionProvisioner': true } });
        const count = await countSessions(user);
        const response = await createSession(user.getSessionToken());
        expect(response.status).toBe(201);
        expect(response.data.sessionToken).toMatch(/^r:/);
        expect(await countSessions(user)).toBe(count + 1);
      });

      it('allows an authenticated user when create requires authentication', async () => {
        const user = await Parse.User.signUp('user', 'password');
        await setSessionCLP({ create: { requiresAuthentication: true } });
        const response = await createSession(user.getSessionToken());
        expect(response.status).toBe(201);
        expect(response.data.sessionToken).toMatch(/^r:/);
      });

      it('allows the master key to create a session', async () => {
        const user = await Parse.User.signUp('user', 'password');
        await setSessionCLP({ create: {}, addField: {} });
        const count = await countSessions(user);
        const response = await request({
          method: 'POST',
          url: 'http://localhost:8378/1/classes/_Session',
          headers: masterHeaders,
          body: {
            user: { __type: 'Pointer', className: '_User', objectId: user.id },
            sessionToken: 'r:master-created',
          },
        });
        expect(response.status).toBe(201);
        expect(await countSessions(user)).toBe(count + 1);
      });

      it('creates sessions on signup and login', async () => {
        await Parse.User.signUp('existing', 'password');
        await setSessionCLP({ create: {}, addField: {} });
        const user = await Parse.User.signUp('user', 'password');
        expect(user.getSessionToken()).toMatch(/^r:/);
        const loggedIn = await Parse.User.logIn('user', 'password');
        expect(loggedIn.getSessionToken()).toMatch(/^r:/);
        expect(loggedIn.getSessionToken()).not.toBe(user.getSessionToken());
      });
    });

    describe('addField', () => {
      it('rejects a new field without adding it to the schema', async () => {
        const user = await Parse.User.signUp('user', 'password');
        await setSessionCLP({ addField: {} });
        const count = await countSessions(user);
        const response = await createSession(user.getSessionToken(), { newField: 'value' });
        expect(response.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
        expect(await getSessionFields()).not.toContain('newField');
        expect(await countSessions(user)).toBe(count);
      });

      it('does not add a new field to the schema when create is not permitted', async () => {
        const user = await Parse.User.signUp('user', 'password');
        await setSessionCLP({ create: {} });
        const response = await createSession(user.getSessionToken(), { newField: 'value' });
        expect(response.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
        expect(await getSessionFields()).not.toContain('newField');
      });

      it('allows existing fields', async () => {
        const user = await Parse.User.signUp('user', 'password');
        await request({
          method: 'PUT',
          url: 'http://localhost:8378/1/schemas/_Session',
          headers: masterHeaders,
          body: { fields: { deviceName: { type: 'String' } } },
        });
        await setSessionCLP({ addField: {} });
        const response = await createSession(user.getSessionToken(), {
          deviceName: 'device',
          installationId: 'installation',
        });
        expect(response.status).toBe(201);
        const session = await new Parse.Query('_Session').get(response.data.objectId, {
          useMasterKey: true,
        });
        expect(session.get('deviceName')).toBe('device');
        expect(session.get('installationId')).toBe('installation');
      });

      it('allows a new field when addField is permitted', async () => {
        const user = await Parse.User.signUp('user', 'password');
        await setSessionCLP({});
        const response = await createSession(user.getSessionToken(), { newField: 'value' });
        expect(response.status).toBe(201);
        expect(await getSessionFields()).toContain('newField');
      });
    });

    it('does not create a session when the request body fails schema validation', async () => {
      const user = await Parse.User.signUp('user', 'password');
      const count = await countSessions(user);
      const response = await createSession(user.getSessionToken(), { expiresAt: 'invalid' });
      expect(response.data.code).toBe(Parse.Error.INCORRECT_TYPE);
      expect(await countSessions(user)).toBe(count);
    });
  });

  describe('(GHSA-qmg9-m772-5rm7) Client can delete class schema documents via the internal _SCHEMA collection', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    const masterHeaders = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-Master-Key': 'test',
      'Content-Type': 'application/json',
    };
    const lockedCLP = {
      find: {},
      count: {},
      get: {},
      create: {},
      update: {},
      delete: {},
      addField: {},
      protectedFields: {},
    };
    const send = (method, path, extraHeaders = {}, body) =>
      request({
        method,
        url: `http://localhost:8378/1${path}`,
        headers: { ...headers, ...extraHeaders },
        body,
      }).catch(e => e);
    const createLockedClass = async () => {
      const schema = new Parse.Schema('Secret');
      schema.addString('data');
      schema.setCLP(lockedCLP);
      await schema.save();
      await request({
        method: 'POST',
        url: 'http://localhost:8378/1/classes/Secret',
        headers: masterHeaders,
        body: { data: 'secret' },
      });
    };
    const expectSchemaIntact = async () => {
      const schemaController = await Config.get('test').database.loadSchema({ clearCache: true });
      expect(await schemaController.hasClass('Secret')).toBe(true);
      expect(schemaController.getClassLevelPermissions('Secret').find).toEqual({});
    };

    for (const allowClientClassCreation of [false, true]) {
      describe(`with allowClientClassCreation ${allowClientClassCreation}`, () => {
        beforeEach(async () => {
          await reconfigureServer({ allowClientClassCreation });
          await createLockedClass();
        });

        it('rejects DELETE /classes/_SCHEMA/:className without the master key', async () => {
          const response = await send('DELETE', '/classes/_SCHEMA/Secret');
          expect(response.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
          await expectSchemaIntact();
          const find = await send('GET', '/classes/Secret');
          expect(find.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
        });

        it('rejects DELETE /classes/_SCHEMA/:className with a user session', async () => {
          const user = await Parse.User.signUp('user', 'password');
          const response = await send('DELETE', '/classes/_SCHEMA/Secret', {
            'X-Parse-Session-Token': user.getSessionToken(),
          });
          expect(response.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
          await expectSchemaIntact();
        });

        it('rejects find, get, create and update on _SCHEMA without the master key', async () => {
          const responses = await Promise.all([
            send('GET', '/classes/_SCHEMA'),
            send('GET', '/classes/_SCHEMA/Secret'),
            send('POST', '/classes/_SCHEMA', {}, { foo: 'bar' }),
            send('PUT', '/classes/_SCHEMA/Secret', {}, { foo: 'bar' }),
          ]);
          for (const response of responses) {
            expect(response.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
          }
          await expectSchemaIntact();
        });

        it('rejects DELETE on a class name that is not a valid class name', async () => {
          const response = await send('DELETE', '/classes/_Internal/abc');
          expect(response.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
        });
      });
    }
  });

  describe('(GHSA-rq3w-5c6f-p7wr) Custom auth adapters that extend the exported AuthAdapter class accept any authData', () => {
    const { AuthAdapter } = require('../lib/index');
    const headers = {
      'Content-Type': 'application/json',
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
    };
    const send = (method, path, body, sessionToken) =>
      request({
        method,
        url: `http://localhost:8378/1${path}`,
        headers: sessionToken ? { ...headers, 'X-Parse-Session-Token': sessionToken } : headers,
        body: JSON.stringify(body),
      }).catch(e => e);
    const validToken = 'valid-token';
    const checkToken = authData => {
      if (authData?.token !== validToken) {
        throw new Parse.Error(Parse.Error.VALIDATION_ERROR, 'Invalid token.');
      }
    };

    // V2 adapter
    class TokenAdapter extends AuthAdapter {
      validateSetUp(authData) {
        checkToken(authData);
      }
      validateLogin(authData) {
        checkToken(authData);
      }
      validateUpdate(authData) {
        checkToken(authData);
      }
    }

    it('rejects login with invalid authData for a user linked to the provider', async () => {
      await reconfigureServer({ auth: { tokenAuth: new TokenAdapter() } });
      const signUp = await send('POST', '/users', {
        authData: { tokenAuth: { id: 'victim', token: validToken } },
      });
      expect(signUp.data.sessionToken).toBeDefined();

      const login = await send('POST', '/users', {
        authData: { tokenAuth: { id: 'victim', token: 'invalid' } },
      });
      expect(login.data.code).toBe(Parse.Error.VALIDATION_ERROR);
      expect(login.data.error).toBe('Invalid token.');
      expect(login.data.sessionToken).toBeUndefined();
    });

    it('rejects signup with invalid authData', async () => {
      await reconfigureServer({ auth: { tokenAuth: new TokenAdapter() } });
      const signUp = await send('POST', '/users', {
        authData: { tokenAuth: { id: 'new-user', token: 'invalid' } },
      });
      expect(signUp.data.code).toBe(Parse.Error.VALIDATION_ERROR);
      expect(signUp.data.error).toBe('Invalid token.');
      const users = await new Parse.Query(Parse.User).find({ useMasterKey: true });
      expect(users.length).toBe(0);
    });

    it('rejects linking invalid authData to a logged-in user', async () => {
      await reconfigureServer({ auth: { tokenAuth: new TokenAdapter() } });
      const user = await Parse.User.signUp('user', 'password');
      const link = await send(
        'PUT',
        `/users/${user.id}`,
        { authData: { tokenAuth: { id: 'claimed', token: 'invalid' } } },
        user.getSessionToken()
      );
      expect(link.data.code).toBe(Parse.Error.VALIDATION_ERROR);
      expect(link.data.error).toBe('Invalid token.');
      await user.fetch({ useMasterKey: true });
      expect(user.get('authData')).toBeUndefined();
    });

    it('rejects updating a linked provider with invalid authData', async () => {
      await reconfigureServer({ auth: { tokenAuth: new TokenAdapter() } });
      const signUp = await send('POST', '/users', {
        authData: { tokenAuth: { id: 'user-id', token: validToken } },
      });
      expect(signUp.data.sessionToken).toBeDefined();

      const update = await send(
        'PUT',
        `/users/${signUp.data.objectId}`,
        { authData: { tokenAuth: { id: 'user-id', token: 'invalid' } } },
        signUp.data.sessionToken
      );
      expect(update.data.code).toBe(Parse.Error.VALIDATION_ERROR);
      expect(update.data.error).toBe('Invalid token.');
    });

    it('rejects password login with invalid authData for an additional-policy provider', async () => {
      class SecondFactorAdapter extends TokenAdapter {
        constructor() {
          super();
          this.policy = 'additional';
        }
      }
      await reconfigureServer({ auth: { secondFactor: new SecondFactorAdapter() } });
      const user = await Parse.User.signUp('user', 'password');
      const link = await send(
        'PUT',
        `/users/${user.id}`,
        { authData: { secondFactor: { token: validToken } } },
        user.getSessionToken()
      );
      expect(link.data.code).toBeUndefined();

      const login = await send('POST', '/login', {
        username: 'user',
        password: 'password',
        authData: { secondFactor: { token: 'invalid' } },
      });
      expect(login.data.code).toBe(Parse.Error.VALIDATION_ERROR);
      expect(login.data.error).toBe('Invalid token.');
      expect(login.data.sessionToken).toBeUndefined();
    });

    it('rejects invalid authData for a subclass configured under a built-in provider name', async () => {
      // Built-in adapter that accepts any authData
      await reconfigureServer({ auth: { anonymous: new TokenAdapter() } });
      const signUp = await send('POST', '/users', {
        authData: { anonymous: { id: 'user-id', token: 'invalid' } },
      });
      expect(signUp.data.code).toBe(Parse.Error.VALIDATION_ERROR);
      expect(signUp.data.error).toBe('Invalid token.');
      const users = await new Parse.Query(Parse.User).find({ useMasterKey: true });
      expect(users.length).toBe(0);
    });

    it('runs the adapter methods with access to the instance state and helper methods', async () => {
      class InstanceAdapter extends AuthAdapter {
        constructor(token) {
          super();
          this.token = token;
          this.idPrefix = 'user-';
        }
        check(authData) {
          if (authData?.token !== this.token || !authData.id?.startsWith(this.idPrefix)) {
            throw new Parse.Error(Parse.Error.VALIDATION_ERROR, 'Invalid token.');
          }
        }
        validateSetUp(authData) {
          this.check(authData);
        }
        validateLogin(authData) {
          this.check(authData);
        }
        validateUpdate(authData) {
          this.check(authData);
        }
      }
      await reconfigureServer({ auth: { instanceAuth: new InstanceAdapter(validToken) } });
      const signUp = await send('POST', '/users', {
        authData: { instanceAuth: { id: 'user-1', token: validToken } },
      });
      expect(signUp.data.sessionToken).toBeDefined();
      const login = await send('POST', '/users', {
        authData: { instanceAuth: { id: 'user-1', token: validToken } },
      });
      expect(login.data.objectId).toBe(signUp.data.objectId);
      expect(login.data.sessionToken).toBeDefined();

      const invalid = await send('POST', '/users', {
        authData: { instanceAuth: { id: 'user-1', token: 'invalid' } },
      });
      expect(invalid.data.code).toBe(Parse.Error.VALIDATION_ERROR);
      expect(invalid.data.error).toBe('Invalid token.');
    });

    it('keeps beforeFind and skips validateOptions of a built-in adapter for a subclass configured under its name', async () => {
      await reconfigureServer({ auth: { github: new TokenAdapter() } });
      const signUp = await send('POST', '/users', {
        authData: { github: { id: 'user-id', token: validToken } },
      });
      expect(signUp.data.code).toBe(Parse.Error.VALIDATION_ERROR);
      expect(signUp.data.error).toBe('GitHub code is required.');
    });

    it('keeps beforeFind of a built-in adapter for a class instance with its own beforeFind', async () => {
      class GitHubOptions {
        constructor() {
          this.clientId = 'client-id';
          this.clientSecret = 'client-secret';
        }
        beforeFind() {}
      }
      await reconfigureServer({ auth: { github: new GitHubOptions() } });
      const signUp = await send('POST', '/users', {
        authData: { github: { id: 'user-id' } },
      });
      expect(signUp.data.code).toBe(Parse.Error.VALIDATION_ERROR);
      expect(signUp.data.error).toBe('GitHub code is required.');
      const users = await new Parse.Query(Parse.User).find({ useMasterKey: true });
      expect(users.length).toBe(0);
    });

    it('loads a frozen class instance', async () => {
      class FrozenAdapter extends AuthAdapter {
        validateAuthData = authData => checkToken(authData);
      }
      await reconfigureServer({ auth: { frozenAuth: Object.freeze(new FrozenAdapter()) } });
      const signUp = await send('POST', '/users', {
        authData: { frozenAuth: { id: 'user-id', token: validToken } },
      });
      expect(signUp.data.sessionToken).toBeDefined();

      const login = await send('POST', '/users', {
        authData: { frozenAuth: { id: 'user-id', token: 'invalid' } },
      });
      expect(login.data.code).toBe(Parse.Error.VALIDATION_ERROR);
      expect(login.data.error).toBe('Invalid token.');
    });

    it('keeps a method that validateOptions deletes deleted', async () => {
      class DeletingAdapter extends TokenAdapter {
        validateOptions() {
          delete this.validateAuthData;
        }
      }
      await reconfigureServer({ auth: { deletingAuth: new DeletingAdapter() } });
      const signUp = await send('POST', '/users', {
        authData: { deletingAuth: { id: 'user-id', token: 'invalid' } },
      });
      expect(signUp.data.code).toBe(Parse.Error.VALIDATION_ERROR);
      expect(signUp.data.error).toBe('Invalid token.');
    });

    it('loads a class instance under a provider name that is an Object.prototype member', async () => {
      class InstanceAdapter extends TokenAdapter {
        constructor(token) {
          super();
          this.token = token;
        }
        validateLogin(authData) {
          if (authData?.token !== this.token) {
            throw new Parse.Error(Parse.Error.VALIDATION_ERROR, 'Invalid token.');
          }
        }
      }
      await reconfigureServer({ auth: { valueOf: new InstanceAdapter(validToken) } });
      const signUp = await send('POST', '/users', {
        authData: { valueOf: { id: 'user-id', token: validToken } },
      });
      expect(signUp.data.sessionToken).toBeDefined();
      const login = await send('POST', '/users', {
        authData: { valueOf: { id: 'user-id', token: validToken } },
      });
      expect(login.data.sessionToken).toBeDefined();
    });

    it('runs the methods of a class instance that does not extend AuthAdapter with access to its state', async () => {
      class ClassAdapter {
        constructor(token) {
          this.token = token;
        }
        validateAuthData(authData) {
          if (authData?.token !== this.token) {
            throw new Parse.Error(Parse.Error.VALIDATION_ERROR, 'Invalid token.');
          }
        }
      }
      await reconfigureServer({ auth: { classAuth: new ClassAdapter(validToken) } });
      const signUp = await send('POST', '/users', {
        authData: { classAuth: { id: 'user-id', token: validToken } },
      });
      expect(signUp.data.sessionToken).toBeDefined();

      const login = await send('POST', '/users', {
        authData: { classAuth: { id: 'user-id', token: 'invalid' } },
      });
      expect(login.data.code).toBe(Parse.Error.VALIDATION_ERROR);
      expect(login.data.error).toBe('Invalid token.');
    });

    it('runs validateAuthData of a subclass that overrides it with access to the instance state', async () => {
      class LegacyAdapter extends AuthAdapter {
        constructor(token) {
          super();
          this.token = token;
        }
        validateAuthData(authData) {
          if (authData?.token !== this.token) {
            throw new Parse.Error(Parse.Error.VALIDATION_ERROR, 'Invalid token.');
          }
        }
      }
      await reconfigureServer({ auth: { legacyAuth: new LegacyAdapter(validToken) } });
      const signUp = await send('POST', '/users', {
        authData: { legacyAuth: { id: 'user-id', token: validToken } },
      });
      expect(signUp.data.sessionToken).toBeDefined();

      const login = await send('POST', '/users', {
        authData: { legacyAuth: { id: 'user-id', token: 'invalid' } },
      });
      expect(login.data.code).toBe(Parse.Error.VALIDATION_ERROR);
      expect(login.data.error).toBe('Invalid token.');
    });

    it('runs beforeFind of a custom adapter', async () => {
      // Resolves the provider id from a code
      class CodeAdapter extends AuthAdapter {
        beforeFind(authData) {
          if (authData?.code !== 'valid-code') {
            throw new Parse.Error(Parse.Error.VALIDATION_ERROR, 'Invalid code.');
          }
          authData.id = 'code-user';
          delete authData.code;
        }
        validateSetUp(authData) {
          return { id: authData.id };
        }
        validateLogin(authData) {
          return { id: authData.id };
        }
        validateUpdate(authData) {
          return { id: authData.id };
        }
      }
      await reconfigureServer({ auth: { codeAuth: new CodeAdapter() } });
      const signUp = await send('POST', '/users', {
        authData: { codeAuth: { code: 'valid-code' } },
      });
      expect(signUp.data.sessionToken).toBeDefined();

      const login = await send('POST', '/users', {
        authData: { codeAuth: { id: 'code-user', code: 'invalid' } },
      });
      expect(login.data.code).toBe(Parse.Error.VALIDATION_ERROR);
      expect(login.data.error).toBe('Invalid code.');
      expect(login.data.sessionToken).toBeUndefined();
    });

    it('rejects authData for a subclass that does not implement all of validateSetUp, validateLogin and validateUpdate', async () => {
      class PartialAdapter extends AuthAdapter {
        validateLogin(authData) {
          checkToken(authData);
        }
      }
      await reconfigureServer({ auth: { partialAuth: new PartialAdapter() } });
      const signUp = await send('POST', '/users', {
        authData: { partialAuth: { id: 'user-id', token: validToken } },
      });
      expect(signUp.data.code).toBe(Parse.Error.OTHER_CAUSE);
      expect(signUp.data.error).toContain('Adapter is not configured.');
      const users = await new Parse.Query(Parse.User).find({ useMasterKey: true });
      expect(users.length).toBe(0);
    });

    it('returns the stored authData of the provider to the user', async () => {
      await reconfigureServer({ auth: { tokenAuth: new TokenAdapter() } });
      const signUp = await send('POST', '/users', {
        authData: { tokenAuth: { id: 'user-id', token: validToken } },
      });
      const me = await send('GET', '/users/me', undefined, signUp.data.sessionToken);
      expect(me.data.authData.tokenAuth).toEqual({ id: 'user-id', token: validToken });
    });

    it('enforces a policy that validateOptions sets', async () => {
      class SecondFactorAdapter extends TokenAdapter {
        validateOptions() {
          this.policy = 'additional';
        }
      }
      await reconfigureServer({ auth: { secondFactor: new SecondFactorAdapter() } });
      const user = await Parse.User.signUp('user', 'password');
      const link = await send(
        'PUT',
        `/users/${user.id}`,
        { authData: { secondFactor: { token: validToken } } },
        user.getSessionToken()
      );
      expect(link.data.code).toBeUndefined();

      const login = await send('POST', '/login', { username: 'user', password: 'password' });
      expect(login.data.code).toBe(Parse.Error.OTHER_CAUSE);
      expect(login.data.error).toBe('Missing additional authData secondFactor');
      expect(login.data.sessionToken).toBeUndefined();
    });

    it('does not modify the configured instance when running validateOptions', async () => {
      class ScopesAdapter extends TokenAdapter {
        constructor() {
          super();
          this.scopes = 'read,write';
        }
        validateOptions() {
          this.scopes = this.scopes.split(',');
        }
      }
      const adapter = new ScopesAdapter();
      await reconfigureServer({ auth: { scopesAuth: adapter } });
      for (let i = 0; i < 2; i++) {
        const response = await send('POST', '/users', {
          authData: { scopesAuth: { id: 'user-id', token: validToken } },
        });
        expect(response.data.sessionToken).toBeDefined();
      }
      expect(adapter.scopes).toBe('read,write');
    });
  });

  describe('(GHSA-349r-988w-x3jp) LiveQuery subscriptions sharing a hash leak events across a $or query', () => {
    const { sleep } = require('../lib/TestUtils');
    let extraClients = [];

    afterEach(async () => {
      for (const client of extraClients) {
        try {
          await client.close();
        } catch (e) {
          // Ignore cleanup errors when the client never opened
        }
      }
      extraClients = [];
      try {
        const client = await Parse.CoreManager.getLiveQueryController().getDefaultLiveQueryClient();
        if (client) {
          await client.close();
        }
      } catch (e) {
        // Ignore cleanup errors when the default client is not initialized
      }
    });

    async function subscribeAsUser(sessionToken, query) {
      const client = new Parse.LiveQueryClient({
        applicationId: Parse.applicationId,
        serverURL: 'ws://localhost:8378',
        javascriptKey: 'test',
        sessionToken,
      });
      extraClients.push(client);
      client.open();
      const subscription = client.subscribe(query, sessionToken);
      await new Promise(resolve => subscription.on('open', resolve));
      return subscription;
    }

    it('does not deliver another user session to a later _Session subscriber using the same $or', async () => {
      Parse.CoreManager.getLiveQueryController().setDefaultLiveQueryClient(null);
      await reconfigureServer({
        liveQuery: { classNames: ['_Session'] },
        startLiveQueryServer: true,
        verbose: false,
        silent: true,
      });

      const victim = new Parse.User();
      victim.setUsername('lq_or_victim');
      victim.setPassword('password123');
      await victim.signUp();
      const victimToken = victim.getSessionToken();

      const attacker = new Parse.User();
      attacker.setUsername('lq_or_attacker');
      attacker.setPassword('password123');
      await attacker.signUp();
      const attackerToken = attacker.getSessionToken();

      // Both subscriptions carry the same $or; the server adds each subscriber's
      // own `user` pointer next to it. The victim subscribes first, so a shared
      // subscription would keep the victim's `user` filter.
      const orQuery = () =>
        Parse.Query.or(
          new Parse.Query('_Session').exists('sessionToken'),
          new Parse.Query('_Session').exists('user')
        );
      const victimSub = await subscribeAsUser(victimToken, orQuery());
      const attackerSub = await subscribeAsUser(attackerToken, orQuery());

      const attackerReceived = [];
      attackerSub.on('create', object => attackerReceived.push(object));
      attackerSub.on('enter', object => attackerReceived.push(object));
      const victimReceived = new Promise(resolve => victimSub.on('create', resolve));

      // Create a new session for the victim, which matches the victim's own filter.
      const newVictimSession = await Parse.User.logIn('lq_or_victim', 'password123');
      const newVictimToken = newVictimSession.getSessionToken();

      const victimEvent = await victimReceived;
      await sleep(500);

      // The victim receives its own new session (proves the event fired).
      expect(victimEvent.get('sessionToken')).toBe(newVictimToken);
      // The attacker must not receive the victim's session nor its token.
      expect(attackerReceived.length).toBe(0);
    });

    it('does not deliver events across a beforeSubscribe tenant filter to a later subscriber using the same $or', async () => {
      Parse.CoreManager.getLiveQueryController().setDefaultLiveQueryClient(null);
      Parse.Cloud.beforeSubscribe('TenantDoc', request => {
        const user = request.user;
        if (user) {
          const query = request.query;
          query.equalTo('tenant', user.get('tenant'));
        }
      });
      await reconfigureServer({
        liveQuery: { classNames: ['TenantDoc'] },
        startLiveQueryServer: true,
        verbose: false,
        silent: true,
      });

      const userA = new Parse.User();
      userA.setUsername('lq_tenant_a');
      userA.setPassword('password123');
      userA.set('tenant', 'tenant-a');
      await userA.signUp();
      const tokenA = userA.getSessionToken();

      const userB = new Parse.User();
      userB.setUsername('lq_tenant_b');
      userB.setPassword('password123');
      userB.set('tenant', 'tenant-b');
      await userB.signUp();
      const tokenB = userB.getSessionToken();

      // TenantDoc is public-read, so only the beforeSubscribe `tenant` filter
      // isolates subscribers. Both use the same $or next to which it is added.
      const orQuery = () =>
        Parse.Query.or(
          new Parse.Query('TenantDoc').exists('objectId'),
          new Parse.Query('TenantDoc').exists('createdAt')
        );
      const subA = await subscribeAsUser(tokenA, orQuery());
      const subB = await subscribeAsUser(tokenB, orQuery());

      const aReceived = [];
      subA.on('create', object => aReceived.push(object));
      const bReceived = [];
      subB.on('create', object => bReceived.push(object));

      const docA = new Parse.Object('TenantDoc');
      docA.set('tenant', 'tenant-a');
      await docA.save(null, { useMasterKey: true });
      const docB = new Parse.Object('TenantDoc');
      docB.set('tenant', 'tenant-b');
      await docB.save(null, { useMasterKey: true });

      await sleep(500);

      // Each subscriber receives only its own tenant's object.
      expect(aReceived.map(o => o.get('tenant'))).toEqual(['tenant-a']);
      expect(bReceived.map(o => o.get('tenant'))).toEqual(['tenant-b']);
    });
  });

  describe('(GHSA-9rh6-r4ph-367v) SMS MFA login code request persists login body fields with master privileges', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    let code;
    let mobile;
    const mfa = {
      enabled: true,
      options: ['SMS'],
      sendSMS(smsCode, number) {
        code = smsCode;
        mobile = number;
      },
      digits: 6,
      period: 30,
    };

    beforeEach(async () => {
      code = '';
      mobile = '';
      await reconfigureServer({ auth: { mfa } });
    });

    async function enrollSmsMfa() {
      const user = await Parse.User.signUp('victim', 'password');
      const sessionToken = user.getSessionToken();
      await user.save({ authData: { mfa: { mobile: '+11111111111' } } }, { sessionToken });
      await user.save({ authData: { mfa: { mobile, token: code } } }, { sessionToken });
      return { user, sessionToken };
    }

    it('does not persist extra login body fields when requesting an SMS code', async () => {
      const { user, sessionToken } = await enrollSmsMfa();

      // emailVerified is master-only
      const rejected = await request({
        method: 'PUT',
        url: `${Parse.serverURL}/users/${user.id}`,
        headers: { ...headers, 'X-Parse-Session-Token': sessionToken },
        body: JSON.stringify({ emailVerified: true }),
      }).catch(e => e.data);
      expect(rejected.code).toBe(Parse.Error.OPERATION_FORBIDDEN);

      const spy = spyOn(mfa, 'sendSMS').and.callThrough();
      // Smuggle the field in the code request body
      const res = await request({
        method: 'POST',
        url: `${Parse.serverURL}/login`,
        headers,
        body: JSON.stringify({
          username: 'victim',
          password: 'password',
          authData: { mfa: { token: 'request' } },
          emailVerified: true,
        }),
      }).catch(e => e.data);
      expect(res).toEqual({ code: Parse.Error.SCRIPT_FAILED, error: 'Please enter the token' });
      expect(spy).toHaveBeenCalled();

      // Must not be persisted
      await user.fetch({ useMasterKey: true });
      expect(user.get('emailVerified')).not.toBe(true);
    });

    it('runs the _User beforeSave trigger when persisting the requested SMS code', async () => {
      await enrollSmsMfa();
      let beforeSaveCalls = 0;
      Parse.Cloud.beforeSave('_User', () => {
        beforeSaveCalls++;
      });
      const res = await request({
        method: 'POST',
        url: `${Parse.serverURL}/login`,
        headers,
        body: JSON.stringify({
          username: 'victim',
          password: 'password',
          authData: { mfa: { token: 'request' } },
        }),
      }).catch(e => e.data);
      expect(res).toEqual({ code: Parse.Error.SCRIPT_FAILED, error: 'Please enter the token' });
      // beforeSave must still run on the internal persist
      expect(beforeSaveCalls).toBeGreaterThan(0);
    });

    it('still completes SMS MFA login end-to-end after requesting a code', async () => {
      const { user } = await enrollSmsMfa();
      await request({
        method: 'POST',
        url: `${Parse.serverURL}/login`,
        headers,
        body: JSON.stringify({
          username: 'victim',
          password: 'password',
          authData: { mfa: { token: 'request' } },
        }),
      }).catch(e => e.data);
      const response = await request({
        method: 'POST',
        url: `${Parse.serverURL}/login`,
        headers,
        body: JSON.stringify({
          username: 'victim',
          password: 'password',
          authData: { mfa: { token: code } },
        }),
      }).then(r => r.data);
      expect(response.objectId).toEqual(user.id);
      expect(response.sessionToken).toBeDefined();
    });
  });

  describe('(GHSA-9rvr-f5hc-9f2f) Save response returns the stored value of a field reverted in beforeSave to a caller without read access', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };

    describe('class without get permission', () => {
      let reader;
      let obj;

      beforeEach(async () => {
        reader = await Parse.User.signUp('reader', 'password');
        const schema = new Parse.Schema('WriteOnly');
        schema.addString('secret');
        schema.addObject('field');
        schema.setCLP({
          find: { [reader.id]: true },
          get: { [reader.id]: true },
          count: { [reader.id]: true },
          create: {},
          update: { '*': true },
          delete: {},
          addField: {},
        });
        await schema.save();
        obj = await new Parse.Object('WriteOnly').save(
          { secret: 'stored-secret', field: { sub: 'stored-sub', other: 'stored-other' } },
          { useMasterKey: true }
        );
      });

      const update = (body, extraHeaders = {}) =>
        request({
          method: 'PUT',
          url: `${Parse.serverURL}/classes/WriteOnly/${obj.id}`,
          headers: { ...headers, ...extraHeaders },
          body: JSON.stringify(body),
        });

      it('does not return a reverted field', async () => {
        Parse.Cloud.beforeSave('WriteOnly', ({ object }) => {
          object.revert('secret');
        });
        const get = await request({
          url: `${Parse.serverURL}/classes/WriteOnly/${obj.id}`,
          headers,
        }).catch(e => e);
        expect(get.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);

        const response = await update({ secret: 'new' });
        expect(response.data).toEqual({ updatedAt: jasmine.any(String) });
        await obj.fetch({ useMasterKey: true });
        expect(obj.get('secret')).toBe('stored-secret');
      });

      it('does not return a field reverted by a constant validator', async () => {
        Parse.Cloud.beforeSave('WriteOnly', () => {}, {
          fields: { secret: { constant: true } },
        });
        const response = await update({ secret: 'new' });
        expect(response.data).toEqual({ updatedAt: jasmine.any(String) });
      });

      it('does not return a reverted dot notation field', async () => {
        Parse.Cloud.beforeSave('WriteOnly', ({ object }) => {
          object.revert('field.sub');
        });
        const response = await update({ 'field.sub': { __op: 'Delete' } });
        expect(response.data).toEqual({ updatedAt: jasmine.any(String), field: {} });
        await obj.fetch({ useMasterKey: true });
        expect(obj.get('field')).toEqual({ sub: 'stored-sub', other: 'stored-other' });
      });

      it('does not return a reverted field in a batch request', async () => {
        Parse.Cloud.beforeSave('WriteOnly', ({ object }) => {
          object.revert('secret');
        });
        const response = await request({
          method: 'POST',
          url: `${Parse.serverURL}/batch`,
          headers,
          body: JSON.stringify({
            requests: [
              { method: 'PUT', path: `/1/classes/WriteOnly/${obj.id}`, body: { secret: 'new' } },
            ],
          }),
        });
        expect(response.data[0].success).toEqual({ updatedAt: jasmine.any(String) });
      });

      it('does not return a stored array around a reverted dot notation key', async () => {
        const arrayObj = await new Parse.Object('WriteOnly').save(
          { field: { nested: [{ sub: 'stored-0', y: 'stored-y' }, { sub: 'stored-1' }] } },
          { useMasterKey: true }
        );
        Parse.Cloud.beforeSave('WriteOnly', ({ object }) => {
          object.revert('field.nested.5.sub');
        });
        Parse.Cloud.afterSave('WriteOnly', () => {});
        const response = await request({
          method: 'PUT',
          url: `${Parse.serverURL}/classes/WriteOnly/${arrayObj.id}`,
          headers,
          body: JSON.stringify({
            'field.nested.5.sub': { __op: 'Delete' },
            'field.nested.0.y': { __op: 'Delete' },
          }),
        });
        expect(response.data).toEqual({
          updatedAt: jasmine.any(String),
          field: { nested: { 0: {}, 5: {} } },
        });
      });

      it('does not return a value that afterSave sets on a reverted field', async () => {
        Parse.Cloud.beforeSave('WriteOnly', ({ object }) => {
          object.revert('secret');
        });
        Parse.Cloud.afterSave('WriteOnly', ({ object }) => {
          object.set('secret', object.get('secret').slice(0, 6));
        });
        const response = await update({ secret: 'new' });
        expect(response.data).toEqual({ updatedAt: jasmine.any(String) });
      });

      it('keeps a value that afterSave sets on a reverted field for a caller with get permission', async () => {
        Parse.Cloud.beforeSave('WriteOnly', ({ object }) => {
          object.revert('secret');
        });
        Parse.Cloud.afterSave('WriteOnly', ({ object }) => {
          object.set('secret', 'masked');
        });
        const response = await update(
          { secret: 'new' },
          { 'X-Parse-Session-Token': reader.getSessionToken() }
        );
        expect(response.data.secret).toBe('masked');
      });

      for (const auth of ['session with get permission', 'master', 'maintenance']) {
        it(`returns a reverted field for ${auth} auth`, async () => {
          Parse.Cloud.beforeSave('WriteOnly', ({ object }) => {
            object.revert('secret');
          });
          const authHeaders = {
            'session with get permission': { 'X-Parse-Session-Token': reader.getSessionToken() },
            master: { 'X-Parse-Master-Key': 'test' },
            maintenance: { 'X-Parse-Maintenance-Key': 'testing' },
          }[auth];
          const response = await update({ secret: 'new' }, authHeaders);
          expect(response.data.secret).toBe('stored-secret');
        });
      }
    });

    describe('object without read access', () => {
      let writer;
      let obj;

      beforeEach(async () => {
        writer = await Parse.User.signUp('writer', 'password');
        const acl = new Parse.ACL();
        acl.setWriteAccess(writer, true);
        acl.setReadAccess('otherUserId', true);
        obj = new Parse.Object('WriteOnlyAcl');
        obj.setACL(acl);
        await obj.save({ secret: 'stored-secret' }, { useMasterKey: true });
      });

      const update = body =>
        request({
          method: 'PUT',
          url: `${Parse.serverURL}/classes/WriteOnlyAcl/${obj.id}`,
          headers: { ...headers, 'X-Parse-Session-Token': writer.getSessionToken() },
          body: JSON.stringify(body),
        });

      it('does not return a reverted field', async () => {
        Parse.Cloud.beforeSave('WriteOnlyAcl', ({ object }) => {
          object.revert('secret');
        });
        const get = await request({
          url: `${Parse.serverURL}/classes/WriteOnlyAcl/${obj.id}`,
          headers: { ...headers, 'X-Parse-Session-Token': writer.getSessionToken() },
        }).catch(e => e);
        expect(get.data.code).toBe(Parse.Error.OBJECT_NOT_FOUND);

        const response = await update({ secret: 'new' });
        expect(response.data).toEqual({ updatedAt: jasmine.any(String) });
      });

      it('does not return a reverted ACL', async () => {
        Parse.Cloud.beforeSave('WriteOnlyAcl', ({ object }) => {
          object.revert('ACL');
        });
        const response = await update({ ACL: { [writer.id]: { read: true, write: true } } });
        expect(response.data.ACL).toBeUndefined();
        expect(JSON.stringify(response.data)).not.toContain('otherUserId');
      });
    });

    it('does not return a reverted protected field when protectedFieldsTriggerExempt is true', async () => {
      await reconfigureServer({
        protectedFields: { MyClass: { '*': ['secretField'] } },
        protectedFieldsTriggerExempt: true,
      });
      const obj = await new Parse.Object('MyClass').save(
        { secretField: 'stored-secret' },
        { useMasterKey: true }
      );
      Parse.Cloud.beforeSave('MyClass', ({ object }) => {
        object.revert('secretField');
      });
      const response = await request({
        method: 'PUT',
        url: `${Parse.serverURL}/classes/MyClass/${obj.id}`,
        headers,
        body: JSON.stringify({ secretField: 'new' }),
      });
      // The original object of triggers exempt from protected fields is not as the caller reads it
      expect(response.data.secretField).toBeUndefined();
      expect(JSON.stringify(response.data)).not.toContain('stored-secret');
    });

    it('does not return raw auth data when beforeSave reverts authData', async () => {
      await reconfigureServer({
        protectedFieldsTriggerExempt: true,
        auth: {
          mfa: { enabled: true, options: ['TOTP'], algorithm: 'SHA1', digits: 6, period: 30 },
        },
      });
      const OTPAuth = require('otpauth');
      const user = await Parse.User.signUp('mfauser', 'password');
      const secret = new OTPAuth.Secret();
      const totp = new OTPAuth.TOTP({ algorithm: 'SHA1', digits: 6, period: 30, secret });
      await user.save(
        { authData: { mfa: { secret: secret.base32, token: totp.generate() } } },
        { sessionToken: user.getSessionToken() }
      );
      Parse.Cloud.beforeSave(Parse.User, ({ object, master }) => {
        if (!master) {
          object.revert('authData');
        }
      });
      const response = await request({
        method: 'PUT',
        url: `${Parse.serverURL}/users/${user.id}`,
        headers: { ...headers, 'X-Parse-Session-Token': user.getSessionToken() },
        body: JSON.stringify({ authData: {} }),
      });
      // The original object of triggers exempt from protected fields is not as the caller reads it
      expect(response.data.authData).toBeUndefined();
      expect(JSON.stringify(response.data)).not.toContain(secret.base32);
    });
  });

  describe('(GHSA-2rcp-jc67-vq74) Update response returns stored values to a caller without read access', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };

    describe('class without get permission', () => {
      let reader;
      let obj;

      beforeEach(async () => {
        reader = await Parse.User.signUp('reader', 'password');
        const schema = new Parse.Schema('WriteOnly');
        schema.addObject('field');
        schema.addArray('list');
        schema.addArray('tags');
        schema.addNumber('count');
        schema.addString('name');
        schema.setCLP({
          find: { [reader.id]: true },
          get: { [reader.id]: true },
          count: { [reader.id]: true },
          create: {},
          update: { '*': true },
          delete: {},
          addField: {},
        });
        await schema.save();
        obj = await new Parse.Object('WriteOnly').save(
          {
            field: { sub: 'stored-sub', other: 'stored-other' },
            tags: ['stored-tag'],
            count: 41,
          },
          { useMasterKey: true }
        );
      });

      const update = (body, extraHeaders = {}) =>
        request({
          method: 'PUT',
          url: `${Parse.serverURL}/classes/WriteOnly/${obj.id}`,
          headers: { ...headers, ...extraHeaders },
          body: JSON.stringify(body),
        });

      it('does not return the stored parent of a dot notation key with afterSave', async () => {
        Parse.Cloud.afterSave('WriteOnly', () => {});
        const get = await request({
          url: `${Parse.serverURL}/classes/WriteOnly/${obj.id}`,
          headers,
        }).catch(e => e);
        expect(get.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);

        const response = await update({ 'field.added': 'x' });
        expect(response.data).toEqual({ updatedAt: jasmine.any(String), field: { added: 'x' } });
        await obj.fetch({ useMasterKey: true });
        expect(obj.get('field')).toEqual({ sub: 'stored-sub', other: 'stored-other', added: 'x' });
      });

      it('does not return the stored parent of a dot notation key with beforeSave', async () => {
        Parse.Cloud.beforeSave('WriteOnly', () => {});
        const response = await update({ 'field.added': 'x' });
        expect(response.data).toEqual({ updatedAt: jasmine.any(String), field: { added: 'x' } });
      });

      it('does not return the stored parent of a dot notation key that beforeSave sets', async () => {
        Parse.Cloud.beforeSave('WriteOnly', ({ object }) => {
          object.increment('field.count');
        });
        Parse.Cloud.afterSave('WriteOnly', () => {});
        const response = await update({ name: 'x' });
        expect(response.data).toEqual({ updatedAt: jasmine.any(String) });
      });

      it('does not return the stored parent of a dot notation key that afterSave sets', async () => {
        Parse.Cloud.afterSave('WriteOnly', ({ object }) => {
          object.set('field.audit', 'audited');
        });
        const response = await update({ name: 'x' });
        expect(response.data).toEqual({ updatedAt: jasmine.any(String) });
      });

      it('does not return the stored parent of a dot notation key that afterSave saves', async () => {
        Parse.Cloud.afterSave('WriteOnly', async ({ object, master }) => {
          if (master) {
            return;
          }
          object.set('field.audit', 'audited');
          await object.save(null, { useMasterKey: true });
        });
        const response = await update({ name: 'x' });
        expect(response.data).toEqual({ updatedAt: jasmine.any(String) });
      });

      it('does not return a stored value that beforeSave writes in place of a dot notation key', async () => {
        Parse.Cloud.beforeSave('WriteOnly', ({ object, original }) => {
          object.set('field', original.get('field'));
        });
        const response = await update({ 'field.sub': 'x' });
        expect(response.data).toEqual({ updatedAt: jasmine.any(String), field: { sub: 'x' } });
      });

      it_only_db('mongo')(
        'does not return the stored array for a dot notation operation on an array index',
        async () => {
          await obj.save(
            { list: [{ count: 1, sub: 'stored-sub' }, { sub: 'stored-other' }] },
            { useMasterKey: true }
          );
          const response = await update({ 'list.0.count': { __op: 'Increment', amount: 1 } });
          expect(response.data).toEqual({ updatedAt: jasmine.any(String), list: [{ count: 1 }] });
          await obj.fetch({ useMasterKey: true });
          expect(obj.get('list')).toEqual([{ count: 2, sub: 'stored-sub' }, { sub: 'stored-other' }]);
        }
      );

      for (const [name, body] of Object.entries({
        Increment: { count: { __op: 'Increment', amount: 0 } },
        Add: { tags: { __op: 'Add', objects: ['x'] } },
        Remove: { tags: { __op: 'Remove', objects: ['x'] } },
        AddUnique: { tags: { __op: 'AddUnique', objects: ['stored-tag'] } },
      })) {
        it(`does not return the result of the ${name} operation`, async () => {
          const response = await update(body);
          expect(response.data).toEqual({ updatedAt: jasmine.any(String) });
        });
      }

      it('does not return the stored ACL for a dot notation ACL key with beforeSave', async () => {
        const acl = new Parse.ACL();
        acl.setPublicWriteAccess(true);
        acl.setReadAccess('storedReaderId', true);
        obj.setACL(acl);
        await obj.save(null, { useMasterKey: true });
        Parse.Cloud.beforeSave('WriteOnly', () => {});
        const response = await update({ 'ACL.newUserId': { read: true } });
        expect(response.data).toEqual({ updatedAt: jasmine.any(String) });
      });

      it('does not return the stored parent of a dot notation key in a batch request', async () => {
        Parse.Cloud.afterSave('WriteOnly', () => {});
        const response = await request({
          method: 'POST',
          url: `${Parse.serverURL}/batch`,
          headers,
          body: JSON.stringify({
            requests: [
              { method: 'PUT', path: `/1/classes/WriteOnly/${obj.id}`, body: { 'field.added': 'x' } },
            ],
          }),
        });
        expect(response.data[0].success).toEqual({
          updatedAt: jasmine.any(String),
          field: { added: 'x' },
        });
      });

      it('keeps an object returned by afterSave', async () => {
        Parse.Cloud.afterSave('WriteOnly', () => ({ field: 'returned' }));
        const response = await update({ 'field.added': 'x' });
        expect(response.data.field).toBe('returned');
      });

      it('does not read the object for an update that returns no field values', async () => {
        const DatabaseController = require('../lib/Controllers/DatabaseController');
        const find = spyOn(DatabaseController.prototype, 'find').and.callThrough();
        const response = await update({ name: 'x' });
        expect(Object.keys(response.data)).toEqual(['updatedAt']);
        expect(find.calls.allArgs().filter(([className]) => className === 'WriteOnly').length).toBe(0);
      });

      it('does not overwrite stored values on a later save by a client without read access', async () => {
        Parse.Cloud.afterSave('WriteOnly', () => {});
        await Parse.User.logOut();
        const client = Parse.Object.extend('WriteOnly').createWithoutData(obj.id);
        client.increment('field.count');
        await client.save();
        client.set('name', 'y');
        await client.save();
        await obj.fetch({ useMasterKey: true });
        expect(obj.get('field')).toEqual({ sub: 'stored-sub', other: 'stored-other', count: 1 });
      });

      it('does not overwrite stored values after a reverted dot notation key on a later save by a client without read access', async () => {
        Parse.Cloud.beforeSave('WriteOnly', ({ object }) => {
          object.revert('field.sub');
        });
        await Parse.User.logOut();
        const client = Parse.Object.extend('WriteOnly').createWithoutData(obj.id);
        client.unset('field.sub');
        await client.save();
        client.set('name', 'y');
        await client.save();
        await obj.fetch({ useMasterKey: true });
        expect(obj.get('field')).toEqual({ sub: 'stored-sub', other: 'stored-other' });
      });

      it_only_db('mongo')(
        'does not overwrite a stored array on a later save by a client without read access',
        async () => {
          await obj.save(
            { list: [{ count: 1, sub: 'stored-sub' }, { sub: 'stored-other' }] },
            { useMasterKey: true }
          );
          await Parse.User.logOut();
          const client = Parse.Object.extend('WriteOnly').createWithoutData(obj.id);
          client.increment('list.0.count');
          await client.save();
          client.set('name', 'y');
          await client.save();
          await obj.fetch({ useMasterKey: true });
          expect(obj.get('list')).toEqual([{ count: 2, sub: 'stored-sub' }, { sub: 'stored-other' }]);
        }
      );

      for (const auth of ['session with get permission', 'master', 'maintenance']) {
        it(`returns stored values for ${auth} auth`, async () => {
          Parse.Cloud.afterSave('WriteOnly', () => {});
          const authHeaders = {
            'session with get permission': { 'X-Parse-Session-Token': reader.getSessionToken() },
            master: { 'X-Parse-Master-Key': 'test' },
            maintenance: { 'X-Parse-Maintenance-Key': 'testing' },
          }[auth];
          const response = await update(
            { 'field.added': 'x', count: { __op: 'Increment', amount: 1 } },
            authHeaders
          );
          expect(response.data.field).toEqual({
            sub: 'stored-sub',
            other: 'stored-other',
            added: 'x',
          });
          expect(response.data.count).toBe(42);
        });
      }

      it('does not return the stored parent of a dot notation key when afterSave returns the object', async () => {
        Parse.Cloud.afterSave('WriteOnly', ({ object }) => object);
        const response = await update({ 'field.added': 'x' });
        expect(response.data).toEqual({ updatedAt: jasmine.any(String), field: { added: 'x' } });
      });

      it('decides on the response without a read of the object', async () => {
        const DatabaseController = require('../lib/Controllers/DatabaseController');
        const find = spyOn(DatabaseController.prototype, 'find').and.callThrough();
        const response = await update({ count: { __op: 'Increment', amount: 1 } });
        expect(response.data).toEqual({ updatedAt: jasmine.any(String) });
        const reads = find.calls.allArgs().filter(([className]) => className === 'WriteOnly');
        expect(reads.length).toBe(0);
      });
    });

    it('does not return the stored parent of a dot notation key for an object without read access', async () => {
      const writer = await Parse.User.signUp('writer', 'password');
      const acl = new Parse.ACL();
      acl.setWriteAccess(writer, true);
      acl.setReadAccess('otherUserId', true);
      const obj = new Parse.Object('WriteOnlyAcl');
      obj.setACL(acl);
      await obj.save({ field: { sub: 'stored-sub' } }, { useMasterKey: true });
      Parse.Cloud.afterSave('WriteOnlyAcl', () => {});
      const sessionHeaders = { ...headers, 'X-Parse-Session-Token': writer.getSessionToken() };
      const get = await request({
        url: `${Parse.serverURL}/classes/WriteOnlyAcl/${obj.id}`,
        headers: sessionHeaders,
      }).catch(e => e);
      expect(get.data.code).toBe(Parse.Error.OBJECT_NOT_FOUND);

      const response = await request({
        method: 'PUT',
        url: `${Parse.serverURL}/classes/WriteOnlyAcl/${obj.id}`,
        headers: sessionHeaders,
        body: JSON.stringify({ 'field.added': 'x' }),
      });
      expect(response.data).toEqual({ updatedAt: jasmine.any(String), field: { added: 'x' } });
    });

    describe('caller with read access', () => {
      const reads = className => {
        const DatabaseController = require('../lib/Controllers/DatabaseController');
        const find = spyOn(DatabaseController.prototype, 'find').and.callThrough();
        return () => find.calls.allArgs().filter(([name]) => name === className).length;
      };

      it('does not read the object for an atomic operation on a public object', async () => {
        const obj = await new Parse.Object('PublicCounter').save({ count: 41 });
        const readCount = reads('PublicCounter');
        const response = await request({
          method: 'PUT',
          url: `${Parse.serverURL}/classes/PublicCounter/${obj.id}`,
          headers,
          body: JSON.stringify({ count: { __op: 'Increment', amount: 1 } }),
        });
        expect(response.data.count).toBe(42);
        expect(readCount()).toBe(0);
      });

      it('does not read the object for an atomic operation with role read access', async () => {
        const user = await Parse.User.signUp('roleuser', 'password');
        const role = new Parse.Role('Readers', new Parse.ACL());
        role.getUsers().add(user);
        await role.save(null, { useMasterKey: true });
        const acl = new Parse.ACL();
        acl.setPublicWriteAccess(true);
        acl.setRoleReadAccess('Readers', true);
        const obj = new Parse.Object('RoleCounter');
        obj.setACL(acl);
        await obj.save({ count: 41 }, { useMasterKey: true });
        const readCount = reads('RoleCounter');
        const response = await request({
          method: 'PUT',
          url: `${Parse.serverURL}/classes/RoleCounter/${obj.id}`,
          headers: { ...headers, 'X-Parse-Session-Token': user.getSessionToken() },
          body: JSON.stringify({ count: { __op: 'Increment', amount: 1 } }),
        });
        expect(response.data.count).toBe(42);
        expect(readCount()).toBe(0);
      });
    });

    it('returns stored values to a user who updates the auth data of a linked provider', async () => {
      await reconfigureServer({
        auth: {
          tokenAdapter: {
            validateAppId: () => Promise.resolve(),
            validateAuthData: () => Promise.resolve(),
          },
        },
      });
      const user = await Parse.User.signUp('tokenuser', 'password');
      const sessionHeaders = { ...headers, 'X-Parse-Session-Token': user.getSessionToken() };
      const url = `${Parse.serverURL}/users/${user.id}`;
      await request({
        method: 'PUT',
        url,
        headers: sessionHeaders,
        body: JSON.stringify({ authData: { tokenAdapter: { id: 'p1', token: 'old' } } }),
      });
      const response = await request({
        method: 'PUT',
        url,
        headers: sessionHeaders,
        body: JSON.stringify({
          authData: { tokenAdapter: { id: 'p1', token: 'new' } },
          logins: { __op: 'Increment', amount: 1 },
        }),
      });
      expect(response.data.logins).toBe(1);
    });

    it_only_db('mongo')(
      'returns the stored array of a dot notation operation to the session owner',
      async () => {
        const user = await Parse.User.signUp('owner', 'password');
        const sessionHeaders = { ...headers, 'X-Parse-Session-Token': user.getSessionToken() };
        const me = await request({ url: `${Parse.serverURL}/sessions/me`, headers: sessionHeaders });
        const url = `${Parse.serverURL}/sessions/${me.data.objectId}`;
        await request({
          method: 'PUT',
          url,
          headers: { ...headers, 'X-Parse-Master-Key': 'test' },
          body: JSON.stringify({ counters: [1, 2] }),
        });
        const response = await request({
          method: 'PUT',
          url,
          headers: sessionHeaders,
          body: JSON.stringify({ 'counters.0': { __op: 'Increment', amount: 1 } }),
        });
        expect(response.data.counters).toEqual([2, 2]);
      }
    );

    it('returns the new session token of a password change to a user who cannot read their own user', async () => {
      const user = await Parse.User.signUp('writer', 'password');
      const acl = new Parse.ACL();
      acl.setWriteAccess(user.id, true);
      user.setACL(acl);
      await user.save(null, { useMasterKey: true });
      const response = await request({
        method: 'PUT',
        url: `${Parse.serverURL}/users/${user.id}`,
        headers: { ...headers, 'X-Parse-Session-Token': user.getSessionToken() },
        body: JSON.stringify({ password: 'new-password' }),
      });
      expect(response.data.sessionToken).toMatch(/^r:/);
      const session = await new Parse.Query('_Session')
        .equalTo('sessionToken', response.data.sessionToken)
        .first({ useMasterKey: true });
      expect(session.get('user').id).toBe(user.id);
    });

    it('does not return the atomic operation result of a field named sessionToken', async () => {
      const acl = new Parse.ACL();
      acl.setPublicWriteAccess(true);
      const obj = new Parse.Object('WriteOnlyToken');
      obj.setACL(acl);
      await obj.save({ sessionToken: 41 }, { useMasterKey: true });
      const response = await request({
        method: 'PUT',
        url: `${Parse.serverURL}/classes/WriteOnlyToken/${obj.id}`,
        headers,
        body: JSON.stringify({ sessionToken: { __op: 'Increment', amount: 1 } }),
      });
      expect(response.data).toEqual({ updatedAt: jasmine.any(String) });
    });

    it('does not return the atomic operation result of a stored sessionToken field of a user', async () => {
      const user = await Parse.User.signUp('tokenfield', 'password');
      const url = `${Parse.serverURL}/users/${user.id}`;
      await request({
        method: 'PUT',
        url,
        headers: { ...headers, 'X-Parse-Master-Key': 'test' },
        body: JSON.stringify({ sessionToken: 41, ACL: { [user.id]: { write: true } } }),
      });
      const response = await request({
        method: 'PUT',
        url,
        headers: { ...headers, 'X-Parse-Session-Token': user.getSessionToken() },
        body: JSON.stringify({ sessionToken: { __op: 'Increment', amount: 1 } }),
      });
      expect(response.data).toEqual({ updatedAt: jasmine.any(String) });
    });

    describe('object without read access for the caller', () => {
      let writer;
      let obj;

      beforeEach(async () => {
        writer = await Parse.User.signUp('writer', 'password');
        const acl = new Parse.ACL();
        acl.setWriteAccess(writer, true);
        obj = new Parse.Object('WriteOnlyCounter');
        obj.setACL(acl);
        await obj.save({ count: 41 }, { useMasterKey: true });
      });

      const increment = () =>
        request({
          method: 'PUT',
          url: `${Parse.serverURL}/classes/WriteOnlyCounter/${obj.id}`,
          headers: { ...headers, 'X-Parse-Session-Token': writer.getSessionToken() },
          body: JSON.stringify({ count: { __op: 'Increment', amount: 1 } }),
        });

      it('does not read the object', async () => {
        const DatabaseController = require('../lib/Controllers/DatabaseController');
        const find = spyOn(DatabaseController.prototype, 'find').and.callThrough();
        const response = await increment();
        expect(response.data).toEqual({ updatedAt: jasmine.any(String) });
        const reads = find.calls.allArgs().filter(([className]) => className === 'WriteOnlyCounter');
        expect(reads.length).toBe(0);
      });

      it('does not read the object when the class has an afterSave trigger', async () => {
        Parse.Cloud.afterSave('WriteOnlyCounter', () => {});
        const DatabaseController = require('../lib/Controllers/DatabaseController');
        const find = spyOn(DatabaseController.prototype, 'find').and.callThrough();
        const response = await increment();
        expect(response.data).toEqual({ updatedAt: jasmine.any(String) });
        // The update itself reads the original object for the trigger
        const reads = find.calls
          .allArgs()
          .filter(([className, , options]) => className === 'WriteOnlyCounter' && options.op !== 'update');
        expect(reads.length).toBe(0);
      });

      for (const [name, rewrite] of Object.entries({
        'without the read access': result => {
          delete result._rperm;
          delete result._wperm;
        },
        'with an invalid read access': result => {
          result._rperm = 'invalid';
        },
      })) {
        it(`does not return the stored value for an update result ${name}`, async () => {
          const adapter = Config.get(Parse.applicationId).database.adapter;
          const findOneAndUpdate = adapter.findOneAndUpdate.bind(adapter);
          spyOn(adapter, 'findOneAndUpdate').and.callFake(async (...args) => {
            const result = await findOneAndUpdate(...args);
            rewrite(result);
            return result;
          });
          const response = await increment();
          expect(response.data).toEqual({ updatedAt: jasmine.any(String) });
        });
      }
    });

    it('decides read access as of the update when afterSave revokes the read access of the caller', async () => {
      const user = await Parse.User.signUp('submitter', 'password');
      const obj = new Parse.Object('LockedSubmission');
      obj.setACL(new Parse.ACL(user));
      await obj.save({ count: 1 }, { useMasterKey: true });
      Parse.Cloud.afterSave('LockedSubmission', async ({ object, master }) => {
        if (master) {
          return;
        }
        const locked = new Parse.ACL();
        locked.setWriteAccess(user, true);
        object.setACL(locked);
        object.set('grade', 'stored-grade');
        await object.save(null, { useMasterKey: true });
      });
      const response = await request({
        method: 'PUT',
        url: `${Parse.serverURL}/classes/LockedSubmission/${obj.id}`,
        headers: { ...headers, 'X-Parse-Session-Token': user.getSessionToken() },
        body: JSON.stringify({ count: { __op: 'Increment', amount: 1 } }),
      });
      // The response has the values that afterSave sets on its object
      expect(response.data).toEqual({
        updatedAt: jasmine.any(String),
        count: 2,
        ACL: { [user.id]: { write: true } },
        grade: 'stored-grade',
      });
    });

    if (
      ['replicaset', 'replset'].includes(process.env.MONGODB_TOPOLOGY) ||
      process.env.PARSE_SERVER_TEST_DB === 'postgres'
    ) {
      for (const [name, afterSave] of Object.entries({ '': false, ' with afterSave': true })) {
        it(`does not return a value of a transactional update that revokes the read access of the caller${name}`, async () => {
          const user = await Parse.User.signUp('submitter', 'password');
          const schema = new Parse.Schema('TxSubmission');
          schema.addNumber('count');
          schema.addString('grade');
          await schema.save();
          const obj = new Parse.Object('TxSubmission');
          obj.setACL(new Parse.ACL(user));
          await obj.save({ count: 1 }, { useMasterKey: true });
          Parse.Cloud.beforeSave('TxSubmission', ({ object, master }) => {
            if (master) {
              return;
            }
            const locked = new Parse.ACL();
            locked.setWriteAccess(user, true);
            object.setACL(locked);
            object.set('grade', 'stored-grade');
          });
          if (afterSave) {
            Parse.Cloud.afterSave('TxSubmission', () => {});
          }
          const response = await request({
            method: 'POST',
            url: `${Parse.serverURL}/batch`,
            headers: { ...headers, 'X-Parse-Session-Token': user.getSessionToken() },
            body: JSON.stringify({
              transaction: true,
              requests: [
                {
                  method: 'PUT',
                  path: `/1/classes/TxSubmission/${obj.id}`,
                  body: { count: { __op: 'Increment', amount: 1 } },
                },
              ],
            }),
          });
          expect(response.data[0].success).toEqual({ updatedAt: jasmine.any(String) });
        });
      }
    }

    it('decides on the read access of the caller after the update', async () => {
      const user = await Parse.User.signUp('acluser', 'password');
      const readWrite = new Parse.ACL(user);
      const writeOnly = new Parse.ACL();
      writeOnly.setWriteAccess(user, true);
      const increment = async (stored, updated) => {
        const obj = new Parse.Object('AclChange');
        obj.setACL(stored);
        await obj.save({ count: 1 }, { useMasterKey: true });
        return request({
          method: 'PUT',
          url: `${Parse.serverURL}/classes/AclChange/${obj.id}`,
          headers: { ...headers, 'X-Parse-Session-Token': user.getSessionToken() },
          body: JSON.stringify({ ACL: updated, count: { __op: 'Increment', amount: 1 } }),
        });
      };
      const revoked = await increment(readWrite, writeOnly.toJSON());
      expect(revoked.data).toEqual({ updatedAt: jasmine.any(String) });
      const granted = await increment(writeOnly, readWrite.toJSON());
      expect(granted.data.count).toBe(2);
    });

    it('returns stored values only to an authenticated caller when get requires authentication', async () => {
      const user = await Parse.User.signUp('authuser', 'password');
      const schema = new Parse.Schema('AuthRead');
      schema.addNumber('count');
      schema.setCLP({
        find: { requiresAuthentication: true },
        get: { requiresAuthentication: true },
        count: {},
        create: {},
        update: { '*': true },
        delete: {},
        addField: {},
      });
      await schema.save();
      const obj = await new Parse.Object('AuthRead').save({ count: 1 }, { useMasterKey: true });
      const increment = (extraHeaders = {}) =>
        request({
          method: 'PUT',
          url: `${Parse.serverURL}/classes/AuthRead/${obj.id}`,
          headers: { ...headers, ...extraHeaders },
          body: JSON.stringify({ count: { __op: 'Increment', amount: 1 } }),
        });
      const authenticated = await increment({ 'X-Parse-Session-Token': user.getSessionToken() });
      expect(authenticated.data.count).toBe(2);
      const anonymous = await increment();
      expect(anonymous.data).toEqual({ updatedAt: jasmine.any(String) });
    });

    it('returns stored values only to the user of a pointer permission', async () => {
      const owner = await Parse.User.signUp('owner', 'password');
      const other = await Parse.User.signUp('other', 'password');
      const schema = new Parse.Schema('OwnerRead');
      schema.addPointer('owner', '_User');
      schema.addNumber('count');
      schema.setCLP({
        find: { pointerFields: ['owner'] },
        get: { pointerFields: ['owner'] },
        count: {},
        create: {},
        update: { '*': true },
        delete: {},
        addField: {},
      });
      await schema.save();
      const obj = await new Parse.Object('OwnerRead').save({ owner, count: 1 }, { useMasterKey: true });
      const increment = user =>
        request({
          method: 'PUT',
          url: `${Parse.serverURL}/classes/OwnerRead/${obj.id}`,
          headers: { ...headers, 'X-Parse-Session-Token': user.getSessionToken() },
          body: JSON.stringify({ count: { __op: 'Increment', amount: 1 } }),
        });
      expect((await increment(owner)).data.count).toBe(2);
      expect((await increment(other)).data).toEqual({ updatedAt: jasmine.any(String) });
    });

    it('returns the results of atomic operations of an installation update', async () => {
      const created = await request({
        method: 'POST',
        url: `${Parse.serverURL}/installations`,
        headers,
        body: JSON.stringify({
          installationId: '11111111-2222-3333-4444-555555555555',
          deviceType: 'ios',
          channels: ['a'],
        }),
      });
      const response = await request({
        method: 'PUT',
        url: `${Parse.serverURL}/installations/${created.data.objectId}`,
        headers,
        body: JSON.stringify({
          channels: { __op: 'AddUnique', objects: ['b'] },
          badge: { __op: 'Increment', amount: 1 },
        }),
      });
      expect(response.data.channels).toEqual(['a', 'b']);
      expect(response.data.badge).toBe(1);
    });

    it('returns the result of an atomic operation to the session owner', async () => {
      const user = await Parse.User.signUp('owner', 'password');
      const sessionHeaders = { ...headers, 'X-Parse-Session-Token': user.getSessionToken() };
      const me = await request({ url: `${Parse.serverURL}/sessions/me`, headers: sessionHeaders });
      const url = `${Parse.serverURL}/sessions/${me.data.objectId}`;
      await request({
        method: 'PUT',
        url,
        headers: { ...headers, 'X-Parse-Master-Key': 'test' },
        body: JSON.stringify({ counter: 1 }),
      });
      const response = await request({
        method: 'PUT',
        url,
        headers: sessionHeaders,
        body: JSON.stringify({ counter: { __op: 'Increment', amount: 1 } }),
      });
      expect(response.data.counter).toBe(2);
    });

    it('does not return a stored value of another user to a writer without read access', async () => {
      const target = await Parse.User.signUp('target', 'password');
      const writer = await Parse.User.signUp('writer', 'password');
      const acl = new Parse.ACL(target);
      acl.setWriteAccess(writer, true);
      target.setACL(acl);
      await target.save(null, { useMasterKey: true });
      const response = await request({
        method: 'PUT',
        url: `${Parse.serverURL}/users/${target.id}`,
        headers: { ...headers, 'X-Parse-Session-Token': writer.getSessionToken() },
        body: JSON.stringify({ logins: { __op: 'Increment', amount: 1 } }),
      });
      expect(response.data).toEqual({ updatedAt: jasmine.any(String) });
    });
  });

  describe('(GHSA-rx55-fw4j-pvpx) Dot notation key corrupts shared runtime object', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-Master-Key': 'test',
      'Content-Type': 'application/json',
    };

    // Read the state of the shared built-ins that a response-builder regression
    // could stamp an own property onto, then restore them immediately so a failing
    // run cannot corrupt sibling specs running in the same process.
    function protoStateAndRestore() {
      const state = {
        toStringCallType: typeof Object.prototype.toString.call,
        toStringCallOwn: Object.hasOwn(Object.prototype.toString, 'call'),
        hopCallType: typeof Object.prototype.hasOwnProperty.call,
        hopCallOwn: Object.hasOwn(Object.prototype.hasOwnProperty, 'call'),
      };
      if (state.toStringCallOwn) {
        try {
          delete Object.prototype.toString.call;
        } catch (e) {
          /* ignore */
        }
      }
      if (state.hopCallOwn) {
        try {
          delete Object.prototype.hasOwnProperty.call;
        } catch (e) {
          /* ignore */
        }
      }
      return state;
    }

    async function seedObject(className) {
      const res = await request({
        method: 'POST',
        url: `${Parse.serverURL}/classes/${className}`,
        headers,
        body: JSON.stringify({ data: { x: 1 } }),
      });
      return res.data.objectId;
    }

    it('does not write onto an inherited prototype member when an update op key uses it as a path segment', async () => {
      const id = await seedObject('GHSArx55Update');
      await request({
        method: 'PUT',
        url: `${Parse.serverURL}/classes/GHSArx55Update/${id}`,
        headers,
        body: JSON.stringify({ 'data.toString.call': { __op: 'Increment', amount: 1 } }),
      }).catch(e => e);
      const state = protoStateAndRestore();
      expect(state.toStringCallType).toBe('function');
      expect(state.toStringCallOwn).toBe(false);
      // The process is still healthy: an unrelated write succeeds.
      const probe = await request({
        method: 'POST',
        url: `${Parse.serverURL}/classes/GHSArx55Probe`,
        headers,
        body: JSON.stringify({ ok: true }),
      }).catch(e => e);
      expect(probe.status).toBe(201);
    });

    it('does not write onto hasOwnProperty when an update op key uses it as a path segment', async () => {
      const id = await seedObject('GHSArx55Hop');
      await request({
        method: 'PUT',
        url: `${Parse.serverURL}/classes/GHSArx55Hop/${id}`,
        headers,
        body: JSON.stringify({ 'data.hasOwnProperty.call': { __op: 'Increment', amount: 1 } }),
      }).catch(e => e);
      const state = protoStateAndRestore();
      expect(state.hopCallType).toBe('function');
      expect(state.hopCallOwn).toBe(false);
    });

    it('does not write onto an inherited prototype member when a create op key uses it as a path segment', async () => {
      await request({
        method: 'POST',
        url: `${Parse.serverURL}/classes/GHSArx55Create`,
        headers,
        body: JSON.stringify({
          data: { x: 1 },
          'data.toString.call': { __op: 'Increment', amount: 1 },
        }),
      }).catch(e => e);
      const state = protoStateAndRestore();
      expect(state.toStringCallType).toBe('function');
      expect(state.toStringCallOwn).toBe(false);
    });

    it('still expands a legitimate dot notation operation result in the response', async () => {
      const obj = await request({
        method: 'POST',
        url: `${Parse.serverURL}/classes/GHSArx55Legit`,
        headers,
        body: JSON.stringify({ nested: { n: 1 } }),
      });
      const id = obj.data.objectId;
      const res = await request({
        method: 'PUT',
        url: `${Parse.serverURL}/classes/GHSArx55Legit/${id}`,
        headers,
        body: JSON.stringify({ 'nested.n': { __op: 'Increment', amount: 4 } }),
      });
      expect(res.data.nested.n).toBe(5);
    });

    // Read/write any own property named after an inherited member off the shared
    // built-ins the ACL transforms could stamp onto, then restore. ACL transforms
    // use both the legacy { r, w } keys and the REST { read, write } keys.
    function aclProtoStateAndRestore() {
      const targets = [
        Object.prototype.toString,
        Object.prototype.valueOf,
        Object.prototype.hasOwnProperty,
        Object.prototype,
      ];
      const props = ['r', 'w', 'read', 'write'];
      const polluted = [];
      for (const target of targets) {
        for (const prop of props) {
          if (Object.hasOwn(target, prop)) {
            polluted.push(`${target === Object.prototype ? 'Object.prototype' : target.name || 'fn'}.${prop}`);
            try {
              delete target[prop];
            } catch (e) {
              /* ignore */
            }
          }
        }
      }
      return polluted;
    }

    it('does not corrupt a shared built-in when an ACL key names an inherited member', async () => {
      // Raw JSON body so the keys arrive as the client sends them.
      const create = await request({
        method: 'POST',
        url: `${Parse.serverURL}/classes/GHSArx55Acl`,
        headers,
        body: '{"x":1,"ACL":{"toString":{"read":true,"write":true},"valueOf":{"read":true}}}',
      }).catch(e => e);
      let acl;
      if (create.data && create.data.objectId) {
        const get = await request({
          method: 'GET',
          url: `${Parse.serverURL}/classes/GHSArx55Acl/${create.data.objectId}`,
          headers,
        }).catch(e => e);
        acl = get.data && get.data.ACL;
      }
      const polluted = aclProtoStateAndRestore();
      expect(create.status).toBe(201);
      expect(polluted).toEqual([]);
      // The ACL round-trips faithfully instead of being mangled away.
      expect(acl).toEqual({ toString: { read: true, write: true }, valueOf: { read: true } });
    });

    it('rejects an ACL key that is a prohibited keyword', async () => {
      const create = await request({
        method: 'POST',
        url: `${Parse.serverURL}/classes/GHSArx55AclProto`,
        headers,
        body: '{"x":1,"ACL":{"__proto__":{"read":true}}}',
      }).catch(e => e);
      const polluted = aclProtoStateAndRestore();
      expect(create.status).toBe(400);
      expect(polluted).toEqual([]);
    });
  });

  describe('(GHSA-8j8q-73xx-w3m4) Installation update is written to the installation named by the request installation ID', () => {
    const serverURL = 'http://localhost:8378/1';
    const clientHeaders = installationId => ({
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
      ...(installationId ? { 'X-Parse-Installation-Id': installationId } : {}),
    });
    const masterHeaders = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-Master-Key': 'test',
      'Content-Type': 'application/json',
    };

    const IID_A = 'aaaaaaaa-0000-4000-8000-000000000001';
    const IID_B = 'bbbbbbbb-0000-4000-8000-000000000002';
    const IID_SELF = 'cccccccc-0000-4000-8000-000000000003';

    const createInstallation = (body, headers = clientHeaders()) =>
      request({
        method: 'POST',
        headers,
        url: `${serverURL}/installations`,
        body: JSON.stringify(body),
      }).catch(e => e);

    const putInstallation = (objectId, body, headers) =>
      request({
        method: 'PUT',
        headers,
        url: `${serverURL}/installations/${objectId}`,
        body: JSON.stringify(body),
      }).catch(e => e);

    const readInstallation = async objectId => {
      const response = await request({
        method: 'GET',
        headers: masterHeaders,
        url: `${serverURL}/installations/${objectId}`,
      }).catch(e => e);
      return response.data;
    };

    it('writes the update to the installation named by the objectId, not by the request installation ID header', async () => {
      const a = (await createInstallation({ installationId: IID_A, deviceType: 'android', localeIdentifier: 'a' })).data.objectId;
      const b = (await createInstallation({ installationId: IID_B, deviceType: 'ios', localeIdentifier: 'b' })).data.objectId;

      const response = await putInstallation(a, { localeIdentifier: 'changed' }, clientHeaders(IID_B));

      expect(response.status).toBe(200);
      expect((await readInstallation(a)).localeIdentifier).toBe('changed');
      expect((await readInstallation(b)).localeIdentifier).toBe('b');
    });

    it('runs beforeSave for the installation that is written', async () => {
      const a = (await createInstallation({ installationId: IID_A, deviceType: 'android', localeIdentifier: 'a' })).data.objectId;
      const b = (await createInstallation({ installationId: IID_B, deviceType: 'ios', localeIdentifier: 'b' })).data.objectId;
      const seen = [];
      Parse.Cloud.beforeSave('_Installation', req => {
        seen.push({ id: req.object.id, originalId: req.original && req.original.id });
      });

      const response = await putInstallation(a, { localeIdentifier: 'changed' }, clientHeaders(IID_B));

      expect(response.status).toBe(200);
      expect(seen).toEqual([{ id: a, originalId: a }]);
      expect((await readInstallation(a)).localeIdentifier).toBe('changed');
      expect((await readInstallation(b)).localeIdentifier).toBe('b');
    });

    it('rejects an update addressed to an installation the caller cannot write even when the request installation ID names a writable one', async () => {
      const own = (await createInstallation({ installationId: IID_SELF, deviceType: 'android', localeIdentifier: 'self' }, clientHeaders(IID_SELF))).data.objectId;
      const locked = (await createInstallation({ installationId: IID_B, deviceType: 'ios', localeIdentifier: 'locked', ACL: {} }, masterHeaders)).data.objectId;

      const response = await putInstallation(locked, { localeIdentifier: 'changed' }, clientHeaders(IID_SELF));

      expect(response.status).toBe(404);
      expect(response.data.code).toBe(Parse.Error.OBJECT_NOT_FOUND);
      expect((await readInstallation(locked)).localeIdentifier).toBe('locked');
      expect((await readInstallation(own)).localeIdentifier).toBe('self');
    });

    it('does not run beforeSave with the stored data of an inaccessible installation when protectedFieldsTriggerExempt is enabled', async () => {
      await reconfigureServer({ protectedFieldsTriggerExempt: true });
      const own = (await createInstallation({ installationId: IID_SELF, deviceType: 'android', localeIdentifier: 'self' }, clientHeaders(IID_SELF))).data.objectId;
      const locked = (await createInstallation(
        { installationId: IID_B, deviceType: 'ios', localeIdentifier: 'locked', secretField: 'top-secret', ACL: {} },
        masterHeaders
      )).data.objectId;
      const seen = [];
      Parse.Cloud.beforeSave('_Installation', req => {
        seen.push({ id: req.object.id, originalSecret: req.original && req.original.get('secretField') });
      });

      const response = await putInstallation(locked, { localeIdentifier: 'changed' }, clientHeaders(IID_SELF));

      expect(response.status).toBe(404);
      expect(response.data.code).toBe(Parse.Error.OBJECT_NOT_FOUND);
      expect(seen).toEqual([]);
      expect((await readInstallation(locked)).secretField).toBe('top-secret');
      expect((await readInstallation(own)).localeIdentifier).toBe('self');
    });

    it('still resolves the caller installation from the request installation ID on create with no objectId', async () => {
      const created = await createInstallation({ installationId: IID_A, deviceType: 'android', localeIdentifier: 'a' });
      expect(created.status).toBe(201);
      const objectId = created.data.objectId;

      const response = await createInstallation({ localeIdentifier: 'from-header' }, clientHeaders(IID_A));

      expect(response.status).toBe(200);
      expect((await readInstallation(objectId)).localeIdentifier).toBe('from-header');
    });

    it('writes to the addressed installation when a client saves one by objectId via the SDK', async () => {
      const b = (await createInstallation({ installationId: IID_B, deviceType: 'ios', localeIdentifier: 'b' })).data.objectId;
      const selfId = await Parse.CoreManager.getInstallationController().currentInstallationId();
      const own = (await createInstallation({ installationId: selfId, deviceType: 'android', localeIdentifier: 'self' }, clientHeaders(selfId))).data.objectId;

      const target = Parse.Installation.createWithoutData(b);
      target.set('localeIdentifier', 'changed-by-sdk');
      await target.save();

      expect((await readInstallation(b)).localeIdentifier).toBe('changed-by-sdk');
      expect((await readInstallation(own)).localeIdentifier).toBe('self');
    });
  });

  describe('(GHSA-wc3c-6843-q7mv) Dot notation key below a pointer field with an afterSave trigger', () => {
    const serverURL = 'http://localhost:8378/1';
    const masterHeaders = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-Master-Key': 'test',
      'Content-Type': 'application/json',
    };
    const clientHeaders = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };

    let rejections;
    const onRejection = reason => rejections.push(reason);
    beforeEach(() => {
      rejections = [];
      process.on('unhandledRejection', onRejection);
    });
    afterEach(() => {
      process.removeListener('unhandledRejection', onRejection);
    });

    // Resolves with the response, or with { hung: true } if the request does not complete in time.
    const within = (promise, ms = 7000) =>
      Promise.race([
        promise.then(
          r => ({ status: r.status, data: r.data }),
          e => ({ status: e.status, data: e.data })
        ),
        new Promise(resolve => setTimeout(() => resolve({ hung: true }), ms)),
      ]);

    async function makeTarget() {
      const target = new Parse.Object('Target');
      await target.save({ n: 1 }, { useMasterKey: true });
      return target;
    }
    async function makeHolder(fields) {
      const holder = new Parse.Object('Holder');
      await holder.save(fields, { useMasterKey: true });
      return holder;
    }

    it_only_db('mongo')('completes a dot notation delete of a pointer id', async () => {
      const target = await makeTarget();
      const holder = await makeHolder({ owner: target });
      let seenOwnerId = 'not-called';
      Parse.Cloud.afterSave('Holder', req => {
        const owner = req.object.get('owner');
        seenOwnerId = owner ? owner.id : null;
      });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/Holder/${holder.id}`,
          headers: masterHeaders,
          body: JSON.stringify({ 'owner.id': { __op: 'Delete' } }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(200);
      expect(seenOwnerId).toBe(target.id);
      expect(rejections).toEqual([]);
    });

    it_only_db('mongo')('rejects a dot notation null on a pointer id without crashing', async () => {
      // GHSA-655c-2xf3-77x9: a null dot notation key below a pointer is now rejected by
      // schema validation (it previously completed and corrupted the stored pointer).
      // The request still settles cleanly, with no hang and no unhandled rejection.
      const target = await makeTarget();
      const holder = await makeHolder({ owner: target });
      Parse.Cloud.afterSave('Holder', () => {});
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/Holder/${holder.id}`,
          headers: masterHeaders,
          body: JSON.stringify({ 'owner.id': null }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(400);
      expect(result.data.code).toBe(Parse.Error.INCORRECT_TYPE);
      await holder.fetch({ useMasterKey: true });
      expect(holder.get('owner').id).toBe(target.id);
      expect(rejections).toEqual([]);
    });

    it('completes when beforeSave reverts a dot notation key below a pointer', async () => {
      const target = await makeTarget();
      const holder = await makeHolder({ owner: target });
      Parse.Cloud.beforeSave('Holder', ({ object }) => {
        object.revert('owner.id');
      });
      let seenOwnerId = 'not-called';
      Parse.Cloud.afterSave('Holder', req => {
        const owner = req.object.get('owner');
        seenOwnerId = owner ? owner.id : null;
      });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/Holder/${holder.id}`,
          headers: masterHeaders,
          body: JSON.stringify({ 'owner.id': { __op: 'Delete' } }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(200);
      expect(seenOwnerId).toBe(target.id);
      expect(rejections).toEqual([]);
    });

    it('completes a dot notation delete of a nested pointer id', async () => {
      const target = await makeTarget();
      const holder = await makeHolder({ meta: { ptr: target.toPointer() } });
      Parse.Cloud.afterSave('Holder', () => {});
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/Holder/${holder.id}`,
          headers: masterHeaders,
          body: JSON.stringify({ 'meta.ptr.id': { __op: 'Delete' } }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(200);
      expect(rejections).toEqual([]);
    });

    it('still deletes a dot notation key below a plain object field', async () => {
      const holder = await makeHolder({ meta: { note: 'keep', other: 'x' } });
      let seenMeta = 'not-called';
      Parse.Cloud.afterSave('Holder', req => {
        seenMeta = req.object.get('meta');
      });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/Holder/${holder.id}`,
          headers: masterHeaders,
          body: JSON.stringify({ 'meta.note': { __op: 'Delete' } }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(200);
      expect(seenMeta).toEqual({ other: 'x' });
      expect(rejections).toEqual([]);
    });

    it_only_db('mongo')('completes a dot notation delete of a pointer id in a batch request', async () => {
      const target = await makeTarget();
      const holder = await makeHolder({ owner: target });
      Parse.Cloud.afterSave('Holder', () => {});
      const result = await within(
        request({
          method: 'POST',
          url: `${serverURL}/batch`,
          headers: masterHeaders,
          body: JSON.stringify({
            requests: [
              {
                method: 'PUT',
                path: `/1/classes/Holder/${holder.id}`,
                body: { 'owner.id': { __op: 'Delete' } },
              },
            ],
          }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(200);
      expect(result.data[0].success).toBeDefined();
      expect(rejections).toEqual([]);
    });

    it_only_db('mongo')('completes for a non-master caller on a publicly writable object', async () => {
      const target = await makeTarget();
      const holder = new Parse.Object('Holder');
      holder.set('owner', target);
      holder.setACL(new Parse.ACL({ '*': { read: true, write: true } }));
      await holder.save(null, { useMasterKey: true });
      Parse.Cloud.afterSave('Holder', () => {});
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/Holder/${holder.id}`,
          headers: clientHeaders,
          body: JSON.stringify({ 'owner.id': { __op: 'Delete' } }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(200);
      expect(rejections).toEqual([]);
    });

    it_only_db('mongo')('passes the stored pointer to the afterSave trigger unchanged', async () => {
      const target = await makeTarget();
      const holder = await makeHolder({ owner: target });
      let ownerPointer = 'not-called';
      Parse.Cloud.afterSave('Holder', req => {
        const owner = req.object.get('owner');
        ownerPointer = owner ? owner.toPointer() : null;
      });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/Holder/${holder.id}`,
          headers: masterHeaders,
          body: JSON.stringify({ 'owner.id': { __op: 'Delete' }, label: 'x' }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(200);
      expect(ownerPointer).toEqual({ __type: 'Pointer', className: 'Target', objectId: target.id });
      expect(rejections).toEqual([]);
    });
  });

  describe('(GHSA-95hp-82c6-25q5) Dot notation key whose non-leaf segment names an inherited member', () => {
    const serverURL = 'http://localhost:8378/1';
    const masterHeaders = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-Master-Key': 'test',
      'Content-Type': 'application/json',
    };
    const clientHeaders = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };

    let rejections;
    const onRejection = reason => rejections.push(reason);
    beforeEach(() => {
      rejections = [];
      process.on('unhandledRejection', onRejection);
    });
    afterEach(() => {
      process.removeListener('unhandledRejection', onRejection);
      // Clean any own property a regression could have stamped onto a shared
      // built-in so a failing run cannot corrupt sibling specs in the process.
      protoStateAndRestore();
    });

    // The shared built-ins a nested-set regression could write an own property onto.
    function protoStateAndRestore() {
      const targets = [
        ['Object.prototype.toString', Object.prototype.toString],
        ['Object.prototype.hasOwnProperty', Object.prototype.hasOwnProperty],
        ['Object.prototype.valueOf', Object.prototype.valueOf],
        ['Array.prototype.push', Array.prototype.push],
        ['Array.prototype.map', Array.prototype.map],
        ['Parse.Object.prototype.get', Parse.Object.prototype.get],
        ['Parse.GeoPoint.prototype.toJSON', Parse.GeoPoint.prototype.toJSON],
        ['Date.prototype.getTime', Date.prototype.getTime],
      ];
      const polluted = [];
      for (const [name, target] of targets) {
        if (Object.hasOwn(target, 'call')) {
          polluted.push(`${name}.call`);
          try {
            delete target.call;
          } catch (e) {
            /* ignore */
          }
        }
      }
      return polluted;
    }

    // Resolves with the response, or with { hung: true } if it does not complete in time.
    const within = (promise, ms = 7000) =>
      Promise.race([
        promise.then(
          r => ({ status: r.status, data: r.data }),
          e => ({ status: e.status, data: e.data })
        ),
        new Promise(resolve => setTimeout(() => resolve({ hung: true }), ms)),
      ]);

    async function seed(className, fields) {
      const res = await request({
        method: 'POST',
        url: `${serverURL}/classes/${className}`,
        headers: masterHeaders,
        body: JSON.stringify(fields),
      });
      return res.data.objectId;
    }

    // Creates an object and sets its fields in the database, like values that were stored
    // before a write rejected them
    async function seedStored(className, fields) {
      const keys = Object.keys(fields);
      const objectId = await seed(className, Object.fromEntries(keys.map(key => [key, {}])));
      const { database } = Config.get(Parse.applicationId);
      const schema = await (await database.loadSchema()).getOneSchema(className);
      await database.adapter.findOneAndUpdate(className, schema, { objectId }, fields);
      return objectId;
    }

    it('rejects an update whose dot notation key uses an inherited member as a non-leaf segment when the class has an afterSave trigger', async () => {
      Parse.Cloud.afterSave('GHSA95hpUpdate', () => {});
      const id = await seed('GHSA95hpUpdate', { data: { x: 1 } });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpUpdate/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({ 'data.toString.call': { __op: 'Increment', amount: 1 } }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(400);
      expect(result.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(protoStateAndRestore()).toEqual([]);
      // The process is healthy: an unrelated write still succeeds.
      const probe = await within(
        request({
          method: 'POST',
          url: `${serverURL}/classes/GHSA95hpProbe`,
          headers: masterHeaders,
          body: JSON.stringify({ ok: true }),
        })
      );
      expect(probe.status).toBe(201);
    });

    it('rejects the hasOwnProperty variant when the class has an afterSave trigger', async () => {
      Parse.Cloud.afterSave('GHSA95hpHop', () => {});
      const id = await seed('GHSA95hpHop', { data: { x: 1 } });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpHop/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({ 'data.hasOwnProperty.call': { __op: 'Increment', amount: 1 } }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(400);
      expect(result.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(protoStateAndRestore()).toEqual([]);
    });

    it('rejects the dangerous key for a class configured for LiveQuery', async () => {
      await reconfigureServer({ liveQuery: { classNames: ['GHSA95hpLive'] } });
      const id = await seed('GHSA95hpLive', { data: { x: 1 } });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpLive/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({ 'data.toString.call': { __op: 'Increment', amount: 1 } }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(400);
      expect(result.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(protoStateAndRestore()).toEqual([]);
    });

    it('rejects a create whose dot notation key uses an inherited member as a non-leaf segment when the class has an afterSave trigger', async () => {
      Parse.Cloud.afterSave('GHSA95hpCreate', () => {});
      const result = await within(
        request({
          method: 'POST',
          url: `${serverURL}/classes/GHSA95hpCreate`,
          headers: clientHeaders,
          body: JSON.stringify({
            data: { x: 1 },
            'data.toString.call': { __op: 'Increment', amount: 1 },
          }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(400);
      expect(result.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(protoStateAndRestore()).toEqual([]);
    });

    it('rejects a create whose dot notation key uses an inherited member even without a trigger', async () => {
      const result = await within(
        request({
          method: 'POST',
          url: `${serverURL}/classes/GHSA95hpCreateNoTrigger`,
          headers: clientHeaders,
          body: JSON.stringify({ data: { x: 1 }, 'data.toString.call': 1 }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(400);
      expect(result.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(protoStateAndRestore()).toEqual([]);
    });

    // Without a trigger or LiveQuery no trigger object is built, so the update is applied
    // by the database as nested own keys; reading it back must not touch anything shared.
    it('stores an update without a trigger as own keys that read back safely', async () => {
      const id = await seed('GHSA95hpStore', { data: { x: 1 } });
      const update = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpStore/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({ 'data.toString.call': { __op: 'Increment', amount: 1 } }),
        })
      );
      expect(update.hung).toBeUndefined();
      expect(update.status).toBe(200);
      expect(protoStateAndRestore()).toEqual([]);
      Parse.Cloud.afterFind('GHSA95hpStore', req => req.objects);
      const read = await within(
        request({
          method: 'GET',
          url: `${serverURL}/classes/GHSA95hpStore/${id}`,
          headers: masterHeaders,
        })
      );
      expect(read.hung).toBeUndefined();
      expect(read.status).toBe(200);
      expect(protoStateAndRestore()).toEqual([]);
    });

    // Stored before its container, the key is inflated first and never resolved through it
    it('does not resolve a dot notation key created without its container through a container added later', async () => {
      const create = await within(
        request({
          method: 'POST',
          url: `${serverURL}/classes/GHSA95hpLater`,
          headers: clientHeaders,
          body: JSON.stringify({ 'data.toString.call': 1 }),
        })
      );
      expect(create.status).toBe(201);
      const id = create.data.objectId;
      const addContainer = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpLater/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({ data: { x: 1 } }),
        })
      );
      expect(addContainer.status).toBe(200);
      Parse.Cloud.afterFind('GHSA95hpLater', req => req.objects);
      const later = await within(
        request({
          method: 'GET',
          url: `${serverURL}/classes/GHSA95hpLater/${id}`,
          headers: masterHeaders,
        })
      );
      expect(later.hung).toBeUndefined();
      expect(later.status).toBe(200);
      expect(protoStateAndRestore()).toEqual([]);
    });

    // The trigger object is built from the stored object before the other fields of the
    // request are applied, so the stored container decides even when the request replaces it.
    it('rejects a dot notation key through a stored array when the same request replaces the field', async () => {
      Parse.Cloud.afterSave('GHSA95hpReplace', () => {});
      const id = await seed('GHSA95hpReplace', { data: { list: [1] } });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpReplace/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({ data: { list: {} }, 'data.list.push.call': { __op: 'Increment', amount: 1 } }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(400);
      expect(result.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(protoStateAndRestore()).toEqual([]);
    });

    it('rejects a dot notation key through a stored object when the same request sets the field to null', async () => {
      Parse.Cloud.afterSave('GHSA95hpNullField', () => {});
      const id = await seed('GHSA95hpNullField', { data: { x: 1 } });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpNullField/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({ data: null, 'data.toString.call': { __op: 'Increment', amount: 1 } }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(400);
      expect(result.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(protoStateAndRestore()).toEqual([]);
    });

    it('rejects a dot notation key through a stored object when the same request deletes the field', async () => {
      Parse.Cloud.afterSave('GHSA95hpDeleteField', () => {});
      const id = await seed('GHSA95hpDeleteField', { data: { x: 1 } });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpDeleteField/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({ data: { __op: 'Delete' }, 'data.toString.call': { __op: 'Increment', amount: 1 } }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(400);
      expect(result.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(protoStateAndRestore()).toEqual([]);
    });

    // Only the types the SDK decodes to instances are special; any other tagged object is a plain object
    it('still applies a dot notation operation through a nested object with a custom type tag', async () => {
      Parse.Cloud.afterSave('GHSA95hpCustomTag', () => {});
      const id = await seed('GHSA95hpCustomTag', { data: { item: { __type: 'product', specs: { weight: 1 } } } });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpCustomTag/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({ 'data.item.specs.weight': { __op: 'Increment', amount: 1 } }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(200);
      expect(protoStateAndRestore()).toEqual([]);
    });

    it('still applies a dot notation operation through a nested pointer-shaped object without a class name', async () => {
      Parse.Cloud.afterSave('GHSA95hpNoClassName', () => {});
      const id = await seed('GHSA95hpNoClassName', {
        data: { item: { __type: 'Pointer', objectId: 'abc', specs: { weight: 1 } } },
      });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpNoClassName/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({ 'data.item.specs.weight': { __op: 'Increment', amount: 1 } }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(200);
      expect(protoStateAndRestore()).toEqual([]);
    });

    // Another dot notation key of the same request can create the container a key descends
    it('rejects a dot notation key through an object another key of the request writes', async () => {
      Parse.Cloud.afterSave('GHSA95hpSiblingObject', () => {});
      const id = await seed('GHSA95hpSiblingObject', { data: { x: 1 } });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpSiblingObject/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({
            'data.sub': { y: 1 },
            'data.sub.toString.call': { __op: 'Increment', amount: 1 },
          }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(400);
      expect(result.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(protoStateAndRestore()).toEqual([]);
    });

    it('rejects a dot notation key through an array another key of the request writes', async () => {
      Parse.Cloud.afterSave('GHSA95hpSiblingArray', () => {});
      const id = await seed('GHSA95hpSiblingArray', { data: { x: 1 } });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpSiblingArray/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({
            'data.list': [1],
            'data.list.push.call': { __op: 'Increment', amount: 1 },
          }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(400);
      expect(result.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(protoStateAndRestore()).toEqual([]);
    });

    it('rejects a dot notation key through an array an operation of the request adds', async () => {
      Parse.Cloud.afterSave('GHSA95hpSiblingAddUnique', () => {});
      const id = await seed('GHSA95hpSiblingAddUnique', { data: { x: 1 } });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpSiblingAddUnique/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({
            'data.list': { __op: 'AddUnique', objects: [1] },
            'data.list.push.call': { __op: 'Increment', amount: 1 },
          }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(400);
      expect(result.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(protoStateAndRestore()).toEqual([]);
    });

    it('rejects a dot notation key through a date another key of the request writes', async () => {
      Parse.Cloud.afterSave('GHSA95hpSiblingDate', () => {});
      const id = await seed('GHSA95hpSiblingDate', { data: { x: 1 } });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpSiblingDate/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({
            'data.when': { __type: 'Date', iso: '2026-01-01T00:00:00.000Z' },
            'data.when.getTime.call': { __op: 'Increment', amount: 1 },
          }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(400);
      expect(result.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(protoStateAndRestore()).toEqual([]);
    });

    // MongoDB rejects two update operators on overlapping paths in one update
    it_only_db('postgres')('still applies a dot notation operation through an own key of an object another key of the request writes', async () => {
      Parse.Cloud.afterSave('GHSA95hpSiblingOwn', () => {});
      const id = await seed('GHSA95hpSiblingOwn', { data: { x: 1 } });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpSiblingOwn/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({
            'data.sub': { n: 1 },
            'data.sub.n': { __op: 'Increment', amount: 1 },
          }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(200);
      expect(protoStateAndRestore()).toEqual([]);
    });

    // A stored operation object decodes to an instance whose prototype a further segment walks
    it('rejects a dot notation key that descends into a stored operation object', async () => {
      Parse.Cloud.afterSave('GHSA95hpStoredOp', () => {});
      const id = await seedStored('GHSA95hpStoredOp', { data: { inner: { __op: 'Delete' } } });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpStoredOp/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({ 'data.inner.toString.call': null }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(400);
      expect(result.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(protoStateAndRestore()).toEqual([]);
    });

    it('rejects a dot notation key that descends into a stored operation object through an operation method', async () => {
      Parse.Cloud.afterSave('GHSA95hpStoredOpMethod', () => {});
      const id = await seedStored('GHSA95hpStoredOpMethod', {
        data: { inner: { __op: 'Delete' } },
      });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpStoredOpMethod/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({ 'data.inner.applyTo.call': { __op: 'Increment', amount: 1 } }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(400);
      expect(result.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(protoStateAndRestore()).toEqual([]);
    });

    // A primitive written at the parent is not a container; the field type check rejects the write
    it('leaves a dot notation key beneath a whole-field primitive write to the type validation', async () => {
      Parse.Cloud.afterSave('GHSA95hpPrimitiveParent', () => {});
      const id = await seed('GHSA95hpPrimitiveParent', { data: { x: 1 } });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpPrimitiveParent/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({ data: 5, 'data.y': { __op: 'Increment', amount: 1 } }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(400);
      expect(result.data.code).toBe(Parse.Error.INCORRECT_TYPE);
      expect(protoStateAndRestore()).toEqual([]);
    });

    // A nested object with a class name decodes to an instance of whatever class is registered
    it('rejects a dot notation key that descends two levels into a nested object with a class name', async () => {
      Parse.Cloud.afterSave('GHSA95hpNestedObject', () => {});
      const id = await seed('GHSA95hpNestedObject', {
        data: { obj: { __type: 'Object', className: 'GHSA95hpFoo', objectId: 'abc', nested: { deep: 1 } } },
      });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpNestedObject/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({ 'data.obj.nested.deep': { __op: 'Increment', amount: 1 } }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(400);
      expect(result.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(protoStateAndRestore()).toEqual([]);
    });

    it('rejects a dot notation key that descends into a stored object with a non-string operation key', async () => {
      Parse.Cloud.afterSave('GHSA95hpStoredOpKey', () => {});
      const id = await seedStored('GHSA95hpStoredOpKey', { data: { inner: { __op: 1 } } });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpStoredOpKey/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({ 'data.inner.toString.call': { __op: 'Increment', amount: 1 } }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(400);
      expect(result.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(protoStateAndRestore()).toEqual([]);
    });

    it('rejects a dot notation key whose non-leaf segment names an inherited array member', async () => {
      Parse.Cloud.afterSave('GHSA95hpArr', () => {});
      const id = await seed('GHSA95hpArr', { data: { list: [1] } });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpArr/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({ 'data.list.push.call': { __op: 'Increment', amount: 1 } }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(400);
      expect(result.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(Object.hasOwn(Array.prototype.push, 'call')).toBe(false);
      if (Object.hasOwn(Array.prototype.push, 'call')) {
        delete Array.prototype.push.call;
      }
      expect(protoStateAndRestore()).toEqual([]);
    });

    it('rejects the array map variant when the class has an afterSave trigger', async () => {
      Parse.Cloud.afterSave('GHSA95hpArrMap', () => {});
      const id = await seed('GHSA95hpArrMap', { data: { list: [1] } });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpArrMap/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({ 'data.list.map.call': { __op: 'Increment', amount: 1 } }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(400);
      expect(result.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(Object.hasOwn(Array.prototype.map, 'call')).toBe(false);
      if (Object.hasOwn(Array.prototype.map, 'call')) {
        delete Array.prototype.map.call;
      }
      expect(protoStateAndRestore()).toEqual([]);
    });

    it('still applies a legitimate nested array index write when the class has an afterSave trigger', async () => {
      Parse.Cloud.afterSave('GHSA95hpArrIdx', () => {});
      const id = await seed('GHSA95hpArrIdx', { data: { list: [1, 2] } });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpArrIdx/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({ 'data.list.0': 9 }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(200);
      expect(protoStateAndRestore()).toEqual([]);
    });

    it('still applies a legitimate nested dot notation operation when the class has an afterSave trigger', async () => {
      Parse.Cloud.afterSave('GHSA95hpLegit', () => {});
      const id = await seed('GHSA95hpLegit', { nested: { n: 1 } });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpLegit/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({ 'nested.n': { __op: 'Increment', amount: 4 } }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(200);
      expect(result.data.nested.n).toBe(5);
      expect(protoStateAndRestore()).toEqual([]);
    });

    it('still allows a dot notation key whose inherited-member segment is the leaf', async () => {
      Parse.Cloud.afterSave('GHSA95hpLeaf', () => {});
      const id = await seed('GHSA95hpLeaf', { data: { x: 1 } });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpLeaf/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({ 'data.toString': 5 }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(200);
      expect(protoStateAndRestore()).toEqual([]);
    });

    // A nested object key may share its name with an inherited member; it is an own
    // key of the stored value, so the write descends into it and nothing shared is touched.
    for (const name of ['keys', 'find', 'map', 'length', 'filter']) {
      it(`still applies a dot notation operation through a nested object key named ${name}`, async () => {
        const className = `GHSA95hpOwn${name}`;
        Parse.Cloud.afterSave(className, () => {});
        const id = await seed(className, { data: { [name]: { n: 1 } } });
        const result = await within(
          request({
            method: 'PUT',
            url: `${serverURL}/classes/${className}/${id}`,
            headers: clientHeaders,
            body: JSON.stringify({ [`data.${name}.n`]: { __op: 'Increment', amount: 1 } }),
          })
        );
        expect(result.hung).toBeUndefined();
        expect(result.status).toBe(200);
        expect(protoStateAndRestore()).toEqual([]);
      });
    }

    it('still applies a dot notation operation through a stored own key named toString', async () => {
      Parse.Cloud.afterSave('GHSA95hpOwnToString', () => {});
      const id = await seed('GHSA95hpOwnToString', { data: { toString: { call: 1 } } });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpOwnToString/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({ 'data.toString.call': { __op: 'Increment', amount: 1 } }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(200);
      expect(protoStateAndRestore()).toEqual([]);
    });

    // Nested operations two levels deep are only applied by MongoDB
    it_only_db('mongo')('persists a dot notation operation through a nested object key and an array index', async () => {
      Parse.Cloud.afterSave('GHSA95hpPersist', () => {});
      const id = await seed('GHSA95hpPersist', { data: { keys: { n: 1 }, list: [1, 2] } });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpPersist/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({ 'data.keys.n': { __op: 'Increment', amount: 1 }, 'data.list.0': 9 }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(200);
      const stored = await request({
        method: 'GET',
        url: `${serverURL}/classes/GHSA95hpPersist/${id}`,
        headers: masterHeaders,
      });
      expect(stored.data.data.keys.n).toBe(2);
      expect(stored.data.data.list).toEqual([9, 2]);
      expect(protoStateAndRestore()).toEqual([]);
    });

    it('rejects a null dot notation key whose non-leaf segment names an inherited member', async () => {
      Parse.Cloud.afterSave('GHSA95hpNull', () => {});
      const id = await seed('GHSA95hpNull', { data: { x: 1 } });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpNull/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({ 'data.toString.call': null }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(400);
      expect(result.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(protoStateAndRestore()).toEqual([]);
    });

    it('rejects a dot notation key that descends into a nested pointer', async () => {
      Parse.Cloud.afterSave('GHSA95hpNestedPtr', () => {});
      const targetId = await seed('GHSA95hpPtrTarget', { n: 1 });
      const id = await seed('GHSA95hpNestedPtr', {
        data: { owner: { __type: 'Pointer', className: 'GHSA95hpPtrTarget', objectId: targetId } },
      });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpNestedPtr/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({ 'data.owner.get.call': { __op: 'Increment', amount: 1 } }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(400);
      expect(result.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(protoStateAndRestore()).toEqual([]);
    });

    it('rejects a dot notation key that descends into a nested geo point', async () => {
      Parse.Cloud.afterSave('GHSA95hpNestedGeo', () => {});
      const id = await seed('GHSA95hpNestedGeo', {
        data: { loc: { __type: 'GeoPoint', latitude: 1, longitude: 2 } },
      });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpNestedGeo/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({ 'data.loc.toJSON.call': { __op: 'Increment', amount: 1 } }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(400);
      expect(result.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(protoStateAndRestore()).toEqual([]);
    });

    it('rejects a dot notation key that descends into a nested date', async () => {
      Parse.Cloud.afterSave('GHSA95hpNestedDate', () => {});
      const id = await seed('GHSA95hpNestedDate', {
        data: { when: { __type: 'Date', iso: '2026-01-01T00:00:00.000Z' } },
      });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpNestedDate/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({ 'data.when.getTime.call': { __op: 'Increment', amount: 1 } }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(400);
      expect(result.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(protoStateAndRestore()).toEqual([]);
    });

    it('still allows a dot notation key whose leaf is a key of a nested date', async () => {
      Parse.Cloud.afterSave('GHSA95hpNestedDateLeaf', () => {});
      const id = await seed('GHSA95hpNestedDateLeaf', {
        data: { when: { __type: 'Date', iso: '2026-01-01T00:00:00.000Z' } },
      });
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/GHSA95hpNestedDateLeaf/${id}`,
          headers: clientHeaders,
          body: JSON.stringify({ 'data.when.iso': { __op: 'Delete' } }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(200);
      expect(protoStateAndRestore()).toEqual([]);
    });
  });

  describe('(GHSA-655c-2xf3-77x9) Dot notation key with a null value below a non-object field', () => {
    const serverURL = 'http://localhost:8378/1';
    const masterHeaders = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-Master-Key': 'test',
      'Content-Type': 'application/json',
    };
    const clientHeaders = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    const maintenanceHeaders = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-Maintenance-Key': 'testing',
      'Content-Type': 'application/json',
    };

    const send = (method, path, body, headers = masterHeaders) =>
      request({ method, url: `${serverURL}${path}`, headers, body: body && JSON.stringify(body) }).then(
        r => ({ status: r.status, data: r.data }),
        e => ({ status: e.status, data: e.data })
      );
    const put = (id, body, headers) => send('PUT', `/classes/Probe655c/${id}`, body, headers);

    async function setupSchema() {
      await send('POST', '/schemas/Probe655c', {
        className: 'Probe655c',
        fields: {
          owner: { type: 'Pointer', targetClass: 'Target655c' },
          count: { type: 'Number' },
          str: { type: 'String' },
          obj: { type: 'Object' },
          arr: { type: 'Array' },
        },
      });
    }
    const makeTarget = () => new Parse.Object('Target655c').save({ n: 1 }, { useMasterKey: true });
    async function makeProbe(fields) {
      const o = new Parse.Object('Probe655c');
      await o.save(fields, { useMasterKey: true });
      return o;
    }

    beforeEach(setupSchema);

    it('rejects a null dot notation key below a Pointer field instead of corrupting it', async () => {
      const target = await makeTarget();
      const probe = await makeProbe({ owner: target });
      const res = await put(probe.id, { 'owner.sub': null });
      expect(res.status).toBe(400);
      expect(res.data.code).toBe(Parse.Error.INCORRECT_TYPE);
      await probe.fetch({ useMasterKey: true });
      expect(probe.get('owner').id).toBe(target.id);
    });

    it('rejects a null dot notation pointer id key', async () => {
      const target = await makeTarget();
      const probe = await makeProbe({ owner: target });
      const res = await put(probe.id, { 'owner.id': null });
      expect(res.status).toBe(400);
      expect(res.data.code).toBe(Parse.Error.INCORRECT_TYPE);
      await probe.fetch({ useMasterKey: true });
      expect(probe.get('owner').id).toBe(target.id);
    });

    it('rejects a null dot notation key below a Number field', async () => {
      const probe = await makeProbe({ count: 5 });
      const res = await put(probe.id, { 'count.sub': null });
      expect(res.status).toBe(400);
      expect(res.data.code).toBe(Parse.Error.INCORRECT_TYPE);
      await probe.fetch({ useMasterKey: true });
      expect(probe.get('count')).toBe(5);
    });

    it('rejects a null dot notation key below a String field', async () => {
      const probe = await makeProbe({ str: 'abc' });
      const res = await put(probe.id, { 'str.sub': null });
      expect(res.status).toBe(400);
      expect(res.data.code).toBe(Parse.Error.INCORRECT_TYPE);
      await probe.fetch({ useMasterKey: true });
      expect(probe.get('str')).toBe('abc');
    });

    it('does not make the object unreadable via a null dot notation key below a reserved field', async () => {
      const probe = await makeProbe({ str: 'abc' });
      const res = await put(probe.id, { 'createdAt.sub': null });
      expect(res.status).toBe(400);
      expect(res.data.code).toBe(Parse.Error.INCORRECT_TYPE);
      const read = await send('GET', `/classes/Probe655c/${probe.id}`);
      expect(read.status).toBe(200);
    });

    it('rejects a null dot notation key below the ACL', async () => {
      const probe = await makeProbe({ str: 'abc' });
      const res = await put(probe.id, { 'ACL.sub': null });
      expect(res.status).toBe(400);
      expect(res.data.code).toBe(Parse.Error.INCORRECT_TYPE);
    });

    it('rejects a null dot notation key below a Pointer field on create', async () => {
      const target = await makeTarget();
      const res = await send('POST', '/classes/Probe655c', {
        owner: target.toPointer(),
        'owner.sub': null,
      });
      expect(res.status).toBe(400);
      expect(res.data.code).toBe(Parse.Error.INCORRECT_TYPE);
    });

    it('rejects the write for a non-master caller on a publicly writable object', async () => {
      const target = await makeTarget();
      const probe = new Parse.Object('Probe655c');
      probe.set('owner', target);
      probe.setACL(new Parse.ACL({ '*': { read: true, write: true } }));
      await probe.save(null, { useMasterKey: true });
      const res = await put(probe.id, { 'owner.sub': null }, clientHeaders);
      expect(res.status).toBe(400);
      expect(res.data.code).toBe(Parse.Error.INCORRECT_TYPE);
      await probe.fetch({ useMasterKey: true });
      expect(probe.get('owner').id).toBe(target.id);
    });

    it('rejects the write for a maintenance-key caller', async () => {
      const target = await makeTarget();
      const probe = await makeProbe({ owner: target });
      const res = await put(probe.id, { 'owner.sub': null }, maintenanceHeaders);
      expect(res.status).toBe(400);
      expect(res.data.code).toBe(Parse.Error.INCORRECT_TYPE);
      await probe.fetch({ useMasterKey: true });
      expect(probe.get('owner').id).toBe(target.id);
    });

    it('rejects the write for a class with a beforeSave trigger', async () => {
      const target = await makeTarget();
      const probe = await makeProbe({ owner: target });
      Parse.Cloud.beforeSave('Probe655c', () => {});
      const res = await put(probe.id, { 'owner.sub': null });
      expect(res.status).toBe(400);
      expect(res.data.code).toBe(Parse.Error.INCORRECT_TYPE);
      await probe.fetch({ useMasterKey: true });
      expect(probe.get('owner').id).toBe(target.id);
    });

    it('still accepts a null dot notation key below an Object field', async () => {
      const probe = await makeProbe({ obj: { a: 1 } });
      const res = await put(probe.id, { 'obj.sub': null });
      expect(res.status).toBe(200);
      await probe.fetch({ useMasterKey: true });
      expect(probe.get('obj')).toEqual({ a: 1, sub: null });
    });

    it('still accepts setting a whole object field to null', async () => {
      const probe = await makeProbe({ obj: { a: 1 } });
      const res = await put(probe.id, { obj: null });
      expect(res.status).toBe(200);
      await probe.fetch({ useMasterKey: true });
      expect(probe.get('obj') ?? null).toBeNull();
    });

    it_only_db('mongo')('still accepts a null array element by index', async () => {
      const probe = await makeProbe({ arr: ['x'] });
      const res = await put(probe.id, { 'arr.0': null });
      expect(res.status).toBe(200);
      await probe.fetch({ useMasterKey: true });
      expect(probe.get('arr')).toEqual([null]);
    });

    it_only_db('mongo')('still treats a Delete of a dot notation key below a Pointer as a no-op', async () => {
      const target = await makeTarget();
      const probe = await makeProbe({ owner: target });
      const res = await put(probe.id, { 'owner.sub': { __op: 'Delete' } });
      expect(res.status).toBe(200);
      await probe.fetch({ useMasterKey: true });
      expect(probe.get('owner').id).toBe(target.id);
    });
  });

  describe('(GHSA-2j2x-c587-q33g) Session upgrade with an already revocable session token', () => {
    const serverURL = 'http://localhost:8378/1';
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    const masterHeaders = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-Master-Key': 'test',
      'Content-Type': 'application/json',
    };
    const publicCLP = {
      find: { '*': true },
      count: { '*': true },
      get: { '*': true },
      create: { '*': true },
      update: { '*': true },
      delete: { '*': true },
      addField: { '*': true },
      protectedFields: { '*': [] },
    };
    const send = (path, sessionToken, body) =>
      request({
        method: 'POST',
        url: `${serverURL}${path}`,
        headers: {
          ...headers,
          'X-Parse-Session-Token': sessionToken,
          'X-Parse-Installation-Id': 'other-installation',
        },
        body,
      }).then(
        r => ({ status: r.status, data: r.data }),
        e => ({ status: e.status, data: e.data })
      );
    const upgrade = sessionToken => send('/upgradeToRevocableSession', sessionToken);
    const upgradeInBatch = sessionToken =>
      send('/batch', sessionToken, {
        requests: [{ method: 'POST', path: '/1/upgradeToRevocableSession' }],
      });
    const countSessions = user =>
      new Parse.Query('_Session').equalTo('user', user).count({ useMasterKey: true });

    it('returns the current session without creating a session', async () => {
      const user = await Parse.User.signUp('user', 'password');
      const count = await countSessions(user);
      const response = await upgrade(user.getSessionToken());
      expect(response.status).toBe(200);
      expect(response.data.sessionToken).toBe(user.getSessionToken());
      expect(await countSessions(user)).toBe(count);
    });

    it('does not create a session when the _Session create class-level permission does not permit it', async () => {
      const user = await Parse.User.signUp('user', 'password');
      await request({
        method: 'PUT',
        url: `${serverURL}/schemas/_Session`,
        headers: masterHeaders,
        body: { classLevelPermissions: { ...publicCLP, create: {} } },
      });
      const count = await countSessions(user);
      const response = await upgrade(user.getSessionToken());
      expect(response.data.sessionToken).toBe(user.getSessionToken());
      expect(await countSessions(user)).toBe(count);
    });

    it('returns the current session without creating a session in a batch request', async () => {
      const user = await Parse.User.signUp('user', 'password');
      const count = await countSessions(user);
      const response = await upgradeInBatch(user.getSessionToken());
      expect(response.data[0].success?.sessionToken).toBe(user.getSessionToken());
      expect(await countSessions(user)).toBe(count);
    });

    it('does not upgrade a session token without the revocable prefix in a batch request', async () => {
      const user = await Parse.User.signUp('user', 'password');
      await request({
        method: 'POST',
        url: `${serverURL}/classes/_Session`,
        headers: masterHeaders,
        body: {
          user: { __type: 'Pointer', className: '_User', objectId: user.id },
          sessionToken: 'master-created-token',
        },
      });
      const count = await countSessions(user);
      const response = await upgradeInBatch('master-created-token');
      expect(response.data[0].success?.sessionToken).toBe('master-created-token');
      expect(await countSessions(user)).toBe(count);
    });

    it('does not create a session for a session token whose session no longer exists', async () => {
      const user = await Parse.User.signUp('user', 'password');
      const sessionToken = user.getSessionToken();
      // Cache the authentication of the session token, then delete the session without clearing the cache
      await request({
        url: `${serverURL}/users/me`,
        headers: { ...headers, 'X-Parse-Session-Token': sessionToken },
      });
      await Config.get('test').database.destroy('_Session', { sessionToken });
      const response = await upgrade(sessionToken);
      expect(response.data.code).toBe(Parse.Error.INVALID_SESSION_TOKEN);
      expect(await countSessions(user)).toBe(0);
    });

    it('applies the _Session protected fields to the returned session', async () => {
      await reconfigureServer({
        protectedFields: { _Session: { '*': ['createdWith', 'installationId'] } },
      });
      const user = await Parse.User.signUp('user', 'password');
      const response = await upgrade(user.getSessionToken());
      expect(response.data.sessionToken).toBe(user.getSessionToken());
      expect(response.data.createdWith).toBeUndefined();
      expect(response.data.installationId).toBeUndefined();
    });

    it('keeps the session token when the JS SDK upgrades a revocable session', async () => {
      const user = await Parse.User.signUp('user', 'password');
      const sessionToken = user.getSessionToken();
      const count = await countSessions(user);
      await user._upgradeToRevocableSession();
      expect(user.getSessionToken()).toBe(sessionToken);
      expect(await countSessions(user)).toBe(count);
    });
  });

  describe('(GHSA-qq3r-ppqq-rh6m) Create response returns values to a caller without read access', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    const deleted = { __op: 'Delete' };
    const reads = className => {
      const DatabaseController = require('../lib/Controllers/DatabaseController');
      const find = spyOn(DatabaseController.prototype, 'find').and.callThrough();
      return () => find.calls.allArgs().filter(([name]) => name === className);
    };

    describe('class without get permission', () => {
      let reader;

      beforeEach(async () => {
        reader = await Parse.User.signUp('reader', 'password');
        const schema = new Parse.Schema('CreateOnly');
        schema.addString('title');
        schema.addString('secret');
        schema.addString('defaulted', { defaultValue: 'default-value' });
        schema.setCLP({
          find: { [reader.id]: true },
          get: { [reader.id]: true },
          count: { [reader.id]: true },
          create: { '*': true },
          update: {},
          delete: {},
          addField: {},
        });
        await schema.save();
      });

      const create = (body, extraHeaders = {}) =>
        request({
          method: 'POST',
          url: `${Parse.serverURL}/classes/CreateOnly`,
          headers: { ...headers, ...extraHeaders },
          body: JSON.stringify(body),
        });

      it('does not return values that beforeSave sets', async () => {
        Parse.Cloud.beforeSave('CreateOnly', ({ object }) => {
          object.set('secret', 'trigger-secret');
          object.set('title', 'trigger-title');
        });
        const response = await create({ title: 'x' });
        const get = await request({
          url: `${Parse.serverURL}/classes/CreateOnly/${response.data.objectId}`,
          headers,
        }).catch(e => e);
        expect(get.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
        expect(response.data).toEqual({
          objectId: jasmine.any(String),
          createdAt: jasmine.any(String),
        });
        const obj = await new Parse.Query('CreateOnly').get(response.data.objectId, {
          useMasterKey: true,
        });
        expect(obj.get('secret')).toBe('trigger-secret');
        expect(obj.get('title')).toBe('trigger-title');
      });

      it('does not return a schema default value', async () => {
        const response = await create({ title: 'x' });
        expect(response.data).toEqual({
          objectId: jasmine.any(String),
          createdAt: jasmine.any(String),
        });
      });

      it('does not return a value that afterSave sets', async () => {
        Parse.Cloud.afterSave('CreateOnly', ({ object }) => {
          object.set('secret', 'after-save-secret');
        });
        const response = await create({ title: 'x', defaulted: 'x' });
        expect(response.data).toEqual({
          objectId: jasmine.any(String),
          createdAt: jasmine.any(String),
        });
      });

      it('does not return a value that afterSave saves', async () => {
        Parse.Cloud.afterSave('CreateOnly', async ({ object, master }) => {
          if (master) {
            return;
          }
          object.set('secret', 'after-save-secret');
          await object.save(null, { useMasterKey: true });
        });
        const response = await create({ title: 'x', defaulted: 'x' });
        expect(response.data).toEqual({
          objectId: jasmine.any(String),
          createdAt: jasmine.any(String),
          updatedAt: jasmine.any(String),
        });
      });

      it('does not return values in a batch request', async () => {
        Parse.Cloud.beforeSave('CreateOnly', ({ object }) => {
          object.set('secret', 'trigger-secret');
        });
        const response = await request({
          method: 'POST',
          url: `${Parse.serverURL}/batch`,
          headers,
          body: JSON.stringify({
            requests: [{ method: 'POST', path: '/1/classes/CreateOnly', body: { title: 'x' } }],
          }),
        });
        expect(response.data[0].success).toEqual({
          objectId: jasmine.any(String),
          createdAt: jasmine.any(String),
        });
      });

      it('keeps an object returned by afterSave', async () => {
        Parse.Cloud.afterSave('CreateOnly', () => ({ secret: 'returned' }));
        const response = await create({ title: 'x' });
        expect(response.data.secret).toBe('returned');
      });

      it('does not read the object for a create that returns no field values', async () => {
        const readCalls = reads('CreateOnly');
        const response = await create({ title: 'x', defaulted: 'x' });
        expect(Object.keys(response.data).sort()).toEqual(['createdAt', 'objectId']);
        expect(readCalls().length).toBe(0);
      });

      it('decides on the response without a read of the object', async () => {
        const readCalls = reads('CreateOnly');
        const response = await create({ title: 'x' });
        expect(response.data).toEqual({
          objectId: jasmine.any(String),
          createdAt: jasmine.any(String),
        });
        expect(readCalls().length).toBe(0);
      });

      for (const auth of ['session with get permission', 'master', 'maintenance']) {
        it(`returns values for ${auth} auth`, async () => {
          Parse.Cloud.beforeSave('CreateOnly', ({ object }) => {
            object.set('secret', 'trigger-secret');
          });
          const authHeaders = {
            'session with get permission': { 'X-Parse-Session-Token': reader.getSessionToken() },
            master: { 'X-Parse-Master-Key': 'test' },
            maintenance: { 'X-Parse-Maintenance-Key': 'testing' },
          }[auth];
          const response = await create({ title: 'x' }, authHeaders);
          expect(response.data.secret).toBe('trigger-secret');
          expect(response.data.defaulted).toBe('default-value');
        });
      }
    });

    describe('object without read access for the caller', () => {
      const createWithDefaultACL = async ACL => {
        const schema = new Parse.Schema('DefaultAcl');
        schema.addString('secret');
        schema.setCLP({
          find: { '*': true },
          get: { '*': true },
          count: { '*': true },
          create: { '*': true },
          update: { '*': true },
          delete: { '*': true },
          addField: {},
          ACL,
        });
        await schema.save();
        Parse.Cloud.beforeSave('DefaultAcl', ({ object }) => {
          object.set('secret', 'trigger-secret');
        });
        return request({
          method: 'POST',
          url: `${Parse.serverURL}/classes/DefaultAcl`,
          headers,
          body: JSON.stringify({}),
        });
      };

      it('does not return the class default ACL', async () => {
        const response = await createWithDefaultACL({ 'role:staff': { read: true, write: true } });
        const get = await request({
          url: `${Parse.serverURL}/classes/DefaultAcl/${response.data.objectId}`,
          headers,
        }).catch(e => e);
        expect(get.data.code).toBe(Parse.Error.OBJECT_NOT_FOUND);
        expect(response.data).toEqual({
          objectId: jasmine.any(String),
          createdAt: jasmine.any(String),
        });
      });

      it('returns the class default ACL to a caller with read access without reading the object', async () => {
        const readCalls = reads('DefaultAcl');
        const response = await createWithDefaultACL({ '*': { read: true } });
        expect(response.data.ACL).toEqual({ '*': { read: true } });
        expect(response.data.secret).toBe('trigger-secret');
        expect(readCalls().length).toBe(0);
      });

      it('does not read the object when beforeSave sets an ACL without read access for the caller', async () => {
        Parse.Cloud.beforeSave('LockedReport', ({ object }) => {
          const acl = new Parse.ACL();
          acl.setRoleReadAccess('staff', true);
          object.setACL(acl);
          object.set('status', 'pending-review');
        });
        const readCalls = reads('LockedReport');
        const response = await request({
          method: 'POST',
          url: `${Parse.serverURL}/classes/LockedReport`,
          headers,
          body: JSON.stringify({ title: 'x' }),
        });
        expect(response.data).toEqual({
          objectId: jasmine.any(String),
          createdAt: jasmine.any(String),
        });
        expect(readCalls().length).toBe(0);
      });
    });

    it('does not read the installation to decide on the response of an installation create', async () => {
      Parse.Cloud.beforeSave(Parse.Installation, ({ object }) => {
        object.set('tag', 'x');
      });
      const readCalls = reads('_Installation');
      const response = await request({
        method: 'POST',
        url: `${Parse.serverURL}/installations`,
        headers,
        body: JSON.stringify({
          installationId: '11111111-2222-3333-4444-555555555555',
          deviceType: 'ios',
        }),
      });
      expect(response.data.tag).toBe('x');
      expect(readCalls().filter(([, where]) => typeof where.objectId === 'string').length).toBe(0);
    });

    it('does not read the role to decide on the response of a role create', async () => {
      Parse.Cloud.beforeSave(Parse.Role, ({ object }) => {
        object.set('tag', 'x');
      });
      const readCalls = reads('_Role');
      const response = await request({
        method: 'POST',
        url: `${Parse.serverURL}/roles`,
        headers,
        body: JSON.stringify({ name: 'Editors', ACL: { '*': { read: true } } }),
      });
      expect(response.data.tag).toBe('x');
      expect(readCalls().filter(([, where]) => typeof where.objectId === 'string').length).toBe(0);
    });

    it('does not read the object for a create with a field that beforeSave reverts', async () => {
      Parse.Cloud.beforeSave('PublicNote', ({ object }) => {
        object.revert('pinned');
        object.set('status', 'new');
      });
      const readCalls = reads('PublicNote');
      const response = await request({
        method: 'POST',
        url: `${Parse.serverURL}/classes/PublicNote`,
        headers,
        body: JSON.stringify({ title: 'x', pinned: true }),
      });
      expect(response.data.status).toBe('new');
      expect(response.data.pinned).toEqual(deleted);
      expect(readCalls().length).toBe(0);
    });

    describe('update of a user who cannot read their own user', () => {
      let user;

      beforeEach(async () => {
        user = await Parse.User.signUp('owner', 'password');
        const acl = new Parse.ACL();
        acl.setWriteAccess(user.id, true);
        user.setACL(acl);
        await user.save(null, { useMasterKey: true });
        Parse.Cloud.afterSave('_User', () => {});
      });

      const update = body =>
        request({
          method: 'PUT',
          url: `${Parse.serverURL}/users/${user.id}`,
          headers: { ...headers, 'X-Parse-Session-Token': user.getSessionToken() },
          body: JSON.stringify(body),
        });

      it('keeps an unchanged username that the caller sends', async () => {
        const response = await update({ username: 'owner' });
        expect(response.data.username).toBe('owner');
      });

      it('does not return the stored username that the caller does not send', async () => {
        const response = await update({ nickname: 'x' });
        expect(response.data).toEqual({ updatedAt: jasmine.any(String) });
      });
    });

    describe('sign-up', () => {
      const signUp = body =>
        request({
          method: 'POST',
          url: `${Parse.serverURL}/users`,
          headers,
          body: JSON.stringify(body),
        });
      const setTier = () =>
        Parse.Cloud.beforeSave('_User', ({ object }) => {
          object.set('tier', 'gold');
        });
      // A sign-up then issues no session
      const requireEmailVerification = () =>
        reconfigureServer({
          appName: 'test',
          publicServerURL: 'http://localhost:8378/1',
          verifyUserEmails: true,
          preventLoginWithUnverifiedEmail: true,
          emailAdapter: {
            sendVerificationEmail: () => {},
            sendPasswordResetEmail: () => Promise.resolve(),
            sendMail: () => {},
          },
        });

      it('does not return values that beforeSave sets to a new user who cannot read their own user', async () => {
        // Creates the user class
        await Parse.User.signUp('existing', 'password');
        await request({
          method: 'PUT',
          url: `${Parse.serverURL}/schemas/_User`,
          headers: { ...headers, 'X-Parse-Master-Key': 'test' },
          body: JSON.stringify({
            fields: { tier: { type: 'String' } },
            classLevelPermissions: {
              get: {},
              find: {},
              count: {},
              create: { '*': true },
              update: { '*': true },
              delete: { '*': true },
              addField: {},
            },
          }),
        });
        setTier();
        const response = await signUp({ username: 'newuser', password: 'password' });
        const get = await request({
          url: `${Parse.serverURL}/users/${response.data.objectId}`,
          headers: { ...headers, 'X-Parse-Session-Token': response.data.sessionToken },
        }).catch(e => e);
        expect(get.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
        expect(response.data).toEqual({
          objectId: jasmine.any(String),
          createdAt: jasmine.any(String),
          sessionToken: jasmine.stringMatching(/^r:/),
        });
      });

      it('returns values that beforeSave sets to the new user', async () => {
        setTier();
        const response = await signUp({ username: 'newuser', password: 'password' });
        expect(response.data.tier).toBe('gold');
        expect(response.data.sessionToken).toMatch(/^r:/);
      });

      it('does not return values that beforeSave sets to a sign-up that issues no session', async () => {
        await requireEmailVerification();
        setTier();
        const response = await signUp({
          username: 'newuser',
          password: 'password',
          email: 'newuser@example.com',
        });
        expect(response.data).toEqual({
          objectId: jasmine.any(String),
          createdAt: jasmine.any(String),
        });
      });

      it('keeps the username of a sign-up that issues no session when the user class has an afterSave trigger', async () => {
        await requireEmailVerification();
        Parse.Cloud.afterSave('_User', () => {});
        const user = new Parse.User();
        user.setUsername('newuser');
        user.setPassword('password');
        user.setEmail('newuser@example.com');
        await user.signUp();
        expect(user.getSessionToken()).toBeUndefined();
        expect(user.getUsername()).toBe('newuser');
      });

      it('does not return a username that beforeSave changes to a sign-up that issues no session', async () => {
        await requireEmailVerification();
        Parse.Cloud.beforeSave('_User', ({ object }) => {
          object.set('username', 'changed-username');
        });
        Parse.Cloud.afterSave('_User', () => {});
        const response = await signUp({
          username: 'newuser',
          password: 'password',
          email: 'newuser@example.com',
        });
        expect(response.data).toEqual({
          objectId: jasmine.any(String),
          createdAt: jasmine.any(String),
        });
      });

      it('does not return a generated username to a logged-in caller who creates a user with auth data', async () => {
        await reconfigureServer({
          auth: {
            tokenAdapter: {
              validateAppId: () => Promise.resolve(),
              validateAuthData: () => Promise.resolve(),
            },
          },
        });
        const caller = await Parse.User.signUp('caller', 'password');
        const response = await request({
          method: 'POST',
          url: `${Parse.serverURL}/users`,
          headers: { ...headers, 'X-Parse-Session-Token': caller.getSessionToken() },
          body: JSON.stringify({ authData: { tokenAdapter: { id: 'p2', token: 't' } } }),
        });
        expect(response.status).toBe(201);
        expect(response.data.objectId).not.toBe(caller.id);
        expect(response.data.sessionToken).toBeUndefined();
        expect(response.data.username).toBeUndefined();
      });

      it('does not read the new user to decide on the response', async () => {
        setTier();
        const readCalls = reads('_User');
        const response = await signUp({ username: 'newuser', password: 'password' });
        expect(response.data.tier).toBe('gold');
        expect(readCalls().filter(([, where]) => typeof where.objectId === 'string').length).toBe(0);
      });

      it('returns the stored fields of the user on a login with auth data', async () => {
        await reconfigureServer({
          auth: {
            tokenAdapter: {
              validateAppId: () => Promise.resolve(),
              validateAuthData: () => Promise.resolve(),
            },
          },
        });
        setTier();
        const authData = { tokenAdapter: { id: 'p1', token: 't' } };
        const created = await signUp({ authData });
        expect(created.status).toBe(201);
        expect(created.data.tier).toBe('gold');
        const login = await signUp({ authData });
        expect(login.status).toBe(200);
        expect(login.data.objectId).toBe(created.data.objectId);
        expect(login.data.tier).toBe('gold');
        expect(login.data.username).toBe(created.data.username);
        expect(login.data.sessionToken).toMatch(/^r:/);
      });
    });
  });

  describe('(GHSA-9492-427f-466x) Email address format validation backtracks on a crafted email address', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    const lineTerminators = {
      LF: '\n',
      CR: '\r',
      LS: String.fromCharCode(0x2028),
      PS: String.fromCharCode(0x2029),
    };
    const craftedEmail = lineTerminator => '@'.repeat(100000) + lineTerminator;
    const signUp = body =>
      request({
        method: 'POST',
        url: `${Parse.serverURL}/users`,
        headers,
        body: JSON.stringify(body),
      }).catch(e => e);

    for (const [name, lineTerminator] of Object.entries(lineTerminators)) {
      it(`rejects a crafted email address ending with ${name} on sign-up in time`, async () => {
        const start = Date.now();
        const response = await signUp({
          username: 'user',
          password: 'password',
          email: craftedEmail(lineTerminator),
        });
        expect(Date.now() - start).toBeLessThan(2000);
        expect(response.data.code).toBe(Parse.Error.INVALID_EMAIL_ADDRESS);
      });
    }

    it('rejects a crafted email address on user update in time', async () => {
      const user = await Parse.User.signUp('user', 'password');
      const start = Date.now();
      const response = await request({
        method: 'PUT',
        url: `${Parse.serverURL}/users/${user.id}`,
        headers: { ...headers, 'X-Parse-Session-Token': user.getSessionToken() },
        body: JSON.stringify({ email: craftedEmail(lineTerminators.LF) }),
      }).catch(e => e);
      expect(Date.now() - start).toBeLessThan(2000);
      expect(response.data.code).toBe(Parse.Error.INVALID_EMAIL_ADDRESS);
    });

    it('accepts an email address with a character before and after an at sign', async () => {
      const emails = ['user@example.com', 'a@b', 'a @ b', 'a@b@c', 'a@@b', '@a@b'];
      for (const [i, email] of emails.entries()) {
        const response = await signUp({ username: `user${i}`, password: 'password', email });
        expect(response.status).withContext(email).toBe(201);
      }
    });

    it('rejects an email address without a character before or after an at sign', async () => {
      for (const email of ['example.com', '@example.com', 'user@', '@', '@@']) {
        const response = await signUp({ username: 'user', password: 'password', email });
        expect(response.data.code).withContext(email).toBe(Parse.Error.INVALID_EMAIL_ADDRESS);
      }
    });

    it('rejects an email address with a line terminator', async () => {
      for (const lt of Object.values(lineTerminators)) {
        for (const email of [`${lt}a@b`, `a${lt}@b`, `a@${lt}b`, `a@b${lt}`]) {
          const response = await signUp({ username: 'user', password: 'password', email });
          expect(response.data.code)
            .withContext(encodeURIComponent(email))
            .toBe(Parse.Error.INVALID_EMAIL_ADDRESS);
        }
      }
    });
  });

  describe('(GHSA-ch64-8phh-m7hc) Save response reveals whether a field is stored to a caller without read access', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };

    describe('class without get permission', () => {
      beforeEach(async () => {
        const schema = new Parse.Schema('WriteOnly');
        schema.addObject('field');
        schema.addArray('list');
        schema.addArray('tags');
        schema.addNumber('count');
        schema.addString('name');
        schema.setCLP({
          find: {},
          get: {},
          count: {},
          create: {},
          update: { '*': true },
          delete: {},
          addField: {},
        });
        await schema.save();
      });

      const update = async (stored, body) => {
        const obj = await new Parse.Object('WriteOnly').save(stored, { useMasterKey: true });
        return request({
          method: 'PUT',
          url: `${Parse.serverURL}/classes/WriteOnly/${obj.id}`,
          headers,
          body: JSON.stringify(body),
        });
      };

      describe('top-level key', () => {
        const storedValues = {
          'an unchanged value': { count: 0, tags: ['x'], name: 'x' },
          'a different value': { count: 5, tags: ['y'], name: 'y' },
          'a missing field': {},
        };
        const cases = {
          Increment: { count: { __op: 'Increment', amount: 0 } },
          Add: { tags: { __op: 'Add', objects: ['x'] } },
          AddUnique: { tags: { __op: 'AddUnique', objects: ['x'] } },
          Remove: { tags: { __op: 'Remove', objects: ['y'] } },
          set: { name: 'x' },
          unset: { name: { __op: 'Delete' } },
        };
        for (const trigger of ['no trigger', 'beforeSave', 'afterSave']) {
          for (const [name, body] of Object.entries(cases)) {
            it(`returns no field values for ${name} with ${trigger}`, async () => {
              if (trigger !== 'no trigger') {
                Parse.Cloud[trigger]('WriteOnly', () => {});
              }
              for (const [stored, values] of Object.entries(storedValues)) {
                const response = await update(values, body);
                expect(response.data)
                  .withContext(stored)
                  .toEqual({ updatedAt: jasmine.any(String) });
              }
            });
          }
        }
      });

      describe('dot notation key', () => {
        const storedValues = {
          'an unchanged value': { field: { count: 0, items: ['x'], sub: 'x', deep: { count: 0 } } },
          'a missing value': { field: { other: 'stored-other' } },
          'a missing field': {},
        };
        const cases = [
          ['Increment', { 'field.count': { __op: 'Increment', amount: 0 } }, { count: 0 }],
          ['Add', { 'field.items': { __op: 'Add', objects: ['x'] } }, { items: ['x'] }],
          [
            'AddUnique',
            { 'field.items': { __op: 'AddUnique', objects: ['x', 'x'] } },
            { items: ['x'] },
          ],
          ['Remove', { 'field.items': { __op: 'Remove', objects: ['y'] } }, { items: [] }],
          [
            'nested Increment',
            { 'field.deep.count': { __op: 'Increment', amount: 0 } },
            { deep: { count: 0 } },
          ],
          ['set', { 'field.sub': 'x' }, { sub: 'x' }],
          ['unset', { 'field.sub': { __op: 'Delete' } }, {}],
          [
            'several operations',
            {
              'field.count': { __op: 'Increment', amount: 0 },
              'field.deep.count': { __op: 'Increment', amount: 0 },
              'field.items': { __op: 'AddUnique', objects: ['x'] },
            },
            { count: 0, deep: { count: 0 }, items: ['x'] },
          ],
          [
            'set with an operation on another field',
            { 'field.sub': 'x', count: { __op: 'Increment', amount: 1 } },
            { sub: 'x' },
          ],
        ];
        for (const trigger of ['no trigger', 'beforeSave', 'afterSave']) {
          for (const [name, body, field] of cases) {
            it(`returns the request values of ${name} with ${trigger}`, async () => {
              if (trigger !== 'no trigger') {
                Parse.Cloud[trigger]('WriteOnly', () => {});
              }
              // A set has a response value only with a trigger, an unset only with afterSave
              const valueless =
                (name === 'set' && trigger === 'no trigger') ||
                (name === 'unset' && trigger !== 'afterSave');
              const expected = valueless
                ? { updatedAt: jasmine.any(String) }
                : { updatedAt: jasmine.any(String), field };
              for (const [stored, values] of Object.entries(storedValues)) {
                const response = await update(values, body);
                expect(response.data).withContext(stored).toEqual(expected);
              }
            });
          }
        }
      });

      it_only_db('mongo')(
        'returns only the elements of the request for array indexes of dot notation keys',
        async () => {
          const response = await update(
            {},
            {
              'list.1000000.count': { __op: 'Increment', amount: 2 },
              'list.2.count': { __op: 'Increment', amount: 1 },
            }
          );
          expect(response.data).toEqual({
            updatedAt: jasmine.any(String),
            list: [{ count: 1 }, { count: 2 }],
          });
        }
      );
    });

    describe('save with the JavaScript SDK', () => {
      const stored = () => ({
        counter: 10,
        tags: ['a'],
        name: 'n',
        stats: { views: 5, likes: 3, list: ['a'], label: 'l' },
      });
      // [operation, field, local value after the save]
      const cases = [
        ['increment', item => item.increment('counter'), 'counter', 1],
        ['add', item => item.add('tags', 'b'), 'tags', ['b']],
        ['addUnique', item => item.addUnique('tags', 'b'), 'tags', ['b']],
        ['remove', item => item.remove('tags', 'a'), 'tags', []],
        ['set', item => item.set('name', 'x'), 'name', 'x'],
        ['unset', item => item.unset('name'), 'name', undefined],
        [
          'dot notation increment',
          item => item.increment('stats.views'),
          'stats',
          { views: 1, likes: 3, list: ['a'], label: 'l' },
        ],
        [
          'dot notation add',
          item => item.add('stats.list', 'b'),
          'stats',
          { views: 5, likes: 3, list: ['b'], label: 'l' },
        ],
        [
          'dot notation addUnique',
          item => item.addUnique('stats.list', 'b'),
          'stats',
          { views: 5, likes: 3, list: ['b'], label: 'l' },
        ],
        [
          'dot notation remove',
          item => item.remove('stats.list', 'a'),
          'stats',
          { views: 5, likes: 3, list: [], label: 'l' },
        ],
        [
          'dot notation set',
          item => item.set('stats.label', 'x'),
          'stats',
          { views: 5, likes: 3, list: ['a'], label: 'x' },
        ],
        // The SDK merges the response into its values from before the save
        [
          'dot notation unset',
          item => item.unset('stats.likes'),
          'stats',
          { views: 5, likes: 3, list: ['a'], label: 'l' },
        ],
      ];
      // A dot notation set or unset without a value in the response stays changed in the SDK
      const triggers = {
        'dot notation set': ['beforeSave', 'afterSave'],
        'dot notation unset': ['afterSave'],
      };
      for (const [name, apply, field, local] of cases) {
        for (const trigger of triggers[name] || ['no trigger', 'beforeSave', 'afterSave']) {
          it(`keeps the local value of ${name} with ${trigger}`, async () => {
            const user = await Parse.User.signUp('writer', 'password');
            if (trigger !== 'no trigger') {
              Parse.Cloud[trigger]('Item', () => {});
            }
            for (const saveAll of [false, true]) {
              const item = new Parse.Object('Item');
              const acl = new Parse.ACL();
              acl.setWriteAccess(user.id, true);
              item.setACL(acl);
              await item.save(stored());
              apply(item);
              await (saveAll ? Parse.Object.saveAll([item]) : item.save());
              expect(item.get(field)).withContext(`saveAll: ${saveAll}`).toEqual(local);
              expect(item.dirtyKeys()).withContext(`saveAll: ${saveAll}`).toEqual([]);
              const saved = await new Parse.Query('Item').get(item.id, { useMasterKey: true });
              item.set('other', 'later');
              await item.save();
              const resaved = await new Parse.Query('Item').get(item.id, { useMasterKey: true });
              expect(resaved.get(field))
                .withContext(`saveAll: ${saveAll}`)
                .toEqual(saved.get(field));
            }
          });
        }
      }
    });
  });
  describe('(GHSA-4m87-fqwv-2m8v) Dot notation operation on a missing field reveals whether the field is stored to a caller without read access', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    const masterHeaders = { ...headers, 'X-Parse-Master-Key': 'test' };

    beforeEach(async () => {
      const schema = new Parse.Schema('WriteOnly');
      schema.addObject('field');
      schema.addArray('list');
      schema.setCLP({
        find: {},
        get: {},
        count: {},
        create: { '*': true },
        update: { '*': true },
        delete: {},
        addField: {},
      });
      await schema.save();
    });

    const update = async (stored, body, extraHeaders = {}) => {
      const obj = await new Parse.Object('WriteOnly').save(stored, { useMasterKey: true });
      const response = await request({
        method: 'PUT',
        url: `${Parse.serverURL}/classes/WriteOnly/${obj.id}`,
        headers: { ...headers, ...extraHeaders },
        body: JSON.stringify(body),
      });
      return { ...response, id: obj.id };
    };

    const create = (body, extraHeaders = {}) =>
      request({
        method: 'POST',
        url: `${Parse.serverURL}/classes/WriteOnly`,
        headers: { ...headers, ...extraHeaders },
        body: JSON.stringify(body),
      });

    describe('update', () => {
      const storedValues = {
        'a stored path': { field: { items: ['y'], deep: { items: ['y'] } } },
        'a parent without the path': { field: { other: 'stored-other' } },
        'a missing parent field': {},
      };
      const cases = [
        ['Remove', { 'field.items': { __op: 'Remove', objects: ['y'] } }, { items: [] }],
        [
          'nested Remove',
          { 'field.deep.items': { __op: 'Remove', objects: ['y'] } },
          { deep: { items: [] } },
        ],
        [
          'Remove with an operation on another path',
          {
            'field.items': { __op: 'Remove', objects: ['y'] },
            'field.count': { __op: 'Increment', amount: 0 },
          },
          { items: [], count: 0 },
        ],
      ];
      for (const trigger of ['no trigger', 'beforeSave', 'afterSave']) {
        for (const [name, body, field] of cases) {
          it(`returns the request values of ${name} with ${trigger}`, async () => {
            if (trigger !== 'no trigger') {
              Parse.Cloud[trigger]('WriteOnly', () => {});
            }
            for (const [stored, values] of Object.entries(storedValues)) {
              const response = await update(values, body);
              expect(response.status).withContext(stored).toBe(200);
              expect(response.data)
                .withContext(stored)
                .toEqual({ updatedAt: jasmine.any(String), field });
            }
          });
        }
      }

      it('succeeds for a Remove on a missing parent field with the master key', async () => {
        const response = await update(
          {},
          { 'field.items': { __op: 'Remove', objects: ['y'] } },
          masterHeaders
        );
        expect(response.status).toBe(200);
        expect(response.data.updatedAt).toEqual(jasmine.any(String));
      });

      it_only_db('mongo')(
        'returns an empty parent for a Remove on a missing parent field with the master key',
        async () => {
          const response = await update(
            {},
            { 'field.items': { __op: 'Remove', objects: ['y'] } },
            masterHeaders
          );
          expect(response.data).toEqual({ updatedAt: jasmine.any(String), field: {} });
          const obj = await new Parse.Query('WriteOnly').get(response.id, { useMasterKey: true });
          expect(obj.get('field')).toBeUndefined();
        }
      );

      it_only_db('mongo')(
        'keeps the object clean after a Remove on a missing parent field with the master key',
        async () => {
          const obj = await new Parse.Object('WriteOnly').save({ other: 1 }, { useMasterKey: true });
          obj.remove('field.items', 'y');
          await obj.save(null, { useMasterKey: true });
          expect(obj.dirtyKeys()).toEqual([]);
          const stored = await new Parse.Query('WriteOnly').get(obj.id, { useMasterKey: true });
          expect(stored.get('field')).toBeUndefined();
        }
      );

      it_only_db('mongo')(
        'returns the request values of a Remove below an array index for every stored value',
        async () => {
          const body = { 'list.1.items': { __op: 'Remove', objects: ['y'] } };
          const storedLists = {
            'a stored path': { list: [{ items: ['y'] }, { items: ['y'] }] },
            'a shorter array': { list: [{ items: ['y'] }] },
            'a missing field': {},
          };
          for (const [stored, values] of Object.entries(storedLists)) {
            const response = await update(values, body);
            expect(response.status).withContext(stored).toBe(200);
            expect(response.data)
              .withContext(stored)
              .toEqual({ updatedAt: jasmine.any(String), list: [{ items: [] }] });
          }
        }
      );
    });

    describe('create', () => {
      it('returns the request value of a dot notation operation', async () => {
        const response = await create({ 'field.count': { __op: 'Increment', amount: 1 } });
        expect(response.status).toBe(201);
        expect(response.data).toEqual({
          objectId: jasmine.any(String),
          createdAt: jasmine.any(String),
          field: { count: 1 },
        });
      });

      it('succeeds for a dot notation operation with the master key', async () => {
        const response = await create(
          { 'field.count': { __op: 'Increment', amount: 1 } },
          masterHeaders
        );
        expect(response.status).toBe(201);
        expect(response.data.objectId).toEqual(jasmine.any(String));
      });

      it('keeps the object clean after a create with a dot notation operation', async () => {
        const obj = new Parse.Object('WriteOnly');
        obj.increment('field.count');
        await obj.save(null, { useMasterKey: true });
        expect(obj.dirtyKeys()).toEqual([]);
      });
    });
  });

  describe('(GHSA-q2gf-q36j-h978) LiveQuery subscription to a class that clients cannot query', () => {
    const { sleep } = require('../lib/TestUtils');
    const permissionDenied = new Parse.Error(Parse.Error.OPERATION_FORBIDDEN, 'Permission denied');
    const masterOnlyClassNames = [
      '_JobStatus',
      '_PushStatus',
      '_Hooks',
      '_GlobalConfig',
      '_GraphQLConfig',
      '_JobSchedule',
      '_Audience',
      '_Idempotency',
    ];
    const masterHeaders = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-Master-Key': 'test',
      'Content-Type': 'application/json',
    };
    let extraClients = [];
    let sockets = [];

    beforeEach(() => {
      Parse.CoreManager.getLiveQueryController().setDefaultLiveQueryClient(null);
    });

    afterEach(async () => {
      for (const socket of sockets) {
        if (socket.readyState !== ws.CLOSED) {
          await new Promise(resolve => {
            socket.once('close', resolve);
            socket.close();
          });
        }
      }
      sockets = [];
      for (const client of extraClients) {
        try {
          await client.close();
        } catch (e) {
          // Ignore cleanup errors when the client never opened
        }
      }
      extraClients = [];
      try {
        const client = await Parse.CoreManager.getLiveQueryController().getDefaultLiveQueryClient();
        if (client) {
          await client.close();
        }
      } catch (e) {
        // Ignore cleanup errors when the default client is not initialized
      }
    });

    // Without key pairs the LiveQuery server treats no client as master, although
    // the default client sends the master key.
    async function startLiveQuery(classNames, liveQueryServerOptions) {
      await reconfigureServer({
        liveQuery: { classNames },
        startLiveQueryServer: true,
        ...(liveQueryServerOptions ? { liveQueryServerOptions } : {}),
        verbose: false,
        silent: true,
      });
    }

    function openClient(options) {
      const client = new Parse.LiveQueryClient({
        applicationId: Parse.applicationId,
        serverURL: 'ws://localhost:8378',
        javascriptKey: 'test',
        ...options,
      });
      extraClients.push(client);
      client.open();
      return client;
    }

    // Returns the subscription before the server answers, so that event
    // listeners are attached whether or not the subscription is accepted.
    async function subscribe(query) {
      const client = await Parse.CoreManager.getLiveQueryController().getDefaultLiveQueryClient();
      if (client.shouldOpen()) {
        client.open();
      }
      return client.subscribe(query);
    }

    function registerInstallation(installationId) {
      return request({
        method: 'POST',
        url: 'http://localhost:8378/1/installations',
        headers: {
          'X-Parse-Application-Id': 'test',
          'X-Parse-REST-API-Key': 'rest',
          'X-Parse-Installation-Id': installationId,
          'Content-Type': 'application/json',
        },
        body: { installationId, deviceType: 'ios', deviceToken: 'a'.repeat(64) },
      });
    }

    it('rejects an installation subscription without the master key', async () => {
      await startLiveQuery(['_Installation']);
      await expectAsync(new Parse.Query(Parse.Installation).subscribe()).toBeRejectedWith(
        permissionDenied
      );
    });

    it('rejects an installation subscription of an authenticated user', async () => {
      await startLiveQuery(['_Installation']);
      const user = await Parse.User.signUp('lq_installation_user', 'password');
      await expectAsync(
        new Parse.Query(Parse.Installation).subscribe(user.getSessionToken())
      ).toBeRejectedWith(permissionDenied);
    });

    it('rejects an installation subscription constrained to an installation ID', async () => {
      await startLiveQuery(['_Installation']);
      const query = new Parse.Query(Parse.Installation);
      query.equalTo('installationId', '12345678-abcd-4ef0-8123-456789abcdef');
      await expectAsync(query.subscribe()).toBeRejectedWith(permissionDenied);
    });

    it('does not deliver an installation to a client without the master key', async () => {
      await startLiveQuery(['_Installation']);
      const subscription = await subscribe(new Parse.Query(Parse.Installation));
      const events = [];
      for (const type of ['create', 'update', 'enter', 'leave', 'delete']) {
        subscription.on(type, object => events.push(object));
      }
      await expectAsync(subscription.subscribePromise).toBeRejectedWith(permissionDenied);

      const installationId = '12345678-abcd-4ef0-8123-456789abcdef';
      const { data } = await registerInstallation(installationId);
      await request({
        method: 'PUT',
        url: `http://localhost:8378/1/installations/${data.objectId}`,
        headers: {
          'X-Parse-Application-Id': 'test',
          'X-Parse-REST-API-Key': 'rest',
          'X-Parse-Installation-Id': installationId,
          'Content-Type': 'application/json',
        },
        body: { badge: 0 },
      });
      await request({
        method: 'DELETE',
        url: `http://localhost:8378/1/installations/${data.objectId}`,
        headers: masterHeaders,
      });
      await sleep(500);
      expect(events).toEqual([]);
    });

    it('rejects an installation subscription without the master key when key pairs are set', async () => {
      await startLiveQuery(['_Installation'], {
        keyPairs: { masterKey: 'test', javascriptKey: 'test' },
      });
      const subscription = openClient().subscribe(new Parse.Query(Parse.Installation));
      await expectAsync(subscription.subscribePromise).toBeRejectedWith(permissionDenied);
    });

    it('rejects an installation subscription without the master key that matches a master key subscription', async () => {
      await startLiveQuery(['_Installation'], {
        keyPairs: { masterKey: 'test', javascriptKey: 'test' },
      });
      const masterSubscription = openClient({ masterKey: Parse.masterKey }).subscribe(
        new Parse.Query(Parse.Installation)
      );
      await masterSubscription.subscribePromise;
      const masterCreated = new Promise(resolve => masterSubscription.on('create', resolve));
      const subscription = openClient().subscribe(new Parse.Query(Parse.Installation));
      const events = [];
      subscription.on('create', object => events.push(object));
      await expectAsync(subscription.subscribePromise).toBeRejectedWith(permissionDenied);

      const installationId = '12345678-abcd-4ef0-8123-456789abcdef';
      await registerInstallation(installationId);
      const object = await masterCreated;
      expect(object.get('installationId')).toBe(installationId);
      await sleep(500);
      expect(events).toEqual([]);
    });

    it('delivers an installation to a client with the master key', async () => {
      await startLiveQuery(['_Installation'], {
        keyPairs: { masterKey: 'test', javascriptKey: 'test' },
      });
      const subscription = openClient({ masterKey: Parse.masterKey }).subscribe(
        new Parse.Query(Parse.Installation)
      );
      await subscription.subscribePromise;
      const created = new Promise(resolve => subscription.on('create', resolve));

      const installationId = '12345678-abcd-4ef0-8123-456789abcdef';
      await registerInstallation(installationId);
      const object = await created;
      expect(object.get('installationId')).toBe(installationId);
    });

    it('rejects a subscription to a master-only class without the master key', async () => {
      await startLiveQuery(masterOnlyClassNames);
      for (const className of masterOnlyClassNames) {
        await expectAsync(new Parse.Query(className).subscribe())
          .withContext(className)
          .toBeRejectedWith(permissionDenied);
      }
    });

    async function createAudienceAndJobSchedule() {
      Parse.Cloud.job('lqScheduledJob', () => {});
      await request({
        method: 'POST',
        url: 'http://localhost:8378/1/push_audiences',
        headers: masterHeaders,
        body: { name: 'audience', query: JSON.stringify({ deviceType: 'ios' }) },
      });
      await request({
        method: 'POST',
        url: 'http://localhost:8378/1/cloud_code/jobs',
        headers: masterHeaders,
        body: { job_schedule: { jobName: 'lqScheduledJob', params: '{"key":"value"}' } },
      });
    }

    it('does not deliver audiences and job schedules to a client without the master key', async () => {
      await startLiveQuery(['_Audience', '_JobSchedule']);
      const events = [];
      for (const className of ['_Audience', '_JobSchedule']) {
        const subscription = await subscribe(new Parse.Query(className));
        subscription.on('create', object => events.push(object));
        await expectAsync(subscription.subscribePromise)
          .withContext(className)
          .toBeRejectedWith(permissionDenied);
      }

      await createAudienceAndJobSchedule();
      await sleep(500);
      expect(events).toEqual([]);
    });

    it('delivers audiences and job schedules to a client with the master key', async () => {
      await startLiveQuery(['_Audience', '_JobSchedule'], {
        keyPairs: { masterKey: 'test', javascriptKey: 'test' },
      });
      const client = openClient({ masterKey: Parse.masterKey });
      const audienceSubscription = client.subscribe(new Parse.Query('_Audience'));
      const jobSubscription = client.subscribe(new Parse.Query('_JobSchedule'));
      await Promise.all([audienceSubscription.subscribePromise, jobSubscription.subscribePromise]);
      const audienceCreated = new Promise(resolve => audienceSubscription.on('create', resolve));
      const jobCreated = new Promise(resolve => jobSubscription.on('create', resolve));

      await createAudienceAndJobSchedule();
      const [audience, job] = await Promise.all([audienceCreated, jobCreated]);
      expect(audience.get('name')).toBe('audience');
      expect(job.get('jobName')).toBe('lqScheduledJob');
    });

    it('rejects a subscription to an internal collection without the master key', async () => {
      for (const className of ['_Join:users:_Role', '_SCHEMA']) {
        await expectAsync(new Parse.Query(className).subscribe())
          .withContext(className)
          .toBeRejectedWith(permissionDenied);
      }
    });

    it('does not run the beforeSubscribe trigger for a rejected installation subscription', async () => {
      await startLiveQuery(['_Installation']);
      const trigger = jasmine.createSpy('beforeSubscribe');
      Parse.Cloud.beforeSubscribe(Parse.Installation, trigger);
      await expectAsync(new Parse.Query(Parse.Installation).subscribe()).toBeRejectedWith(
        permissionDenied
      );
      expect(trigger).not.toHaveBeenCalled();
    });

    it('rejects an update of a subscription to the installation class without the master key', async () => {
      await startLiveQuery(['_Installation', 'LiveQueryItem']);
      const socket = new ws('ws://localhost:8378/1');
      sockets.push(socket);
      const messages = [];
      socket.on('message', data => messages.push(JSON.parse(data.toString())));
      await new Promise((resolve, reject) => {
        socket.on('open', resolve);
        socket.on('error', reject);
      });
      const waitForMessage = async predicate => {
        for (let i = 0; i < 200 && !messages.some(predicate); i++) {
          await sleep(20);
        }
        return messages.find(predicate);
      };
      socket.send(JSON.stringify({ op: 'connect', applicationId: Parse.applicationId }));
      await waitForMessage(message => message.op === 'connected');
      socket.send(
        JSON.stringify({
          op: 'subscribe',
          requestId: 1,
          query: { className: 'LiveQueryItem', where: {} },
        })
      );
      expect(await waitForMessage(message => message.op === 'subscribed')).toBeDefined();

      socket.send(
        JSON.stringify({
          op: 'update',
          requestId: 1,
          query: { className: '_Installation', where: {} },
        })
      );
      const error = await waitForMessage(message => message.op === 'error');
      expect(error).toEqual(
        jasmine.objectContaining({
          code: Parse.Error.OPERATION_FORBIDDEN,
          error: 'Permission denied',
          requestId: 1,
        })
      );
      await registerInstallation('12345678-abcd-4ef0-8123-456789abcdef');
      await sleep(500);
      expect(messages.filter(message => message.op === 'create')).toEqual([]);
    });
  });

  describe('(GHSA-2rxj-6v32-2v6j) Dot notation key below a typed field with a beforeSave trigger', () => {
    const serverURL = 'http://localhost:8378/1';
    const masterHeaders = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-Master-Key': 'test',
      'Content-Type': 'application/json',
    };
    const clientHeaders = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    const publicAcl = { '*': { read: true, write: true } };

    let rejections;
    const onRejection = reason => rejections.push(reason);
    beforeEach(() => {
      rejections = [];
      process.on('unhandledRejection', onRejection);
    });
    afterEach(() => {
      process.removeListener('unhandledRejection', onRejection);
    });

    // Resolves with the response, or with { hung: true } if the request does not complete in time
    const within = (promise, ms = 7000) =>
      Promise.race([
        promise.then(
          r => ({ status: r.status, data: r.data }),
          e => ({ status: e.status, data: e.data })
        ),
        new Promise(resolve => setTimeout(() => resolve({ hung: true }), ms)),
      ]);

    const createThing = async fields => {
      const response = await request({
        method: 'POST',
        url: `${serverURL}/classes/Thing`,
        headers: masterHeaders,
        body: JSON.stringify({ ...fields, ACL: publicAcl }),
      });
      return response.data.objectId;
    };

    const fetchThing = async objectId => {
      const response = await request({
        url: `${serverURL}/classes/Thing/${objectId}`,
        headers: masterHeaders,
      });
      return response.data;
    };

    const updateThing = (objectId, body) =>
      within(
        request({
          method: 'PUT',
          url: `${serverURL}/classes/Thing/${objectId}`,
          headers: clientHeaders,
          body: JSON.stringify(body),
        })
      );

    const uploadFile = async () => {
      const response = await request({
        method: 'POST',
        url: `${serverURL}/files/probe.txt`,
        headers: { ...masterHeaders, 'Content-Type': 'text/plain' },
        body: 'hello',
      });
      return { __type: 'File', name: response.data.name, url: response.data.url };
    };

    const savePointer = async () => {
      const target = new Parse.Object('Target');
      await target.save({ n: 1 }, { useMasterKey: true });
      return { __type: 'Pointer', className: 'Target', objectId: target.id };
    };

    const dateValue = async () => ({ __type: 'Date', iso: '2020-01-01T00:00:00.000Z' });
    const pointValue = async () => ({ __type: 'GeoPoint', latitude: 1, longitude: 1 });
    const polygonValue = async () => ({
      __type: 'Polygon',
      coordinates: [
        [0, 0],
        [0, 1],
        [1, 1],
        [1, 0],
        [0, 0],
      ],
    });
    const noValue = async () => undefined;

    // [target, field, dot notation key naming a method or internal property of the decoded SDK
    // instance, stored value]
    const typedFields = [
      ['a Date field', 'date', 'date.toJSON', dateValue],
      ['a Date field', 'date', 'date.valueOf', dateValue],
      ['a GeoPoint field', 'point', 'point.toJSON', pointValue],
      ['a GeoPoint field', 'point', 'point._latitude', pointValue],
      ['a Polygon field', 'polygon', 'polygon.toJSON', polygonValue],
      ['a Polygon field', 'polygon', 'polygon._coordinates', polygonValue],
      ['a Pointer field', 'owner', 'owner.toPointer', savePointer],
      ['a File field', 'attachment', 'attachment.url', uploadFile],
      ['a File field', 'attachment', 'attachment.toJSON', uploadFile],
      ['the ACL', 'ACL', 'ACL.toJSON', noValue],
      ['createdAt', 'createdAt', 'createdAt.toJSON', noValue],
      ['updatedAt', 'updatedAt', 'updatedAt.toJSON', noValue],
    ];

    for (const [target, field, key, makeValue] of typedFields) {
      it(`rejects dot notation key ${key} below ${target} without crashing`, async () => {
        Parse.Cloud.beforeSave('Thing', () => {});
        const value = await makeValue();
        const objectId = await createThing(value === undefined ? {} : { [field]: value });
        const before = await fetchThing(objectId);
        const result = await updateThing(objectId, { [key]: 'x' });
        expect(result.hung).toBeUndefined();
        expect(result.status).toBe(400);
        expect(result.data.code).toBe(Parse.Error.INCORRECT_TYPE);
        expect(result.data.error).toMatch(/^Cannot serialize object after beforeSave: /);
        expect(rejections).toEqual([]);
        // Nothing was written
        const after = await fetchThing(objectId);
        expect(after[field]).toEqual(before[field]);
        expect(after.updatedAt).toBe(before.updatedAt);
        // The server keeps serving requests
        const followUp = await updateThing(objectId, { n: 2 });
        expect(followUp.status).toBe(200);
      });
    }

    it('rejects a dot notation key on the own user object without crashing', async () => {
      Parse.Cloud.beforeSave(Parse.User, () => {});
      const signUp = await request({
        method: 'POST',
        url: `${serverURL}/users`,
        headers: clientHeaders,
        body: JSON.stringify({ username: 'ghsa2rxj', password: 'password' }),
      });
      const { objectId, sessionToken } = signUp.data;
      const result = await within(
        request({
          method: 'PUT',
          url: `${serverURL}/users/${objectId}`,
          headers: { ...clientHeaders, 'X-Parse-Session-Token': sessionToken },
          body: JSON.stringify({ 'updatedAt.toJSON': 'x' }),
        })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(400);
      expect(result.data.code).toBe(Parse.Error.INCORRECT_TYPE);
      expect(result.data.error).toMatch(/^Cannot serialize object after beforeSave: /);
      expect(rejections).toEqual([]);
    });

    it('rejects an object that the beforeSave trigger left unserializable without crashing', async () => {
      const objectId = await createThing({ n: 1 });
      Parse.Cloud.beforeSave('Thing', request => {
        request.object.set('date', new Date('not a date'));
      });
      const result = await updateThing(objectId, { n: 2 });
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(400);
      expect(result.data.code).toBe(Parse.Error.INCORRECT_TYPE);
      expect(result.data.error).toContain('invalid date');
      expect(rejections).toEqual([]);
    });

    it('fails a find whose afterFind trigger returns an unserializable object without crashing', async () => {
      Parse.Cloud.afterFind('Thing', () => [
        {
          toJSON() {
            throw new Error('cannot serialize');
          },
        },
      ]);
      await createThing({ n: 1 });
      const result = await within(
        request({ url: `${serverURL}/classes/Thing`, headers: masterHeaders })
      );
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(400);
      expect(result.data.code).toBe(Parse.Error.SCRIPT_FAILED);
      expect(result.data.error).toBe('cannot serialize');
      expect(rejections).toEqual([]);
    });

    it('completes a save whose afterSave trigger returns an unserializable value', async () => {
      // Trigger logging serializes the result; the test helper silences it by default
      await reconfigureServer({
        logLevels: { ...defaultConfiguration.logLevels, triggerAfter: 'info' },
      });
      const objectId = await createThing({ n: 1 });
      Parse.Cloud.afterSave('Thing', () => ({
        toJSON() {
          throw new Error('cannot serialize');
        },
      }));
      const result = await updateThing(objectId, { n: 2 });
      expect(result.hung).toBeUndefined();
      expect(result.status).toBe(200);
      expect(rejections).toEqual([]);
    });

    it('applies a dot notation key below an object field with a beforeSave trigger', async () => {
      Parse.Cloud.beforeSave('Thing', () => {});
      const objectId = await createThing({ settings: { a: 1 } });
      const result = await updateThing(objectId, { 'settings.toJSON': 'x' });
      expect(result.status).toBe(200);
      expect(rejections).toEqual([]);
      const after = await fetchThing(objectId);
      expect(after.settings).toEqual({ a: 1, toJSON: 'x' });
    });
  });

  describe('(GHSA-wq62-rjpm-q29h) Field revert in beforeSave is bypassed by a dot notation key', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    const coordinates = [
      [0, 0],
      [0, 1],
      [1, 1],
      [1, 0],
      [0, 0],
    ];
    const stored = () => ({
      settings: { a: false, count: 1, keep: 'k', items: ['y'], nested: { x: 1 } },
      list: ['a', 'b'],
      loc: new Parse.GeoPoint(1, 1),
      poly: new Parse.Polygon(coordinates),
      ACL: new Parse.ACL({ '*': { read: true, write: true } }),
    });
    const json = value => JSON.parse(JSON.stringify(value));

    const update = async (body, values = stored(), extraHeaders = {}) => {
      const obj = await new Parse.Object('Guarded').save(values, { useMasterKey: true });
      const response = await request({
        method: 'PUT',
        url: `${Parse.serverURL}/classes/Guarded/${obj.id}`,
        headers: { ...headers, ...extraHeaders },
        body: JSON.stringify(body),
      });
      const object = await new Parse.Query('Guarded').get(obj.id, { useMasterKey: true });
      return { response, object };
    };

    const cases = [
      ['settings', 'an object key', { 'settings.a': true }],
      ['settings', 'a nested object key', { 'settings.nested.x': 2 }],
      ['list', 'an array index', { 'list.0': 'x' }],
      ['loc', 'a geopoint coordinate', { 'loc.latitude': 10 }],
      [
        'poly',
        'polygon coordinates',
        {
          'poly.coordinates': [
            [0, 0],
            [0, 2],
            [2, 2],
            [2, 0],
            [0, 0],
          ],
        },
      ],
      ['settings', 'a null value', { 'settings.a': null }],
      ['settings', 'a Delete operation', { 'settings.keep': { __op: 'Delete' } }],
      [
        'settings',
        'an Increment operation',
        { 'settings.count': { __op: 'Increment', amount: 1 } },
      ],
      ['settings', 'an Add operation', { 'settings.items': { __op: 'Add', objects: ['z'] } }],
      [
        'settings',
        'an AddUnique operation',
        { 'settings.items': { __op: 'AddUnique', objects: ['z'] } },
      ],
      ['settings', 'a Remove operation', { 'settings.items': { __op: 'Remove', objects: ['y'] } }],
      [
        'settings',
        'two operations',
        {
          'settings.count': { __op: 'Increment', amount: 1 },
          'settings.keep': { __op: 'Delete' },
        },
      ],
      [
        'ACL',
        'an ACL key',
        {
          'ACL.permissionsById': {
            '*': { read: true, write: true },
            'role:admin': { read: true, write: true },
          },
        },
      ],
    ];
    const guards = {
      'the constant validator': field =>
        Parse.Cloud.beforeSave('Guarded', () => {}, { fields: { [field]: { constant: true } } }),
      'a revert of the field': field =>
        Parse.Cloud.beforeSave('Guarded', req => {
          if (!req.master) {
            req.object.revert(field);
          }
        }),
      'a revert of all fields': () =>
        Parse.Cloud.beforeSave('Guarded', req => {
          if (!req.master) {
            req.object.revert();
          }
        }),
    };

    for (const [guard, register] of Object.entries(guards)) {
      for (const [field, name, body] of cases) {
        it(`keeps ${field} unchanged for ${name} with ${guard}`, async () => {
          register(field);
          const { response, object } = await update(body);
          expect(response.status).toBe(200);
          expect(json(object.get(field))).toEqual(json(stored()[field]));
        });
      }
    }

    for (const [field, name, body] of cases) {
      it(`changes ${field} for ${name} with a trigger that does not revert it`, async () => {
        Parse.Cloud.beforeSave('Guarded', () => {});
        const { response, object } = await update(body);
        expect(response.status).toBe(200);
        expect(json(object.get(field))).not.toEqual(json(stored()[field]));
      });
    }

    const sameFieldCases = [
      ['ACL', { 'ACL.toJSON': 'x', 'ACL.other': 1 }],
      ['ACL', { 'ACL.permissionsById': 'x', 'ACL.other': 1 }],
      ['loc', { 'loc._latitude': 'x', 'loc.other': 1 }],
      ['poly', { 'poly._coordinates': 'x', 'poly.other': 1 }],
    ];
    for (const [guard, register] of Object.entries(guards)) {
      for (const [field, body] of sameFieldCases) {
        const keys = Object.keys(body).join(' and ');
        it(`keeps ${field} unchanged for the dot notation keys ${keys} with ${guard}`, async () => {
          register(field);
          const obj = await new Parse.Object('Guarded').save(stored(), { useMasterKey: true });
          const response = await request({
            method: 'PUT',
            url: `${Parse.serverURL}/classes/Guarded/${obj.id}`,
            headers,
            body: JSON.stringify(body),
          }).catch(error => error);
          expect(response.status).toBeLessThan(500);
          const object = await new Parse.Query('Guarded').get(obj.id, { useMasterKey: true });
          expect(json(object.get(field))).toEqual(json(stored()[field]));
        });
      }
    }

    for (const [guard, register] of Object.entries(guards)) {
      it(`keeps a field named id unchanged for dot notation keys with ${guard}`, async () => {
        const masterHeaders = { ...headers, 'X-Parse-Master-Key': 'test' };
        const { data } = await request({
          method: 'POST',
          url: `${Parse.serverURL}/classes/Guarded`,
          headers: masterHeaders,
          body: JSON.stringify({}),
        });
        await request({
          method: 'PUT',
          url: `${Parse.serverURL}/classes/Guarded/${data.objectId}`,
          headers: masterHeaders,
          body: JSON.stringify({ id: { a: 0 } }),
        });
        register('id');
        const response = await request({
          method: 'PUT',
          url: `${Parse.serverURL}/classes/Guarded/${data.objectId}`,
          headers,
          body: JSON.stringify({ 'id.a': 1, 'id.b': 2 }),
        });
        expect(response.status).toBe(200);
        const raw = await request({
          url: `${Parse.serverURL}/classes/Guarded/${data.objectId}`,
          headers: masterHeaders,
        });
        expect(raw.data.id).toEqual({ a: 0 });
      });
    }

    it('keeps fields unchanged for dot notation keys with a revert of several fields', async () => {
      Parse.Cloud.beforeSave('Guarded', req => {
        if (!req.master) {
          req.object.revert('settings', 'list');
        }
      });
      const { object } = await update({
        'settings.count': { __op: 'Increment', amount: 1 },
        'list.0': null,
      });
      expect(object.get('settings')).toEqual(stored().settings);
      expect(object.get('list')).toEqual(stored().list);
    });

    it_only_db('mongo')('keeps a bytes field unchanged with the constant validator', async () => {
      Parse.Cloud.beforeSave('Guarded', () => {}, { fields: { bytes: { constant: true } } });
      const bytes = { __type: 'Bytes', base64: 'AAAA' };
      const { response, object } = await update({ 'bytes.base64': 'BBBB' }, { bytes });
      expect(response.status).toBe(200);
      expect(object.get('bytes')).toEqual(bytes);
    });

    it('shows the stored value in the trigger after a revert of the field', async () => {
      let value;
      let dirty;
      Parse.Cloud.beforeSave('Guarded', req => {
        if (req.master) {
          return;
        }
        req.object.revert('settings');
        value = req.object.get('settings');
        dirty = req.object.dirty('settings');
      });
      await update({ 'settings.a': true, 'settings.count': { __op: 'Increment', amount: 1 } });
      expect(value).toEqual(stored().settings);
      expect(dirty).toBeFalse();
    });

    it('returns the stored value of a field reverted by the constant validator', async () => {
      Parse.Cloud.beforeSave('Guarded', () => {}, { fields: { settings: { constant: true } } });
      const { response, object } = await update({ 'settings.a': true });
      expect(response.data.settings).toEqual(object.get('settings'));
      expect(object.get('settings')).toEqual(stored().settings);
    });

    it('keeps the client object in sync after the constant validator reverts an operation', async () => {
      Parse.Cloud.beforeSave('Guarded', () => {}, { fields: { settings: { constant: true } } });
      const obj = await new Parse.Object('Guarded').save(stored(), { useMasterKey: true });
      const client = await new Parse.Query('Guarded').get(obj.id);
      client.increment('settings.count');
      await client.save();
      expect(client.get('settings')).toEqual(stored().settings);
      await obj.fetch({ useMasterKey: true });
      expect(obj.get('settings')).toEqual(stored().settings);
    });

    it('does not return stored values of reverted keys to a caller without read access', async () => {
      const schema = new Parse.Schema('GuardedWriteOnly');
      schema.addObject('settings');
      schema.setCLP({
        find: {},
        get: {},
        count: {},
        create: { '*': true },
        update: { '*': true },
        delete: {},
        addField: {},
      });
      await schema.save();
      Parse.Cloud.beforeSave('GuardedWriteOnly', () => {}, {
        fields: { settings: { constant: true } },
      });
      const obj = await new Parse.Object('GuardedWriteOnly').save(
        { settings: { count: 1, keep: 'secret', items: ['secret'] } },
        { useMasterKey: true }
      );
      const response = await request({
        method: 'PUT',
        url: `${Parse.serverURL}/classes/GuardedWriteOnly/${obj.id}`,
        headers,
        body: JSON.stringify({
          'settings.a': true,
          'settings.keep': { __op: 'Delete' },
          'settings.items': { __op: 'AddUnique', objects: ['z'] },
        }),
      });
      expect(response.status).toBe(200);
      expect(JSON.stringify(response.data)).not.toContain('secret');
      await obj.fetch({ useMasterKey: true });
      expect(obj.get('settings')).toEqual({ count: 1, keep: 'secret', items: ['secret'] });
    });

    it('passes written values to afterSave for dot notation keys with an operation beneath the same field', async () => {
      let value;
      Parse.Cloud.afterSave('Guarded', req => {
        value = req.object.get('settings');
      });
      const { response, object } = await update({
        'settings.a': true,
        'settings.count': { __op: 'Increment', amount: 1 },
      });
      const written = { ...stored().settings, a: true, count: 2 };
      expect(object.get('settings')).toEqual(written);
      expect(value).toEqual(written);
      expect(response.data.settings).toEqual(written);
    });

    it('sets the default on create with the constant validator', async () => {
      Parse.Cloud.beforeSave('Guarded', () => {}, {
        fields: { settings: { constant: true, default: { a: false } } },
      });
      const bodies = [
        { 'settings.count': { __op: 'Increment', amount: 5 } },
        { 'settings.a': true },
        { 'settings.a': true, 'settings.count': { __op: 'Increment', amount: 5 } },
      ];
      for (const body of bodies) {
        const response = await request({
          method: 'POST',
          url: `${Parse.serverURL}/classes/Guarded`,
          headers,
          body: JSON.stringify(body),
        });
        const raw = await request({
          url: `${Parse.serverURL}/classes/Guarded/${response.data.objectId}`,
          headers: { ...headers, 'X-Parse-Master-Key': 'test' },
        });
        expect(raw.data.settings).withContext(JSON.stringify(body)).toEqual({ a: false });
        expect(raw.data['settings.count']).withContext(JSON.stringify(body)).toBeUndefined();
      }
    });

    it('does not let a user add a value to a constant array that a function requires', async () => {
      Parse.Cloud.beforeSave(Parse.User, () => {}, { fields: { roles: { constant: true } } });
      Parse.Cloud.define('reviewerOnly', () => 'granted', {
        requireUser: true,
        requireUserKeys: { roles: { options: roles => roles.includes('reviewer') } },
      });
      const user = await Parse.User.signUp('user', 'password');
      const sessionToken = user.getSessionToken();
      await user.save({ roles: ['viewer'] }, { useMasterKey: true });
      const response = await request({
        method: 'PUT',
        url: `${Parse.serverURL}/users/${user.id}`,
        headers: { ...headers, 'X-Parse-Session-Token': sessionToken },
        body: JSON.stringify({ 'roles.1': 'reviewer' }),
      });
      expect(response.status).toBe(200);
      await user.fetch({ useMasterKey: true });
      expect(user.get('roles')).toEqual(['viewer']);
      await expectAsync(Parse.Cloud.run('reviewerOnly', {}, { sessionToken })).toBeRejectedWith(
        new Parse.Error(Parse.Error.VALIDATION_ERROR, 'Validation failed. Invalid value for roles.')
      );
    });

    it('writes dot notation keys with a trigger that does not revert them', async () => {
      Parse.Cloud.beforeSave('Guarded', () => {});
      const { object } = await update({ 'settings.a': true, 'list.0': 'x', 'loc.latitude': 10 });
      expect(object.get('settings')).toEqual({ ...stored().settings, a: true });
      expect(object.get('list')).toEqual(['x', 'b']);
      expect(object.get('loc').latitude).toBe(10);
      const { object: incremented } = await update({
        'settings.count': { __op: 'Increment', amount: 1 },
      });
      expect(incremented.get('settings')).toEqual({ ...stored().settings, count: 2 });
    });

    it('writes a dot notation key that the trigger sets after a revert of the field', async () => {
      Parse.Cloud.beforeSave('Guarded', req => {
        if (req.master) {
          return;
        }
        req.object.revert('settings');
        req.object.set('settings.keep', 'trigger');
      });
      const { object } = await update({
        'settings.a': true,
        'settings.count': { __op: 'Increment', amount: 1 },
      });
      expect(object.get('settings')).toEqual({ ...stored().settings, keep: 'trigger' });
    });

    it('writes a dot notation key beneath a constant field with the master key', async () => {
      Parse.Cloud.beforeSave('Guarded', () => {}, { fields: { settings: { constant: true } } });
      const { object } = await update({ 'settings.a': true }, stored(), {
        'X-Parse-Master-Key': 'test',
      });
      expect(object.get('settings')).toEqual({ ...stored().settings, a: true });
    });
  });

  describe('(GHSA-r66f-3q22-grc4) Google Play Games auth adapter accepts a player id that the access token does not belong to', () => {
    const tokenUrl = 'https://oauth2.googleapis.com/token';
    const playersUrl = 'https://www.googleapis.com/games/v1/players';
    const victimPlayerId = 'victim-player';
    const attackerPlayerId = 'attacker-player';
    const unlinkedPlayerId = 'unlinked-player';
    const headers = {
      'Content-Type': 'application/json',
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
    };

    // Stands in for Google: the credential belongs to `owner`; `players/me` returns the token
    // owner and `players/<id>` returns the requested player, as Google documents.
    const mockGoogle = owner =>
      mockFetch([
        {
          url: tokenUrl,
          method: 'POST',
          response: { ok: true, json: () => Promise.resolve({ access_token: 'google-token' }) },
        },
        ...['me', victimPlayerId, attackerPlayerId, unlinkedPlayerId].map(id => ({
          url: `${playersUrl}/${id}`,
          method: 'GET',
          response: {
            ok: true,
            json: () => Promise.resolve({ playerId: id === 'me' ? owner : id }),
          },
        })),
      ]);

    const logInWith = authData =>
      request({
        method: 'POST',
        url: 'http://localhost:8378/1/users',
        headers,
        body: JSON.stringify({ authData: { gpgames: authData } }),
      }).catch(e => e);

    const linkWith = (user, authData) =>
      request({
        method: 'PUT',
        url: `http://localhost:8378/1/users/${user.id}`,
        headers: { ...headers, 'X-Parse-Session-Token': user.getSessionToken() },
        body: JSON.stringify({ authData: { gpgames: authData } }),
      }).catch(e => e);

    // Reads the row directly so the adapter's afterFind cannot mask what was persisted.
    const storedProviderData = async objectId => {
      const [row] = await Config.get('test').database.find('_User', { objectId });
      return row.authData?.gpgames;
    };

    let victim;

    beforeEach(async () => {
      await reconfigureServer({
        auth: { gpgames: { clientId: 'clientId', clientSecret: 'clientSecret' } },
      });
      mockGoogle(victimPlayerId);
      victim = await Parse.User.logInWith('gpgames', {
        authData: { code: 'victim-code', id: victimPlayerId },
      });
    });

    it('rejects an authorization code with the id of another player', async () => {
      mockGoogle(attackerPlayerId);

      const response = await logInWith({ code: 'attacker-code', id: victimPlayerId });

      const body = JSON.parse(response.text);
      expect(body.code).toBe(Parse.Error.OBJECT_NOT_FOUND);
      expect(body.sessionToken).toBeUndefined();
    });

    it('rejects an access token with the id of another player when insecure auth is enabled', async () => {
      await reconfigureServer({ auth: { gpgames: { enableInsecureAuth: true } } });
      mockGoogle(attackerPlayerId);

      const response = await logInWith({ access_token: 'attacker-token', id: victimPlayerId });

      const body = JSON.parse(response.text);
      expect(body.code).toBe(Parse.Error.OBJECT_NOT_FOUND);
      expect(body.sessionToken).toBeUndefined();
    });

    it('logs in the player who owns the access token when insecure auth is enabled', async () => {
      await reconfigureServer({ auth: { gpgames: { enableInsecureAuth: true } } });
      mockGoogle(victimPlayerId);

      const response = await logInWith({ access_token: 'victim-token', id: victimPlayerId });

      expect(response.status).toBe(200);
      expect(response.data.objectId).toBe(victim.id);
    });

    it('rejects linking the id of another player to an account', async () => {
      const attacker = new Parse.User();
      await attacker.signUp({ username: 'attacker', password: 'attacker-password' });
      mockGoogle(attackerPlayerId);

      const response = await linkWith(attacker, { code: 'attacker-code', id: unlinkedPlayerId });

      const body = JSON.parse(response.text);
      expect(body.code).toBe(Parse.Error.SESSION_MISSING);
      expect(global.fetch.calls.allArgs().map(([url]) => url)).toEqual([
        tokenUrl,
        `${playersUrl}/me`,
      ]);
      expect(await storedProviderData(attacker.id)).toBeUndefined();
    });

    it('links the player who owns the authorization code to an account', async () => {
      const user = new Parse.User();
      await user.signUp({ username: 'player', password: 'player-password' });
      mockGoogle(unlinkedPlayerId);

      const response = await linkWith(user, { code: 'player-code', id: unlinkedPlayerId });

      expect(response.status).toBe(200);
      expect((await storedProviderData(user.id)).id).toBe(unlinkedPlayerId);
    });

    it('logs in the player who owns the authorization code', async () => {
      mockGoogle(victimPlayerId);

      const response = await logInWith({ code: 'victim-code', id: victimPlayerId });

      expect(response.status).toBe(200);
      expect(response.data.objectId).toBe(victim.id);
    });

    it('resolves the player from the authorization code when no id is supplied', async () => {
      mockGoogle(victimPlayerId);

      const response = await logInWith({ code: 'victim-code' });

      expect(response.status).toBe(200);
      expect(response.data.objectId).toBe(victim.id);
    });
  });

  describe('(GHSA-f6wh-8wcf-xfv8) LiveQuery matching of a large constraint against a large field value', () => {
    const { matchesQuery } = require('../lib/LiveQuery/QueryTools');
    const strings = (prefix, length) => Array.from({ length }, (_, i) => `${prefix}${i}`);
    const pointer = objectId => ({ __type: 'Pointer', className: 'Item', objectId });
    const timedMatch = (object, query) => {
      const start = Date.now();
      const matches = matchesQuery(object, query);
      return { matches, elapsed: Date.now() - start };
    };

    it('matches a large $in constraint against a large array field in time', () => {
      const object = { tags: strings('s', 50000) };
      const matching = timedMatch(object, { tags: { $in: [...strings('k', 49999), 's49999'] } });
      const other = timedMatch(object, { tags: { $in: strings('k', 50000) } });
      expect(matching.matches).toBe(true);
      expect(other.matches).toBe(false);
      expect(matching.elapsed + other.elapsed).toBeLessThan(1000);
    });

    it('matches a large $nin constraint against a large array field in time', () => {
      const object = { tags: strings('s', 50000) };
      const matching = timedMatch(object, { tags: { $nin: strings('k', 50000) } });
      const other = timedMatch(object, { tags: { $nin: [...strings('k', 49999), 's49999'] } });
      expect(matching.matches).toBe(true);
      expect(other.matches).toBe(false);
      expect(matching.elapsed + other.elapsed).toBeLessThan(1000);
    });

    it('matches a large $all constraint against a large array field in time', () => {
      const object = { tags: strings('s', 50000) };
      const matching = timedMatch(object, { tags: { $all: Array(50000).fill('s49999') } });
      const other = timedMatch(object, { tags: { $all: [...Array(49999).fill('s49999'), 'k0'] } });
      expect(matching.matches).toBe(true);
      expect(other.matches).toBe(false);
      expect(matching.elapsed + other.elapsed).toBeLessThan(1000);
    });

    it('matches a large $containedBy constraint against a large array field in time', () => {
      const object = { tags: strings('s', 40000) };
      const matching = timedMatch(object, {
        tags: { $containedBy: [...strings('k', 40000), ...strings('s', 40000)] },
      });
      const other = timedMatch(object, {
        tags: { $containedBy: [...strings('k', 40000), ...strings('s', 39999)] },
      });
      expect(matching.matches).toBe(true);
      expect(other.matches).toBe(false);
      expect(matching.elapsed + other.elapsed).toBeLessThan(1000);
    });

    it('matches a large $in constraint of pointers against a large array field of pointers in time', () => {
      const object = { items: strings('s', 15000).map(pointer) };
      const matching = timedMatch(object, {
        items: { $in: [...strings('k', 14999).map(pointer), pointer('s14999')] },
      });
      const other = timedMatch(object, { items: { $in: strings('k', 15000).map(pointer) } });
      expect(matching.matches).toBe(true);
      expect(other.matches).toBe(false);
      expect(matching.elapsed + other.elapsed).toBeLessThan(1000);
    });

    it('throws for a long string $all constraint against a long string field in time', () => {
      const object = { title: 'b'.repeat(399999) + 'a' };
      const start = Date.now();
      expect(() => matchesQuery(object, { title: { $all: 'a'.repeat(400000) } })).toThrow();
      expect(Date.now() - start).toBeLessThan(1000);
    });

    for (const [operator, value] of [
      ['$in', ['b']],
      ['$nin', ['x']],
      ['$containedBy', ['a', 'b']],
    ]) {
      it(`throws for a ${operator} constraint that is a string against an array field`, () => {
        expect(() => matchesQuery({ name: value }, { name: { [operator]: 'abc' } })).toThrow();
      });
    }

    it('throws for a $all constraint against a string field', () => {
      expect(() =>
        matchesQuery({ title: 'hello world' }, { title: { $all: ['hello'] } })
      ).toThrow();
    });

    describe('LiveQuery', () => {
      beforeEach(async () => {
        Parse.CoreManager.getLiveQueryController().setDefaultLiveQueryClient(null);
        await reconfigureServer({
          liveQuery: { classNames: ['Item'] },
          startLiveQueryServer: true,
          verbose: false,
          silent: true,
        });
      });

      afterEach(async () => {
        const client = await Parse.CoreManager.getLiveQueryController().getDefaultLiveQueryClient();
        if (client) {
          await client.close();
        }
      });

      async function subscribe(query) {
        const subscription = await query.subscribe();
        await new Promise(resolve => subscription.on('open', resolve));
        return subscription;
      }

      it('delivers an event for a large $in constraint and a large array field in time', async () => {
        const subscription = await subscribe(
          new Parse.Query('Item').containedIn('tags', [...strings('k', 59999), 's59999'])
        );
        const created = new Promise(resolve => subscription.on('create', resolve));
        const start = Date.now();
        await new Parse.Object('Item').save({ tags: strings('s', 60000) });
        const object = await created;
        expect(Date.now() - start).toBeLessThan(2000);
        expect(object.get('tags').length).toBe(60000);
      });

      it('does not deliver an event for a string $all constraint and delivers other events in time', async () => {
        const stringConstraint = await subscribe(
          new Parse.Query('Item').containsAll('title', 'a'.repeat(400000))
        );
        const other = await subscribe(new Parse.Query('Item').exists('title'));
        const received = [];
        stringConstraint.on('create', object => received.push(object));
        const createdWithTitle = title =>
          new Promise(resolve =>
            other.on('create', object => {
              if (object.get('title') === title) {
                resolve();
              }
            })
          );
        const title = 'b'.repeat(399999) + 'a';
        const created = createdWithTitle(title);
        const start = Date.now();
        await new Parse.Object('Item').save({ title });
        await created;
        expect(Date.now() - start).toBeLessThan(2000);
        // Events of one client arrive in order, so the string constraint's event would come first
        const sentinelCreated = createdWithTitle('sentinel');
        await new Parse.Object('Item').save({ title: 'sentinel' });
        await sentinelCreated;
        expect(received.length).toBe(0);
      });
    });
  });

  describe('(GHSA-43rg-r2xr-q686) Login with authData returns user fields that the user is not allowed to read', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    const master = { 'X-Parse-Master-Key': 'test' };
    const maintenance = { 'X-Parse-Maintenance-Key': 'testing' };
    const totpOptions = { algorithm: 'SHA1', digits: 6, period: 30 };
    // Validates the token like a provider validates its credential
    const provider = {
      validateAppId: () => Promise.resolve(),
      validateAuthData: authData => {
        if (authData.token !== 'token') {
          throw new Parse.Error(Parse.Error.OBJECT_NOT_FOUND, 'Invalid provider token.');
        }
      },
    };
    const providerWithHiddenData = {
      validateAppId: () => Promise.resolve(),
      validateAuthData: () => Promise.resolve(),
      afterFind: authData => ({ id: authData.id }),
    };
    const soloProvider = {
      validateAppId: () => Promise.resolve(),
      validateAuthData: () => Promise.resolve(),
      policy: 'solo',
    };
    const publicAccess = { '*': true };
    const denyGet = { get: {}, find: publicAccess, create: publicAccess, update: publicAccess };
    const denyFind = { get: publicAccess, find: {}, create: publicAccess, update: publicAccess };
    const login = { authData: { provider: { id: 'id', token: 'token' } } };

    const send = (method, path, body, extraHeaders = {}) =>
      request({
        method,
        url: `${Parse.serverURL}${path}`,
        headers: { ...headers, ...extraHeaders },
        body: JSON.stringify(body),
      });
    const session = user => ({ 'X-Parse-Session-Token': user.sessionToken });
    const setUserCLP = classLevelPermissions =>
      send('PUT', '/schemas/_User', { classLevelPermissions }, master);
    // A user with a password and a linked provider
    const createUser = async (authData = {}) => {
      const { data: user } = await send('POST', '/users', {
        username: 'user',
        password: 'password',
        email: 'user@example.com',
        phone: '555-0100',
      });
      await send(
        'PUT',
        `/users/${user.objectId}`,
        { authData: { ...login.authData, ...authData } },
        session(user)
      );
      return user;
    };
    // The response fields other than the identity and the session of the login
    const storedFields = data =>
      Object.keys(data).filter(
        key => !['objectId', 'sessionToken', 'authDataResponse'].includes(key)
      );

    it('returns the fields that the user can read', async () => {
      await reconfigureServer({ auth: { provider } });
      const user = await createUser();
      const response = await send('POST', '/users', login);
      expect(response.status).toBe(200);
      expect(response.data).toEqual(
        jasmine.objectContaining({
          objectId: user.objectId,
          username: 'user',
          email: 'user@example.com',
          phone: '555-0100',
          authData: { provider: { id: 'id', token: 'token' } },
          ACL: { [user.objectId]: { read: true, write: true } },
          sessionToken: jasmine.stringMatching(/^r:/),
        })
      );
    });

    it('returns the fields that the user can read through a role', async () => {
      await reconfigureServer({ auth: { provider } });
      const user = await createUser();
      await send(
        'POST',
        '/roles',
        {
          name: 'reader',
          ACL: { '*': { read: true } },
          users: {
            __op: 'AddRelation',
            objects: [{ __type: 'Pointer', className: '_User', objectId: user.objectId }],
          },
        },
        master
      );
      await send(
        'PUT',
        `/users/${user.objectId}`,
        { ACL: { 'role:reader': { read: true, write: true } } },
        master
      );
      const response = await send('POST', '/users', login);
      expect(response.data.objectId).toBe(user.objectId);
      expect(response.data.username).toBe('user');
      expect(response.data.phone).toBe('555-0100');
    });

    it('returns the fields that the user can read when the find permission of the user class is denied', async () => {
      await reconfigureServer({ auth: { provider } });
      const user = await createUser();
      await setUserCLP(denyFind);
      const response = await send('POST', '/users', login);
      expect(response.data.objectId).toBe(user.objectId);
      expect(response.data.username).toBe('user');
      expect(response.data.phone).toBe('555-0100');
    });

    it('returns the auth data that the login stores', async () => {
      const storingProvider = {
        validateAppId: () => Promise.resolve(),
        validateAuthData: ({ id }) => ({ save: { id, stored: true } }),
      };
      await reconfigureServer({ auth: { provider: storingProvider } });
      await createUser();
      const response = await send('POST', '/users', login);
      expect(response.data.sessionToken).toMatch(/^r:/);
      expect(response.data.authData).toEqual({ provider: { id: 'id', stored: true } });
    });

    it('does not return a field that a beforeFind trigger of the user class does not select', async () => {
      await reconfigureServer({ auth: { provider } });
      const user = await createUser();
      Parse.Cloud.beforeFind(Parse.User, ({ query }) => {
        query.select('username');
      });
      const response = await send('POST', '/users', login);
      expect(response.data.objectId).toBe(user.objectId);
      expect(response.data.username).toBe('user');
      expect(response.data.phone).toBeUndefined();
    });

    it('returns no stored values when a beforeFind trigger of the user class returns no objects', async () => {
      await reconfigureServer({ auth: { provider } });
      const user = await createUser();
      Parse.Cloud.beforeFind(Parse.User, ({ master }) => (master ? undefined : []));
      const response = await send('POST', '/users', login);
      expect(response.data.objectId).toBe(user.objectId);
      expect(response.data.sessionToken).toMatch(/^r:/);
      expect(storedFields(response.data)).toEqual([]);
    });

    it('does not return another user when a beforeFind trigger of the user class changes the query', async () => {
      await reconfigureServer({ auth: { provider } });
      const user = await createUser();
      const { data: other } = await send('POST', '/users', {
        username: 'other',
        password: 'password',
      });
      await send('PUT', `/users/${other.objectId}`, { ACL: { '*': { read: true } } }, master);
      Parse.Cloud.beforeFind(Parse.User, () =>
        new Parse.Query(Parse.User).equalTo('username', 'other')
      );
      const response = await send('POST', '/users', login);
      expect(response.data.objectId).toBe(user.objectId);
      expect(response.data.sessionToken).toMatch(/^r:/);
      expect(storedFields(response.data)).toEqual([]);
    });

    it('does not return a value that an afterFind trigger of the user class replaces', async () => {
      await reconfigureServer({ auth: { provider } });
      Parse.Cloud.afterFind(Parse.User, ({ objects }) => {
        objects.forEach(object => object.set('phone', 'redacted'));
        return objects;
      });
      const user = await createUser();
      const response = await send('POST', '/users', login);
      expect(response.data.objectId).toBe(user.objectId);
      expect(response.data.sessionToken).toMatch(/^r:/);
      expect(response.data.phone).toBe('redacted');
    });

    describe('user without read access to itself', () => {
      beforeEach(async () => {
        await reconfigureServer({ auth: { provider } });
      });

      it('returns no stored values when the get permission of the user class is denied', async () => {
        const user = await createUser();
        await setUserCLP(denyGet);
        const response = await send('POST', '/users', login);
        expect(response.status).toBe(200);
        expect(response.data.objectId).toBe(user.objectId);
        expect(storedFields(response.data)).toEqual([]);
        // The login creates a session of the user
        const { data } = await send('GET', '/sessions/me', undefined, {
          'X-Parse-Session-Token': response.data.sessionToken,
        });
        expect(data.user.objectId).toBe(user.objectId);
      });

      it('returns no stored values when the ACL does not allow the user to read itself', async () => {
        const user = await createUser();
        await send(
          'PUT',
          `/users/${user.objectId}`,
          { ACL: { 'role:admin': { read: true, write: true } } },
          master
        );
        const response = await send('POST', '/users', login);
        expect(response.data.objectId).toBe(user.objectId);
        expect(response.data.sessionToken).toMatch(/^r:/);
        expect(storedFields(response.data)).toEqual([]);
      });

      it('returns no stored values for a request with the session token of the user', async () => {
        const user = await createUser();
        await setUserCLP(denyGet);
        const response = await send(
          'POST',
          '/users',
          { authData: { provider: { id: 'id' } } },
          session(user)
        );
        expect(response.status).toBe(200);
        expect(response.data).toEqual({ objectId: user.objectId });
      });

      it('returns no stored values when the user class has an afterSave trigger', async () => {
        Parse.Cloud.afterSave(Parse.User, () => {});
        const user = await createUser();
        await setUserCLP(denyGet);
        const response = await send('POST', '/users', login);
        expect(response.data.objectId).toBe(user.objectId);
        expect(response.data.sessionToken).toMatch(/^r:/);
        expect(storedFields(response.data)).toEqual([]);
      });

      it('returns the plain object that an afterSave trigger returns', async () => {
        await createUser();
        await setUserCLP(denyGet);
        Parse.Cloud.afterSave(Parse.User, () => ({ fromTrigger: true }));
        const response = await send('POST', '/users', login);
        expect(response.status).toBe(200);
        expect(storedFields(response.data)).toEqual(['fromTrigger']);
      });

      it('returns the stored user for a request with the master key', async () => {
        await reconfigureServer({ auth: { provider, hidden: providerWithHiddenData } });
        const user = await createUser({ hidden: { id: 'hidden-id', secret: 'secret' } });
        await setUserCLP(denyGet);
        const response = await send('POST', '/users', login, master);
        expect(response.data).toEqual(
          jasmine.objectContaining({
            objectId: user.objectId,
            username: 'user',
            phone: '555-0100',
            authData: {
              provider: { id: 'id', token: 'token' },
              hidden: { id: 'hidden-id', secret: 'secret' },
            },
          })
        );
      });

      it('returns the stored user for a request with the maintenance key', async () => {
        await reconfigureServer({ auth: { provider, hidden: providerWithHiddenData } });
        const user = await createUser({ hidden: { id: 'hidden-id', secret: 'secret' } });
        await setUserCLP(denyGet);
        const response = await send('POST', '/users', login, maintenance);
        expect(response.data).toEqual(
          jasmine.objectContaining({
            objectId: user.objectId,
            username: 'user',
            phone: '555-0100',
            authData: {
              provider: { id: 'id', token: 'token' },
              hidden: { id: 'hidden-id', secret: 'secret' },
            },
          })
        );
      });
    });

    describe('protected fields', () => {
      it('does not return a field that is protected from the user', async () => {
        await reconfigureServer({
          auth: { provider },
          protectedFields: { _User: { '*': ['phone'] } },
          protectedFieldsOwnerExempt: false,
        });
        const user = await createUser();
        const response = await send('POST', '/users', login);
        expect(response.data.objectId).toBe(user.objectId);
        expect(response.data.username).toBe('user');
        expect(response.data.phone).toBeUndefined();
      });

      it('does not return a protected field when save responses are not exempt', async () => {
        await reconfigureServer({ auth: { provider }, protectedFieldsSaveResponseExempt: false });
        const user = await createUser();
        const response = await send('POST', '/users', login);
        expect(response.data.objectId).toBe(user.objectId);
        expect(response.data.username).toBe('user');
        expect(response.data.email).toBeUndefined();
      });
    });

    describe('auth data that an auth adapter hides', () => {
      beforeEach(async () => {
        await reconfigureServer({ auth: { provider, hidden: providerWithHiddenData } });
      });

      it('does not return the hidden data of another provider', async () => {
        await createUser({ hidden: { id: 'hidden-id', secret: 'secret' } });
        const response = await send('POST', '/users', login);
        expect(response.data.sessionToken).toMatch(/^r:/);
        expect(response.data.authData).toEqual({
          provider: { id: 'id', token: 'token' },
          hidden: { id: 'hidden-id' },
        });
      });

      it('does not return the hidden data of the provider of the login', async () => {
        await createUser({ hidden: { id: 'hidden-id', secret: 'secret' } });
        const response = await send('POST', '/users', {
          authData: { hidden: { id: 'hidden-id' } },
        });
        expect(response.data.sessionToken).toMatch(/^r:/);
        expect(response.data.authData.hidden).toEqual({ id: 'hidden-id' });
      });
    });

    describe('multi-factor authentication', () => {
      const totp = { enabled: true, options: ['TOTP'], ...totpOptions };
      const enrollTotp = async user => {
        const OTPAuth = require('otpauth');
        const secret = new OTPAuth.Secret();
        const token = new OTPAuth.TOTP({ ...totpOptions, secret }).generate();
        await send(
          'PUT',
          `/users/${user.objectId}`,
          { authData: { mfa: { secret: secret.base32, token } } },
          session(user)
        );
        return secret.base32;
      };

      it('does not return the TOTP secret and recovery codes for a request with the session token of the user', async () => {
        await reconfigureServer({ auth: { provider, mfa: totp } });
        const user = await createUser();
        const secret = await enrollTotp(user);
        const response = await send(
          'POST',
          '/users',
          { authData: { provider: { id: 'id' }, mfa: {} } },
          session(user)
        );
        expect(response.status).toBe(200);
        expect(response.data.authData.mfa).toEqual({ status: 'enabled' });
        expect(JSON.stringify(response.data)).not.toContain(secret);
      });

      it('does not return the TOTP secret and recovery codes for a login that needs no additional provider', async () => {
        await reconfigureServer({ auth: { provider, solo: soloProvider, mfa: totp } });
        const user = await createUser({ solo: { id: 'solo-id' } });
        const secret = await enrollTotp(user);
        const response = await send('POST', '/users', { authData: { solo: { id: 'solo-id' } } });
        expect(response.data.sessionToken).toMatch(/^r:/);
        expect(response.data.authData.mfa).toEqual({ status: 'enabled' });
        expect(JSON.stringify(response.data)).not.toContain(secret);
      });

      it('does not return the code of a pending SMS enrollment', async () => {
        let code;
        const sms = {
          enabled: true,
          options: ['SMS'],
          sendSMS: token => {
            code = token;
          },
          digits: 6,
          period: 30,
        };
        await reconfigureServer({ auth: { provider, mfa: sms } });
        const user = await createUser();
        await send(
          'PUT',
          `/users/${user.objectId}`,
          { authData: { mfa: { mobile: '+15555550100' } } },
          session(user)
        );
        expect(code).toMatch(/^\d{6}$/);
        const response = await send('POST', '/users', login);
        expect(response.data.sessionToken).toMatch(/^r:/);
        expect(response.data.authData.mfa).toEqual({ status: 'disabled' });
      });
    });
  });

  describe('(GHSA-f92h-3w9f-hg55) LiveQuery sends auth data that an auth adapter hides to a subscription of the user itself', () => {
    const OTPAuth = require('otpauth');
    const { sleep } = require('../lib/TestUtils');
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    const master = { 'X-Parse-Master-Key': 'test' };
    const totpOptions = { algorithm: 'SHA1', digits: 6, period: 30 };
    // Stores a secret that a read does not return
    const hidden = {
      validateAppId: () => Promise.resolve(),
      validateAuthData: () => Promise.resolve(),
      afterFind: authData => ({ id: authData.id }),
    };
    // The auth data as a read returns it to the user
    const readable = { hidden: { id: 'id' }, mfa: { status: 'enabled' } };
    let liveQueryServer;
    let clients;

    const send = (method, path, body, extraHeaders = {}) =>
      request({
        method,
        url: `${Parse.serverURL}${path}`,
        headers: { ...headers, ...extraHeaders },
        body: JSON.stringify(body),
      });
    const session = user => ({ 'X-Parse-Session-Token': user.sessionToken });
    const update = (user, body, extraHeaders = session(user)) =>
      send('PUT', `/users/${user.objectId}`, body, extraHeaders);

    beforeEach(() => {
      clients = [];
    });

    afterEach(async () => {
      await Promise.all(clients.map(client => client.close()));
    });

    async function setup(options = {}) {
      const server = await reconfigureServer({
        auth: { hidden, mfa: { enabled: true, options: ['TOTP'], ...totpOptions } },
        liveQuery: { classNames: ['_User'] },
        startLiveQueryServer: true,
        verbose: false,
        silent: true,
        ...options,
      });
      liveQueryServer = server.liveQueryServer;
      const { data: user } = await send('POST', '/users', {
        username: 'user',
        password: 'password',
        phone: '555-0100',
      });
      return user;
    }

    const linkProvider = user =>
      update(user, { authData: { hidden: { id: 'id', secret: 'hidden-secret' } } });

    // Enables MFA and returns the values that a read does not return
    async function enableMfa(user) {
      const secret = new OTPAuth.Secret();
      const token = new OTPAuth.TOTP({ ...totpOptions, secret }).generate();
      const { data } = await update(user, { authData: { mfa: { secret: secret.base32, token } } });
      return [secret.base32, ...data.authDataResponse.mfa.recovery.split(', '), 'hidden-secret'];
    }

    // A user with a linked provider and MFA
    async function setupWithAuthData(options) {
      const user = await setup(options);
      await linkProvider(user);
      return { user, secrets: await enableMfa(user) };
    }

    // Subscribes to the user with a session token, or with the master key
    async function subscribe(
      user,
      sessionToken,
      { masterKey, query, subscribeToken = sessionToken } = {}
    ) {
      const client = new Parse.LiveQueryClient({
        applicationId: Parse.applicationId,
        serverURL: 'ws://localhost:8378',
        javascriptKey: 'test',
        masterKey,
        sessionToken,
      });
      clients.push(client);
      client.open();
      const subscription = client.subscribe(
        query || new Parse.Query(Parse.User).equalTo('objectId', user.objectId),
        subscribeToken
      );
      await new Promise(resolve => subscription.on('open', resolve));
      return subscription;
    }

    // Resolves with the next event of the subscription
    const nextEvent = subscription =>
      new Promise(resolve => {
        for (const event of ['create', 'update', 'enter', 'leave', 'delete']) {
          // An event without an original object passes the response instead
          subscription.on(event, (object, original) =>
            resolve({
              event,
              object: object.toJSON(),
              original: original instanceof Parse.Object ? original.toJSON() : undefined,
            })
          );
        }
      });

    const expectNoSecrets = (event, secrets) => {
      const text = JSON.stringify(event);
      for (const secret of secrets) {
        expect(text).not.toContain(secret);
      }
    };

    const until = async condition => {
      while (!condition()) {
        await sleep(10);
      }
    };

    it('sends the auth data that the user can read when the user links a provider and enables MFA', async () => {
      const user = await setup();
      const { data: otherSession } = await send('POST', '/login', {
        username: 'user',
        password: 'password',
      });
      const subscription = await subscribe(user, otherSession.sessionToken);
      const linked = nextEvent(subscription);
      await linkProvider(user);
      const linkEvent = await linked;
      expect(linkEvent.object.authData).toEqual({ hidden: { id: 'id' } });
      expectNoSecrets(linkEvent, ['hidden-secret']);
      const enabled = nextEvent(subscription);
      const secrets = await enableMfa(user);
      const event = await enabled;
      expect(event.event).toBe('update');
      expect(event.object.authData).toEqual(readable);
      expect(event.original.authData).toBeUndefined();
      expectNoSecrets(event, secrets);
    });

    it('sends the auth data that the user can read when the user is saved with the master key', async () => {
      const { user, secrets } = await setupWithAuthData();
      const subscription = await subscribe(user, user.sessionToken);
      const next = nextEvent(subscription);
      await update(user, { phone: '555-0101' }, master);
      const event = await next;
      expect(event.event).toBe('update');
      expect(event.object.phone).toBe('555-0101');
      expect(event.object.authData).toEqual(readable);
      expect(event.original.authData).toBeUndefined();
      expectNoSecrets(event, secrets);
    });

    it('sends the auth data that the user can read when triggers are exempt from protected fields', async () => {
      const { user, secrets } = await setupWithAuthData({ protectedFieldsTriggerExempt: true });
      const subscription = await subscribe(user, user.sessionToken);
      const next = nextEvent(subscription);
      await update(user, { phone: '555-0101' });
      const event = await next;
      expect(event.object.authData).toEqual(readable);
      expect(event.original.authData).toBeUndefined();
      expectNoSecrets(event, secrets);
    });

    it('sends the auth data that the user can read when a request with auth data matches the user', async () => {
      const { user, secrets } = await setupWithAuthData();
      const subscription = await subscribe(user, user.sessionToken);
      const next = nextEvent(subscription);
      const response = await send(
        'POST',
        '/users',
        { authData: { hidden: { id: 'id' }, mfa: {} } },
        session(user)
      );
      expect(response.data.objectId).toBe(user.objectId);
      const event = await next;
      expect(event.event).toBe('create');
      expect(event.object.authData).toEqual(readable);
      expectNoSecrets(event, secrets);
    });

    it('sends the auth data that the user can read when the user updates itself', async () => {
      const { user, secrets } = await setupWithAuthData();
      const subscription = await subscribe(user, user.sessionToken);
      const next = nextEvent(subscription);
      await update(user, { phone: '555-0101' });
      const event = await next;
      expect(event.object.authData).toEqual(readable);
      expectNoSecrets(event, secrets);
    });

    for (const [type, phone] of [
      ['enter', '555-0101'],
      ['leave', '555-0100'],
    ]) {
      it(`sends the auth data that the user can read when the user ${type}s a subscription`, async () => {
        const { user, secrets } = await setupWithAuthData();
        const query = new Parse.Query(Parse.User)
          .equalTo('objectId', user.objectId)
          .equalTo('phone', phone);
        const subscription = await subscribe(user, user.sessionToken, { query });
        const next = nextEvent(subscription);
        await update(user, { phone: '555-0101' }, master);
        const event = await next;
        expect(event.event).toBe(type);
        expect(event.object.phone).toBe('555-0101');
        expect(event.object.authData).toEqual(readable);
        expect(event.original.authData).toBeUndefined();
        expectNoSecrets(event, secrets);
      });
    }

    it('sends the auth data that the user can read to a subscription without a session token of its own', async () => {
      const { user, secrets } = await setupWithAuthData();
      const subscription = await subscribe(user, user.sessionToken, { subscribeToken: null });
      const next = nextEvent(subscription);
      await update(user, { phone: '555-0101' }, master);
      const event = await next;
      expect(event.object.authData).toEqual(readable);
      expect(event.original.authData).toBeUndefined();
      expectNoSecrets(event, secrets);
    });

    for (const op of ['get', 'find']) {
      it(`sends the auth data that the user can read when only the ${op} permission of the user class is granted`, async () => {
        const { user, secrets } = await setupWithAuthData();
        // A query for only the object ID is a get
        const query =
          op === 'get'
            ? new Parse.Query(Parse.User).equalTo('objectId', user.objectId)
            : new Parse.Query(Parse.User).equalTo('username', 'user');
        const subscription = await subscribe(user, user.sessionToken, { query });
        const access = { '*': true };
        const classLevelPermissions = { get: {}, find: {}, create: access, update: access };
        classLevelPermissions[op] = access;
        await send('PUT', '/schemas/_User', { classLevelPermissions }, master);
        const next = nextEvent(subscription);
        await update(user, { phone: '555-0101' }, master);
        const event = await next;
        expect(event.object.authData).toEqual(readable);
        expectNoSecrets(event, secrets);
      });
    }

    it('sends the auth data that the user can read when an afterEvent trigger is set', async () => {
      const { user, secrets } = await setupWithAuthData();
      Parse.Cloud.afterLiveQueryEvent('_User', () => {});
      const subscription = await subscribe(user, user.sessionToken);
      const next = nextEvent(subscription);
      await update(user, { phone: '555-0101' }, master);
      const event = await next;
      expect(event.object.authData).toEqual(readable);
      expect(event.original.authData).toBeUndefined();
      expectNoSecrets(event, secrets);
    });

    it('passes the user of the subscription to the auth adapter', async () => {
      // Returns a value of the user of the request
      const provider = {
        validateAppId: () => Promise.resolve(),
        validateAuthData: () => Promise.resolve(),
        afterFind: (authData, options, req) => ({
          id: authData.id,
          username: req.user?.get('username'),
        }),
      };
      const user = await setup({ auth: { provider } });
      await update(user, { authData: { provider: { id: 'id' } } });
      const subscription = await subscribe(user, user.sessionToken);
      const next = nextEvent(subscription);
      await update(user, { phone: '555-0101' }, master);
      const event = await next;
      expect(event.object.authData).toEqual({ provider: { id: 'id', username: 'user' } });
    });

    it('sends no auth data when the user is deleted with the master key', async () => {
      const { user, secrets } = await setupWithAuthData();
      const subscription = await subscribe(user, user.sessionToken);
      const next = nextEvent(subscription);
      await send('DELETE', `/users/${user.objectId}`, undefined, master);
      const event = await next;
      expect(event.event).toBe('delete');
      expect(event.object.authData).toBeUndefined();
      expectNoSecrets(event, secrets);
    });

    it('sends no auth data when the user loses read access to itself', async () => {
      const { user, secrets } = await setupWithAuthData();
      const subscription = await subscribe(user, user.sessionToken);
      const next = nextEvent(subscription);
      await update(user, { ACL: {} }, master);
      const event = await next;
      expect(event.event).toBe('leave');
      expect(event.object.authData).toBeUndefined();
      expect(event.original.authData).toBeUndefined();
      expectNoSecrets(event, secrets);
    });

    it('sends no auth data when the auth data cannot be read', async () => {
      const { user, secrets } = await setupWithAuthData();
      const subscriptions = [
        await subscribe(user, user.sessionToken),
        await subscribe(user, user.sessionToken),
      ];
      // Only the first read fails
      const readAuthData = liveQueryServer._readAuthData.bind(liveQueryServer);
      let reads = 0;
      spyOn(liveQueryServer, '_readAuthData').and.callFake((...args) =>
        reads++ ? readAuthData(...args) : Promise.reject(new Error('read failed'))
      );
      const logger = require('../lib/logger').default;
      const logError = spyOn(logger, 'error').and.callThrough();
      const failed = subscriptions.map(nextEvent);
      await update(user, { phone: '555-0101' }, master);
      for (const event of await Promise.all(failed)) {
        expect(event.object.phone).toBe('555-0101');
        expect(event.object.authData).toBeUndefined();
        expect(event.original.authData).toBeUndefined();
        expectNoSecrets(event, secrets);
      }
      const logged = logError.calls.allArgs().filter(([message]) => /read failed/.test(message));
      expect(logged.length).toBe(1);
      expect(liveQueryServer.authDataQueue.size).toBe(0);
      const read = subscriptions.map(nextEvent);
      await update(user, { phone: '555-0102' }, master);
      for (const event of await Promise.all(read)) {
        expect(event.object.authData).toEqual(readable);
      }
    });

    it('sends no auth data to a subscription that is not of the user itself', async () => {
      const { user, secrets } = await setupWithAuthData();
      await update(user, {
        ACL: { '*': { read: true }, [user.objectId]: { read: true, write: true } },
      });
      const { data: otherUser } = await send('POST', '/users', {
        username: 'other',
        password: 'password',
      });
      const subscriptions = [
        await subscribe(user, user.sessionToken),
        await subscribe(user, otherUser.sessionToken),
        // The session token of the subscription takes precedence
        await subscribe(user, user.sessionToken, { subscribeToken: otherUser.sessionToken }),
        await subscribe(user),
      ];
      const next = subscriptions.map(nextEvent);
      await update(user, { phone: '555-0101' }, master);
      const [own, ...others] = await Promise.all(next);
      expect(own.object.authData).toEqual(readable);
      for (const other of others) {
        expect(other.object.phone).toBe('555-0101');
        expect(other.object.authData).toBeUndefined();
        expect(other.original.authData).toBeUndefined();
        expectNoSecrets(other, secrets);
      }
    });

    it('sends no auth data when an afterEvent trigger removes it', async () => {
      const { user } = await setupWithAuthData();
      Parse.Cloud.afterLiveQueryEvent('_User', req => {
        req.object.unset('authData');
      });
      const subscription = await subscribe(user, user.sessionToken);
      const next = nextEvent(subscription);
      await update(user, { phone: '555-0101' });
      const event = await next;
      expect(event.object.phone).toBe('555-0101');
      expect(event.object.authData).toBeUndefined();
    });

    it('sends the stored auth data to a subscription with the master key', async () => {
      const { user, secrets } = await setupWithAuthData({
        liveQueryServerOptions: { keyPairs: { masterKey: 'test', javascriptKey: 'test' } },
      });
      const subscription = await subscribe(user, undefined, { masterKey: Parse.masterKey });
      const next = nextEvent(subscription);
      await update(user, { phone: '555-0101' }, master);
      const event = await next;
      expect(event.object.authData.mfa.secret).toBe(secrets[0]);
      expect(event.original.authData.mfa.secret).toBe(secrets[0]);
    });

    it('sends a field named authData of another class', async () => {
      await setup({ liveQuery: { classNames: ['TestObject'] } });
      const subscription = await subscribe(undefined, undefined, {
        query: new Parse.Query('TestObject'),
      });
      const next = nextEvent(subscription);
      await new Parse.Object('TestObject').save({ authData: { provider: { id: 'id' } } });
      const event = await next;
      expect(event.object.authData).toEqual({ provider: { id: 'id' } });
    });

    it('reads the auth data once for an event that several subscriptions of the user receive', async () => {
      const { user } = await setupWithAuthData();
      const subscriptions = [
        await subscribe(user, user.sessionToken),
        await subscribe(user, user.sessionToken),
        await subscribe(user, user.sessionToken, {
          query: new Parse.Query(Parse.User).equalTo('username', 'user'),
        }),
      ];
      const read = spyOn(liveQueryServer, '_readAuthData').and.callThrough();
      const updated = subscriptions.map(nextEvent);
      await update(user, { phone: '555-0101' }, master);
      for (const event of await Promise.all(updated)) {
        expect(event.object.authData).toEqual(readable);
      }
      expect(read).toHaveBeenCalledTimes(1);
      read.calls.reset();
      const deleted = subscriptions.map(nextEvent);
      await send('DELETE', `/users/${user.objectId}`, undefined, master);
      await Promise.all(deleted);
      expect(read).toHaveBeenCalledTimes(1);
    });

    it('sends the events of a user in the order of the saves', async () => {
      const { user } = await setupWithAuthData();
      const subscription = await subscribe(user, user.sessionToken);
      const phones = [];
      subscription.on('update', object => phones.push(object.get('phone')));
      // A read waits for the gate that is closed when the read starts
      let gate;
      const close = () => {
        let open;
        gate = new Promise(resolve => (open = resolve));
        return open;
      };
      const readAuthData = liveQueryServer._readAuthData.bind(liveQueryServer);
      const read = spyOn(liveQueryServer, '_readAuthData').and.callFake(async (...args) => {
        await gate;
        return readAuthData(...args);
      });
      // The first read waits, a second read that starts now would not wait
      const openFirst = close();
      await update(user, { phone: '555-0101' }, master);
      await until(() => read.calls.count() === 1);
      gate = undefined;
      await update(user, { phone: '555-0102' }, master);
      await sleep(100);
      expect(phones).toEqual([]);
      // The second read waits, a third read that starts now would not wait
      const openSecond = close();
      openFirst();
      await until(() => phones.length >= 1 && read.calls.count() === 2);
      gate = undefined;
      await update(user, { phone: '555-0103' }, master);
      await sleep(100);
      expect(phones).toEqual(['555-0101']);
      openSecond();
      await until(() => phones.length >= 3);
      expect(phones).toEqual(['555-0101', '555-0102', '555-0103']);
      expect(liveQueryServer.authDataQueue.size).toBe(0);
    });

    it('sends an event without auth data after a pending event of the user', async () => {
      const { user } = await setupWithAuthData();
      Parse.Cloud.afterLiveQueryEvent('_User', req => {
        if (req.object.get('phone') === '555-0102') {
          req.object.unset('authData');
        }
      });
      const subscription = await subscribe(user, user.sessionToken);
      const phones = [];
      subscription.on('update', object => phones.push(object.get('phone')));
      // The read for the first event waits
      let open;
      const gate = new Promise(resolve => (open = resolve));
      const readAuthData = liveQueryServer._readAuthData.bind(liveQueryServer);
      const read = spyOn(liveQueryServer, '_readAuthData').and.callFake(async (...args) => {
        await gate;
        return readAuthData(...args);
      });
      await update(user, { phone: '555-0101' }, master);
      await until(() => read.calls.count() === 1);
      await update(user, { phone: '555-0102' }, master);
      await sleep(100);
      expect(phones).toEqual([]);
      open();
      await until(() => phones.length >= 2);
      expect(phones).toEqual(['555-0101', '555-0102']);
    });

    it('reads the auth data with the primary read preference', async () => {
      const { user } = await setupWithAuthData();
      const subscription = await subscribe(user, user.sessionToken);
      const find = spyOn(Config.get('test').database.adapter, 'find').and.callThrough();
      const next = nextEvent(subscription);
      await update(user, { phone: '555-0101' }, master);
      await next;
      const primaryReads = find.calls
        .allArgs()
        .filter(
          ([className, , , options]) =>
            className === '_User' && options.readPreference === 'PRIMARY'
        );
      expect(primaryReads.length).toBe(1);
    });

    it('does not run the find triggers of the user class to read the auth data', async () => {
      const { user } = await setupWithAuthData();
      const subscription = await subscribe(user, user.sessionToken);
      const beforeFind = jasmine.createSpy('beforeFind');
      const afterFind = jasmine.createSpy('afterFind').and.callFake(req => req.objects);
      Parse.Cloud.beforeFind(Parse.User, beforeFind);
      Parse.Cloud.afterFind(Parse.User, afterFind);
      const next = nextEvent(subscription);
      await update(user, { phone: '555-0101' }, master);
      const event = await next;
      expect(event.object.authData).toEqual(readable);
      expect(beforeFind).not.toHaveBeenCalled();
      expect(afterFind).not.toHaveBeenCalled();
    });
  });

  describe('(GHSA-9v83-v857-2xf8) Query and LiveQuery subscription constraints on the session token and auth data of a user', () => {
    const { sleep } = require('../lib/TestUtils');
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    const master = { 'X-Parse-Master-Key': 'test' };
    const maintenance = { 'X-Parse-Maintenance-Key': 'testing' };
    // A read returns the stored auth data to the user
    const provider = {
      validateAppId: () => Promise.resolve(),
      validateAuthData: () => Promise.resolve(),
    };
    const authData = { provider: { id: 'id', access_token: 'access-token' } };
    const sessionToken = 'r:0123456789abcdef0123456789abcdef';
    const wheres = [
      { sessionToken },
      { sessionToken: { $regex: '^r:a' } },
      { sessionToken: { $gte: 'r:8' } },
      { sessionToken: { $exists: true } },
      { authData: { $exists: true } },
      { 'authData.provider.access_token': { $regex: '^a' } },
      { 'authData.anonymous.id': { $lt: '8' } },
      { $or: [{ username: 'user' }, { sessionToken: { $regex: '^r:a' } }] },
      { $and: [{ username: 'user' }, { 'authData.provider.id': 'id' }] },
      { $nor: [{ sessionToken: { $regex: '^r:a' } }] },
      { $or: [{ $and: [{ $nor: [{ 'authData.provider.id': 'id' }] }] }] },
    ];

    const send = (method, path, body, extraHeaders = {}) =>
      request({
        method,
        url: `${Parse.serverURL}${path}`,
        headers: { ...headers, ...extraHeaders },
        body: JSON.stringify(body),
      });
    const session = user => ({ 'X-Parse-Session-Token': user.sessionToken });

    // Signs up a user that everyone can read
    const signUp = async (username = 'user', body = {}) => {
      const { data } = await send('POST', '/users', {
        username,
        password: 'password',
        ACL: { '*': { read: true } },
        ...body,
      });
      return data;
    };

    describe('query', () => {
      const denied = { code: Parse.Error.OPERATION_FORBIDDEN, error: 'Permission denied' };
      const orders = [
        'sessionToken',
        '-sessionToken',
        'authData',
        'authData.provider.access_token',
        '-authData.provider.id',
        'username,authData.provider.access_token',
      ];
      const gqlPort = 13397;
      let httpServer;

      afterEach(async () => {
        if (httpServer) {
          await new Promise(resolve => httpServer.close(resolve));
          httpServer = null;
        }
      });

      const setup = (options = {}) =>
        reconfigureServer({ auth: { provider }, verbose: false, silent: true, ...options });

      // The answer to a query, also when it is rejected
      const find = async (params, extraHeaders = {}, path = '/users') => {
        const qs = {};
        for (const [key, value] of Object.entries(params)) {
          qs[key] = typeof value === 'string' ? value : JSON.stringify(value);
        }
        const response = await request({
          method: 'GET',
          url: `${Parse.serverURL}${path}`,
          headers: { ...headers, ...extraHeaders },
          qs,
        }).catch(error => error);
        return response.data;
      };

      // Each constraint and each sort key, combined with the given constraint and parameters
      async function expectRejected(
        extraHeaders = {},
        constraint = {},
        path = '/users',
        params = {}
      ) {
        for (const where of wheres) {
          expect(await find({ ...params, where: { ...constraint, ...where } }, extraHeaders, path))
            .withContext(JSON.stringify(where))
            .toEqual(denied);
        }
        for (const order of orders) {
          expect(await find({ ...params, where: constraint, order }, extraHeaders, path))
            .withContext(order)
            .toEqual(denied);
        }
      }

      it('rejects a query of another user that depends on the session token or the auth data of a user', async () => {
        await setup();
        await signUp('user', { authData });
        const other = await signUp('other');
        await expectRejected(session(other));
      });

      it('rejects a query without a session that depends on the session token or the auth data of a user', async () => {
        await setup();
        await signUp('user', { authData });
        await expectRejected();
        await expectRejected({}, {}, '/classes/_User');
      });

      it('rejects a query of the user itself that depends on its session token or auth data', async () => {
        await setup();
        const user = await signUp('user', { authData });
        await expectRejected(session(user));
        // No protected fields apply to the user's own object
        await expectRejected(session(user), { objectId: user.objectId });
      });

      it('rejects a query that depends on the session token or the auth data of a user when the class has no protected fields', async () => {
        await setup({ protectedFields: { _User: { '*': [] } }, protectedFieldsOwnerExempt: false });
        await expectRejected();
      });

      it('rejects a count that depends on the session token or the auth data of a user', async () => {
        await setup();
        await expectRejected({}, {}, '/users', { limit: '0', count: '1' });
      });

      it('rejects a query of another class with a subquery that depends on the session token or the auth data of a user', async () => {
        await setup();
        for (const where of wheres) {
          const query = { className: '_User', where };
          const subqueries = [
            { author: { $inQuery: query } },
            { author: { $notInQuery: query } },
            { title: { $select: { query, key: 'username' } } },
            { title: { $dontSelect: { query, key: 'username' } } },
          ];
          for (const subquery of subqueries) {
            expect(await find({ where: subquery }, {}, '/classes/Post'))
              .withContext(JSON.stringify(subquery))
              .toEqual(denied);
          }
        }
      });

      it('rejects a query that is redirected to the user class', async () => {
        await setup();
        for (const path of ['/roles', '/classes/_Role']) {
          await expectRejected({}, {}, path, { redirectClassNameForKey: 'users' });
        }
      });

      it('rejects a query in a batch request that depends on the session token or the auth data of a user', async () => {
        await setup();
        const bodies = [...wheres.map(where => ({ where })), ...orders.map(order => ({ order }))];
        const requests = bodies.map(body => ({ method: 'GET', path: '/1/users', body }));
        const { data } = await send('POST', '/batch', { requests });
        expect(data).toEqual(bodies.map(() => ({ error: denied })));
      });

      it('rejects a GraphQL query of users that depends on the auth data of a user', async () => {
        const server = await setup();
        const app = express();
        httpServer = http.createServer(app);
        app.use('/parse', server.app);
        new ParseGraphQLServer(server, { graphQLPath: '/graphql' }).applyGraphQL(app);
        await new Promise(resolve => httpServer.listen({ port: gqlPort }, resolve));
        await signUp('user', { authData });
        const users = async args => {
          const response = await fetch(`http://localhost:${gqlPort}/graphql`, {
            method: 'POST',
            headers: {
              'X-Parse-Application-Id': 'test',
              'X-Parse-Javascript-Key': 'test',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              query: `query { users(${args}) { edges { node { objectId } } } }`,
            }),
          });
          return response.json();
        };
        const queries = [
          'where: { authData: { equalTo: { key: "provider.access_token", value: "access-token" } } }',
          'where: { authData: { greaterThan: { key: "provider.access_token", value: "a" } } }',
          'where: { authData: { exists: true } }',
          'order: [authData_ASC]',
        ];
        for (const query of queries) {
          const { errors = [] } = await users(query);
          expect(errors.map(({ message }) => message))
            .withContext(query)
            .toEqual(['Permission denied']);
        }
      });

      it('rejects a query in Cloud Code with the session of a user that depends on the auth data of a user', async () => {
        await setup();
        const user = await signUp('user', { authData });
        Parse.Cloud.define('countByAuthData', async ({ params }) => {
          const query = new Parse.Query(Parse.User).equalTo('authData.provider.id', 'id');
          return (await query.find(params)).length;
        });
        const run = params =>
          send('POST', '/functions/countByAuthData', params, session(user)).catch(error => error);
        expect((await run({ sessionToken: user.sessionToken })).data).toEqual(denied);
        expect((await run({ useMasterKey: true })).data).toEqual({ result: 1 });
      });

      it('rejects a query of users when a beforeFind trigger adds a constraint on the auth data of a user', async () => {
        await setup();
        await signUp();
        Parse.Cloud.beforeFind(Parse.User, ({ query }) => {
          query.doesNotExist('authData.anonymous');
        });
        expect(await find({ where: { username: 'user' } })).toEqual(denied);
        const { results } = await find({ where: { username: 'user' } }, master);
        expect(results.length).toBe(1);
      });

      it('rejects a query that depends on a protected field of a user', async () => {
        await setup({ protectedFields: { _User: { '*': ['phone'] } } });
        expect(await find({ where: { phone: '555-0100' } })).toEqual(denied);
        expect(await find({ order: 'phone' })).toEqual(denied);
      });

      it('finds a user by its auth data with the master key, the read-only master key and the maintenance key', async () => {
        await setup();
        const user = await signUp('user', { authData });
        for (const key of [master, { 'X-Parse-Master-Key': 'read-only-test' }, maintenance]) {
          const { results } = await find(
            {
              where: { 'authData.provider.access_token': 'access-token' },
              order: 'authData.provider.access_token',
            },
            key
          );
          expect(results.map(({ objectId }) => objectId)).toEqual([user.objectId]);
          expect(results[0].authData).toEqual(authData);
          expect(await find({ where: { sessionToken }, order: 'sessionToken' }, key)).toEqual({
            results: [],
          });
        }
      });

      it('finds the user of a login with auth data', async () => {
        await setup();
        const user = await signUp('user', { authData });
        const { data } = await send('POST', '/users', { authData });
        expect(data.objectId).toBe(user.objectId);
      });

      it('returns a user without session token and auth data to a query that depends on other fields', async () => {
        await setup();
        const user = await signUp('user', { authData });
        const { results } = await find({ where: { username: 'user' }, order: 'username' });
        expect(results.map(({ objectId }) => objectId)).toEqual([user.objectId]);
        expect(results[0].sessionToken).toBeUndefined();
        expect(results[0].authData).toBeUndefined();
      });

      it('does not match the key of a subquery against the auth data of a user', async () => {
        await setup();
        await signUp('user', { authData });
        await send('POST', '/classes/Post', { title: 'id' });
        const query = { className: '_User', where: { username: 'user' } };
        const where = { title: { $select: { query, key: 'authData.provider.id' } } };
        // Without the master key the subquery returns no auth data
        const { results = [] } = await find({ where }, {}, '/classes/Post');
        expect(results).toEqual([]);
        expect((await find({ where }, master, '/classes/Post')).results.length).toBe(1);
      });

      it('accepts a query of another class that depends on fields with these names', async () => {
        await setup();
        const object = { sessionToken, authData };
        await send('POST', '/classes/TestObject', object);
        const { results } = await find(
          {
            where: { sessionToken, 'authData.provider.id': 'id' },
            order: 'sessionToken,authData.provider.access_token',
          },
          {},
          '/classes/TestObject'
        );
        expect(results).toEqual([jasmine.objectContaining(object)]);
      });
    });

    describe('LiveQuery subscription', () => {
      const permissionDenied = jasmine.objectContaining({
        code: Parse.Error.OPERATION_FORBIDDEN,
        message: 'Permission denied',
      });
      const masterKeyClients = {
        liveQueryServerOptions: { keyPairs: { masterKey: 'test', javascriptKey: 'test' } },
      };
      const watches = [
        ['sessionToken'],
        ['authData'],
        ['authData.provider'],
        ['username', 'authData'],
      ];
      let clients;
      let sockets;
      // The events of each subscription, also of a rejected one
      let subscriptions;

      beforeEach(() => {
        clients = [];
        sockets = [];
        subscriptions = [];
      });

      afterEach(async () => {
        await Promise.all(clients.map(client => client.close()));
        for (const socket of sockets) {
          if (socket.readyState !== ws.CLOSED) {
            await new Promise(resolve => {
              socket.once('close', resolve);
              socket.close();
            });
          }
        }
      });

      const setup = (options = {}) =>
        reconfigureServer({
          auth: { provider },
          liveQuery: { classNames: ['_User', 'TestObject'] },
          startLiveQueryServer: true,
          verbose: false,
          silent: true,
          ...options,
        });

      const connect = (options = {}) => {
        const client = new Parse.LiveQueryClient({
          applicationId: Parse.applicationId,
          serverURL: 'ws://localhost:8378',
          javascriptKey: 'test',
          ...options,
        });
        clients.push(client);
        client.open();
        return client;
      };

      // Resolves with the events of the subscription, or rejects with the error of the server
      async function subscribe(client, { where = {}, watch, className = '_User' } = {}) {
        const query = new Parse.Query(className);
        query.withJSON({ where });
        if (watch) {
          query.watch(...watch);
        }
        const subscription = client.subscribe(query, client.sessionToken);
        const events = [];
        subscriptions.push(events);
        for (const event of ['create', 'update', 'enter', 'leave', 'delete']) {
          subscription.on(event, object => events.push({ event, object: object.toJSON() }));
        }
        await subscription.subscribePromise;
        return events;
      }

      const until = async condition => {
        for (let i = 0; !condition(); i++) {
          if (i === 500) {
            throw new Error('Timed out');
          }
          await sleep(10);
        }
      };

      // Waits for an event of the subscription, then for events that the server sends late
      const sent = async events => {
        await until(() => events.length > 0);
        await sleep(500);
      };

      // The events of all subscriptions except the given one
      const eventsOfOthers = events => subscriptions.filter(other => other !== events).flat();

      // Each constraint and each watched field, combined with the given constraint
      async function expectRejected(client, constraint = {}, watchError = permissionDenied) {
        for (const where of wheres) {
          await expectAsync(subscribe(client, { where: { ...constraint, ...where } }))
            .withContext(JSON.stringify(where))
            .toBeRejectedWith(permissionDenied);
        }
        for (const watch of watches) {
          await expectAsync(subscribe(client, { where: constraint, watch }))
            .withContext(JSON.stringify(watch))
            .toBeRejectedWith(watchError);
        }
      }

      it('rejects a subscription of another user that depends on the session token or the auth data of a user', async () => {
        await setup();
        const other = await signUp('other');
        await expectRejected(connect({ sessionToken: other.sessionToken }));
      });

      it('rejects a subscription without a session that depends on the session token or the auth data of a user', async () => {
        await setup();
        await expectRejected(connect());
      });

      it('rejects a subscription of the user itself that depends on its session token or auth data', async () => {
        await setup();
        const user = await signUp();
        const client = connect({ sessionToken: user.sessionToken });
        await expectRejected(client);
        // No protected fields apply to the user's own object
        await expectRejected(client, { objectId: user.objectId });
      });

      it('rejects a subscription that depends on the session token or the auth data of a user when the class has no protected fields', async () => {
        await setup({ protectedFields: { _User: { '*': [] } }, protectedFieldsOwnerExempt: false });
        await expectRejected(connect());
      });

      it('rejects a subscription that depends on the session token or the auth data of a user when the class has a beforeSubscribe trigger', async () => {
        await setup();
        Parse.Cloud.beforeSubscribe(Parse.User, () => {});
        // A subscription with a watch list fails when the class has this trigger
        await expectRejected(connect(), {}, jasmine.anything());
      });

      it('rejects a subscription that depends on a protected field of a user', async () => {
        await setup({ protectedFields: { _User: { '*': ['phone'] } } });
        const client = connect();
        await expectAsync(subscribe(client, { where: { phone: '555-0100' } })).toBeRejectedWith(
          permissionDenied
        );
        await expectAsync(subscribe(client, { watch: ['phone'] })).toBeRejectedWith(
          permissionDenied
        );
      });

      it('sends no event to a rejected subscription', async () => {
        await setup();
        const client = connect();
        await expectRejected(client);
        const events = await subscribe(client);
        await signUp('user', { authData });
        await sent(events);
        expect(events.map(({ event }) => event)).toEqual(['create']);
        expect(eventsOfOthers(events)).toEqual([]);
      });

      it('rejects an update of a subscription to a constraint on the session token or the auth data of a user', async () => {
        await setup();
        const socket = new ws('ws://localhost:8378/1');
        sockets.push(socket);
        const messages = [];
        socket.on('message', data => messages.push(JSON.parse(data.toString())));
        await new Promise((resolve, reject) => {
          socket.on('open', resolve);
          socket.on('error', reject);
        });
        const received = async (op, requestId) => {
          const matches = message => message.op === op && message.requestId === requestId;
          await until(() => messages.some(matches));
          return messages.find(matches);
        };
        const subscribed = async requestId => {
          const query = { className: '_User', where: {} };
          socket.send(JSON.stringify({ op: 'subscribe', requestId, query }));
          await received('subscribed', requestId);
        };
        socket.send(JSON.stringify({ op: 'connect', applicationId: Parse.applicationId }));
        await received('connected');
        const queries = [
          { where: { sessionToken: { $exists: true } } },
          { where: { 'authData.provider.id': 'id' } },
          { where: {}, watch: ['sessionToken'] },
          { where: {}, watch: ['authData'] },
        ];
        for (const [index, query] of queries.entries()) {
          const requestId = index + 1;
          await subscribed(requestId);
          socket.send(
            JSON.stringify({ op: 'update', requestId, query: { className: '_User', ...query } })
          );
          expect(await received('error', requestId))
            .withContext(JSON.stringify(query))
            .toEqual(
              jasmine.objectContaining({
                code: Parse.Error.OPERATION_FORBIDDEN,
                error: 'Permission denied',
              })
            );
        }
        const requestId = queries.length + 1;
        await subscribed(requestId);
        await signUp('user', { authData });
        await received('create', requestId);
        await sleep(500);
        const created = messages.filter(message => message.op === 'create');
        expect(created.map(message => message.requestId)).toEqual([requestId]);
      });

      it('sends the event of a user to a subscription that depends on other fields', async () => {
        await setup();
        const events = await subscribe(connect(), {
          where: { username: 'user' },
          watch: ['username'],
        });
        const user = await signUp();
        await until(() => events.length > 0);
        expect(events.map(({ event }) => event)).toEqual(['create']);
        expect(events[0].object.objectId).toBe(user.objectId);
        expect(events[0].object.sessionToken).toBeUndefined();
      });

      it('accepts a subscription of another class that depends on fields with these names', async () => {
        await setup();
        const object = { sessionToken, authData };
        const events = await subscribe(connect(), {
          className: 'TestObject',
          where: { sessionToken, 'authData.provider.id': 'id' },
          watch: ['sessionToken', 'authData'],
        });
        await send('POST', '/classes/TestObject', object);
        await until(() => events.length > 0);
        expect(events.map(({ event }) => event)).toEqual(['create']);
        expect(events[0].object).toEqual(jasmine.objectContaining(object));
      });

      it('matches a subscription with the master key against the auth data of a user', async () => {
        await setup(masterKeyClients);
        const query = { where: { 'authData.provider.id': 'id' }, watch: ['authData'] };
        const events = await subscribe(connect({ masterKey: Parse.masterKey }), query);
        // The same subscription of a client without the master key
        await expectAsync(subscribe(connect(), query)).toBeRejectedWith(permissionDenied);
        const user = await signUp();
        await send('PUT', `/users/${user.objectId}`, { authData }, session(user));
        await sent(events);
        expect(events.map(({ event }) => event)).toEqual(['enter']);
        expect(events[0].object.authData).toEqual(authData);
        expect(eventsOfOthers(events)).toEqual([]);
      });
    });
  });

  describe('(GHSA-624f-w3fx-xh48) Object write with many keys', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    const increment = { __op: 'Increment', amount: 1 };
    // An object with the given number of keys
    const keys = (count, key, value) =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [key(i), value]));
    const nullKeys = count => keys(count, i => `f.k${i}`, null);
    const send = async (method, path, body, extraHeaders) => {
      const start = Date.now();
      const response = await request({
        method,
        url: `${Parse.serverURL}${path}`,
        headers: { ...headers, ...extraHeaders },
        body: JSON.stringify(body),
      }).catch(e => e);
      return { status: response.status, data: response.data, elapsed: Date.now() - start };
    };
    const create = async fields => (await send('POST', '/classes/Item', fields)).data.objectId;
    const setPermissions = async permissions => {
      const everyone = { '*': true };
      const schema = new Parse.Schema('Item');
      schema.setCLP({
        find: everyone,
        get: everyone,
        count: everyone,
        create: everyone,
        update: everyone,
        delete: everyone,
        addField: everyone,
        ...permissions,
      });
      await schema.update();
    };

    describe('request time', () => {
      // Creates the class, so that the time of its creation does not count
      beforeEach(async () => {
        await create({ f: {} });
      });

      it('creates an object with many dot notation keys in time when the class has a beforeSave trigger', async () => {
        let field;
        Parse.Cloud.beforeSave('Item', ({ object }) => {
          field = object.get('f');
        });
        const response = await send('POST', '/classes/Item', nullKeys(1500));
        expect(response.status).toBe(201);
        expect(response.elapsed).toBeLessThan(2000);
        expect(Object.keys(field).length).toBe(1500);
        expect(Object.values(field).every(value => value === null)).toBe(true);
      });

      it('reads the fields of an object with many dot notation keys in a beforeSave trigger in time', async () => {
        let elapsed;
        Parse.Cloud.beforeSave('Item', ({ object }) => {
          const start = Date.now();
          for (let i = 0; i < 200; i++) {
            object.get('f');
          }
          elapsed = Date.now() - start;
        });
        const response = await send('POST', '/classes/Item', nullKeys(1500));
        expect(response.status).toBe(201);
        expect(elapsed).toBeLessThan(2000);
      });

      it('creates an object with many dot notation keys in time when the class has an afterSave trigger', async () => {
        Parse.Cloud.afterSave('Item', () => {});
        const response = await send('POST', '/classes/Item', nullKeys(1500));
        expect(response.status).toBe(201);
        expect(response.elapsed).toBeLessThan(2000);
      });

      it('creates an object with many dot notation keys in time when LiveQuery is enabled for the class', async () => {
        await reconfigureServer({
          liveQuery: { classNames: ['Item'] },
          startLiveQueryServer: true,
          verbose: false,
          silent: true,
        });
        await create({ f: {} });
        const response = await send('POST', '/classes/Item', nullKeys(1500));
        expect(response.status).toBe(201);
        expect(response.elapsed).toBeLessThan(2000);
      });

      it('updates an object with many dot notation operations in time when the class has a beforeSave trigger', async () => {
        Parse.Cloud.beforeSave('Item', () => {});
        const objectId = await create({ f: { k0: 1 } });
        const response = await send(
          'PUT',
          `/classes/Item/${objectId}`,
          keys(1500, i => `f.k${i}`, increment)
        );
        expect(response.status).toBe(200);
        expect(response.elapsed).toBeLessThan(2000);
        const { data } = await send('GET', `/classes/Item/${objectId}`);
        expect(Object.keys(data.f).length).toBe(1500);
        expect(data.f.k0).toBe(2);
        expect(data.f.k1499).toBe(1);
      });

      it('updates an object with dot notation keys beneath a field that holds many keys in time', async () => {
        Parse.Cloud.beforeSave('Item', () => {});
        const objectId = await create({ f: keys(10000, i => `s${i}`, 1) });
        const response = await send('PUT', `/classes/Item/${objectId}`, nullKeys(200));
        expect(response.status).toBe(200);
        expect(response.elapsed).toBeLessThan(2000);
      });

      it_only_db('mongo')(
        'updates an object with dot notation operations beneath many fields in time when the class has an afterSave trigger',
        async () => {
          Parse.Cloud.afterSave('Item', () => {});
          const objectId = await create(keys(8000, i => `p${i}`, { n: 0 }));
          const response = await send(
            'PUT',
            `/classes/Item/${objectId}`,
            keys(8000, i => `p${i}.n`, increment)
          );
          expect(response.status).toBe(200);
          expect(response.elapsed).toBeLessThan(2000);
        }
      );

      it('creates an object with dot notation keys set to null and to values in time when the class has a beforeSave trigger', async () => {
        Parse.Cloud.beforeSave('Item', () => {});
        const response = await send('POST', '/classes/Item', {
          ...nullKeys(800),
          ...keys(800, i => `g.k${i}`, 1),
        });
        expect(response.status).toBe(201);
        expect(response.elapsed).toBeLessThan(2000);
      });

      it('signs up a user with many dot notation keys in time', async () => {
        await send('POST', '/users', { username: 'other', password: 'password' });
        const response = await send('POST', '/users', {
          username: 'user',
          password: 'password',
          ...nullKeys(1500),
        });
        expect(response.status).toBe(201);
        expect(response.elapsed).toBeLessThan(2000);
      });

      it('updates the email of a user with many dot notation keys in time', async () => {
        const user = await Parse.User.signUp('user', 'password');
        const response = await send(
          'PUT',
          `/users/${user.id}`,
          { email: 'user@example.com', ...nullKeys(1500) },
          { 'X-Parse-Session-Token': user.getSessionToken() }
        );
        expect(response.status).toBe(200);
        expect(response.elapsed).toBeLessThan(2000);
      });

      it('rejects a create without permission with many dot notation keys in time when the class has a beforeSave trigger', async () => {
        Parse.Cloud.beforeSave('Item', () => {});
        await setPermissions({ create: {} });
        const response = await send('POST', '/classes/Item', nullKeys(1500));
        expect(response.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
        expect(response.elapsed).toBeLessThan(2000);
      });

      for (const [name, value] of [
        ['null', null],
        ['a value', 1],
      ]) {
        it(`rejects dot notation keys set to ${name} beneath many new fields in time when the class allows no new fields`, async () => {
          Parse.Cloud.beforeSave('Item', () => {});
          await setPermissions({ addField: {} });
          const response = await send(
            'POST',
            '/classes/Item',
            keys(12000, i => `p${i}.k`, value)
          );
          expect(response.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
          expect(response.elapsed).toBeLessThan(2000);
        });
      }

      for (const [name, value] of [
        ['object', {}],
        ['array', []],
      ]) {
        it(`rejects many new ${name} fields in time when the class has a beforeSave trigger and allows no new fields`, async () => {
          Parse.Cloud.beforeSave('Item', () => {});
          await setPermissions({ addField: {} });
          const response = await send(
            'POST',
            '/classes/Item',
            keys(20000, i => `o${i}`, value)
          );
          expect(response.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
          expect(response.elapsed).toBeLessThan(2000);
        });
      }
    });

    describe('dot notation operation and value beneath the same field', () => {
      const orders = [
        ['the operation first', { 'f.n': increment, 'f.a': 1 }],
        ['the value first', { 'f.a': 1, 'f.n': increment }],
      ];
      // Creates an object and returns the field as a beforeSave trigger writes it and as stored
      const createWithTrigger = async body => {
        let written;
        Parse.Cloud.beforeSave('Item', ({ object }) => {
          written = object.toJSON().f;
        });
        const response = await send('POST', '/classes/Item', body);
        const { data } = await send('GET', `/classes/Item/${response.data.objectId}`);
        return { written, stored: data.f };
      };

      it('writes the result of an operation that precedes a value to the field of a new object when the class has a beforeSave trigger', async () => {
        const { stored } = await createWithTrigger({ 'f.n': increment, 'f.a': 1 });
        expect(stored).toEqual({ n: 1, a: 1 });
      });

      it('writes the result of an operation between values to the field of a new object when the class has a beforeSave trigger', async () => {
        const { stored } = await createWithTrigger({ 'f.a': 1, 'f.n': increment, 'f.c': 2 });
        expect(stored).toEqual({ a: 1, n: 1, c: 2 });
      });

      it('writes no value for a removal that follows a value to the field of a new object when the class has a beforeSave trigger', async () => {
        const { stored } = await createWithTrigger({ 'f.a': 1, 'f.n': { __op: 'Delete' } });
        expect(stored).toEqual({ a: 1 });
      });

      it('keeps the values around an operation with a numeric key in the field of a new object when the class has a beforeSave trigger', async () => {
        const { written } = await createWithTrigger({
          'f.total': 5,
          'f.0': increment,
          'f.label': 'x',
        });
        expect(written).toEqual({ total: 5, 0: 1, label: 'x' });
      });

      it('leaves an operation with a key that the SDK skips out of the field that a beforeSave trigger reads', async () => {
        await reconfigureServer({ requestKeywordDenylist: [] });
        let field;
        Parse.Cloud.beforeSave('Item', ({ object }) => {
          field = object.get('f');
        });
        await send('POST', '/classes/Item', { 'f.constructor.n': null, 'f.a': 1 });
        expect(Object.keys(field)).toEqual(['a']);
      });

      it('builds the ACL of a new object from the first dot notation key beneath it when the class has a beforeSave trigger', async () => {
        let acl;
        Parse.Cloud.beforeSave('Item', ({ object }) => {
          acl = object.getACL().toJSON();
        });
        await send('POST', '/classes/Item', {
          'ACL.*': { read: true },
          'ACL.role:admin': { write: true },
        });
        expect(acl).toEqual({ '*': { read: true } });
      });

      for (const [order, body] of orders) {
        it(`shows the field as written to a beforeSave trigger with ${order}`, async () => {
          let field;
          Parse.Cloud.beforeSave('Item', ({ object }) => {
            field = object.get('f');
          });
          const objectId = await create({ f: { n: 1 } });
          await send('PUT', `/classes/Item/${objectId}`, body);
          expect(field).toEqual({ n: 2, a: 1 });
        });

        it_only_db('postgres')(
          `writes the field with ${order} when the class has a beforeSave trigger`,
          async () => {
            Parse.Cloud.beforeSave('Item', () => {});
            const objectId = await create({ f: { n: 1 } });
            const response = await send('PUT', `/classes/Item/${objectId}`, body);
            expect(response.status).toBe(200);
            const { data } = await send('GET', `/classes/Item/${objectId}`);
            expect(data.f).toEqual({ n: 2, a: 1 });
          }
        );
      }

      it('shows the written field to an afterSave trigger with the value first', async () => {
        let field;
        Parse.Cloud.afterSave('Item', ({ object }) => {
          field = object.get('f');
        });
        const objectId = await create({ f: { n: 1 } });
        const response = await send('PUT', `/classes/Item/${objectId}`, orders[1][1]);
        expect(response.status).toBe(200);
        expect(response.data.f).toEqual({ n: 2, a: 1 });
        expect(field).toEqual({ n: 2, a: 1 });
        const { data } = await send('GET', `/classes/Item/${objectId}`);
        expect(data.f).toEqual({ n: 2, a: 1 });
      });
    });

    describe('trigger object', () => {
      const pointer = { __type: 'Pointer', className: 'Item', objectId: 'abc' };
      const stored = {
        f: { n: 1, list: [1, 2], deep: { m: 5 } },
        arr: [10, 20, 30],
        num: 7,
        g: { a: 1 },
        date: { __type: 'Date', iso: '2026-01-01T00:00:00.000Z' },
        other: pointer,
      };
      const bodies = {
        'null beneath a stored field': { 'f.a': null },
        'nulls beneath a stored field': { 'f.a': null, 'f.b': null, 'f.c': null },
        'operations beneath a stored field': { 'f.n': increment, 'f.q': increment },
        'delete beneath a stored field': { 'f.n': { __op: 'Delete' }, 'f.a': null },
        'array operations beneath a stored field': {
          'f.list': { __op: 'Add', objects: [3] },
          'f.tags': { __op: 'AddUnique', objects: ['a'] },
        },
        'null beneath a missing field': { 'h.a': null },
        'nulls beneath a missing field': { 'h.a': null, 'h.b': null, 'h.c': null },
        'nulls beneath missing nested fields': { 'h.a.b.c': null, 'h.a.b.d': null, 'h.a.e': null },
        'numeric keys beneath a missing field': { 'h.0': null, 'h.1': null, 'h.2': null },
        'numeric keys with a gap beneath a missing field': {
          'h.0': null,
          'h.3': null,
          'h.5': null,
        },
        'keys beneath a stored array': { 'arr.1': null, 'arr.3': null, 'arr.0': increment },
        'keys with a gap beneath a stored array': { 'arr.5': null, 'arr.9': null, 'arr.7': null },
        'nested keys beneath a stored field': {
          'f.deep.m': increment,
          'f.deep.x': null,
          'f.deep.y.z': null,
        },
        'keys beneath a number field': { 'num.a': null, 'num.b': null },
        'values beneath a stored field': { 'f.a': 1, 'f.b': { c: 2 } },
        'values beneath a missing field': { 'h.a': 1, 'h.b': 2 },
        'value and operation beneath a stored field': { 'f.a': 1, 'f.n': increment },
        'operation and value beneath a stored field': { 'f.n': increment, 'f.a': 1 },
        'value and null beneath a missing field': { 'h.a': 1, 'h.b': null },
        'field and a key beneath it': { g: { x: 1 }, 'g.b': null },
        'fields and keys beneath other fields': {
          num: increment,
          g: { __op: 'Delete' },
          'f.a': null,
          'h.b': 1,
        },
        'object and array fields': { o1: { a: 1 }, o2: [1, 2], o3: {}, 'f.a': null },
        'pointer and date fields': {
          p: pointer,
          d: { __type: 'Date', iso: '2026-02-02T00:00:00.000Z' },
        },
        'relation operation and keys beneath fields': {
          rel: { __op: 'AddRelation', objects: [pointer] },
          'f.a': null,
          'h.b': 1,
        },
        'keys beneath many fields': {
          ...keys(20, i => `p${i}.k`, null),
          ...keys(20, i => `q${i}.k`, 1),
          ...keys(20, i => `f.k${i}`, increment),
        },
      };

      // Describes a value so that an object with a prototype differs from one without,
      // while a missing array element equals an undefined one
      const describeValue = value => {
        if (Array.isArray(value)) {
          return { array: Array.from(value, describeValue) };
        }
        const prototype =
          value !== null && typeof value === 'object' && Object.getPrototypeOf(value);
        if (prototype === null || prototype === Object.prototype) {
          return {
            prototype: prototype === null ? 'none' : 'Object',
            fields: Object.entries(value).map(([key, field]) => [key, describeValue(field)]),
          };
        }
        return value;
      };

      // Runs the routine as the SDK implements it
      const withSDK = (object, routine) => {
        const own = ['attributes', '_getSaveJSON'].map(name => [
          name,
          Object.getOwnPropertyDescriptor(object, name),
        ]);
        for (const [name] of own) {
          delete object[name];
        }
        try {
          return routine();
        } finally {
          for (const [name, descriptor] of own) {
            if (descriptor) {
              Object.defineProperty(object, name, descriptor);
            }
          }
        }
      };

      // The field for which the SDK creates an array, as the key beneath the missing
      // field is a number; the trigger object holds an object, as the database stores it
      const numberBeneathMissingField = {
        create: {
          'numeric keys beneath a missing field': 'h',
          'numeric keys with a gap beneath a missing field': 'h',
          'keys beneath a stored array': 'arr',
          'keys with a gap beneath a stored array': 'arr',
        },
        update: {
          'numeric keys beneath a missing field': 'h',
          'numeric keys with a gap beneath a missing field': 'h',
        },
      };

      // The keys that are set; the SDK fills the positions that its array skips
      const entries = container =>
        Object.entries(container).filter(([, value]) => value !== undefined);

      // Sends the write and compares what a beforeSave trigger reads with the SDK routines
      const expectRoutinesOfSDK = async (method, body, objectField) => {
        const seen = [];
        const objectId = method === 'update' ? await create(stored) : undefined;
        Parse.Cloud.beforeSave('Item', ({ object }) => {
          const read = () => ({
            attributes: describeValue(object.attributes),
            entries: objectField && entries(object.attributes[objectField]),
            saveData: object._getSaveJSON(),
            dirtyKeys: object.dirtyKeys(),
          });
          seen.push({ server: read(), sdk: withSDK(object, read) });
        });
        await send(
          ...(objectId ? ['PUT', `/classes/Item/${objectId}`] : ['POST', '/classes/Item']),
          body
        );
        expect(seen.length).toBe(1);
        const [{ server, sdk }] = seen;
        if (objectField) {
          const field = attributes => attributes.fields.find(([key]) => key === objectField)[1];
          const others = attributes => attributes.fields.filter(([key]) => key !== objectField);
          expect(field(sdk.attributes).array).toBeDefined();
          expect(field(server.attributes).array).toBeUndefined();
          expect(server.entries).toEqual(sdk.entries);
          expect(others(server.attributes)).toEqual(others(sdk.attributes));
        } else {
          expect(server.attributes).toEqual(sdk.attributes);
        }
        expect(server.saveData).toEqual(sdk.saveData);
        expect(Object.keys(server.saveData)).toEqual(Object.keys(sdk.saveData));
        expect(server.dirtyKeys).toEqual(sdk.dirtyKeys);
      };

      for (const method of ['create', 'update']) {
        for (const [name, body] of Object.entries(bodies)) {
          const objectField = numberBeneathMissingField[method][name];
          const title = objectField
            ? `has an object for the array of the SDK and the save data of the SDK on ${method} with ${name}`
            : `has the attributes and save data of the SDK on ${method} with ${name}`;
          it(title, async () => {
            await expectRoutinesOfSDK(method, body, objectField);
          });
        }
      }
    });
  });

  describe('(GHSA-963q-5h7v-p8w8) Query with many subqueries', () => {
    const auth = require('../lib/Auth');
    const rest = require('../lib/rest');
    const subquery = group => ({ className: 'Item', where: { group } });
    // Conditions with a subquery for the items of a group
    const conditions = {
      $inQuery: group => ({ parent: { $inQuery: subquery(group) } }),
      $notInQuery: group => ({ parent: { $notInQuery: subquery(group) } }),
      $select: (group, key = 'name') => ({ [key]: { $select: { query: subquery(group), key } } }),
      $dontSelect: group => ({ name: { $dontSelect: { query: subquery(group), key: 'name' } } }),
    };
    const find = where => {
      const config = Config.get(Parse.applicationId);
      return rest.find(config, auth.nobody(config), 'Item', where);
    };
    const names = async where => (await find(where)).results.map(item => item.name).sort();
    // Number of reads of the first condition of an `$or` while the query is processed
    const readsOfFirstCondition = async others => {
      let reads = 0;
      const first = Object.defineProperty({}, 'group', {
        enumerable: true,
        get: () => {
          reads++;
          return 0;
        },
      });
      await find({ $or: [first, ...others] });
      return reads;
    };
    const repeat = (count, condition) => Array.from({ length: count }, () => condition(1));

    // Items a, b, c, d of the groups 1 to 4; each item after a has the item before it as parent
    beforeEach(async () => {
      let parent;
      for (const [index, name] of ['a', 'b', 'c', 'd'].entries()) {
        const item = new Parse.Object('Item', { name, title: name, group: index + 1 });
        parent = await item.save(parent ? { parent } : {});
      }
    });

    describe('search for subqueries', () => {
      for (const [operator, condition] of Object.entries(conditions)) {
        it(`reads the conditions as often for many ${operator} subqueries as for few`, async () => {
          const few = await readsOfFirstCondition(repeat(2, condition));
          const many = await readsOfFirstCondition(repeat(30, condition));
          expect(few).toBeGreaterThan(0);
          expect(many).toBe(few);
        });
      }

      it('reads the conditions as often for many subqueries of all operators as for few', async () => {
        const all = count =>
          Object.values(conditions).flatMap(condition => repeat(count, condition));
        const few = await readsOfFirstCondition(all(1));
        const many = await readsOfFirstCondition(all(10));
        expect(few).toBeGreaterThan(0);
        expect(many).toBe(few);
      });

      it('runs the subqueries in the order of the conditions', async () => {
        const groups = [];
        Parse.Cloud.beforeFind('Item', ({ query }) => {
          const { group } = query.toJSON().where;
          if (typeof group === 'number') {
            groups.push(group);
          }
        });
        await find({
          $or: [conditions.$inQuery(1), conditions.$inQuery(2)],
          $and: [conditions.$inQuery(3), conditions.$inQuery(4)],
        });
        expect(groups).toEqual([1, 2, 3, 4]);
      });

      it('rejects conditions that contain themselves', async () => {
        const where = { name: 'a' };
        where.self = where;
        await expectAsync(find(where)).toBeRejected();
      });
    });

    describe('results', () => {
      it('returns the items of every subquery of an $or', async () => {
        const where = { $or: [1, 2, 3].map(group => conditions.$inQuery(group)) };
        expect(await names(where)).toEqual(['b', 'c', 'd']);
      });

      it('returns the items that match the subqueries of two keys', async () => {
        const where = {
          ...conditions.$select({ $lte: 2 }),
          ...conditions.$select({ $gte: 2 }, 'title'),
        };
        expect(await names(where)).toEqual(['b']);
      });

      it('returns the items that match the subqueries of nested logical operators', async () => {
        const where = {
          $and: [
            { $or: [conditions.$inQuery(1), conditions.$inQuery(2)] },
            { $or: [conditions.$inQuery(2), conditions.$inQuery(3)] },
          ],
        };
        expect(await names(where)).toEqual(['c']);
      });

      it('returns the items that match two subqueries of one key', async () => {
        const where = {
          parent: { $inQuery: subquery({ $lte: 2 }), $notInQuery: subquery(1) },
        };
        expect(await names(where)).toEqual(['c']);
      });

      it('returns the items that match subqueries of all operators', async () => {
        const where = {
          $or: [1, 2, 3].map(group => conditions.$inQuery(group)),
          $and: [
            conditions.$notInQuery(3),
            conditions.$dontSelect(2),
            conditions.$select({ $gte: 2 }),
          ],
        };
        expect(await names(where)).toEqual(['c']);
      });
    });
  });

  describe('(GHSA-q5g6-5ggq-6g4h) Query with very large conditions', () => {
    const auth = require('../lib/Auth');
    const rest = require('../lib/rest');
    // Error of a find in a class that clients cannot query; the request ends before the database
    const findError = where => {
      const config = Config.get(Parse.applicationId);
      return rest.find(config, auth.nobody(config), 'Locked', where).catch(error => error);
    };
    // Conditions with the given number of objects or arrays nested in each other
    const nested = {
      objects: count => {
        let where = {};
        for (let i = 0; i < count; i++) {
          where = { a: where };
        }
        return where;
      },
      arrays: count => {
        let list = [];
        for (let i = 1; i < count; i++) {
          list = [list];
        }
        return { a: list };
      },
    };
    const tooDeep = jasmine.objectContaining({
      code: Parse.Error.INVALID_QUERY,
      message: 'Query conditions are nested too deeply.',
    });
    const forbidden = jasmine.objectContaining({ code: Parse.Error.OPERATION_FORBIDDEN });

    beforeEach(async () => {
      const schema = new Parse.Schema('Locked');
      schema.setCLP({ find: {} });
      await schema.save();
    });

    it('does not keep a record of every condition that it searches', async () => {
      const spies = [
        [WeakSet, 'add'],
        [WeakMap, 'set'],
        [Set, 'add'],
        [Map, 'set'],
      ].map(([type, method]) => spyOn(type.prototype, method).and.callThrough());
      // Collection entries added while a query with the given number of conditions is processed
      const records = async count => {
        spies.forEach(spy => spy.calls.reset());
        const conditions = Array.from({ length: count }, (_, i) => ({
          group: { $in: [[{ value: i }]] },
        }));
        const error = await findError({ $or: conditions });
        const entries = spies.reduce((sum, spy) => sum + spy.calls.count(), 0);
        expect(error).toEqual(forbidden);
        return entries;
      };
      const few = await records(10);
      const many = await records(1010);
      expect(many - few).toBeLessThan(1000);
    });

    it('does not count conditions next to each other as nesting', async () => {
      const values = Array.from({ length: 20000 }, () => [{ a: [{ b: 1 }] }]);
      expect(await findError({ tags: { $in: values } })).toEqual(forbidden);
    });

    for (const [kind, conditions] of Object.entries(nested)) {
      it(`searches ${kind} nested 10,000 deep`, async () => {
        expect(await findError(conditions(10000))).toEqual(forbidden);
      });

      it(`rejects ${kind} nested deeper than 10,000`, async () => {
        expect(await findError(conditions(10001))).toEqual(tooDeep);
      });
    }

    it('rejects conditions that contain themselves', async () => {
      const where = { name: 'a' };
      where.self = where;
      expect(await findError(where)).toEqual(tooDeep);
    });
  });

  describe('(GHSA-mrr8-5v7g-hq6f) Object write with a large array index', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    const masterKey = { 'X-Parse-Master-Key': 'test' };
    const increment = { __op: 'Increment', amount: 1 };
    // The largest index of an array
    const largestIndex = 4294967294;
    const pointer = { __type: 'Pointer', className: 'Other', objectId: 'abc' };
    const send = async (method, path, body, extraHeaders) => {
      const start = Date.now();
      const response = await request({
        method,
        url: `${Parse.serverURL}${path}`,
        headers: { ...headers, ...extraHeaders },
        body: JSON.stringify(body),
      }).catch(e => e);
      return { status: response.status, data: response.data, elapsed: Date.now() - start };
    };
    const create = async fields => (await send('POST', '/classes/Item', fields)).data.objectId;
    const update = (objectId, fields, extraHeaders) =>
      send('PUT', `/classes/Item/${objectId}`, fields, extraHeaders);
    const stored = async objectId =>
      (await send('GET', `/classes/Item/${objectId}`, undefined, masterKey)).data;
    // The object as JSON, so that a missing array element equals null
    const plain = object => JSON.parse(JSON.stringify(object.toJSON()));
    // The length of the longest array in the fields of the object and of the objects in it
    const longestArray = object => {
      let longest = 0;
      const visit = value => {
        if (Array.isArray(value)) {
          longest = Math.max(longest, value.length);
        }
        if (value instanceof Parse.Object) {
          visit(value.attributes);
        } else if (value !== null && typeof value === 'object' && longest < 1000) {
          Object.values(value).forEach(visit);
        }
      };
      visit(object.attributes);
      return longest;
    };
    // Waits for an object that LiveQuery publishes after the response
    const waitFor = async seen => {
      for (let i = 0; i < 200 && seen.length === 0; i++) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    };
    // Forgets the object of the request that prepares a spec
    const reset = async seen => {
      await waitFor(seen);
      expect(seen.length).toBe(1);
      seen.length = 0;
    };
    const tooManyPositions = key => ({
      code: Parse.Error.INVALID_KEY_NAME,
      error: `Dot notation key skips too many array positions: ${JSON.stringify(key)}.`,
    });
    // Runs the class with LiveQuery only and returns the objects that are published
    const publishWithLiveQuery = async () => {
      await reconfigureServer({
        liveQuery: { classNames: ['Item'] },
        startLiveQueryServer: true,
        verbose: false,
        silent: true,
      });
      const published = [];
      const controller = Config.get(Parse.applicationId).liveQueryController;
      spyOn(controller, 'onAfterSave').and.callFake((className, object) => {
        published.push(plain(object));
      });
      return published;
    };
    // The class in the three setups that make Parse Server build the object of a write;
    // each returns what the trigger or LiveQuery got
    const setups = {
      'a beforeSave trigger': async () => {
        const seen = [];
        Parse.Cloud.beforeSave('Item', ({ object }) => {
          seen.push(plain(object));
        });
        return seen;
      },
      'an afterSave trigger': async () => {
        const seen = [];
        Parse.Cloud.afterSave('Item', ({ object }) => {
          seen.push(plain(object));
        });
        return seen;
      },
      LiveQuery: publishWithLiveQuery,
    };

    describe('number beneath a field that is not stored', () => {
      for (const [setup, prepare] of Object.entries(setups)) {
        it(`creates an object with a number as key of a new field in time when the class has ${setup}`, async () => {
          const seen = await prepare();
          // The class has the field, so that the request does not change the schema
          await create({ a: [] });
          await reset(seen);
          const response = await send('POST', '/classes/Item', { [`a.${largestIndex}`]: null });
          expect(response.status).toBe(201);
          expect(response.elapsed).toBeLessThan(2000);
          await waitFor(seen);
          expect(seen.length).toBe(1);
          expect(seen[0].a).toEqual({ [largestIndex]: null });
        });
      }

      for (const [name, value, field] of [
        ['null', null, { 20000000: null }],
        ['an operation', increment, { 20000000: 1 }],
      ]) {
        it(`shows an object for a number set to ${name} as key of a new field to a beforeSave trigger`, async () => {
          const seen = await setups['a beforeSave trigger']();
          const response = await send('POST', '/classes/Item', { 'a.20000000': value });
          expect(response.status).toBe(201);
          expect(seen.length).toBe(1);
          expect(Array.isArray(seen[0].a)).toBe(false);
          expect(seen[0].a).toEqual(field);
        });
      }

      it('returns an object for a number as key of a new field when the class has an afterSave trigger', async () => {
        const seen = await setups['an afterSave trigger']();
        const response = await send('POST', '/classes/Item', { 'a.20000000': null });
        expect(response.status).toBe(201);
        expect(response.data.a).toEqual({ 20000000: null });
        expect(seen[0].a).toEqual({ 20000000: null });
      });

      it('shows an object for a number as key beneath a field that the stored object does not have', async () => {
        const seen = await setups['a beforeSave trigger']();
        const objectId = await create({ other: 1 });
        seen.length = 0;
        await update(objectId, { 'a.20000000': null });
        expect(seen.length).toBe(1);
        expect(seen[0].a).toEqual({ 20000000: null });
      });

      it_only_db('mongo')(
        'shows the stored object for a counter with a number as key to triggers',
        async () => {
          const before = await setups['a beforeSave trigger']();
          const after = await setups['an afterSave trigger']();
          await create({ daily: [] });
          const objectId = await create({ other: 1 });
          before.length = after.length = 0;
          const response = await update(objectId, { 'daily.20261206': increment });
          expect(response.status).toBe(200);
          expect(response.elapsed).toBeLessThan(2000);
          expect(response.data.daily).toEqual({ 20261206: 1 });
          expect(before[0].daily).toEqual({ 20261206: 1 });
          expect(after[0].daily).toEqual({ 20261206: 1 });
          expect((await stored(objectId)).daily).toEqual({ 20261206: 1 });
        }
      );

      it('shows objects for numbers as keys beneath each other', async () => {
        const seen = await setups['a beforeSave trigger']();
        await send('POST', '/classes/Item', {
          'a.3.20000000': null,
          'b.20000000.x': null,
        });
        expect(seen.length).toBe(1);
        expect(seen[0].a).toEqual({ 3: { 20000000: null } });
        expect(seen[0].b).toEqual({ 20000000: { x: null } });
      });

      for (const trigger of ['beforeSave', 'afterSave']) {
        it(`shows an object for a number as key beneath a field that the request writes to an ${trigger} trigger`, async () => {
          await create({ f: {} });
          const fields = [];
          Parse.Cloud[trigger]('Item', ({ object }) => {
            fields.push(JSON.parse(JSON.stringify(object.get('f'))));
          });
          const response = await send('POST', '/classes/Item', {
            'f.x': 1,
            'f.list.20000000': null,
          });
          expect(response.elapsed).toBeLessThan(2000);
          expect(fields).toEqual([{ x: 1, list: { 20000000: null } }]);
        });
      }

      it('writes the array of the SDK for an operation at a number before a value of the same new field when the class has a beforeSave trigger', async () => {
        const fields = [];
        Parse.Cloud.beforeSave('Item', ({ object }) => {
          fields.push(JSON.parse(JSON.stringify(object.get('a'))));
        });
        const response = await send('POST', '/classes/Item', { 'a.3': increment, 'a.x': 1 });
        expect(response.status).toBe(201);
        expect(response.data.a).toEqual([null, null, null, 1]);
        expect(fields).toEqual([[null, null, null, 1]]);
      });

      it('shows an object for a number as key of a new field in a new instance of the object of a beforeSave trigger', async () => {
        const instances = [];
        await create({ a: [] });
        Parse.Cloud.beforeSave('Item', ({ object }) => {
          const instance = object.newInstance();
          instances.push([longestArray(instance), instance.get('a')]);
        });
        const response = await send('POST', '/classes/Item', { [`a.${largestIndex}`]: increment });
        expect(response.status).toBe(201);
        expect(response.elapsed).toBeLessThan(2000);
        expect(instances).toEqual([[0, { [largestIndex]: 1 }]]);
      });

      it('reads the attributes of an object that inherits from the object of a beforeSave trigger', async () => {
        const keys = [];
        Parse.Cloud.beforeSave('Item', ({ object }) => {
          keys.push(Object.keys(Object.create(object).attributes));
          keys.push(Object.keys(new Proxy(object, {}).attributes));
          keys.push(Object.keys(Object.create(object).newInstance().attributes));
        });
        const response = await send('POST', '/classes/Item', { 'a.5': increment });
        expect(response.status).toBe(201);
        expect(keys).toEqual([[], [], []]);
      });

      it('rejects an operation at the largest index before a value of the same new field in time when the class has a beforeSave trigger', async () => {
        const trigger = jasmine.createSpy('trigger');
        Parse.Cloud.beforeSave('Item', trigger);
        const key = `a.${largestIndex}`;
        const response = await send('POST', '/classes/Item', {
          [key]: increment,
          'a.x': 1,
          marker: 1,
        });
        expect(response.status).toBe(400);
        expect(response.data).toEqual(tooManyPositions(key));
        expect(response.elapsed).toBeLessThan(2000);
        expect(trigger).not.toHaveBeenCalled();
        const where = encodeURIComponent(JSON.stringify({ marker: 1 }));
        const found = await send('GET', `/classes/Item?where=${where}`, undefined, masterKey);
        expect(found.data.results).toEqual([]);
      });

      for (const [setup, register] of [
        ['no trigger and no LiveQuery', () => {}],
        ['an afterSave trigger', () => Parse.Cloud.afterSave('Item', () => {})],
      ]) {
        it_only_db('mongo')(
          `accepts an operation at a number before a value of the same new field when the class has ${setup}`,
          async () => {
            const objectId = await create({ other: 1 });
            register();
            const response = await update(objectId, { 'a.b.20000': increment, 'a.c': 1 });
            expect(response.status).toBe(200);
            expect((await stored(objectId)).a).toEqual({ b: { 20000: 1 }, c: 1 });
          }
        );
      }

      it('shows an object for a number before a value of the same new field to an afterSave trigger', async () => {
        const fields = [];
        const objectId = await create({ other: 1 });
        Parse.Cloud.afterSave('Item', ({ object }) => {
          fields.push(JSON.parse(JSON.stringify(object.get('a'))));
        });
        await update(objectId, { 'a.b.20000': null, 'a.c': 1 });
        expect(fields).toEqual([{ b: { 20000: null }, c: 1 }]);
      });

      it('creates an object with a key that the SDK skips after a number in time', async () => {
        const seen = await setups['an afterSave trigger']();
        await create({ other: 1 });
        seen.length = 0;
        const response = await send('POST', '/classes/Item', {
          [`a.${largestIndex}.prototype`]: null,
        });
        expect(response.status).toBe(201);
        expect(response.elapsed).toBeLessThan(2000);
        expect(seen.length).toBe(1);
        expect(seen[0].a).toBeUndefined();
      });

      it('shows an object for a number-like key that is no array index beneath a new field', async () => {
        const seen = await setups['a beforeSave trigger']();
        await send('POST', '/classes/Item', { 'a.-1': null, 'b.1e3': null, 'c.0x10': null });
        expect(seen.length).toBe(1);
        expect(seen[0].a).toEqual({ '-1': null });
        expect(seen[0].b).toEqual({ '1e3': null });
        expect(seen[0].c).toEqual({ '0x10': null });
      });

      it('shows an object for a number as key beneath a missing element of a stored array', async () => {
        const seen = await setups['a beforeSave trigger']();
        const objectId = await create({ list: [] });
        seen.length = 0;
        await update(objectId, { 'list.2.20000000': null });
        expect(seen.length).toBe(1);
        expect(seen[0].list).toEqual([null, null, { 20000000: null }]);
      });

      describe('with an array operation on the field', () => {
        const add = { __op: 'Add', objects: [1] };

        for (const [setup, prepare] of Object.entries(setups)) {
          for (const [name, body] of [
            ['a new field', { 'a.5': increment, a: add }],
            ['a new field that the request names first', { a: add, 'a.5': increment }],
            ['a key of a new field', { 'a.b.5': increment, 'a.b': add }],
          ]) {
            it(`creates an object with a number as key of ${name} when the class has ${setup}`, async () => {
              const seen = await prepare();
              const response = await send('POST', '/classes/Item', body);
              expect(response.status).toBe(201);
              await waitFor(seen);
              expect(seen.length).toBe(1);
            });
          }
        }

        it('creates an object with a number as key of a new field that also gets a value when the class has a beforeSave trigger', async () => {
          Parse.Cloud.beforeSave('Item', () => {});
          const response = await send('POST', '/classes/Item', {
            'a.5': increment,
            'a.x': 1,
            a: add,
          });
          expect(response.status).toBe(201);
          expect(response.data.a).toEqual([null, null, null, null, null, 1, 1]);
        });

        for (const [operation, array] of [
          ['Add', [null, null, 1, 1]],
          ['AddUnique', [null, null, 1]],
          ['Remove', [null, null]],
        ]) {
          it(`shows the array of the SDK for a number as key of a new field with the operation ${operation} to a beforeSave trigger`, async () => {
            const fields = [];
            Parse.Cloud.beforeSave('Item', ({ object }) => {
              const values = [object.get('a'), object.get('b'), object.newInstance().get('a')];
              fields.push(JSON.parse(JSON.stringify(values)));
            });
            const change = { __op: operation, objects: [1] };
            await send('POST', '/classes/Item', {
              'a.2': increment,
              a: change,
              'b.c.2': increment,
              'b.c': change,
            });
            expect(fields).toEqual([[array, { c: array }, array]]);
          });
        }

        it('rejects the largest number as key of a new field with an array operation that has no objects when the class has an afterSave trigger', async () => {
          Parse.Cloud.afterSave('Item', () => {});
          const key = `a.${largestIndex}`;
          const response = await send('POST', '/classes/Item', {
            [key]: increment,
            a: { __op: 'Add' },
          });
          expect(response.status).toBe(400);
          expect(response.data).toEqual(tooManyPositions(key));
          expect(response.elapsed).toBeLessThan(2000);
        });

        for (const [setup, prepare] of Object.entries(setups)) {
          it(`rejects the largest number as key of a new field in time when the class has ${setup}`, async () => {
            const seen = await prepare();
            await create({ other: 1 });
            await reset(seen);
            const key = `a.${largestIndex}`;
            const response = await send('POST', '/classes/Item', {
              [key]: increment,
              a: add,
              marker: 1,
            });
            expect(response.status).toBe(400);
            expect(response.data).toEqual(tooManyPositions(key));
            expect(response.elapsed).toBeLessThan(2000);
            const where = encodeURIComponent(JSON.stringify({ marker: 1 }));
            const found = await send('GET', `/classes/Item?where=${where}`, undefined, masterKey);
            expect(found.data.results).toEqual([]);
            await new Promise(resolve => setTimeout(resolve, 50));
            expect(seen.length).toBe(0);
          });
        }
      });
    });

    describe('index past the end of an array', () => {
      const forms = {
        null: null,
        'a value': 1,
        'an operation': increment,
        'a removal': { __op: 'Delete' },
        'a relation operation': { __op: 'AddRelation', objects: [pointer] },
      };
      // Sends the update and expects that it is rejected for the key before the write
      const expectRejected = async (objectId, fields, key, extraHeaders) => {
        const before = await stored(objectId);
        const response = await update(objectId, fields, extraHeaders);
        expect(response.status).toBe(400);
        expect(response.data).toEqual(tooManyPositions(key));
        expect(response.elapsed).toBeLessThan(2000);
        expect(await stored(objectId)).toEqual(before);
      };
      // Expects that no trigger ran and that LiveQuery published nothing
      const expectNothingSeen = async seen => {
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(seen.length).toBe(0);
      };

      for (const [setup, prepare] of Object.entries(setups)) {
        for (const [form, value] of Object.entries(forms)) {
          it(`rejects the largest index set to ${form} in time when the class has ${setup}`, async () => {
            const seen = await prepare();
            const objectId = await create({ list: [1, 2, 3] });
            await reset(seen);
            const key = `list.${largestIndex}`;
            await expectRejected(objectId, { [key]: value }, key);
            await expectNothingSeen(seen);
          });
        }

        for (const [form, value] of Object.entries(forms)) {
          it(`rejects a key beneath the largest index set to ${form} in time when the class has ${setup}`, async () => {
            const seen = await prepare();
            const objectId = await create({ list: [1, 2, 3] });
            await reset(seen);
            const key = `list.${largestIndex}.x`;
            await expectRejected(objectId, { [key]: value }, key);
            await expectNothingSeen(seen);
          });
        }

        for (const [name, value] of [
          ['a value', largestIndex + 1],
          ['an operation', { __op: 'Increment', amount: largestIndex - 2 }],
        ]) {
          it(`rejects the largest length set to an array with ${name} in time when the class has ${setup}`, async () => {
            const seen = await prepare();
            const objectId = await create({ list: [1, 2, 3] });
            await reset(seen);
            await expectRejected(objectId, { 'list.length': value }, 'list.length');
            await expectNothingSeen(seen);
          });
        }
      }

      it('accepts a key that skips 10,000 positions', async () => {
        Parse.Cloud.beforeSave('Item', () => {});
        const objectId = await create({ list: [] });
        const response = await update(objectId, { 'list.10000': 1 });
        expect(response.status).toBe(200);
        const { list } = await stored(objectId);
        expect(list.length).toBe(10001);
        expect(list[0]).toBe(null);
        expect(list[10000]).toBe(1);
      });

      it('rejects a key that skips more than 10,000 positions', async () => {
        Parse.Cloud.beforeSave('Item', () => {});
        const objectId = await create({ list: [] });
        await expectRejected(objectId, { 'list.10001': 1 }, 'list.10001');
      });

      it('counts the skipped positions from the end of the stored array', async () => {
        Parse.Cloud.beforeSave('Item', () => {});
        const objectId = await create({ list: [1, 2, 3, 4, 5] });
        await expectRejected(objectId, { 'list.10006': 1 }, 'list.10006');
        const accepted = await update(objectId, { 'list.10005': 1 });
        expect(accepted.status).toBe(200);
        expect((await stored(objectId)).list.length).toBe(10006);
      });

      it('counts the positions that all keys of a write skip', async () => {
        Parse.Cloud.beforeSave('Item', () => {});
        const objectId = await create({ a: [], b: [] });
        await expectRejected(objectId, { 'a.5000': 1, 'b.5001': 1 }, 'b.5001');
        const accepted = await update(objectId, { 'a.5000': 1, 'b.5000': 1 });
        expect(accepted.status).toBe(200);
        const object = await stored(objectId);
        expect(object.a.length).toBe(5001);
        expect(object.b.length).toBe(5001);
      });

      it_only_db('mongo')(
        'accepts an operation that skips positions before a value of the same field',
        async () => {
          Parse.Cloud.afterSave('Item', () => {});
          const objectId = await create({ f: { list: [] } });
          const response = await update(objectId, { 'f.list.6000': increment, 'f.y': 1 });
          expect(response.status).toBe(200);
          const { f } = await stored(objectId);
          expect(f.list.length).toBe(6001);
          expect(f.y).toBe(1);
        }
      );

      it('does not count the positions that the keys of a write set', async () => {
        Parse.Cloud.beforeSave('Item', () => {});
        const objectId = await create({ list: [] });
        const keys = Object.fromEntries(Array.from({ length: 12000 }, (_, i) => [`list.${i}`, i]));
        const response = await update(objectId, keys);
        expect(response.status).toBe(200);
        const { list } = await stored(objectId);
        expect(list.length).toBe(12000);
        expect(list[11999]).toBe(11999);
      });

      it('rejects the largest index of an array in an object field', async () => {
        Parse.Cloud.afterSave('Item', () => {});
        const objectId = await create({ f: { list: [] } });
        const key = `f.list.${largestIndex}`;
        await expectRejected(objectId, { [key]: null }, key);
      });

      it('rejects the largest index of an array in an array', async () => {
        Parse.Cloud.afterSave('Item', () => {});
        const objectId = await create({ list: [[]] });
        const key = `list.0.${largestIndex}`;
        await expectRejected(objectId, { [key]: null }, key);
      });

      it('rejects keys that each skip a few positions of another array', async () => {
        Parse.Cloud.beforeSave('Item', () => {});
        const objectId = await create({ list: Array.from({ length: 200 }, () => []) });
        const keys = Object.fromEntries(
          Array.from({ length: 101 }, (_, i) => [`list.${i}.100`, null])
        );
        await expectRejected(objectId, keys, 'list.100.100');
      });

      it_only_db('mongo')(
        'accepts keys that skip 10,000 positions of many arrays in total',
        async () => {
          Parse.Cloud.beforeSave('Item', () => {});
          const objectId = await create({ list: Array.from({ length: 200 }, () => []) });
          const keys = Object.fromEntries(
            Array.from({ length: 100 }, (_, i) => [`list.${i}.100`, null])
          );
          const response = await update(objectId, keys);
          expect(response.status).toBe(200);
          const { list } = await stored(objectId);
          expect(list[99].length).toBe(101);
          expect(list[100]).toEqual([]);
        }
      );

      for (const [name, written, key] of [
        ['writes', { 'f.list': [] }, `f.list.${largestIndex}`],
        ['writes in an object', { 'f.sub': { list: [] } }, `f.sub.list.${largestIndex}`],
      ]) {
        it(`rejects the largest index of an array that the request ${name}`, async () => {
          const trigger = jasmine.createSpy('trigger');
          Parse.Cloud.afterSave('Item', trigger);
          const response = await send('POST', '/classes/Item', {
            ...written,
            'f.x': 1,
            [key]: null,
            marker: 1,
          });
          expect(response.status).toBe(400);
          expect(response.data).toEqual(tooManyPositions(key));
          expect(response.elapsed).toBeLessThan(2000);
          expect(trigger).not.toHaveBeenCalled();
          const where = encodeURIComponent(JSON.stringify({ marker: 1 }));
          const found = await send('GET', `/classes/Item?where=${where}`, undefined, masterKey);
          expect(found.data.results).toEqual([]);
        });
      }

      it('rejects the largest length set to an array with a key that continues after it', async () => {
        Parse.Cloud.beforeSave('Item', () => {});
        const objectId = await create({ list: [1, 2, 3] });
        await expectRejected(objectId, { 'list.length.x': largestIndex + 1 }, 'list.length.x');
      });

      it('rejects a length that skips more than 10,000 positions', async () => {
        Parse.Cloud.beforeSave('Item', () => {});
        const objectId = await create({ list: [1, 2, 3] });
        await expectRejected(objectId, { 'list.length': 10004 }, 'list.length');
        const accepted = await update(objectId, { 'list.length': 10003 });
        expect(accepted.status).toBe(200);
        expect((await stored(objectId)).list.length).toBe(10003);
      });

      for (const [setup, prepare] of Object.entries(setups)) {
        it(`accepts a value that is no number at a key named length when the class has ${setup}`, async () => {
          await prepare();
          const response = await send('POST', '/classes/Item', {
            'size.length': { toString: 'x' },
            'size.width.length': [{ valueOf: 1, toString: 2 }],
          });
          expect(response.status).toBe(201);
        });
      }

      it('accepts a value that is no number at a key named length when the class has no trigger and no LiveQuery', async () => {
        const response = await send('POST', '/classes/Item', {
          'size.length': { toString: 'x' },
        });
        expect(response.status).toBe(201);
        const objectId = await create({ size: {} });
        const updated = await update(objectId, { 'size.length': { toString: 'x' } });
        expect(updated.status).toBe(200);
      });

      for (const [name, privileged] of [
        ['master', masterKey],
        ['maintenance', { 'X-Parse-Maintenance-Key': 'testing' }],
      ]) {
        it(`rejects the largest index with the ${name} key`, async () => {
          const trigger = jasmine.createSpy('trigger');
          Parse.Cloud.beforeSave('Item', trigger);
          const objectId = await create({ list: [] });
          trigger.calls.reset();
          const key = `list.${largestIndex}`;
          await expectRejected(objectId, { [key]: null }, key, privileged);
          expect(trigger).not.toHaveBeenCalled();
        });
      }

      it('rejects the largest index that a beforeSave trigger sets', async () => {
        const key = `list.${largestIndex}`;
        Parse.Cloud.beforeSave('Item', ({ object, original }) => {
          if (original) {
            object.set(key, 1);
          }
        });
        const afterSave = jasmine.createSpy('afterSave');
        Parse.Cloud.afterSave('Item', afterSave);
        const objectId = await create({ list: [] });
        afterSave.calls.reset();
        const before = await stored(objectId);
        const response = await update(objectId, { other: 1 });
        expect(response.status).toBe(400);
        expect(response.data.error).toContain(tooManyPositions(key).error);
        expect(response.elapsed).toBeLessThan(2000);
        expect(afterSave).not.toHaveBeenCalled();
        expect(await stored(objectId)).toEqual(before);
      });

      it('rejects a key beneath the largest index that a beforeSave trigger sets with an operation', async () => {
        const key = `list.${largestIndex}.x`;
        let read = false;
        Parse.Cloud.beforeSave('Item', ({ object, original }) => {
          if (original) {
            object.increment(key);
            object.get('list');
            read = true;
          }
        });
        const objectId = await create({ list: [] });
        const before = await stored(objectId);
        const response = await update(objectId, { other: 1 });
        expect(response.status).toBe(400);
        expect(response.data.error).toContain(tooManyPositions(key).error);
        expect(response.elapsed).toBeLessThan(2000);
        expect(read).toBe(false);
        expect(await stored(objectId)).toEqual(before);
      });

      it('leaves the largest index out of an array of an object that inherits from the object of a beforeSave trigger', async () => {
        const lengths = [];
        Parse.Cloud.beforeSave('Item', ({ object, original }) => {
          if (original) {
            const inherited = Object.create(object);
            inherited.set('list', [1]);
            inherited.set(`list.${largestIndex}`, 2);
            lengths.push(inherited.get('list').length);
          }
        });
        const objectId = await create({ other: 1 });
        const response = await update(objectId, { other: 2 });
        expect(response.status).toBe(200);
        expect(response.elapsed).toBeLessThan(2000);
        expect(lengths).toEqual([1]);
      });

      it('shows number-like keys that are no index of a stored array to a beforeSave trigger', async () => {
        const keys = [];
        Parse.Cloud.beforeSave('Item', ({ object, original }) => {
          if (original) {
            keys.push(Object.keys(object.get('list')));
          }
        });
        const objectId = await create({ list: [1, 2, 3] });
        const response = await update(objectId, {
          'list.1e9': null,
          'list.-1': null,
          'list.0x7fffffff': null,
        });
        expect(keys).toEqual([['0', '1', '2', '1e9', '-1', '0x7fffffff']]);
        expect(JSON.stringify(response.data)).not.toContain('too many array positions');
      });

      describe('after the write', () => {
        // The response of the database changes the order in which the keys are applied
        for (const setup of ['an afterSave trigger', 'LiveQuery']) {
          it_only_db('mongo')(
            `shows a write with a value between operations of the same array when the class has ${setup}`,
            async () => {
              const seen = await setups[setup]();
              const objectId = await create({ list: [] });
              await reset(seen);
              const response = await update(objectId, {
                'list.0': increment,
                'list.9000': 1,
                'list.19000': increment,
              });
              expect(response.status).toBe(200);
              await waitFor(seen);
              expect(seen.length).toBe(1);
              expect(seen[0].list.length).toBe(19001);
              expect((await stored(objectId)).list.length).toBe(19001);
            }
          );

          it_only_db('mongo')(
            `shows a write with a value between operations of the same object when the class has ${setup}`,
            async () => {
              const seen = await setups[setup]();
              const objectId = await create({ f: { list: [1, 2, 3] }, g: { list: [] } });
              await reset(seen);
              const response = await update(objectId, {
                'g.x': null,
                'g.list.9999': 1,
                'g.list.3': increment,
                'f.list.10001': increment,
              });
              expect(response.status).toBe(200);
              await waitFor(seen);
              expect(seen.length).toBe(1);
              expect(JSON.stringify(seen[0]).length).toBeLessThan(1000);
              const object = await stored(objectId);
              expect(object.f.list.length).toBe(10002);
              expect(object.g.list.length).toBe(10000);
            }
          );
        }

        // The value replaces the array in the object that is built before the write
        for (const setup of ['an afterSave trigger', 'LiveQuery']) {
          it_only_db('mongo')(
            `updates an object in time with a relation operation at the largest index next to a value of the same array when the class has ${setup}`,
            async () => {
              const seen = await setups[setup]();
              const objectId = await create({ g: { list: [] } });
              await reset(seen);
              const response = await update(objectId, {
                'g.x': null,
                'g.list.9999': 1,
                'g.n': increment,
                [`g.list.${largestIndex}`]: { __op: 'AddRelation', objects: [pointer] },
              });
              expect(response.status).toBe(200);
              expect(response.elapsed).toBeLessThan(2000);
              await waitFor(seen);
              expect(seen.length).toBe(1);
              expect(JSON.stringify(seen[0]).length).toBeLessThan(1000);
              expect((await stored(objectId)).g.list.length).toBe(10000);
            }
          );
        }

        for (const setup of ['an afterSave trigger', 'LiveQuery']) {
          it_only_db('mongo')(
            `creates an object with an array operation at a key that a value beneath the same field replaces when the class has ${setup}`,
            async () => {
              const seen = await setups[setup]();
              const response = await send('POST', '/classes/Item', {
                'f.0x3': { __op: 'Delete' },
                'f.a.0': { n: 1 },
                'f.a': { __op: 'AddUnique', objects: [7, 1] },
              });
              expect(response.status).toBe(201);
              await waitFor(seen);
              expect(seen.length).toBe(1);
            }
          );
        }

        it('leaves the largest index that an afterSave trigger sets out of its object', async () => {
          const longest = [];
          await create({ list: [] });
          Parse.Cloud.afterSave('Item', ({ object }) => {
            object.set(`list.${largestIndex}`, 1);
            longest.push(longestArray(object));
            longest.push(object.get('list').length);
          });
          const response = await send('POST', '/classes/Item', { list: [1, 2, 3] });
          expect(response.status).toBe(201);
          expect(response.elapsed).toBeLessThan(2000);
          expect(longest).toEqual([3, 3]);
        });
      });

      it_only_db('mongo')(
        'signs up a user with auth data, an array operation on a new field and an index past its end when the user class has no trigger and no LiveQuery',
        async () => {
          const response = await send('POST', '/users', {
            authData: { anonymous: { id: '00000000-0000-4000-8000-000000000000' } },
            f: { __op: 'Add', objects: [1] },
            'f.10002': increment,
          });
          expect(response.status).toBe(201);
        }
      );

      it('builds a Parse object before the write only for a key that can skip positions of an array', async () => {
        const RestWrite = require('../lib/RestWrite');
        const build = spyOn(RestWrite.prototype, 'buildParseObjects').and.callThrough();
        const builds = async (...request) => {
          build.calls.reset();
          const { status } = await send(...request);
          return [status, build.calls.count()];
        };
        // No trigger and no LiveQuery
        const body = { list: [1], 'list.10001': 1 };
        expect(await builds('POST', '/classes/Item', body)).toEqual([201, 0]);
        Parse.Cloud.afterSave('Item', () => {});
        const fields = { list: [], f: { y: {} }, g: { list: [], y: {} } };
        const path = `/classes/Item/${await create(fields)}`;
        // A number in a field without an array: the object of the afterSave trigger only
        expect(await builds('PUT', path, { 'f.y.10001': 1 })).toEqual([200, 1]);
        expect(await builds('PUT', path, { 'f.y.10002': 1, 'g.y.1': 1 })).toEqual([200, 1]);
        // An index past the end of an array: the object that counts the positions
        expect(await builds('PUT', path, { 'list.10001': 1 })).toEqual([400, 1]);
      });

      it_only_db('mongo')(
        'leaves the positions that a key skips to the database when the class has no trigger and no LiveQuery',
        async () => {
          const objectId = await create({ list: [] });
          const response = await update(objectId, { 'list.10001': 1 });
          expect(response.status).toBe(200);
          expect((await stored(objectId)).list.length).toBe(10002);
        }
      );

      it_only_db('mongo')(
        'leaves the positions that keys skip in an array of an array to the database when the class has no trigger and no LiveQuery',
        async () => {
          const objectId = await create({ list: [[]] });
          const response = await update(objectId, { 'list.0.10000': [1], 'list.0.15000': null });
          expect(response.status).toBe(200);
          expect((await stored(objectId)).list[0].length).toBe(15001);
        }
      );
    });

    describe('response of a create', () => {
      // An index that shows in the size of the response
      const farIndex = 2000000;
      const add = { __op: 'Add', objects: [1] };
      const size = response => JSON.stringify(response.data).length;
      // The start of the list as text, so that a long list does not slow down a failing spec
      const start = object => JSON.stringify(object.list).slice(0, 50);

      for (const [name, body, list] of [
        ['an array', { list: [1], 'list.5': increment, [`list.${farIndex}`]: increment }, [1]],
        [
          'an array in an array',
          { list: [[1]], 'list.0.5': increment, [`list.0.${farIndex}`]: increment },
          [[1]],
        ],
      ]) {
        it_only_db('mongo')(
          `does not extend ${name} that the request writes next to operations past its end`,
          async () => {
            const response = await send('POST', '/classes/Item', body);
            expect(response.status).toBe(201);
            expect(response.elapsed).toBeLessThan(2000);
            expect(size(response)).toBeLessThan(1000);
          }
        );

        for (const setup of ['an afterSave trigger', 'LiveQuery']) {
          it_only_db('mongo')(
            `shows ${name} that the request writes next to operations past its end when the class has ${setup}`,
            async () => {
              const seen = await setups[setup]();
              const response = await send('POST', '/classes/Item', body);
              expect(response.status).toBe(201);
              expect(response.elapsed).toBeLessThan(2000);
              expect(size(response)).toBeLessThan(1000);
              await waitFor(seen);
              expect(seen.map(start)).toEqual([JSON.stringify(list)]);
            }
          );
        }
      }

      it_only_db('mongo')(
        'does not extend the array of an operation next to an operation past its end',
        async () => {
          const response = await send('POST', '/classes/Item', {
            list: add,
            [`list.${farIndex}`]: increment,
          });
          expect(response.status).toBe(201);
          expect(response.elapsed).toBeLessThan(2000);
          expect(start(response.data)).toBe('[1]');
        }
      );

      it_only_db('mongo')(
        'does not extend an array that a sign-up writes next to operations past its end',
        async () => {
          const response = await send('POST', '/users', {
            username: 'user',
            password: 'password',
            list: [1],
            'list.5': increment,
            [`list.${farIndex}`]: increment,
          });
          expect(response.status).toBe(201);
          expect(response.elapsed).toBeLessThan(2000);
          expect(size(response)).toBeLessThan(1000);
        }
      );
    });

    describe('index past the end of an array that the request writes', () => {
      // An index that shows in the size of the stored object
      const farIndex = 2000000;
      const add = { __op: 'Add', objects: [1] };
      // The lists of the objects that the requests create; their lengths, so that a long
      // list does not slow down a failing spec
      const lengths = async () => {
        const where = encodeURIComponent(JSON.stringify({ marker: 1 }));
        const found = await send('GET', `/classes/Item?where=${where}`, undefined, masterKey);
        return found.data.results.map(object => object.list?.length);
      };

      // The class has the fields, so that the requests do not change the schema
      beforeEach(async () => {
        await create({ list: [], f: {}, marker: 0 });
      });

      for (const [name, body, key] of [
        ['an array', { list: [1], [`list.${farIndex}`]: 1 }, `list.${farIndex}`],
        ['an array in an array', { list: [[1]], [`list.0.${farIndex}`]: 1 }, `list.0.${farIndex}`],
        [
          'an array in an object',
          { f: { list: [1] }, [`f.list.${farIndex}`]: 1 },
          `f.list.${farIndex}`,
        ],
        [
          'an array at a dot notation key',
          { 'f.list': [1], [`f.list.${farIndex}`]: 1 },
          `f.list.${farIndex}`,
        ],
        [
          'the array of an operation',
          { list: add, [`list.${farIndex}`]: increment },
          `list.${farIndex}`,
        ],
        [
          'an array and a key beneath the index',
          { list: [1], [`list.${farIndex}.x`]: 1 },
          `list.${farIndex}.x`,
        ],
        [
          'an array and its length',
          { f: { list: [1] }, 'f.list.length': farIndex },
          'f.list.length',
        ],
      ]) {
        it_only_db('postgres')(
          `rejects a create that writes ${name} with an index far past its end`,
          async () => {
            const response = await send('POST', '/classes/Item', { ...body, marker: 1 });
            expect(response.status).toBe(400);
            expect(response.data).toEqual(tooManyPositions(key));
            expect(response.elapsed).toBeLessThan(2000);
            expect(await lengths()).toEqual([]);
          }
        );
      }

      for (const [name, fields] of [
        ['a stored array', { list: [1] }],
        ['a field that is not stored', { other: 1 }],
      ]) {
        it_only_db('postgres')(
          `rejects an update that writes an array over ${name} with an index far past its end`,
          async () => {
            const objectId = await create(fields);
            const { updatedAt } = await stored(objectId);
            const key = `list.${farIndex}`;
            const response = await update(objectId, { list: [1], [key]: 1 });
            expect(response.status).toBe(400);
            expect(response.data).toEqual(tooManyPositions(key));
            expect(response.elapsed).toBeLessThan(2000);
            expect((await stored(objectId)).updatedAt).toBe(updatedAt);
          }
        );
      }

      it_only_db('postgres')(
        'rejects a sign-up that writes an array with an index far past its end',
        async () => {
          const key = `list.${farIndex}`;
          const response = await send('POST', '/users', {
            username: 'user',
            password: 'password',
            list: [1],
            [key]: 1,
          });
          expect(response.status).toBe(400);
          expect(response.data).toEqual(tooManyPositions(key));
          const users = await send('GET', '/users', undefined, masterKey);
          expect(users.data.results.length).toBe(0);
        }
      );

      it_only_db('postgres')(
        'accepts an index that skips 10,000 positions of an array that the request writes',
        async () => {
          const response = await send('POST', '/classes/Item', {
            list: [1],
            'list.10001': 2,
            marker: 1,
          });
          expect(response.status).toBe(201);
          expect(await lengths()).toEqual([10002]);
        }
      );

      it_only_db('postgres')(
        'rejects indexes that skip more than 10,000 positions of the arrays that the request writes',
        async () => {
          const response = await send('POST', '/classes/Item', {
            list: [1],
            'list.5001': 2,
            f: { list: [] },
            'f.list.5001': 2,
            marker: 1,
          });
          expect(response.status).toBe(400);
          expect(response.data).toEqual(tooManyPositions('f.list.5001'));
          expect(await lengths()).toEqual([]);
        }
      );
    });

    describe('save response', () => {
      let original;

      beforeEach(() => {
        original = Parse.CoreManager.getObjectStateController();
      });

      afterEach(() => {
        Parse.Object.disableSingleInstance();
        Parse.CoreManager.setObjectStateController(original);
        Parse.Object.unregisterSubclass('Other');
      });

      // Creates an object with the object state controller in use and returns what an
      // afterSave trigger got
      const createWith = async controller => {
        const seen = await setups['an afterSave trigger']();
        Parse.CoreManager.setObjectStateController(controller);
        const response = await send('POST', '/classes/Item', { 'f.a': increment, g: 1 });
        expect(response.status).toBe(201);
        expect(Parse.CoreManager.getObjectStateController()).toBe(controller);
        expect(seen.length).toBe(1);
        return seen[0];
      };

      // Runs the code whenever the SDK builds an object of the class of the pointer, and
      // updates an object so that the save response holds the pointer
      const updateWithPointerBuilt = async run => {
        class Other extends Parse.Object {
          constructor() {
            super('Other');
            run();
          }
        }
        Parse.Object.registerSubclass('Other', Other);
        Parse.Cloud.afterSave('Item', () => {});
        const objectId = await create({ list: [] });
        return update(objectId, { list: { __op: 'Add', objects: [pointer] } });
      };

      it('runs the methods of a custom object state controller on the controller itself', async () => {
        class Controller {
          #calls = 0;
          get calls() {
            return this.#calls;
          }
          count() {
            this.#calls++;
          }
        }
        for (const name of Object.keys(original)) {
          Controller.prototype[name] = function (...args) {
            this.count();
            return original[name](...args);
          };
        }
        const controller = new Controller();
        const object = await createWith(controller);
        expect(object.g).toBe(1);
        expect(controller.calls).toBeGreaterThan(0);
      });

      it('handles the save response with an object state controller that cannot be changed', async () => {
        const object = await createWith(Object.freeze({ ...original }));
        expect(object.g).toBe(1);
      });

      it('leaves an object that is built while the save response is handled to the SDK', async () => {
        const lengths = [];
        const response = await updateWithPointerBuilt(() => {
          const object = Parse.Object.fromJSON({ className: 'Another', list: [], 'list.20000': 1 });
          lengths.push(object.get('list').length);
        });
        expect(response.status).toBe(200);
        expect(lengths.length).toBeGreaterThan(1);
        expect(lengths.every(length => length === 20001)).toBe(true);
      });

      it('counts the positions that a key skips in the save response when single instance mode is enabled', async () => {
        Parse.Cloud.beforeSave('Item', () => {});
        Parse.Cloud.afterSave('Item', () => {});
        const objectId = await create({ list: [1, 2, 3] });
        const before = await stored(objectId);
        const key = `list.${largestIndex}`;
        Parse.Object.enableSingleInstance();
        try {
          const response = await update(objectId, {
            [key]: { __op: 'AddRelation', objects: [pointer] },
          });
          expect(response.status).toBe(400);
          expect(response.data).toEqual(tooManyPositions(key));
          expect(response.elapsed).toBeLessThan(2000);
        } finally {
          Parse.Object._clearAllState();
          Parse.Object.disableSingleInstance();
        }
        expect(await stored(objectId)).toEqual(before);
      });

      it('keeps an object state controller that is set while the save response is handled', async () => {
        const controllers = [];
        const response = await updateWithPointerBuilt(() => {
          controllers.push({ ...original });
          Parse.CoreManager.setObjectStateController(controllers[controllers.length - 1]);
        });
        expect(response.status).toBe(200);
        expect(controllers.length).toBeGreaterThan(1);
        expect(Parse.CoreManager.getObjectStateController()).toBe(
          controllers[controllers.length - 1]
        );
      });
    });

    describe('pointer with a dot notation key', () => {
      const key = `a.${largestIndex}`;

      // Without a beforeSave trigger, PostgreSQL rejects the key before the write
      for (const [setup, run] of [
        ['a beforeSave trigger', it],
        ['an afterSave trigger', it_only_db('mongo')],
      ]) {
        run(
          `creates an object with such a pointer in time when the class has ${setup}`,
          async () => {
            const seen = await setups[setup]();
            await create({ ptr: pointer });
            seen.length = 0;
            const response = await send('POST', '/classes/Item', {
              ptr: { ...pointer, [key]: null },
            });
            expect(response.status).toBe(201);
            expect(response.elapsed).toBeLessThan(2000);
            expect(seen.length).toBe(1);
            expect(seen[0].ptr).toEqual(pointer);
          }
        );
      }

      for (const [name, body] of Object.entries({
        'in an array operation': { list: { __op: 'Add', objects: [{ ...pointer, [key]: null }] } },
        'in an object': { box: { inner: { ...pointer, [key]: null } } },
        'at a dot notation key': { 'f.p': { ...pointer, [key]: null } },
        'given as an object': { obj: { ...pointer, __type: 'Object', [key]: null } },
        'that sets the length of its array': {
          ptr: { ...pointer, list: [], 'list.length': largestIndex + 1 },
        },
        'that has the key in a class name given as an object': {
          ptr: { ...pointer, className: { className: 'Other', [key]: null } },
        },
      })) {
        it(`creates an object with such a pointer ${name} in time when the class has a beforeSave trigger`, async () => {
          await create({ list: [], box: {}, f: {}, obj: pointer, ptr: pointer });
          const longest = [];
          Parse.Cloud.beforeSave('Item', ({ object }) => {
            longest.push(longestArray(object));
          });
          const response = await send('POST', '/classes/Item', body);
          expect(response.status).toBe(201);
          expect(response.elapsed).toBeLessThan(2000);
          expect(longest.length).toBe(1);
          expect(longest[0]).toBeLessThan(2);
        });
      }

      it('rejects such a pointer in an array operation that is also a file in time when the class has a beforeSave trigger', async () => {
        await create({ list: [], box: {}, f: {}, obj: pointer, ptr: pointer });
        let calls = 0;
        Parse.Cloud.beforeSave('Item', () => {
          calls++;
        });
        const response = await send('POST', '/classes/Item', {
          list: {
            __type: 'File',
            name: 'file.txt',
            __op: 'Add',
            objects: [{ ...pointer, [key]: null }],
          },
        });
        expect(response.status).toBe(400);
        expect(response.data.code).toBe(Parse.Error.INVALID_NESTED_KEY);
        expect(response.elapsed).toBeLessThan(2000);
        expect(calls).toBe(0);
      });

      it('does not set the dot notation key of such a pointer on the object that a beforeSave trigger gets', async () => {
        const fields = [];
        Parse.Cloud.beforeSave('Item', ({ object }) => {
          fields.push(Object.keys(object.get('ptr').attributes));
        });
        await send('POST', '/classes/Item', { ptr: { ...pointer, 'a.5': null, 'b.c': 1 } });
        expect(fields).toEqual([[]]);
      });

      it('signs up a user with such a pointer as session token in time when the user class has a beforeSave trigger', async () => {
        await send('POST', '/users', { username: 'other', password: 'password' });
        const fields = [];
        Parse.Cloud.beforeSave(Parse.User, ({ object }) => {
          fields.push(Object.keys(object.get('sessionToken').attributes));
        });
        for (const type of ['Pointer', 'Object']) {
          const response = await send('POST', '/users', {
            username: `user${type}`,
            password: 'password',
            sessionToken: { ...pointer, __type: type, [key]: null },
          });
          expect(response.status).toBe(201);
          expect(response.elapsed).toBeLessThan(2000);
        }
        expect(fields).toEqual([[], []]);
      });

      it('shows the dot notation key of a value that has the type of a pointer and no class name to a beforeSave trigger', async () => {
        const seen = await setups['a beforeSave trigger']();
        await send('POST', '/classes/Item', { f: { __type: 'Pointer', 'a.b': 1 } });
        expect(seen.length).toBe(1);
        expect(seen[0].f).toEqual({ __type: 'Pointer', 'a.b': 1 });
      });

      it('shows the other fields of an object that has a dot notation key to a beforeSave trigger', async () => {
        let name;
        Parse.Cloud.beforeSave('Item', ({ object }) => {
          name = object.get('obj').get('name');
        });
        await send('POST', '/classes/Item', {
          obj: { ...pointer, __type: 'Object', name: 'x', [key]: null },
        });
        expect(name).toBe('x');
      });
    });
  });

  describe('(GHSA-fh4x-c57g-c79v) GraphQL error response processing', () => {
    const send = async (body, contentType, headers) => {
      const start = Date.now();
      const response = await fetch('http://localhost:8378/graphql', {
        method: 'POST',
        headers: {
          'Content-Type': contentType,
          'X-Parse-Application-Id': 'test',
          'X-Parse-Javascript-Key': 'test',
          ...headers,
        },
        body,
      });
      const data = await response.json();
      return { status: response.status, data, elapsed: Date.now() - start };
    };
    const sendJson = (query, variables, headers) =>
      send(JSON.stringify({ query, variables }), 'application/json', headers);
    // A multipart request accepts a larger operation than a JSON request
    const sendMultipart = query => {
      const boundary = 'boundary';
      const body = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="operations"',
        '',
        JSON.stringify({ query }),
        `--${boundary}`,
        'Content-Disposition: form-data; name="map"',
        '',
        '{}',
        `--${boundary}--`,
        '',
      ].join('\r\n');
      return send(body, `multipart/form-data; boundary=${boundary}`);
    };

    beforeEach(async () => {
      await reconfigureServer({ mountGraphQL: true });
    });

    it('processes a syntax error that repeats the words of a schema suggestion', async () => {
      const text = 'Did you mean'.repeat(75000);
      const response = await sendMultipart(`{ "${text}" }`);
      expect(response.status).toBe(400);
      const message = response.data.errors[0].message;
      expect(message.startsWith('Syntax Error: Expected Name, found String "Did you mean')).toBe(true);
      expect(message.length).toBe(text.length + 45);
      expect(response.elapsed).toBeLessThan(2000);
    });

    it('processes many errors of a long operation', async () => {
      const fields = Array.from({ length: 500 }, (_, i) => `f${i}:node(id:""){id}`).join(' ');
      const response = await sendMultipart(`{ ${fields} }\n# ${'a '.repeat(450000)}`);
      expect(response.data.errors.length).toBe(500);
      expect(response.elapsed).toBeLessThan(2000);
    });

    it('removes a schema suggestion from an error that contains the words of a suggestion in a variable value', async () => {
      const query = 'query Find($where: UserWhereInput) { users(where: $where) { count } }';
      const variables = { where: { 'Did you mean x': {}, usernme: { equalTo: 'x' } } };
      const unredacted = await sendJson(query, variables, { 'X-Parse-Master-Key': 'test' });
      expect(unredacted.data.errors.some(error => error.message.includes('"username"'))).toBe(true);
      const response = await sendJson(query, variables);
      const messages = response.data.errors.map(error => error.message);
      expect(messages.length).toBeGreaterThan(0);
      for (const message of messages) {
        expect(message).not.toContain('"username"');
      }
    });
  });

  describe('(GHSA-gfrj-3qp2-hw3g) Query formatting variable in a dot notation key', () => {
    const headers = {
      'Content-Type': 'application/json',
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
    };
    const serverURL = 'http://localhost:8378/1';
    const className = 'GHSAgfrj';
    const classURL = `${serverURL}/classes/${className}`;
    // Every form of a formatting variable; $1 is the class name in each query, $9 is out of range
    const variables = [
      '$1',
      '$1^',
      '$1:raw',
      '$1~',
      '$1:name',
      '$1:alias',
      '$1#',
      '$1:value',
      '$1:json',
      '$1:csv',
      '$1:list',
      '$9',
    ];

    const getStored = async id => {
      const response = await request({
        url: `${classURL}/${id}`,
        headers: { ...headers, 'X-Parse-Master-Key': 'test' },
      });
      return response.data;
    };

    const signUp = async body => {
      const response = await request({
        method: 'POST',
        url: `${serverURL}/users`,
        headers,
        body: JSON.stringify(body),
      });
      return response.data;
    };

    it_only_db('postgres')(
      'does not execute a stacked statement through a raw variable in a sort key',
      async () => {
        const obj = new Parse.Object(className);
        await obj.save({ name: 'original', data: { key: 'value' } });

        // $3 is the value of the name constraint
        const payload = `x' ASC; UPDATE "${className}" SET "name" = 'changed' WHERE true; --`;
        const response = await request({
          url: classURL,
          headers,
          qs: { where: JSON.stringify({ name: payload }), order: 'data.$3:raw' },
        });

        expect(response.data.results).toEqual([]);
        expect((await getStored(obj.id)).name).toBe('original');
      }
    );

    it_only_db('postgres')(
      'does not execute a stacked statement through a plain variable in a sort key',
      async () => {
        const obj = new Parse.Object(className);
        await obj.save({ name: 'original', data: { key: 'value' } });

        // A plain variable is written with quotes of its own, which end the surrounding literal
        const payload = ` IS NULL; UPDATE "${className}" SET "name" = $q$changed$q$ WHERE true; --`;
        const response = await request({
          url: classURL,
          headers,
          qs: { where: JSON.stringify({ name: payload }), order: 'data.$3' },
        });

        expect(response.data.results).toEqual([]);
        expect((await getStored(obj.id)).name).toBe('original');
      }
    );

    it_only_db('postgres')(
      'does not execute a stacked statement through a sort key on a user field added at sign-up',
      async () => {
        await signUp({ username: 'victim', password: 'victim-pass-1' });
        const attacker = await signUp({ username: 'mallory', password: 'mallory-pass-1', zz: {} });

        const payload = `x' ASC; UPDATE "_User" SET "zz" = jsonb_build_object('hashes', (SELECT string_agg("_hashed_password", ' ') FROM "_User")) WHERE "username" = 'mallory'; --`;
        const response = await request({
          url: `${serverURL}/users`,
          headers,
          qs: { where: JSON.stringify({ username: payload }), order: 'zz.$3:raw' },
        }).catch(e => e);
        expect(response.data.results).toEqual([]);

        const me = await request({
          url: `${serverURL}/users/me`,
          headers: { ...headers, 'X-Parse-Session-Token': attacker.sessionToken },
        });
        expect(me.data.zz).toEqual({});
      }
    );

    it_only_db('postgres')(
      'does not execute a stacked statement through a sort key on the session field createdWith',
      async () => {
        const attacker = await signUp({ username: 'mallory', password: 'mallory-pass-1' });
        const sessionHeaders = { ...headers, 'X-Parse-Session-Token': attacker.sessionToken };

        const payload = `x' ASC; UPDATE "_Session" SET "installationId" = 'changed' WHERE true; --`;
        const response = await request({
          url: `${serverURL}/sessions`,
          headers: sessionHeaders,
          qs: { where: JSON.stringify({ installationId: payload }), order: 'createdWith.$3:raw' },
        }).catch(e => e);
        expect(response.data.results).toEqual([]);

        const me = await request({ url: `${serverURL}/sessions/me`, headers: sessionHeaders });
        expect(me.data.installationId).toBeUndefined();
      }
    );

    it_only_db('postgres')('treats a variable in a sort key as a literal key', async () => {
      // Without the fix, $1 is replaced by the class name, plain or in double quotes
      await Parse.Object.saveAll([
        new Parse.Object(className, { name: 'a', data: { [className]: 1, [`"${className}"`]: 1 } }),
        new Parse.Object(className, { name: 'b', data: { [className]: 2, [`"${className}"`]: 2 } }),
      ]);

      for (const variable of variables) {
        const response = await request({
          url: classURL,
          headers,
          qs: { order: `-data.${variable},name` },
        }).catch(e => e);
        expect(response.status).withContext(variable).toBe(200);
        expect(response.data.results?.map(result => result.name))
          .withContext(variable)
          .toEqual(['a', 'b']);
      }
    });

    it('orders by a dot notation key', async () => {
      await Parse.Object.saveAll([
        new Parse.Object(className, { name: 'a', data: { inner: { rank: 2 } } }),
        new Parse.Object(className, { name: 'b', data: { inner: { rank: 3 } } }),
        new Parse.Object(className, { name: 'c', data: { inner: { rank: 1 } } }),
      ]);
      const names = async order =>
        (await request({ url: classURL, headers, qs: { order } })).data.results.map(
          result => result.name
        );

      expect(await names('data.inner.rank')).toEqual(['c', 'a', 'b']);
      expect(await names('-data.inner.rank')).toEqual(['b', 'a', 'c']);
    });

    it('orders by a dot notation key with selected keys, limit and skip', async () => {
      await Parse.Object.saveAll([
        new Parse.Object(className, { name: 'a', data: { rank: 2 } }),
        new Parse.Object(className, { name: 'b', data: { rank: 3 } }),
        new Parse.Object(className, { name: 'c', data: { rank: 1 } }),
      ]);

      const response = await request({
        url: classURL,
        headers,
        qs: { order: '-data.rank,name', keys: 'name', limit: 1, skip: 1 },
      });

      expect(response.data.results.length).toBe(1);
      expect(response.data.results[0].name).toBe('a');
      expect(response.data.results[0].data).toBeUndefined();
    });

    it_only_db('postgres')(
      'finds objects near a location with a dot notation sort key and selected keys',
      async () => {
        await Parse.Object.saveAll([
          new Parse.Object(className, {
            name: 'a',
            data: { rank: 2 },
            location: new Parse.GeoPoint(10, 10),
          }),
          new Parse.Object(className, {
            name: 'b',
            data: { rank: 1 },
            location: new Parse.GeoPoint(40, 40),
          }),
        ]);

        const where = {
          location: { $nearSphere: { __type: 'GeoPoint', latitude: 10, longitude: 10 } },
        };
        const response = await request({
          url: classURL,
          headers,
          qs: { where: JSON.stringify(where), order: 'data.rank', keys: 'name' },
        });

        expect(response.data.results.map(result => result.name).sort()).toEqual(['a', 'b']);
        expect(response.data.results[0].data).toBeUndefined();
      }
    );

    it_only_db('postgres')(
      'does not execute a stacked statement through a raw variable in an Increment key',
      async () => {
        const obj = new Parse.Object(className);
        await obj.save({ name: 'original', data: { key: 'value' }, s: '' });

        // $3 is the value of the field s
        const payload = `a":1}')::jsonb) WHERE false; UPDATE "${className}" SET "name" = 'changed' WHERE true; --`;
        const response = await request({
          method: 'PUT',
          url: `${classURL}/${obj.id}`,
          headers,
          body: JSON.stringify({ s: payload, 'data.$3:raw': { __op: 'Increment', amount: 1 } }),
        }).catch(e => e);

        expect(response.status).toBe(200);
        expect((await getStored(obj.id)).name).toBe('original');
      }
    );

    it_only_db('postgres')(
      'does not execute a stacked statement through an Increment key on a user field added at sign-up',
      async () => {
        await signUp({ username: 'victim', password: 'victim-pass-1' });
        const attacker = await signUp({
          username: 'mallory',
          password: 'mallory-pass-1',
          zz: {},
          s: '',
        });
        const sessionHeaders = { ...headers, 'X-Parse-Session-Token': attacker.sessionToken };

        // $3 is the value of the field s
        const payload = `a":1}')::jsonb) WHERE false; UPDATE "_User" SET "s" = (SELECT string_agg("_hashed_password", ' ') FROM "_User") WHERE "username" = 'mallory'; --`;
        const response = await request({
          method: 'PUT',
          url: `${serverURL}/users/${attacker.objectId}`,
          headers: sessionHeaders,
          body: JSON.stringify({ s: payload, 'zz.$3:raw': { __op: 'Increment', amount: 1 } }),
        }).catch(e => e);
        expect(response.status).toBe(200);

        const me = await request({ url: `${serverURL}/users/me`, headers: sessionHeaders });
        expect(me.data.s).toBe(payload);
      }
    );

    it_only_db('postgres')('treats a variable in an Increment key as a literal key', async () => {
      for (const variable of variables) {
        const obj = new Parse.Object(className);
        await obj.save({ data: { key: 'value' } });

        const response = await request({
          method: 'PUT',
          url: `${classURL}/${obj.id}`,
          headers,
          body: JSON.stringify({ [`data.${variable}`]: { __op: 'Increment', amount: 1 } }),
        }).catch(e => e);

        expect(response.status).withContext(variable).toBe(200);
        expect((await getStored(obj.id)).data)
          .withContext(variable)
          .toEqual({ key: 'value', [variable]: 1 });
      }
    });

    it('applies several Increment operations, a Delete and a plain value beneath one object field', async () => {
      const obj = new Parse.Object(className);
      await obj.save({ data: { a: 1, b: 10, c: 'x', d: 'y' } });

      const response = await request({
        method: 'PUT',
        url: `${classURL}/${obj.id}`,
        headers,
        body: JSON.stringify({
          'data.a': { __op: 'Increment', amount: 2 },
          'data.b': { __op: 'Increment', amount: -3 },
          'data.c': { __op: 'Delete' },
          'data.e': 'z',
        }),
      });

      expect(response.status).toBe(200);
      expect((await getStored(obj.id)).data).toEqual({ a: 3, b: 7, d: 'y', e: 'z' });
    });

    it_only_db('postgres')(
      'treats a variable in a dot notation constraint key as a literal key',
      async () => {
        const obj = new Parse.Object(className);
        await obj.save({ data: { a: 'b', k: 'k', x: 'x', 5: 5, 6: 6 } });
        const { database } = Config.get('test');
        const schema = await (await database.loadSchema()).getOneSchema(className);

        // $2 and $3 are the constraint values; without the fix they replace the variable in the key
        const cases = [
          [{ 'data.$2:raw': { $eq: 'k' } }, 0],
          [{ 'data.$2:raw': { $eq: 5 } }, 0],
          [{ 'data.$2:raw': { $gt: 'a' } }, 0],
          [{ 'data.$2:raw': { $gte: 5 } }, 0],
          [{ 'data.$3:raw': { $ne: 'x' } }, 1],
          [{ 'data.$3:raw': { $ne: 6 } }, 1],
        ];
        for (const [where, count] of cases) {
          const results = await database.adapter.find(className, schema, where, {});
          expect(results.length).withContext(JSON.stringify(where)).toBe(count);
        }
      }
    );

    it('matches dot notation constraints with comparison operators', async () => {
      await Parse.Object.saveAll([
        new Parse.Object(className, { name: 'a', data: { n: 1, s: 'x', b: true } }),
        new Parse.Object(className, { name: 'b', data: { n: 2, s: 'y', b: false } }),
      ]);
      const names = async where =>
        (
          await request({
            url: classURL,
            headers,
            qs: { where: JSON.stringify(where), order: 'name' },
          })
        ).data.results.map(result => result.name);

      expect(await names({ 'data.n': { $eq: 2 } })).toEqual(['b']);
      expect(await names({ 'data.s': { $eq: 'x' } })).toEqual(['a']);
      expect(await names({ 'data.b': { $eq: true } })).toEqual(['a']);
      expect(await names({ 'data.n': { $ne: 2 } })).toEqual(['a']);
      expect(await names({ 'data.s': { $ne: 'x' } })).toEqual(['b']);
      expect(await names({ 'data.n': { $gt: 1 } })).toEqual(['b']);
      expect(await names({ 'data.n': { $lte: 1 } })).toEqual(['a']);
      expect(await names({ 'data.s': { $gte: 'y' } })).toEqual(['b']);
      expect(await names({ 'data.n': { $gt: 0, $lt: 2 } })).toEqual(['a']);
    });
  });

  describe('(GHSA-c9c4-wv4p-p5c4) Text search score in a query without a text search constraint', () => {
    const headers = {
      'Content-Type': 'application/json',
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
    };
    const serverURL = 'http://localhost:8378/1';
    const className = 'GHSAc9c4';
    const classURL = `${serverURL}/classes/${className}`;
    const text = { $text: { $search: { $term: 'coffee' } } };
    // Score of a field with one and with two matches of the term
    const oneMatch = 1 / 11;
    const twoMatches = 1 / 6;
    // Query values in the order: english, <column>, english, <term>
    const leadingValues = (column, term) => ({
      $and: [{ english: { $ne: column } }, { english: { $ne: term } }],
    });

    const find = ({ where, ...options }, extraHeaders = {}) =>
      request({
        url: classURL,
        headers: { ...headers, ...extraHeaders },
        qs: { ...options, ...(where && { where: JSON.stringify(where) }) },
      }).catch(e => e);

    const scoresByTitle = response =>
      Object.fromEntries(response.data.results.map(result => [result.title, result.score]));

    let objects;

    beforeEach(async () => {
      const schema = new Parse.Schema(className);
      schema.addString('title');
      schema.addString('english');
      schema.addString('secret');
      schema.setCLP({
        find: { '*': true },
        get: { '*': true },
        create: { '*': true },
        update: { '*': true },
        delete: { '*': true },
        addField: {},
        protectedFields: { '*': ['secret'] },
      });
      await schema.save();
      objects = await Parse.Object.saveAll(
        [
          new Parse.Object(className, {
            title: 'coffee shop',
            english: 'x',
            secret: 'topsecret value',
          }),
          new Parse.Object(className, {
            title: 'coffee and cream coffee',
            english: 'x',
            secret: 'nothing here',
          }),
        ],
        { useMasterKey: true }
      );
    });

    it_only_db('postgres')(
      'does not answer whether a protected field matches a search term',
      async () => {
        const matching = await find({
          where: leadingValues('secret', 'tops:*'),
          keys: '$score,title',
        });
        const notMatching = await find({
          where: leadingValues('secret', 'zzz:*'),
          keys: '$score,title',
        });

        expect(matching.data.results).toBeUndefined();
        expect(matching.data).toEqual(notMatching.data);
      }
    );

    it_only_db('postgres')(
      'rejects the score without a text search constraint for every auth level',
      async () => {
        const user = await request({
          method: 'POST',
          url: `${serverURL}/users`,
          headers,
          body: JSON.stringify({ username: 'user', password: 'user-pass-1' }),
        });
        const levels = {
          'no session': {},
          'user session': { 'X-Parse-Session-Token': user.data.sessionToken },
          'master key': { 'X-Parse-Master-Key': 'test' },
          'maintenance key': { 'X-Parse-Maintenance-Key': 'testing' },
        };
        for (const [level, extraHeaders] of Object.entries(levels)) {
          const response = await find(
            { where: leadingValues('secret', 'tops:*'), keys: '$score,title' },
            extraHeaders
          );
          expect(response.status).withContext(level).toBe(400);
          expect(response.data.code).withContext(level).toBe(Parse.Error.INVALID_QUERY);
        }
      }
    );

    it_only_db('postgres')('rejects the score in a query without constraints', async () => {
      for (const extraHeaders of [{}, { 'X-Parse-Master-Key': 'test' }]) {
        const response = await find({ keys: '$score,title' }, extraHeaders);
        expect(response.status).toBe(400);
        expect(response.data.code).toBe(Parse.Error.INVALID_QUERY);
      }
    });

    it_only_db('postgres')('rejects the score in a get request', async () => {
      const response = await request({
        url: `${classURL}/${objects[0].id}`,
        headers,
        qs: { keys: '$score,title' },
      }).catch(e => e);
      expect(response.status).toBe(400);
      expect(response.data.code).toBe(Parse.Error.INVALID_QUERY);
    });

    it_only_db('postgres')(
      'computes the score from the text search constraint when other values precede it',
      async () => {
        const response = await find({
          where: { ...leadingValues('secret', 'noth:*'), title: text },
          keys: '$score,title',
        });
        const scores = scoresByTitle(response);
        expect(scores['coffee shop']).toBeCloseTo(oneMatch, 5);
        expect(scores['coffee and cream coffee']).toBeCloseTo(twoMatches, 5);
      }
    );

    it_only_db('postgres')(
      'computes the score from a text search constraint inside a logical operator',
      async () => {
        const response = await find({
          where: { english: 'x', $or: [{ title: text }, { english: 'none' }] },
          keys: '$score,title',
        });
        const scores = scoresByTitle(response);
        expect(scores['coffee shop']).toBeCloseTo(oneMatch, 5);
        expect(scores['coffee and cream coffee']).toBeCloseTo(twoMatches, 5);
      }
    );

    it_only_db('postgres')(
      'computes the score from the first of two text search constraints',
      async () => {
        const first = { $text: { $search: { $term: 'x' } } };
        const cases = [
          { english: first, title: text },
          { $and: [{ english: first }, { title: text }] },
        ];
        for (const where of cases) {
          const context = JSON.stringify(where);
          const scores = scoresByTitle(await find({ where, keys: '$score,title' }));
          expect(scores['coffee shop']).withContext(context).toBeCloseTo(oneMatch, 5);
          expect(scores['coffee and cream coffee']).withContext(context).toBeCloseTo(oneMatch, 5);
        }
      }
    );

    it('returns the score when another constraint precedes the text search constraint', async () => {
      const response = await find({
        where: { english: 'x', title: text },
        keys: '$score,title',
        order: '$score',
      });
      const results = response.data.results;
      expect(results.map(result => result.title)).toEqual([
        'coffee and cream coffee',
        'coffee shop',
      ]);
      expect(results[0].score).toBeGreaterThan(results[1].score);
      expect(results[1].score).toBeGreaterThan(0);
    });
  });

  describe('(GHSA-cv64-vhp5-qhhv) Text search on a class whose text index covers a protected field', () => {
    const headers = {
      'Content-Type': 'application/json',
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
    };
    const masterKey = { 'X-Parse-Master-Key': 'test' };
    const className = 'TextSearchNote';
    const text = term => ({ $text: { $search: { $term: term } } });

    const find = (where, extraHeaders = {}) =>
      request({
        url: `http://localhost:8378/1/classes/${className}`,
        headers: { ...headers, ...extraHeaders },
        qs: { where: JSON.stringify(where) },
      }).catch(e => e);

    const titles = response => response.data.results.map(result => result.title).sort();

    beforeEach(async () => {
      await reconfigureServer({ requestComplexity: { allowTextSearch: false } });
      const schema = new Parse.Schema(className);
      schema.addString('title');
      schema.addString('secret');
      schema.setCLP({
        find: { '*': true },
        get: { '*': true },
        count: { '*': true },
        create: { '*': true },
        update: { '*': true },
        delete: { '*': true },
        addField: {},
        protectedFields: { '*': ['secret'] },
      });
      await schema.save();
      await Parse.Object.saveAll(
        [
          new Parse.Object(className, { title: 'coffee shop', secret: 'topsecret value' }),
          new Parse.Object(className, { title: 'tea house', secret: 'nothing here' }),
        ],
        { useMasterKey: true }
      );
    });

    afterEach(async () => {
      // Indexes remain after the data cleanup between specs
      if (process.env.PARSE_SERVER_TEST_DB !== 'postgres') {
        await databaseAdapter.dropAllIndexes(className);
      }
    });

    it('rejects a text search without the master key when text search is disabled', async () => {
      // On MongoDB, the first text search on a class creates its text index on the named field
      const master = await find({ secret: text('topsecret') }, masterKey);
      expect(titles(master)).toEqual(['coffee shop']);
      const response = await find({ title: text('topsecret') });
      expect(response.status).toBe(400);
      expect(response.data).toEqual({
        code: Parse.Error.INVALID_QUERY,
        error: '$text operator is not allowed',
      });
    });

    it('rejects a text search through the GraphQL API without the master key when text search is disabled', async () => {
      await reconfigureServer({
        mountGraphQL: true,
        requestComplexity: { allowTextSearch: false },
      });
      const response = await fetch('http://localhost:8378/graphql', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Parse-Application-Id': 'test',
          'X-Parse-Javascript-Key': 'test',
        },
        body: JSON.stringify({
          query:
            '{ textSearchNotes(where: { title: { text: { search: { term: "topsecret" } } } }) { edges { node { title } } } }',
        }),
      });
      const body = await response.json();
      expect(body.errors?.[0]?.extensions?.code).toBe(Parse.Error.INVALID_QUERY);
      expect(body.errors?.[0]?.message).toBe('$text operator is not allowed');
    });

    it('allows a text search with the master key when text search is disabled', async () => {
      const response = await find({ secret: text('topsecret') }, masterKey);
      expect(titles(response)).toEqual(['coffee shop']);
    });
  });

  describe('(GHSA-hrfm-2v4w-m3p6) LiveQuery subscription with the session of another user than its connection', () => {
    const { sleep } = require('../lib/TestUtils');
    const { ParseLiveQueryServer } = require('../lib/LiveQuery/ParseLiveQueryServer');
    const restHeaders = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    const masterHeaders = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-Master-Key': 'test',
      'Content-Type': 'application/json',
    };
    const pointer = objectId => ({ __type: 'Pointer', className: '_User', objectId });
    let clients;
    let sockets;

    beforeEach(async () => {
      clients = [];
      sockets = [];
      Parse.CoreManager.getLiveQueryController().setDefaultLiveQueryClient(null);
      await reconfigureServer({
        liveQuery: { classNames: ['SharedDocument', 'Account', 'Assignment'] },
        startLiveQueryServer: true,
        verbose: false,
        silent: true,
      });
    });

    afterEach(async () => {
      await Promise.all(clients.map(client => client.close()));
      for (const socket of sockets) {
        if (socket.readyState !== ws.CLOSED) {
          await new Promise(resolve => {
            socket.once('close', resolve);
            socket.close();
          });
        }
      }
    });

    const until = async condition => {
      for (let i = 0; !condition(); i++) {
        if (i === 500) {
          throw new Error('Timed out');
        }
        await sleep(10);
      }
    };

    // Waits for an event of the subscription, then for events that the server sends late
    const sent = async events => {
      await until(() => events.length > 0);
      await sleep(500);
    };

    async function signUp(username) {
      const response = await request({
        method: 'POST',
        url: `${Parse.serverURL}/users`,
        headers: restHeaders,
        body: { username, password: 'password' },
      });
      return { id: response.data.objectId, sessionToken: response.data.sessionToken };
    }

    async function createClass(className, fields, classLevelPermissions) {
      await request({
        method: 'POST',
        url: `${Parse.serverURL}/schemas/${className}`,
        headers: masterHeaders,
        body: { className, fields, classLevelPermissions },
      });
    }

    async function save(className, objectId, body) {
      const response = await request({
        method: objectId ? 'PUT' : 'POST',
        url: `${Parse.serverURL}/classes/${className}${objectId ? `/${objectId}` : ''}`,
        headers: masterHeaders,
        body,
      });
      return objectId || response.data.objectId;
    }

    async function getError(className, objectId, sessionToken) {
      const response = await request({
        url: `${Parse.serverURL}/classes/${className}/${objectId}`,
        headers: { ...restHeaders, 'X-Parse-Session-Token': sessionToken },
      }).catch(error => error);
      return response.data.code;
    }

    // Connects with `connectToken` and subscribes with `subscribeToken`; resolves with
    // the events of the subscription
    async function subscribe(className, { connectToken, subscribeToken, where = {} } = {}) {
      const client = new Parse.LiveQueryClient({
        applicationId: Parse.applicationId,
        serverURL: 'ws://localhost:8378',
        javascriptKey: 'test',
        sessionToken: connectToken,
      });
      clients.push(client);
      client.open();
      const query = new Parse.Query(className);
      query.withJSON({ where });
      const subscription = client.subscribe(query, subscribeToken);
      const events = [];
      for (const event of ['create', 'enter', 'update', 'leave', 'delete']) {
        // The second argument is the original object if the event has one
        subscription.on(event, (object, original) =>
          events.push({
            event,
            object: object.toJSON(),
            original: original instanceof Parse.Object ? original.toJSON() : undefined,
          })
        );
      }
      await subscription.subscribePromise;
      return events;
    }

    // Opens a socket that sends each frame as given and connects with `connectToken`
    async function openSocket(connectToken) {
      const socket = new ws('ws://localhost:8378/1');
      sockets.push(socket);
      const messages = [];
      socket.on('message', data => messages.push(JSON.parse(data.toString())));
      await new Promise((resolve, reject) => {
        socket.on('open', resolve);
        socket.on('error', reject);
      });
      const send = frame => socket.send(JSON.stringify(frame));
      send({ op: 'connect', applicationId: Parse.applicationId, sessionToken: connectToken });
      await until(() => messages.some(({ op }) => op === 'connected'));
      // The answers of the server to the subscriptions with the request ID
      const responses = requestId =>
        messages.filter(
          message => message.requestId === requestId && ['subscribed', 'error'].includes(message.op)
        );
      const events = () =>
        messages.filter(({ op }) => ['create', 'enter', 'update', 'leave', 'delete'].includes(op));
      return { socket, messages, send, responses, events };
    }

    // Alice may read the document by its ACL but not by the class-level permissions, Bob
    // by the class-level permissions but not by its ACL, Carol by both
    async function setupDocument() {
      const alice = await signUp('alice');
      const bob = await signUp('bob');
      const carol = await signUp('carol');
      const readers = { [bob.id]: true, [carol.id]: true };
      await createClass(
        'SharedDocument',
        { title: { type: 'String' } },
        {
          find: readers,
          get: readers,
          count: {},
          create: {},
          update: {},
          delete: {},
          addField: {},
          protectedFields: { '*': [] },
        }
      );
      const objectId = await save('SharedDocument', null, {
        title: 'draft',
        ACL: { [alice.id]: { read: true }, [carol.id]: { read: true } },
      });
      return { alice, bob, carol, objectId };
    }

    // The owner may read the account but not its balance, the auditor may read the balance
    // of an account but not this account
    async function setupAccount() {
      const owner = await signUp('owner');
      const auditor = await signUp('auditor');
      await createClass(
        'Account',
        { balance: { type: 'Number' }, note: { type: 'String' } },
        {
          find: { '*': true },
          get: { '*': true },
          count: { '*': true },
          create: {},
          update: {},
          delete: {},
          addField: {},
          protectedFields: { '*': ['balance'], [auditor.id]: [] },
        }
      );
      const objectId = await save('Account', null, {
        balance: 5000,
        note: 'a',
        ACL: { [owner.id]: { read: true } },
      });
      return { owner, auditor, objectId };
    }

    it('does not combine the ACL access of the connection user with the class-level access of the subscription user', async () => {
      const { alice, bob, carol, objectId } = await setupDocument();
      expect(await getError('SharedDocument', objectId, alice.sessionToken)).toBe(
        Parse.Error.OPERATION_FORBIDDEN
      );
      expect(await getError('SharedDocument', objectId, bob.sessionToken)).toBe(
        Parse.Error.OBJECT_NOT_FOUND
      );
      const mixed = await subscribe('SharedDocument', {
        connectToken: alice.sessionToken,
        subscribeToken: bob.sessionToken,
      });
      const control = await subscribe('SharedDocument', {
        connectToken: carol.sessionToken,
        subscribeToken: carol.sessionToken,
      });
      await save('SharedDocument', objectId, { title: 'final' });
      await sent(control);
      expect(control.map(({ event }) => event)).toEqual(['update']);
      expect(mixed).toEqual([]);
    });

    it('does not send a delete by combining the ACL access of the connection user with the class-level access of the subscription user', async () => {
      const { alice, bob, carol, objectId } = await setupDocument();
      const mixed = await subscribe('SharedDocument', {
        connectToken: alice.sessionToken,
        subscribeToken: bob.sessionToken,
      });
      const control = await subscribe('SharedDocument', {
        connectToken: carol.sessionToken,
        subscribeToken: carol.sessionToken,
      });
      await request({
        method: 'DELETE',
        url: `${Parse.serverURL}/classes/SharedDocument/${objectId}`,
        headers: masterHeaders,
      });
      await sent(control);
      expect(control.map(({ event }) => event)).toEqual(['delete']);
      expect(mixed).toEqual([]);
    });

    it('does not combine the ACL access of the connection user with the pointer permission of the subscription user', async () => {
      const alice = await signUp('alice');
      const bob = await signUp('bob');
      const carol = await signUp('carol');
      await createClass(
        'Assignment',
        { title: { type: 'String' }, assignees: { type: 'Array' } },
        {
          find: {},
          get: {},
          count: {},
          create: {},
          update: {},
          delete: {},
          addField: {},
          readUserFields: ['assignees'],
          protectedFields: { '*': [] },
        }
      );
      const objectId = await save('Assignment', null, {
        title: 'draft',
        assignees: [pointer(bob.id), pointer(carol.id)],
        ACL: { [alice.id]: { read: true }, [carol.id]: { read: true } },
      });
      const mixed = await subscribe('Assignment', {
        connectToken: alice.sessionToken,
        subscribeToken: bob.sessionToken,
      });
      const control = await subscribe('Assignment', {
        connectToken: carol.sessionToken,
        subscribeToken: carol.sessionToken,
      });
      await save('Assignment', objectId, { title: 'final' });
      await sent(control);
      expect(control.map(({ event }) => event)).toEqual(['update']);
      expect(mixed).toEqual([]);
    });

    it('does not send a protected field by combining the ACL access of the connection user with the field access of the subscription user', async () => {
      const { owner, auditor, objectId } = await setupAccount();
      const mixed = await subscribe('Account', {
        connectToken: owner.sessionToken,
        subscribeToken: auditor.sessionToken,
      });
      const control = await subscribe('Account', {
        connectToken: owner.sessionToken,
        subscribeToken: owner.sessionToken,
      });
      await save('Account', objectId, { note: 'b' });
      await sent(control);
      expect(control.map(({ event, object }) => [event, object.note, object.balance])).toEqual([
        ['update', 'b', undefined],
      ]);
      expect(mixed).toEqual([]);
    });

    it('does not match a constraint on a protected field by combining the ACL access of the connection user with the field access of the subscription user', async () => {
      const { owner, auditor, objectId } = await setupAccount();
      const mixed = await subscribe('Account', {
        connectToken: owner.sessionToken,
        subscribeToken: auditor.sessionToken,
        where: { balance: { $gt: 1000 } },
      });
      const control = await subscribe('Account', {
        connectToken: owner.sessionToken,
        subscribeToken: owner.sessionToken,
      });
      await save('Account', objectId, { note: 'b' });
      await sent(control);
      expect(mixed).toEqual([]);
    });

    // On a connection of the owner, replaces a subscription with the auditor's session by one
    // without a session token that constrains the balance; resolves with the server's answer
    async function replaceSubscription(owner, auditor) {
      const { send, responses } = await openSocket(owner.sessionToken);
      send({
        op: 'subscribe',
        requestId: 1,
        query: { className: 'Account', where: {} },
        sessionToken: auditor.sessionToken,
      });
      await until(() => responses(1).length === 1);
      expect(responses(1)[0].op).toBe('subscribed');
      send({
        op: 'subscribe',
        requestId: 1,
        query: { className: 'Account', where: { balance: { $gt: 1000 } } },
      });
      await until(() => responses(1).length === 2);
      return responses(1)[1];
    }

    const permissionDenied = jasmine.objectContaining({
      op: 'error',
      code: Parse.Error.OPERATION_FORBIDDEN,
      error: 'Permission denied',
    });

    it('validates a subscription that replaces another one and carries no session token with the session of the connection', async () => {
      const { owner, auditor } = await setupAccount();
      expect(await replaceSubscription(owner, auditor)).toEqual(permissionDenied);
    });

    it('validates a subscription that replaces another one and carries no session token with the session of the connection when the class has a beforeSubscribe trigger', async () => {
      const { owner, auditor } = await setupAccount();
      const users = [];
      Parse.Cloud.beforeSubscribe('Account', ({ user }) => {
        users.push(user?.id);
      });
      expect(await replaceSubscription(owner, auditor)).toEqual(permissionDenied);
      expect(users).toEqual([auditor.id, owner.id]);
    });

    it('does not send an object that only the connection user may read to a subscription with an invalid session token', async () => {
      const { owner, objectId } = await setupAccount();
      const invalid = await subscribe('Account', {
        connectToken: owner.sessionToken,
        subscribeToken: 'r:invalid',
      });
      const control = await subscribe('Account', {
        connectToken: owner.sessionToken,
        subscribeToken: owner.sessionToken,
      });
      await save('Account', objectId, { note: 'b' });
      await sent(control);
      expect(invalid).toEqual([]);
    });

    it('sends an object that the subscription user may read to a subscription on a connection of another user', async () => {
      const { alice, bob } = await setupDocument();
      const objectId = await save('SharedDocument', null, {
        title: 'draft',
        ACL: { [bob.id]: { read: true } },
      });
      const mixed = await subscribe('SharedDocument', {
        connectToken: alice.sessionToken,
        subscribeToken: bob.sessionToken,
      });
      await save('SharedDocument', objectId, { title: 'final' });
      await sent(mixed);
      expect(mixed.map(({ event, object }) => [event, object.title])).toEqual([
        ['update', 'final'],
      ]);
    });

    it('sends an object that the connection user may read to a subscription without a session token', async () => {
      const { carol, objectId } = await setupDocument();
      const events = await subscribe('SharedDocument', { connectToken: carol.sessionToken });
      await save('SharedDocument', objectId, { title: 'final' });
      await sent(events);
      expect(events.map(({ event, object }) => [event, object.title])).toEqual([
        ['update', 'final'],
      ]);
    });

    it('passes the session that a subscription is checked with to an afterLiveQueryEvent trigger', async () => {
      const { alice, bob } = await setupDocument();
      const objectId = await save('SharedDocument', null, {
        title: 'draft',
        ACL: { [bob.id]: { read: true } },
      });
      const triggered = [];
      Parse.Cloud.afterLiveQueryEvent('SharedDocument', ({ event, sessionToken, user }) => {
        triggered.push({ event, sessionToken, user: user?.id });
      });
      const mixed = await subscribe('SharedDocument', {
        connectToken: alice.sessionToken,
        subscribeToken: bob.sessionToken,
      });
      const withoutToken = await subscribe('SharedDocument', { connectToken: bob.sessionToken });
      await save('SharedDocument', objectId, { title: 'final' });
      await until(() => mixed.length === 1 && withoutToken.length === 1);
      await request({
        method: 'DELETE',
        url: `${Parse.serverURL}/classes/SharedDocument/${objectId}`,
        headers: masterHeaders,
      });
      await until(() => mixed.length === 2 && withoutToken.length === 2);
      await sleep(500);
      const bobSession = { sessionToken: bob.sessionToken, user: bob.id };
      expect(triggered).toEqual([
        { event: 'update', ...bobSession },
        { event: 'update', ...bobSession },
        { event: 'delete', ...bobSession },
        { event: 'delete', ...bobSession },
      ]);
    });

    it('does not send the state that only the connection user may read in a leave or an enter event', async () => {
      const { alice, bob } = await setupDocument();
      const leaving = await save('SharedDocument', null, {
        title: 'draft',
        ACL: { [bob.id]: { read: true } },
      });
      const entering = await save('SharedDocument', null, {
        title: 'draft',
        ACL: { [alice.id]: { read: true } },
      });
      const leave = await subscribe('SharedDocument', {
        connectToken: alice.sessionToken,
        subscribeToken: bob.sessionToken,
        where: { objectId: leaving, title: 'draft' },
      });
      const enter = await subscribe('SharedDocument', {
        connectToken: alice.sessionToken,
        subscribeToken: bob.sessionToken,
        where: { objectId: entering, title: 'final' },
      });
      await save('SharedDocument', leaving, {
        title: 'final',
        ACL: { [alice.id]: { read: true } },
      });
      await save('SharedDocument', entering, { title: 'final', ACL: { [bob.id]: { read: true } } });
      await sent(leave);
      await sent(enter);
      expect(leave.map(({ event, object }) => [event, object.title])).toEqual([['leave', 'draft']]);
      expect(enter.map(({ event, object, original }) => [event, object.title, original])).toEqual([
        ['enter', 'final', undefined],
      ]);
    });

    const update = objectId => save('Account', objectId, { note: 'b' });
    const destroy = objectId =>
      request({
        method: 'DELETE',
        url: `${Parse.serverURL}/classes/Account/${objectId}`,
        headers: masterHeaders,
      });

    // Holds the event of `action` in the afterLiveQueryEvent trigger or after its ACL check,
    // replaces the owner's subscription by one with the auditor's session meanwhile, and
    // resolves with what the socket and the trigger received
    async function replaceSubscriptionDuringEvent(action, { hold, triggerError } = {}) {
      const { owner, auditor, objectId } = await setupAccount();
      let release;
      const released = new Promise(resolve => (release = resolve));
      let held = false;
      const triggered = [];
      Parse.Cloud.afterLiveQueryEvent('Account', async ({ user, sessionToken }) => {
        triggered.push({ user: user?.id, sessionToken });
        if (hold === 'trigger') {
          held = true;
          await released;
        }
        if (triggerError) {
          throw new Parse.Error(Parse.Error.SCRIPT_FAILED, triggerError);
        }
      });
      if (hold === 'acl') {
        const matchesACL = ParseLiveQueryServer.prototype._matchesACL;
        spyOn(ParseLiveQueryServer.prototype, '_matchesACL').and.callFake(async function (...args) {
          const matches = await matchesACL.apply(this, args);
          held = true;
          await released;
          return matches;
        });
      }
      const { messages, send, responses, events } = await openSocket(owner.sessionToken);
      const query = { className: 'Account', where: { objectId } };
      send({ op: 'subscribe', requestId: 1, query, sessionToken: owner.sessionToken });
      await until(() => responses(1).length === 1);
      await action(objectId);
      await until(() => held);
      send({ op: 'subscribe', requestId: 1, query, sessionToken: auditor.sessionToken });
      await until(() => responses(1).length === 2);
      expect(responses(1).map(({ op }) => op)).toEqual(['subscribed', 'subscribed']);
      release();
      await sleep(500);
      const errors = messages.filter(({ op }) => op === 'error');
      return { owner, events: events(), errors, triggered };
    }

    for (const [event, action] of [
      ['update', update],
      ['delete', destroy],
    ]) {
      it(`does not send ${event === 'update' ? 'an update' : 'a delete'} that was checked with a subscription that the client replaced in the meantime`, async () => {
        const { owner, events, errors, triggered } = await replaceSubscriptionDuringEvent(action, {
          hold: 'trigger',
        });
        expect(events).toEqual([]);
        expect(errors).toEqual([]);
        expect(triggered).toEqual([{ user: owner.id, sessionToken: owner.sessionToken }]);
      });

      it(`does not run the afterLiveQueryEvent trigger for ${event === 'update' ? 'an update' : 'a delete'} whose subscription the client replaced after it was checked`, async () => {
        const { events, errors, triggered } = await replaceSubscriptionDuringEvent(action, {
          hold: 'acl',
        });
        expect(triggered).toEqual([]);
        expect(events).toEqual([]);
        expect(errors).toEqual([]);
      });

      it(`does not send the error of ${event === 'update' ? 'an update' : 'a delete'} whose subscription the client replaced in the meantime`, async () => {
        const { events, errors } = await replaceSubscriptionDuringEvent(action, {
          hold: 'trigger',
          triggerError: 'trigger failed',
        });
        expect(events).toEqual([]);
        expect(errors).toEqual([]);
      });

      it(`sends the error of ${event === 'update' ? 'an update' : 'a delete'} to a subscription that the client did not replace`, async () => {
        const { owner, objectId } = await setupAccount();
        Parse.Cloud.afterLiveQueryEvent('Account', () => {
          throw new Parse.Error(Parse.Error.SCRIPT_FAILED, 'trigger failed');
        });
        const { messages, send, responses } = await openSocket(owner.sessionToken);
        const query = { className: 'Account', where: { objectId } };
        send({ op: 'subscribe', requestId: 1, query, sessionToken: owner.sessionToken });
        await until(() => responses(1).length === 1);
        await action(objectId);
        await until(() => messages.some(({ op }) => op === 'error'));
        expect(messages.filter(({ op }) => op === 'error')).toEqual([
          jasmine.objectContaining({
            code: Parse.Error.SCRIPT_FAILED,
            error: 'trigger failed',
            requestId: 1,
          }),
        ]);
      });
    }

    it('keeps a subscription with the client it was validated for when the socket connects again before the subscription is registered', async () => {
      const { owner, auditor, objectId } = await setupAccount();
      const auditorObjectId = await save('Account', null, {
        balance: 5000,
        note: 'a',
        ACL: { [auditor.id]: { read: true } },
      });
      const { socket, messages, send, responses, events } = await openSocket(auditor.sessionToken);
      // One write, so that the server reads the second connect frame before it registers the
      // first subscription (ws dispatches the frames of one read synchronously)
      socket._socket.cork();
      send({
        op: 'subscribe',
        requestId: 1,
        query: { className: 'Account', where: { balance: { $gt: 1000 } } },
        sessionToken: auditor.sessionToken,
      });
      send({ op: 'connect', applicationId: Parse.applicationId, sessionToken: owner.sessionToken });
      send({
        op: 'subscribe',
        requestId: 1,
        query: { className: 'Account', where: { objectId: 'none' } },
        sessionToken: owner.sessionToken,
      });
      process.nextTick(() => socket._socket.uncork());
      await until(
        () =>
          responses(1).length === 2 && messages.filter(({ op }) => op === 'connected').length === 2
      );
      // The connect frame was handled before the first subscription was registered
      expect(messages.map(({ op }) => op)).toEqual([
        'connected',
        'connected',
        'subscribed',
        'subscribed',
      ]);
      const ownerControl = await subscribe('Account', {
        connectToken: owner.sessionToken,
        subscribeToken: owner.sessionToken,
        where: { objectId },
      });
      const auditorControl = await subscribe('Account', {
        connectToken: auditor.sessionToken,
        subscribeToken: auditor.sessionToken,
        where: { objectId: auditorObjectId },
      });
      await save('Account', objectId, { note: 'b' });
      await save('Account', auditorObjectId, { note: 'b' });
      await sent(ownerControl);
      await sent(auditorControl);
      expect(
        events().map(({ op, requestId, object }) => [
          op,
          requestId,
          object.objectId,
          object.balance,
        ])
      ).toEqual([['update', 1, auditorObjectId, 5000]]);
    });

    it('removes a replaced subscription from the client it was validated for when the socket connects again before the replacement is registered', async () => {
      const { owner, auditor, objectId } = await setupAccount();
      const { socket, messages, send, responses, events } = await openSocket(auditor.sessionToken);
      send({
        op: 'subscribe',
        requestId: 1,
        query: { className: 'Account', where: { balance: { $gt: 1000 } } },
        sessionToken: auditor.sessionToken,
      });
      await until(() => responses(1).length === 1);
      // One write, so that the server reads the connect frame before it replaces the subscription
      // (ws dispatches the frames of one read synchronously)
      socket._socket.cork();
      send({
        op: 'subscribe',
        requestId: 1,
        query: { className: 'Account', where: { objectId: 'none' } },
        sessionToken: owner.sessionToken,
      });
      send({ op: 'connect', applicationId: Parse.applicationId, sessionToken: owner.sessionToken });
      process.nextTick(() => socket._socket.uncork());
      await until(
        () =>
          responses(1).length === 2 && messages.filter(({ op }) => op === 'connected').length === 2
      );
      // The connect frame was handled before the replacement was registered
      expect(messages.map(({ op }) => op)).toEqual([
        'connected',
        'subscribed',
        'connected',
        'subscribed',
      ]);
      const control = await subscribe('Account', {
        connectToken: owner.sessionToken,
        subscribeToken: owner.sessionToken,
        where: { objectId },
      });
      await save('Account', objectId, { note: 'b' });
      await sent(control);
      expect(events()).toEqual([]);
    });
  });

  describe('(GHSA-4wfc-c375-r84h) Query with long lists of keys and excluded keys', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    // Comma-separated list of the given number of field names with a prefix
    const names = (prefix, count) =>
      Array.from({ length: count }, (_, i) => `${prefix}${i}`).join(',');
    const keys = `a,b,${names('k', 60000)}`;
    // Excludes the selected names again, so that the database query selects only a few fields
    const excludeKeys = `b,${names('x', 60000)},${names('k', 60000)}`;
    const query = async (path, options) => {
      const start = Date.now();
      const response = await request({
        method: 'POST',
        url: `${Parse.serverURL}${path}`,
        headers,
        body: JSON.stringify({ _method: 'GET', ...options }),
      }).catch(e => e);
      return { status: response.status, data: response.data, elapsed: Date.now() - start };
    };
    let objectId;

    // Creates the class, so that the time of its creation does not count
    beforeEach(async () => {
      objectId = (await new Parse.Object('Item', { a: 1, b: 2, c: 3 }).save()).id;
    });

    it('finds objects with long lists of keys and excluded keys in time', async () => {
      const response = await query('/classes/Item', { keys, excludeKeys });
      expect(response.status).toBe(200);
      expect(response.elapsed).toBeLessThan(2000);
      expect(response.data.results.length).toBe(1);
      const [result] = response.data.results;
      expect(result.a).toBe(1);
      expect(result.b).toBeUndefined();
      expect(result.c).toBeUndefined();
    });

    it('gets an object with long lists of keys and excluded keys in time', async () => {
      const response = await query(`/classes/Item/${objectId}`, { keys, excludeKeys });
      expect(response.status).toBe(200);
      expect(response.elapsed).toBeLessThan(2000);
      expect(response.data.a).toBe(1);
      expect(response.data.b).toBeUndefined();
      expect(response.data.c).toBeUndefined();
    });

    it('rejects a find with long lists of keys and excluded keys in time when clients cannot query the class', async () => {
      const schema = new Parse.Schema('Locked');
      schema.setCLP({ find: {} });
      await schema.save();
      const response = await query('/classes/Locked', { keys, excludeKeys });
      expect(response.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      expect(response.elapsed).toBeLessThan(2000);
    });

    it('excludes keys from the fields of the class when no keys are selected', async () => {
      const response = await query('/classes/Item', { excludeKeys });
      expect(response.status).toBe(200);
      const [result] = response.data.results;
      expect(result.a).toBe(1);
      expect(result.b).toBeUndefined();
      expect(result.c).toBe(3);
    });
  });

  describe('(GHSA-fv98-rggw-35qc) LiveQuery subscription with a typed value in a query condition', () => {
    const { matchesQuery } = require('../lib/LiveQuery/QueryTools');
    // Adds the given number of keys to an object
    const withKeys = (object, count) => {
      for (let i = 0; i < count; i++) {
        object[`k${i}`] = i;
      }
      return object;
    };
    const timedMatch = (object, query) => {
      const start = Date.now();
      const matches = matchesQuery(object, query);
      return { matches, elapsed: Date.now() - start };
    };

    it('matches a typed constraint with many keys against a large array field in time', () => {
      const constraint = withKeys({ __type: 'Custom' }, 10000);
      const values = Array.from({ length: 10000 }, () => ({}));
      const other = timedMatch({ list: values }, { list: constraint });
      const matching = timedMatch(
        { list: [...values, withKeys({ __type: 'Custom' }, 10000)] },
        { list: constraint }
      );
      expect(other.matches).toBe(false);
      expect(matching.matches).toBe(true);
      expect(other.elapsed + matching.elapsed).toBeLessThan(1000);
    });

    it('matches a typed constraint with a large nested object against a large array field in time', () => {
      const constraint = { __type: 'Custom', nested: withKeys({}, 10000) };
      const values = Array.from({ length: 10000 }, () => ({ nested: {}, other: 1 }));
      const other = timedMatch({ list: values }, { list: constraint });
      const matching = timedMatch(
        { list: [...values, { __type: 'Custom', nested: withKeys({}, 10000) }] },
        { list: constraint }
      );
      expect(other.matches).toBe(false);
      expect(matching.matches).toBe(true);
      expect(other.elapsed + matching.elapsed).toBeLessThan(1000);
    });

    it('matches a typed constraint with a large object in an array against a large array field in time', () => {
      const constraint = { __type: 'Custom', items: [withKeys({}, 10000)] };
      const values = Array.from({ length: 10000 }, () => ({ __type: 'Custom', items: [{}] }));
      const other = timedMatch({ list: values }, { list: constraint });
      const matching = timedMatch(
        { list: [...values, { __type: 'Custom', items: [withKeys({}, 10000)] }] },
        { list: constraint }
      );
      expect(other.matches).toBe(false);
      expect(matching.matches).toBe(true);
      expect(other.elapsed + matching.elapsed).toBeLessThan(1000);
    });

    it('matches a typed object constraint with many fields against a large array field in time', () => {
      const constraint = withKeys({ __type: 'Object', className: 'Item', objectId: 'a' }, 8000);
      const values = Array.from({ length: 8000 }, () => ({
        attributes: {},
        className: 'Item',
        id: 'a',
      }));
      const result = timedMatch({ list: values }, { list: constraint });
      expect(result.matches).toBe(false);
      expect(result.elapsed).toBeLessThan(1000);
    });

    describe('LiveQuery', () => {
      const { sleep } = require('../lib/TestUtils');
      const operationError = jasmine.objectContaining({
        code: Parse.Error.INVALID_QUERY,
        message: 'Invalid query condition: __op is not allowed',
      });
      let clients;
      let sockets;

      beforeEach(async () => {
        clients = [];
        sockets = [];
        Parse.CoreManager.getLiveQueryController().setDefaultLiveQueryClient(null);
        await reconfigureServer({
          liveQuery: { classNames: ['Item'] },
          startLiveQueryServer: true,
          verbose: false,
          silent: true,
        });
      });

      afterEach(async () => {
        await Promise.all(clients.map(client => client.close()));
        for (const socket of sockets) {
          if (socket.readyState !== ws.CLOSED) {
            await new Promise(resolve => {
              socket.once('close', resolve);
              socket.close();
            });
          }
        }
      });

      // Subscribes with the query condition as given
      function subscribe(where, options = {}) {
        const client = new Parse.LiveQueryClient({
          applicationId: Parse.applicationId,
          serverURL: 'ws://localhost:8378',
          javascriptKey: 'test',
          ...options,
        });
        clients.push(client);
        client.open();
        const query = new Parse.Query('Item');
        query.withJSON({ where });
        return client.subscribe(query);
      }

      it('rejects an operation in a typed constraint', async () => {
        const subscription = subscribe({
          tags: { __type: 'Custom', __op: 'AddUnique', objects: ['a'] },
        });
        await expectAsync(subscription.subscribePromise).toBeRejectedWith(operationError);
      });

      it('rejects an operation nested in a typed operator value', async () => {
        const subscription = subscribe({
          tags: {
            $eq: {
              __type: 'Object',
              className: 'Item',
              objectId: 'a',
              list: { __op: 'Remove', objects: ['a'] },
            },
          },
        });
        await expectAsync(subscription.subscribePromise).toBeRejectedWith(operationError);
      });

      for (const operator of ['$or', '$and', '$nor']) {
        it(`rejects an operation in an array of a ${operator} subquery`, async () => {
          const subscription = subscribe({
            [operator]: [
              { tags: { __type: 'Bytes', base64: 'YQ==', list: [{ __op: 'Batch', ops: [] }] } },
            ],
          });
          await expectAsync(subscription.subscribePromise).toBeRejectedWith(operationError);
        });
      }

      it('rejects an operation in a typed constraint with the master key', async () => {
        const subscription = subscribe(
          { tags: { __type: 'Custom', __op: 'AddUnique', objects: ['a'] } },
          { masterKey: 'test' }
        );
        await expectAsync(subscription.subscribePromise).toBeRejectedWith(operationError);
      });

      it('rejects an operation in a typed constraint of an updated subscription', async () => {
        const socket = new ws('ws://localhost:8378/1');
        sockets.push(socket);
        const messages = [];
        socket.on('message', data => messages.push(JSON.parse(data.toString())));
        await new Promise((resolve, reject) => {
          socket.on('open', resolve);
          socket.on('error', reject);
        });
        const waitForMessage = async predicate => {
          for (let i = 0; i < 200 && !messages.some(predicate); i++) {
            await sleep(20);
          }
          return messages.find(predicate);
        };
        socket.send(JSON.stringify({ op: 'connect', applicationId: Parse.applicationId }));
        await waitForMessage(message => message.op === 'connected');
        socket.send(
          JSON.stringify({ op: 'subscribe', requestId: 1, query: { className: 'Item', where: {} } })
        );
        expect(await waitForMessage(message => message.op === 'subscribed')).toBeDefined();
        socket.send(
          JSON.stringify({
            op: 'update',
            requestId: 1,
            query: {
              className: 'Item',
              where: { tags: { __type: 'Custom', __op: 'AddUnique', objects: ['a'] } },
            },
          })
        );
        const error = await waitForMessage(message => message.op === 'error');
        expect(error).toEqual(
          jasmine.objectContaining({
            code: Parse.Error.INVALID_QUERY,
            error: 'Invalid query condition: __op is not allowed',
            requestId: 1,
          })
        );
      });

      it('delivers an event for a typed constraint against a large array field in time', async () => {
        const subscription = subscribe({ tags: withKeys({ __type: 'Custom' }, 12000) });
        await subscription.subscribePromise;
        const created = new Promise(resolve => subscription.on('create', resolve));
        const start = Date.now();
        await new Parse.Object('Item').save({
          tags: [
            ...Array.from({ length: 12000 }, () => ({})),
            withKeys({ __type: 'Custom' }, 12000),
          ],
        });
        const object = await created;
        expect(Date.now() - start).toBeLessThan(2000);
        expect(object.get('tags').length).toBe(12001);
      });
    });
  });

  describe('(GHSA-xgxm-q2xm-q6f6) Object field with a nested operation value', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    const masterKey = { 'X-Parse-Master-Key': 'test' };
    const nestedKeyError = {
      code: Parse.Error.INVALID_NESTED_KEY,
      error: "Nested keys should not be named '__op'",
    };
    const send = async (method, path, body, extraHeaders) => {
      const start = Date.now();
      const response = await request({
        method,
        url: `${Parse.serverURL}${path}`,
        headers: { ...headers, ...extraHeaders },
        body: JSON.stringify(body),
      }).catch(e => e);
      return { status: response.status, data: response.data, elapsed: Date.now() - start };
    };
    const create = async fields => (await send('POST', '/classes/Item', fields)).data.objectId;
    const find = async (className = 'Item') =>
      (await send('GET', `/classes/${className}`, undefined, masterKey)).data.results;
    // An operation that the SDK builds in time that grows with the square of its list length
    const longOperation = () => ({
      __op: 'AddUnique',
      objects: Array.from({ length: 100000 }, (_, i) => `value${i}`),
    });
    // The object as JSON
    const plain = object => JSON.parse(JSON.stringify(object.toJSON()));

    describe('stored value', () => {
      const failing = { __op: 'Increment', amount: 'x' };
      // Values of the field `data`
      const values = {
        'an Increment without a number': { x: failing },
        'a Batch without operations': { x: { __op: 'Batch' } },
        'an AddRelation of null': { x: { __op: 'AddRelation', objects: [null] } },
        'an unknown operation': { x: { __op: 'Unknown', value: 1 } },
        'an AddUnique with a repeated value': { x: { __op: 'AddUnique', objects: [1, 1] } },
        'an operation in an array': { x: [failing] },
        'an operation in an embedded object': {
          x: { __type: 'Object', className: 'Other', objectId: 'abc', count: failing },
        },
      };
      // Sets a field in the database, like a value that was stored before a write rejected it
      const store = async (className, objectId, field, value) => {
        const { database } = Config.get(Parse.applicationId);
        const schema = await (await database.loadSchema()).getOneSchema(className);
        await database.adapter.findOneAndUpdate(
          className,
          schema,
          { objectId },
          { [field]: value }
        );
      };

      for (const [name, value] of Object.entries(values)) {
        it(`reads, updates and deletes an object with ${name} on a class with triggers`, async () => {
          const seen = [];
          Parse.Cloud.afterFind('Item', ({ objects }) => {
            seen.push(...objects.map(object => plain(object).data));
          });
          Parse.Cloud.beforeSave('Item', ({ original }) => {
            if (original) {
              seen.push(plain(original).data);
            }
          });
          Parse.Cloud.beforeDelete('Item', ({ object }) => {
            seen.push(plain(object).data);
          });
          const objectId = await create({ data: {}, count: 0 });
          await store('Item', objectId, 'data', value);

          const read = await send('GET', `/classes/Item/${objectId}`);
          expect(read.status).toBe(200);
          expect(read.data.data).toEqual(value);
          const updated = await send('PUT', `/classes/Item/${objectId}`, { count: 1 });
          expect(updated.status).toBe(200);
          const deleted = await send('DELETE', `/classes/Item/${objectId}`, undefined, masterKey);
          expect(deleted.status).toBe(200);
          // The delete finds the object as well
          expect(seen).toEqual([value, value, value, value]);
        });
      }

      it('holds the value as plain data in the objects of triggers', async () => {
        const value = {
          x: { __op: 'Remove', objects: [1] },
          list: [{ __op: 'Add', objects: [1] }],
        };
        const seen = [];
        Parse.Cloud.afterFind('Item', ({ objects }) => {
          seen.push(objects[0].get('data'));
        });
        Parse.Cloud.beforeSave('Item', ({ object, original }) => {
          if (original) {
            seen.push(object.get('data'), original.get('data'));
          }
        });
        const objectId = await create({ data: {}, count: 0 });
        await store('Item', objectId, 'data', value);

        expect((await send('GET', `/classes/Item/${objectId}`)).status).toBe(200);
        expect((await send('PUT', `/classes/Item/${objectId}`, { count: 1 })).status).toBe(200);
        expect(seen).toEqual([value, value, value]);
      });

      it('builds the object of an afterFind trigger in time', async () => {
        Parse.Cloud.afterFind('Item', () => {});
        const objectId = await create({ data: {} });
        await store('Item', objectId, 'data', { x: longOperation() });

        const response = await send('GET', `/classes/Item/${objectId}`);
        expect(response.status).toBe(200);
        expect(response.data.data.x.objects.length).toBe(100000);
        expect(response.elapsed).toBeLessThan(2000);
      });

      it('builds the user of a session in time', async () => {
        let profile;
        Parse.Cloud.define('profile', ({ user }) => {
          profile = user.get('profile');
        });
        const user = { username: 'user', password: 'password', profile: {} };
        const { objectId, sessionToken } = (await send('POST', '/users', user)).data;
        await store('_User', objectId, 'profile', { x: longOperation() });
        const session = { 'X-Parse-Session-Token': sessionToken };

        // The second request takes the user from the cache
        for (let i = 0; i < 2; i++) {
          const response = await send('GET', '/users/me', undefined, session);
          expect(response.status).toBe(200);
          expect(response.elapsed).toBeLessThan(2000);
        }
        const response = await send('POST', '/functions/profile', {}, session);
        expect(response.status).toBe(200);
        expect(response.elapsed).toBeLessThan(2000);
        expect(Object.getPrototypeOf(profile.x)).toBe(Object.prototype);
        expect(profile.x.__op).toBe('AddUnique');
        expect(profile.x.objects.length).toBe(100000);
      });

      it('builds the user of each request with its own copy of the value', async () => {
        Parse.Cloud.define('add', ({ user }) => user.get('profile').x.objects.push(2));
        const user = { username: 'user', password: 'password', profile: {} };
        const { objectId, sessionToken } = (await send('POST', '/users', user)).data;
        await store('_User', objectId, 'profile', { x: { __op: 'Remove', objects: [1] } });
        const session = { 'X-Parse-Session-Token': sessionToken };

        // The requests after the first take the user from the cache
        const lengths = [];
        for (let i = 0; i < 3; i++) {
          lengths.push((await send('POST', '/functions/add', {}, session)).data.result);
        }
        expect(lengths).toEqual([2, 2, 2]);
      });

      it('runs a Cloud Code query for the object in time', async () => {
        Parse.Cloud.define('count', async () => {
          const [object] = await new Parse.Query('Item').find({ useMasterKey: true });
          return object.get('data').x.objects.length;
        });
        const objectId = await create({ data: {} });
        await store('Item', objectId, 'data', { x: longOperation() });

        const response = await send('POST', '/functions/count', {});
        expect(response.status).toBe(200);
        expect(response.data.result).toBe(100000);
        expect(response.elapsed).toBeLessThan(2000);
      });

      describe('LiveQuery', () => {
        let client;

        beforeEach(async () => {
          Parse.CoreManager.getLiveQueryController().setDefaultLiveQueryClient(null);
          await reconfigureServer({
            liveQuery: { classNames: ['Item'] },
            startLiveQueryServer: true,
            verbose: false,
            silent: true,
          });
          client = new Parse.LiveQueryClient({
            applicationId: Parse.applicationId,
            serverURL: 'ws://localhost:8378',
            javascriptKey: 'test',
          });
          client.open();
        });

        afterEach(async () => {
          await client.close();
        });

        it('publishes the update of an object with the value', async () => {
          const value = { x: failing };
          const objectId = await create({ data: {}, count: 0 });
          await store('Item', objectId, 'data', value);
          const subscription = client.subscribe(new Parse.Query('Item'));
          await subscription.subscribePromise;
          const published = new Promise(resolve => subscription.on('update', resolve));

          const response = await send('PUT', `/classes/Item/${objectId}`, { count: 1 });
          expect(response.status).toBe(200);
          const object = await published;
          expect(object.get('count')).toBe(1);
          expect(object.get('data')).toEqual(value);
        });
      });
    });

    describe('write', () => {
      const operation = { __op: 'Increment', amount: 1 };
      const pointer = { __type: 'Pointer', className: 'Other', objectId: 'abc' };
      const file = {
        __type: 'File',
        name: 'file.txt',
        url: 'http://localhost:8378/1/files/test/file.txt',
      };
      const cases = {
        'in an object': { data: { x: operation } },
        'in an array': { list: [operation] },
        'in an object of an array in an object': { data: { a: [{ b: operation }] } },
        'in the objects of an Add operation': { list: { __op: 'Add', objects: [operation] } },
        'in the objects of an AddUnique operation': {
          list: { __op: 'AddUnique', objects: [{ x: operation }] },
        },
        'in the objects of a Remove operation': { list: { __op: 'Remove', objects: [operation] } },
        'in the objects of an operation of a Batch': {
          others: {
            __op: 'Batch',
            ops: [{ __op: 'AddRelation', objects: [{ ...pointer, count: operation }] }],
          },
        },
        'in a pointer': { data: { x: { ...pointer, count: operation } } },
        'in an embedded object': {
          data: { x: { ...pointer, __type: 'Object', count: operation } },
        },
        'beside the keys of a file': { data: { x: { ...file, __op: 'Delete' } } },
        'whose name is not a string': { data: { x: { __op: 1 } } },
      };

      for (const [name, fields] of Object.entries(cases)) {
        it(`rejects an operation ${name} on create`, async () => {
          const response = await send('POST', '/classes/Item', fields);
          expect(response.status).toBe(400);
          expect(response.data).toEqual(nestedKeyError);
          expect(await find()).toEqual([]);
        });

        it(`rejects an operation ${name} on update with the master key`, async () => {
          const objectId = await create({ count: 0 });
          const response = await send('PUT', `/classes/Item/${objectId}`, fields, masterKey);
          expect(response.status).toBe(400);
          expect(response.data).toEqual(nestedKeyError);
          const [object] = await find();
          expect(object.updatedAt).toBe(object.createdAt);
        });
      }

      it('rejects an operation in a value of a dot notation key', async () => {
        const objectId = await create({ data: { a: 1 } });
        const response = await send('PUT', `/classes/Item/${objectId}`, {
          'data.b': { x: operation },
        });
        expect(response.status).toBe(400);
        expect(response.data).toEqual(nestedKeyError);
        expect((await find())[0].data).toEqual({ a: 1 });
      });

      it('rejects a dot notation key with the operation key as a segment', async () => {
        const objectId = await create({ data: { a: 1 } });
        const cases = [
          { 'data.__op': 'AddUnique', 'data.objects': [1] },
          { 'data.__op': { __op: 'AddUnique', objects: [1, 1] } },
          { 'data.x.__op': 'Delete' },
          { 'data.__op.x': 1 },
        ];
        for (const fields of cases) {
          const update = await send('PUT', `/classes/Item/${objectId}`, fields, masterKey);
          expect(update.status).withContext(JSON.stringify(fields)).toBe(400);
          expect(update.data).withContext(JSON.stringify(fields)).toEqual(nestedKeyError);
          const created = await send('POST', '/classes/Item', fields);
          expect(created.status).withContext(JSON.stringify(fields)).toBe(400);
          expect(created.data).withContext(JSON.stringify(fields)).toEqual(nestedKeyError);
        }
        const objects = await find();
        expect(objects.length).toBe(1);
        expect(objects[0].data).toEqual({ a: 1 });
      });

      it('accepts a dot notation key with a segment that starts with the operation key', async () => {
        const objectId = await create({ data: { a: 1 } });
        const response = await send('PUT', `/classes/Item/${objectId}`, {
          'data.__operation': 1,
          'data.b.__op2': 2,
        });
        expect(response.status).toBe(200);
        expect((await find())[0].data).toEqual({ a: 1, __operation: 1, b: { __op2: 2 } });
      });

      it('rejects an operation in a value on sign-up', async () => {
        const response = await send('POST', '/users', {
          username: 'user',
          password: 'password',
          profile: { x: operation },
        });
        expect(response.status).toBe(400);
        expect(response.data).toEqual(nestedKeyError);
        expect(await find('_User')).toEqual([]);
      });

      it('rejects an operation in the auth data of a user', async () => {
        const response = await send('POST', '/users', {
          authData: { anonymous: { id: '00000000-0000-4000-8000-000000000000', x: operation } },
        });
        expect(response.status).toBe(400);
        expect(response.data).toEqual(nestedKeyError);
        expect(await find('_User')).toEqual([]);
      });

      it('rejects an operation that a beforeSave trigger sets in a value', async () => {
        Parse.Cloud.beforeSave('Item', ({ object }) => {
          object.set('data', { x: { __op: 'Increment', amount: 1 } });
        });
        const response = await send('POST', '/classes/Item', { count: 0 });
        expect(response.status).toBe(400);
        expect(response.data).toEqual(nestedKeyError);
        expect(await find()).toEqual([]);
      });

      it('rejects a long operation in a value in time', async () => {
        Parse.Cloud.beforeSave('Item', () => {});
        const fields = { data: { x: longOperation() } };
        const user = { username: 'user', password: 'password', ...fields };
        for (const path of ['/classes/Item', '/users']) {
          const response = await send('POST', path, path === '/users' ? user : fields);
          expect(response.status).toBe(400);
          expect(response.data).toEqual(nestedKeyError);
          expect(response.elapsed).toBeLessThan(2000);
        }
      });

      for (const trigger of ['no trigger', 'a beforeSave trigger', 'an afterSave trigger']) {
        it(`applies the operations of fields with ${trigger}`, async () => {
          const operations = [];
          if (trigger !== 'no trigger') {
            const type = trigger === 'a beforeSave trigger' ? 'beforeSave' : 'afterSave';
            Parse.Cloud[type]('Item', ({ object }) => {
              operations.push(object.op('count')?.constructor, object.op('list')?.constructor);
            });
          }
          const objectId = await create({
            count: { __op: 'Increment', amount: 2 },
            list: { __op: 'Add', objects: [1, pointer] },
            tags: { __op: 'AddUnique', objects: ['a'] },
            none: { __op: 'Remove', objects: [1] },
            gone: { __op: 'Delete' },
            data: { n: 1 },
          });
          expect((await find())[0]).toEqual(
            jasmine.objectContaining({
              count: 2,
              list: [1, pointer],
              tags: ['a'],
              none: [],
              data: { n: 1 },
            })
          );
          const response = await send('PUT', `/classes/Item/${objectId}`, {
            count: { __op: 'Increment', amount: 1 },
            list: { __op: 'Remove', objects: [1] },
            tags: { __op: 'AddUnique', objects: ['a', 'b'] },
            none: { __op: 'Delete' },
            'data.n': { __op: 'Increment', amount: 1 },
            'data.gone': { __op: 'Delete' },
          });
          expect(response.status).toBe(200);
          const [object] = await find();
          expect(object).toEqual(
            jasmine.objectContaining({
              count: 3,
              list: [pointer],
              tags: ['a', 'b'],
              data: { n: 2 },
            })
          );
          expect(object.none).toBeUndefined();
          if (trigger === 'a beforeSave trigger') {
            // The operations of the request, as the object of the trigger holds them
            expect(operations).toEqual([
              Parse.Op.Increment,
              Parse.Op.Add,
              Parse.Op.Increment,
              Parse.Op.Remove,
            ]);
          }
        });
      }

      it('holds null for a field with an unknown operation in the object of a beforeSave trigger', async () => {
        const seen = [];
        Parse.Cloud.beforeSave('Item', ({ object }) => {
          seen.push(object.get('field'));
        });
        const objectId = await create({ count: 0 });
        await send('PUT', `/classes/Item/${objectId}`, { field: { __op: 'Unknown' } });
        expect(seen).toEqual([undefined, null]);
      });

      it('applies the relation operations of a Batch with a beforeSave trigger', async () => {
        Parse.Cloud.beforeSave('Item', () => {});
        const [first, second] = await Parse.Object.saveAll([
          new Parse.Object('Other'),
          new Parse.Object('Other'),
        ]);
        const item = new Parse.Object('Item');
        item.relation('others').add(first);
        await item.save();
        item.relation('others').add(second);
        item.relation('others').remove(first);
        expect(item.op('others').toJSON().__op).toBe('Batch');
        await item.save();

        const others = await item.relation('others').query().find();
        expect(others.map(other => other.id)).toEqual([second.id]);
      });
    });
  });

  describe('(GHSA-ghfx-wcrf-mr56) LiveQuery event for a save that changes a pointer permission field', () => {
    const { sleep } = require('../lib/TestUtils');
    const restHeaders = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    const masterHeaders = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-Master-Key': 'test',
      'Content-Type': 'application/json',
    };
    const owner = { owner: { type: 'Pointer', targetClass: '_User' } };
    const pointer = objectId => ({ __type: 'Pointer', className: '_User', objectId });
    // The event, the secret of its object and the secret of its original object, or false
    // if the event has no original object
    const summary = events =>
      events.map(({ event, object, original }) => [
        event,
        object.secret,
        original ? original.secret : false,
      ]);
    let clients;
    let liveQueryServer;

    beforeEach(async () => {
      clients = [];
      ({ liveQueryServer } = await configure());
    });

    afterEach(async () => {
      await Promise.all(clients.map(client => client.close()));
    });

    async function configure(options) {
      Parse.CoreManager.getLiveQueryController().setDefaultLiveQueryClient(null);
      return reconfigureServer({
        liveQuery: { classNames: ['Document'] },
        liveQueryServerOptions: { keyPairs: { masterKey: 'test', javascriptKey: 'test' } },
        startLiveQueryServer: true,
        verbose: false,
        silent: true,
        ...options,
      });
    }

    // Waits for an event of the subscription, then for events that the server sends late
    const sent = async events => {
      for (let i = 0; events.length === 0; i++) {
        if (i === 500) {
          throw new Error('Timed out');
        }
        await sleep(10);
      }
      await sleep(500);
    };

    async function signUp(username) {
      const response = await request({
        method: 'POST',
        url: `${Parse.serverURL}/users`,
        headers: restHeaders,
        body: { username, password: 'password' },
      });
      return { id: response.data.objectId, sessionToken: response.data.sessionToken };
    }

    // A class that nobody reads without the master key, unless `permissions` grant it
    async function createClass(fields, permissions) {
      await request({
        method: 'POST',
        url: `${Parse.serverURL}/schemas/Document`,
        headers: masterHeaders,
        body: {
          className: 'Document',
          fields: { secret: { type: 'String' }, other: { type: 'String' }, ...fields },
          classLevelPermissions: {
            find: {},
            get: {},
            count: {},
            create: {},
            update: {},
            delete: {},
            addField: {},
            protectedFields: { '*': [] },
            ...permissions,
          },
        },
      });
    }

    // Saves with the master key, or as the user of the session
    async function save(objectId, body, sessionToken) {
      const response = await request({
        method: objectId ? 'PUT' : 'POST',
        url: `${Parse.serverURL}/classes/Document${objectId ? `/${objectId}` : ''}`,
        headers: sessionToken
          ? { ...restHeaders, 'X-Parse-Session-Token': sessionToken }
          : masterHeaders,
        body,
      });
      return objectId || response.data.objectId;
    }

    // Resolves with the events of a subscription to the class
    async function subscribe({ sessionToken, masterKey, where = {}, watch } = {}) {
      const client = new Parse.LiveQueryClient({
        applicationId: Parse.applicationId,
        serverURL: 'ws://localhost:8378',
        javascriptKey: 'test',
        masterKey,
        sessionToken,
      });
      clients.push(client);
      client.open();
      const query = new Parse.Query('Document');
      query.withJSON({ where });
      if (watch) {
        query.watch(watch);
      }
      const subscription = client.subscribe(query, sessionToken);
      const events = [];
      for (const event of ['create', 'enter', 'update', 'leave', 'delete']) {
        // The second argument is the original object if the event has one
        subscription.on(event, (object, original) =>
          events.push({
            event,
            object: object.toJSON(),
            original: original instanceof Parse.Object ? original.toJSON() : undefined,
          })
        );
      }
      await subscription.subscribePromise;
      return events;
    }

    it('sends an enter event without the original object to a user who gains read access through readUserFields', async () => {
      const alice = await signUp('alice');
      const bob = await signUp('bob');
      const carol = await signUp('carol');
      await createClass(owner, { readUserFields: ['owner'] });
      const objectId = await save(null, { owner: pointer(alice.id), secret: 'before' });
      const gaining = await subscribe({ sessionToken: bob.sessionToken });
      const losing = await subscribe({ sessionToken: alice.sessionToken });
      const other = await subscribe({ sessionToken: carol.sessionToken });
      const anonymous = await subscribe();
      const master = await subscribe({ masterKey: 'test' });
      await save(objectId, { owner: pointer(bob.id), secret: 'after' });
      await sent(master);
      expect(summary(master)).toEqual([['update', 'after', 'before']]);
      expect(summary(gaining)).toEqual([['enter', 'after', false]]);
      expect(losing.map(({ object }) => object.secret)).not.toContain('after');
      expect(other).toEqual([]);
      expect(anonymous).toEqual([]);
    });

    it('sends an enter event without the original object to a user who gains read access through pointerFields of the find operation', async () => {
      const alice = await signUp('alice');
      const bob = await signUp('bob');
      await createClass(owner, { find: { pointerFields: ['owner'] } });
      const objectId = await save(null, { owner: pointer(alice.id), secret: 'before' });
      const events = await subscribe({ sessionToken: bob.sessionToken });
      const master = await subscribe({ masterKey: 'test' });
      await save(objectId, { owner: pointer(bob.id), secret: 'after' });
      await sent(master);
      expect(summary(master)).toEqual([['update', 'after', 'before']]);
      expect(summary(events)).toEqual([['enter', 'after', false]]);
    });

    it('sends an enter event without the original object to a user who gains read access through pointerFields of the get operation', async () => {
      const alice = await signUp('alice');
      const bob = await signUp('bob');
      await createClass(owner, { find: { '*': true }, get: { pointerFields: ['owner'] } });
      const objectId = await save(null, { owner: pointer(alice.id), secret: 'before' });
      const events = await subscribe({ sessionToken: bob.sessionToken, where: { objectId } });
      const master = await subscribe({ masterKey: 'test', where: { objectId } });
      await save(objectId, { owner: pointer(bob.id), secret: 'after' });
      await sent(master);
      expect(summary(master)).toEqual([['update', 'after', 'before']]);
      expect(summary(events)).toEqual([['enter', 'after', false]]);
    });

    it('sends an enter event without the original object to a user who is added to an array of pointers', async () => {
      const alice = await signUp('alice');
      const bob = await signUp('bob');
      await createClass({ readers: { type: 'Array' } }, { readUserFields: ['readers'] });
      const objectId = await save(null, { readers: [pointer(alice.id)], secret: 'before' });
      const added = await subscribe({ sessionToken: bob.sessionToken });
      const present = await subscribe({ sessionToken: alice.sessionToken });
      await save(objectId, { readers: [pointer(alice.id), pointer(bob.id)], secret: 'after' });
      await sent(present);
      expect(summary(present)).toEqual([['update', 'after', 'before']]);
      expect(summary(added)).toEqual([['enter', 'after', false]]);
    });

    it('sends an enter event without the original object to a user who gains read access through one of several pointer fields', async () => {
      const alice = await signUp('alice');
      const bob = await signUp('bob');
      await createClass(
        { ...owner, reviewer: { type: 'Pointer', targetClass: '_User' } },
        { find: { pointerFields: ['reviewer'] }, readUserFields: ['owner'] }
      );
      const objectId = await save(null, { owner: pointer(alice.id), secret: 'before' });
      const gaining = await subscribe({ sessionToken: bob.sessionToken });
      const present = await subscribe({ sessionToken: alice.sessionToken });
      await save(objectId, { reviewer: pointer(bob.id), secret: 'after' });
      await sent(present);
      expect(summary(present)).toEqual([['update', 'after', 'before']]);
      expect(summary(gaining)).toEqual([['enter', 'after', false]]);
    });

    it('sends an enter event without the original object to a user who gains read access through a pointer field that the saving user cannot read', async () => {
      const alice = await signUp('alice');
      const bob = await signUp('bob');
      const carol = await signUp('carol');
      await createClass(owner, {
        update: { '*': true },
        readUserFields: ['owner'],
        protectedFields: { '*': ['owner'] },
      });
      const objectId = await save(null, { owner: pointer(alice.id), secret: 'before' });
      const events = await subscribe({ sessionToken: bob.sessionToken });
      const master = await subscribe({ masterKey: 'test' });
      await save(objectId, { owner: pointer(bob.id), secret: 'after' }, carol.sessionToken);
      await sent(master);
      expect(summary(master)).toEqual([['update', 'after', 'before']]);
      expect(summary(events)).toEqual([['enter', 'after', false]]);
    });

    it('does not match the object before the save against the subscription of a user who gains read access', async () => {
      const alice = await signUp('alice');
      const bob = await signUp('bob');
      await createClass(owner, { readUserFields: ['owner'] });
      const objectId = await save(null, { owner: pointer(alice.id), secret: 'before' });
      const before = await subscribe({
        sessionToken: bob.sessionToken,
        where: { secret: 'before' },
      });
      const after = await subscribe({ sessionToken: bob.sessionToken, where: { secret: 'after' } });
      const neither = await subscribe({
        sessionToken: bob.sessionToken,
        where: { secret: 'other' },
      });
      const master = await subscribe({ masterKey: 'test' });
      await save(objectId, { owner: pointer(bob.id), secret: 'after' });
      await sent(master);
      expect(summary(before)).toEqual([]);
      expect(summary(after)).toEqual([['enter', 'after', false]]);
      expect(summary(neither)).toEqual([]);
    });

    it('sends an enter event to a user who gains read access whether or not a watched field changes', async () => {
      const alice = await signUp('alice');
      const bob = await signUp('bob');
      await createClass(owner, { readUserFields: ['owner'] });
      const objectId = await save(null, {
        owner: pointer(alice.id),
        secret: 'before',
        other: 'same',
      });
      const changed = await subscribe({ sessionToken: bob.sessionToken, watch: ['secret'] });
      const unchanged = await subscribe({ sessionToken: bob.sessionToken, watch: ['other'] });
      const master = await subscribe({ masterKey: 'test' });
      await save(objectId, { owner: pointer(bob.id), secret: 'after' });
      await sent(master);
      expect(summary(changed)).toEqual([['enter', 'after', false]]);
      expect(summary(unchanged)).toEqual([['enter', 'after', false]]);
    });

    it('does not send the object before the save to a user who gains read access through the pointer field and loses it through the ACL', async () => {
      const alice = await signUp('alice');
      const bob = await signUp('bob');
      await createClass(owner, { readUserFields: ['owner'] });
      const objectId = await save(null, {
        owner: pointer(alice.id),
        secret: 'before',
        ACL: { [alice.id]: { read: true }, [bob.id]: { read: true } },
      });
      const events = await subscribe({ sessionToken: bob.sessionToken });
      const master = await subscribe({ masterKey: 'test' });
      await save(objectId, {
        owner: pointer(bob.id),
        secret: 'after',
        ACL: { [alice.id]: { read: true } },
      });
      await sent(master);
      expect(summary(events)).toEqual([]);
    });

    it('runs the afterEvent trigger without the original object for a user who gains read access', async () => {
      const seen = [];
      Parse.Cloud.afterLiveQueryEvent('Document', ({ event, original }) => {
        seen.push([event, original ? original.get('secret') : false]);
      });
      const alice = await signUp('alice');
      const bob = await signUp('bob');
      await createClass(owner, { readUserFields: ['owner'] });
      const objectId = await save(null, { owner: pointer(alice.id), secret: 'before' });
      const events = await subscribe({ sessionToken: bob.sessionToken });
      await save(objectId, { owner: pointer(bob.id), secret: 'after' });
      await sent(events);
      expect(seen).toEqual([['enter', false]]);
    });

    // The events of a user who loses read access, without the state after the save
    const expectLeave = (events, bobId) => {
      expect(summary(events)).toEqual([['leave', 'before', 'before']]);
      expect(JSON.stringify(events)).not.toContain('after');
      expect(JSON.stringify(events)).not.toContain(bobId);
    };

    it('sends a leave event with the object before the save to a user who loses read access through readUserFields', async () => {
      const alice = await signUp('alice');
      const bob = await signUp('bob');
      const carol = await signUp('carol');
      await createClass(owner, { readUserFields: ['owner'] });
      const objectId = await save(null, { owner: pointer(alice.id), secret: 'before' });
      const losing = await subscribe({ sessionToken: alice.sessionToken });
      const gaining = await subscribe({ sessionToken: bob.sessionToken });
      const other = await subscribe({ sessionToken: carol.sessionToken });
      const anonymous = await subscribe();
      const master = await subscribe({ masterKey: 'test' });
      await save(objectId, { owner: pointer(bob.id), secret: 'after' });
      await sent(master);
      expect(summary(master)).toEqual([['update', 'after', 'before']]);
      expectLeave(losing, bob.id);
      expect(summary(gaining)).toEqual([['enter', 'after', false]]);
      expect(other).toEqual([]);
      expect(anonymous).toEqual([]);
    });

    it('sends a leave event to a user who loses read access through pointerFields of the find operation', async () => {
      const alice = await signUp('alice');
      const bob = await signUp('bob');
      await createClass(owner, { find: { pointerFields: ['owner'] } });
      const objectId = await save(null, { owner: pointer(alice.id), secret: 'before' });
      const losing = await subscribe({ sessionToken: alice.sessionToken });
      await save(objectId, { owner: pointer(bob.id), secret: 'after' });
      await sent(losing);
      expectLeave(losing, bob.id);
    });

    it('sends a leave event to a user who loses read access through pointerFields of the get operation', async () => {
      const alice = await signUp('alice');
      const bob = await signUp('bob');
      await createClass(owner, { find: { '*': true }, get: { pointerFields: ['owner'] } });
      const objectId = await save(null, { owner: pointer(alice.id), secret: 'before' });
      const losing = await subscribe({ sessionToken: alice.sessionToken, where: { objectId } });
      await save(objectId, { owner: pointer(bob.id), secret: 'after' });
      await sent(losing);
      expectLeave(losing, bob.id);
    });

    it('sends a leave event to a user who is removed from an array of pointers', async () => {
      const alice = await signUp('alice');
      const bob = await signUp('bob');
      await createClass({ readers: { type: 'Array' } }, { readUserFields: ['readers'] });
      const objectId = await save(null, {
        readers: [pointer(alice.id), pointer(bob.id)],
        secret: 'before',
      });
      const removed = await subscribe({ sessionToken: alice.sessionToken });
      const present = await subscribe({ sessionToken: bob.sessionToken });
      await save(objectId, { readers: [pointer(bob.id)], secret: 'after' });
      await sent(present);
      expect(summary(present)).toEqual([['update', 'after', 'before']]);
      await sent(removed);
      expect(summary(removed)).toEqual([['leave', 'before', 'before']]);
      expect(JSON.stringify(removed)).not.toContain('after');
    });

    it('sends a leave event to a user whose pointer is removed from the object', async () => {
      const alice = await signUp('alice');
      await createClass(owner, { readUserFields: ['owner'] });
      const objectId = await save(null, { owner: pointer(alice.id), secret: 'before' });
      const losing = await subscribe({ sessionToken: alice.sessionToken });
      await save(objectId, { owner: { __op: 'Delete' }, secret: 'after' });
      await sent(losing);
      expect(summary(losing)).toEqual([['leave', 'before', 'before']]);
      expect(JSON.stringify(losing)).not.toContain('after');
    });

    it('sends a leave event whether or not a watched field changes', async () => {
      const alice = await signUp('alice');
      const bob = await signUp('bob');
      await createClass(owner, { readUserFields: ['owner'] });
      const objectId = await save(null, {
        owner: pointer(alice.id),
        secret: 'before',
        other: 'same',
      });
      const changed = await subscribe({ sessionToken: alice.sessionToken, watch: ['secret'] });
      const unchanged = await subscribe({ sessionToken: alice.sessionToken, watch: ['other'] });
      await save(objectId, { owner: pointer(bob.id), secret: 'after' });
      await sent(changed);
      expectLeave(changed, bob.id);
      await sent(unchanged);
      expectLeave(unchanged, bob.id);
    });

    it('sends a leave event with the object before the save if the save also stops the object from matching the query', async () => {
      const alice = await signUp('alice');
      const bob = await signUp('bob');
      await createClass(owner, { readUserFields: ['owner'] });
      const objectId = await save(null, { owner: pointer(alice.id), secret: 'before' });
      const matching = await subscribe({
        sessionToken: alice.sessionToken,
        where: { secret: 'before' },
      });
      const notMatching = await subscribe({
        sessionToken: alice.sessionToken,
        where: { secret: 'other' },
      });
      const matchingAfter = await subscribe({
        sessionToken: alice.sessionToken,
        where: { secret: 'after' },
      });
      await save(objectId, { owner: pointer(bob.id), secret: 'after' });
      await sent(matching);
      expectLeave(matching, bob.id);
      expect(notMatching).toEqual([]);
      expect(matchingAfter).toEqual([]);
    });

    it('sends a leave event with the object before the save without the fields that the user cannot read', async () => {
      const alice = await signUp('alice');
      const bob = await signUp('bob');
      await createClass(owner, {
        readUserFields: ['owner'],
        protectedFields: { '*': ['other'] },
      });
      const objectId = await save(null, {
        owner: pointer(alice.id),
        secret: 'before',
        other: 'hidden',
      });
      const losing = await subscribe({ sessionToken: alice.sessionToken });
      await save(objectId, { owner: pointer(bob.id), secret: 'after', other: 'hidden after' });
      await sent(losing);
      expectLeave(losing, bob.id);
      expect(JSON.stringify(losing)).not.toContain('hidden');
    });

    it('sends the leave event to the user who loses read access and the enter event to the user who gains it', async () => {
      const alice = await signUp('alice');
      const bob = await signUp('bob');
      await createClass(owner, { readUserFields: ['owner'] });
      const objectId = await save(null, { owner: pointer(alice.id), secret: 'before' });
      const first = await subscribe({ sessionToken: alice.sessionToken });
      const second = await subscribe({ sessionToken: bob.sessionToken });
      await save(objectId, { owner: pointer(bob.id), secret: 'after' });
      await sent(first);
      await sent(second);
      expectLeave(first, bob.id);
      expect(summary(second)).toEqual([['enter', 'after', false]]);
      // The user who lost read access gets no events of later saves
      await save(objectId, { secret: 'later' });
      await sent(second);
      expect(summary(second)).toEqual([
        ['enter', 'after', false],
        ['update', 'later', 'after'],
      ]);
      expectLeave(first, bob.id);
    });

    it('sends no delete event to a user who lost read access through the pointer field', async () => {
      const alice = await signUp('alice');
      const bob = await signUp('bob');
      await createClass(owner, { readUserFields: ['owner'], delete: { '*': true } });
      const objectId = await save(null, { owner: pointer(alice.id), secret: 'before' });
      const losing = await subscribe({ sessionToken: alice.sessionToken });
      const gaining = await subscribe({ sessionToken: bob.sessionToken });
      await save(objectId, { owner: pointer(bob.id), secret: 'after' });
      await sent(gaining);
      await request({
        method: 'DELETE',
        url: `${Parse.serverURL}/classes/Document/${objectId}`,
        headers: masterHeaders,
      });
      for (let i = 0; i < 500 && !gaining.some(({ event }) => event === 'delete'); i++) {
        await sleep(10);
      }
      await sleep(500);
      expect(gaining.map(({ event }) => event)).toEqual(['enter', 'delete']);
      expectLeave(losing, bob.id);
    });

    it('sends a leave event to a user who loses read access through the ACL while the pointer field is unchanged', async () => {
      const alice = await signUp('alice');
      await createClass(owner, { readUserFields: ['owner'] });
      const objectId = await save(null, {
        owner: pointer(alice.id),
        secret: 'before',
        ACL: { [alice.id]: { read: true } },
      });
      const events = await subscribe({ sessionToken: alice.sessionToken });
      await save(objectId, { secret: 'after', ACL: {} });
      await sent(events);
      expect(summary(events)).toEqual([['leave', 'before', 'before']]);
      expect(JSON.stringify(events)).not.toContain('after');
    });

    it('sends no event to a user who loses read access through the pointer field and the ACL does not grant read access', async () => {
      const alice = await signUp('alice');
      const bob = await signUp('bob');
      await createClass(owner, { readUserFields: ['owner'] });
      const objectId = await save(null, {
        owner: pointer(alice.id),
        secret: 'before',
        ACL: { [bob.id]: { read: true } },
      });
      const events = await subscribe({ sessionToken: alice.sessionToken });
      const master = await subscribe({ masterKey: 'test' });
      await save(objectId, { owner: pointer(bob.id), secret: 'after' });
      await sent(master);
      expect(events).toEqual([]);
    });

    it('runs the afterEvent trigger with the object before the save for a user who loses read access', async () => {
      const seen = [];
      Parse.Cloud.afterLiveQueryEvent('Document', ({ event, object }) => {
        seen.push([event, object.get('secret')]);
      });
      const alice = await signUp('alice');
      const bob = await signUp('bob');
      await createClass(owner, { readUserFields: ['owner'] });
      const objectId = await save(null, { owner: pointer(alice.id), secret: 'before' });
      const events = await subscribe({ sessionToken: alice.sessionToken });
      await save(objectId, { owner: pointer(bob.id), secret: 'after' });
      await sent(events);
      expect(seen).toEqual([['leave', 'before']]);
    });

    it('does not send a leave event to a user who keeps read access through a user permission or loses nothing', async () => {
      const alice = await signUp('alice');
      const bob = await signUp('bob');
      const dave = await signUp('dave');
      await createClass(owner, { find: { [dave.id]: true }, readUserFields: ['owner'] });
      const objectId = await save(null, { owner: pointer(alice.id), secret: 'before' });
      const keeping = await subscribe({ sessionToken: dave.sessionToken });
      await save(objectId, { owner: pointer(bob.id), secret: 'after' });
      await sent(keeping);
      expect(summary(keeping)).toEqual([['update', 'after', 'before']]);
    });

    it('tests the pointer permission of the object before the save only if the save changes a pointer permission field', async () => {
      const alice = await signUp('alice');
      const bob = await signUp('bob');
      await createClass(owner, { readUserFields: ['owner'] });
      const objectId = await save(null, { owner: pointer(alice.id), secret: 'before' });
      const present = await subscribe({ sessionToken: alice.sessionToken });
      const matchesCLP = spyOn(liveQueryServer, '_matchesCLP').and.callThrough();
      // The sixth argument is the object before the save
      const tested = () => matchesCLP.calls.allArgs().map(args => args[5] !== undefined);
      await save(objectId, { secret: 'after' });
      await sent(present);
      expect(tested()).toEqual([false]);
      matchesCLP.calls.reset();
      const gaining = await subscribe({ sessionToken: bob.sessionToken });
      await save(objectId, { owner: pointer(bob.id) });
      await sent(gaining);
      expect(tested()).toEqual([true, true]);
    });

    it('sends the original object to the user of the pointer field for a save that leaves the field unchanged', async () => {
      const alice = await signUp('alice');
      await createClass(owner, { readUserFields: ['owner'] });
      const objectId = await save(null, { owner: pointer(alice.id), secret: 'before' });
      const events = await subscribe({ sessionToken: alice.sessionToken });
      await save(objectId, { secret: 'after' });
      await sent(events);
      expect(summary(events)).toEqual([['update', 'after', 'before']]);
    });

    it('sends the original object to a user who reads the class through a user permission', async () => {
      const alice = await signUp('alice');
      const bob = await signUp('bob');
      const dave = await signUp('dave');
      await createClass(owner, { find: { [dave.id]: true }, readUserFields: ['owner'] });
      const objectId = await save(null, { owner: pointer(alice.id), secret: 'before' });
      const events = await subscribe({ sessionToken: dave.sessionToken });
      await save(objectId, { owner: pointer(bob.id), secret: 'after' });
      await sent(events);
      expect(summary(events)).toEqual([['update', 'after', 'before']]);
    });

    it('sends the original object to a user who reads the class through a role permission', async () => {
      await configure({ enableLiveQueryClassLevelPermissionRoles: true });
      const alice = await signUp('alice');
      const bob = await signUp('bob');
      const dave = await signUp('dave');
      await request({
        method: 'POST',
        url: `${Parse.serverURL}/roles`,
        headers: masterHeaders,
        body: {
          name: 'reviewer',
          ACL: { '*': { read: true } },
          users: { __op: 'AddRelation', objects: [pointer(dave.id)] },
        },
      });
      await createClass(owner, { find: { 'role:reviewer': true }, readUserFields: ['owner'] });
      const objectId = await save(null, { owner: pointer(alice.id), secret: 'before' });
      const events = await subscribe({ sessionToken: dave.sessionToken });
      await save(objectId, { owner: pointer(bob.id), secret: 'after' });
      await sent(events);
      expect(summary(events)).toEqual([['update', 'after', 'before']]);
    });
  });

  describe('(GHSA-g567-wqph-3jpg) Object delete on a class that is not in the schema', () => {
    const SchemaCache = require('../lib/Adapters/Cache/SchemaCache').default;
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    const masterHeaders = { 'X-Parse-Master-Key': 'test' };
    const publicCLP = {
      find: { '*': true },
      count: { '*': true },
      get: { '*': true },
      create: { '*': true },
      update: { '*': true },
      delete: { '*': true },
      addField: { '*': true },
      protectedFields: { '*': [] },
    };
    const lockedDeleteCLP = { ...publicCLP, delete: {} };
    const inheritedProperties = [
      'constructor',
      'hasOwnProperty',
      'isPrototypeOf',
      'propertyIsEnumerable',
      'toLocaleString',
      'toString',
      'valueOf',
    ];
    const send = (method, path, extraHeaders = {}, body) =>
      request({
        method,
        url: `http://localhost:8378/1${path}`,
        headers: { ...headers, ...extraHeaders },
        body,
      }).catch(e => e);
    const signUp = async () => {
      const user = await Parse.User.signUp('user', 'password');
      return { 'X-Parse-Session-Token': user.getSessionToken() };
    };
    const createClass = async (className, classLevelPermissions, count = 1, body = {}) => {
      await send('POST', `/schemas/${className}`, masterHeaders, {
        className,
        classLevelPermissions,
      });
      const objectIds = [];
      for (let i = 0; i < count; i++) {
        const response = await send('POST', `/classes/${className}`, masterHeaders, body);
        expect(response.status).toBe(201);
        objectIds.push(response.data.objectId);
      }
      return objectIds;
    };
    // The class is in the database, but not in the schema cache of this server
    const createUncachedClass = async (className, classLevelPermissions, count, body) => {
      const objectIds = await createClass(className, classLevelPermissions, count, body);
      SchemaCache.del(className);
      // An empty schema cache is loaded from the database again
      expect(SchemaCache.all().length).toBeGreaterThan(0);
      return objectIds;
    };
    const isCached = className => SchemaCache.get(className) !== undefined;
    const exists = async (className, objectId) => {
      const response = await send('GET', `/classes/${className}/${objectId}`, masterHeaders);
      return response.status === 200;
    };

    describe('with client class creation disabled', () => {
      beforeEach(async () => {
        await reconfigureServer({ allowClientClassCreation: false });
      });

      it('rejects delete on a class that does not exist', async () => {
        const response = await send('DELETE', '/classes/NoSuchClass/abc');
        expect(response.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
        expect(response.data.error).toBe('Permission denied');
      });

      it('rejects delete on a class that does not exist with a user session', async () => {
        const response = await send('DELETE', '/classes/NoSuchClass/abc', await signUp());
        expect(response.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      });

      it('rejects delete on a class that does not exist with the method override', async () => {
        const response = await send('POST', '/classes/NoSuchClass/abc', {}, { _method: 'DELETE' });
        expect(response.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      });

      it('rejects delete on a class name that is an inherited object property', async () => {
        for (const className of inheritedProperties) {
          const response = await send('DELETE', `/classes/${className}/abc`);
          expect(response.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
        }
      });

      it('rejects delete of an object of a class that is not in the schema cache', async () => {
        const [objectId] = await createUncachedClass('Uncached', lockedDeleteCLP);
        const response = await send('DELETE', `/classes/Uncached/${objectId}`);
        expect(response.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
        expect(isCached('Uncached')).toBe(false);
        expect(await exists('Uncached', objectId)).toBe(true);
      });

      it('rejects delete of an object of a class that is not in the schema cache with a user session', async () => {
        const sessionHeaders = await signUp();
        const [objectId] = await createUncachedClass('Uncached', lockedDeleteCLP);
        const response = await send('DELETE', `/classes/Uncached/${objectId}`, sessionHeaders);
        expect(response.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
        expect(isCached('Uncached')).toBe(false);
        expect(await exists('Uncached', objectId)).toBe(true);
      });

      it('rejects delete of objects of a class that is not in the schema cache in a batch request', async () => {
        const objectIds = await createUncachedClass('Uncached', lockedDeleteCLP, 2);
        const response = await send(
          'POST',
          '/batch',
          {},
          {
            requests: objectIds.map(objectId => ({
              method: 'DELETE',
              path: `/1/classes/Uncached/${objectId}`,
            })),
          }
        );
        expect(response.data.map(result => result.error?.code)).toEqual([
          Parse.Error.OPERATION_FORBIDDEN,
          Parse.Error.OPERATION_FORBIDDEN,
        ]);
        expect(isCached('Uncached')).toBe(false);
        for (const objectId of objectIds) {
          expect(await exists('Uncached', objectId)).toBe(true);
        }
      });

      it('deletes an object of a class that is not in the schema cache with the master key', async () => {
        const [objectId] = await createUncachedClass('Uncached', lockedDeleteCLP);
        const response = await send('DELETE', `/classes/Uncached/${objectId}`, masterHeaders);
        expect(response.status).toBe(200);
        expect(await exists('Uncached', objectId)).toBe(false);
      });

      it('deletes an object of a class that is not in the schema cache with the maintenance key', async () => {
        const [objectId] = await createUncachedClass('Uncached', lockedDeleteCLP);
        const response = await send('DELETE', `/classes/Uncached/${objectId}`, {
          'X-Parse-Maintenance-Key': 'testing',
        });
        expect(response.status).toBe(200);
        expect(await exists('Uncached', objectId)).toBe(false);
      });

      it('deletes an object of a class that is in the schema', async () => {
        const [objectId] = await createClass('Existing', publicCLP);
        const response = await send('DELETE', `/classes/Existing/${objectId}`);
        expect(response.status).toBe(200);
        expect(await exists('Existing', objectId)).toBe(false);
      });

      it('rejects delete of an object of a system class that is not in the schema cache', async () => {
        const [objectId] = await createUncachedClass('_Product', lockedDeleteCLP, 1, {
          productIdentifier: 'identifier',
          icon: { __type: 'File', name: 'icon.png' },
          order: 1,
          title: 'title',
          subtitle: 'subtitle',
        });
        const response = await send('DELETE', `/classes/_Product/${objectId}`);
        expect(response.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
        expect(isCached('_Product')).toBe(false);
        expect(await exists('_Product', objectId)).toBe(true);
      });

      it('deletes an object of a system class that is in the schema', async () => {
        const user = await Parse.User.signUp('user', 'password');
        const response = await send('DELETE', `/classes/_User/${user.id}`, {
          'X-Parse-Session-Token': user.getSessionToken(),
        });
        expect(response.status).toBe(200);
        expect(await exists('_User', user.id)).toBe(false);
      });

      describe_only_db('mongo')('collection without a schema entry', () => {
        const collection = name => Config.get('test').database.adapter.database.collection(name);

        afterEach(async () => {
          for (const name of ['test_NotAClass', 'test_other__SCHEMA', 'test_constructor']) {
            await collection(name)
              .drop()
              .catch(() => {});
          }
        });

        it('does not delete a document', async () => {
          await collection('test_NotAClass').insertOne({ _id: 'abc' });
          const response = await send('DELETE', '/classes/NotAClass/abc');
          expect(response.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
          expect(await collection('test_NotAClass').countDocuments()).toBe(1);
        });

        it('does not delete a document with a user session', async () => {
          await collection('test_NotAClass').insertOne({ _id: 'abc' });
          const response = await send('DELETE', '/classes/NotAClass/abc', await signUp());
          expect(response.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
          expect(await collection('test_NotAClass').countDocuments()).toBe(1);
        });

        it('does not delete a document of a collection named like an inherited object property', async () => {
          await collection('test_constructor').insertOne({ _id: 'abc' });
          const response = await send('DELETE', '/classes/constructor/abc');
          expect(response.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
          expect(await collection('test_constructor').countDocuments()).toBe(1);
        });

        it('does not delete a document of a schema collection with a longer collection prefix', async () => {
          await collection('test_other__SCHEMA').insertOne({ _id: 'SomeClass' });
          const response = await send('DELETE', '/classes/other__SCHEMA/SomeClass');
          expect(response.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
          expect(await collection('test_other__SCHEMA').countDocuments()).toBe(1);
        });
      });

      describe_only_db('postgres')('table without a schema entry', () => {
        const client = () => Config.get('test').database.adapter._client;

        afterEach(async () => {
          await client().none('DROP TABLE IF EXISTS "NotAClass"');
        });

        it('does not delete a row', async () => {
          await client().none(
            'CREATE TABLE "NotAClass" ("objectId" text PRIMARY KEY, "_rperm" text[], "_wperm" text[])'
          );
          await client().none(`INSERT INTO "NotAClass" ("objectId") VALUES ('abc')`);
          const response = await send('DELETE', '/classes/NotAClass/abc');
          expect(response.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
          const { count } = await client().one('SELECT count(*)::int AS count FROM "NotAClass"');
          expect(count).toBe(1);
        });
      });
    });

    it('does not check the schema when client class creation is enabled', async () => {
      await reconfigureServer({ allowClientClassCreation: true });
      const [objectId] = await createUncachedClass('Uncached', publicCLP);
      expect(isCached('Uncached')).toBe(false);
      const response = await send('DELETE', `/classes/Uncached/${objectId}`);
      expect(response.status).toBe(200);
      expect(await exists('Uncached', objectId)).toBe(false);
    });
  });

  describe('(GHSA-chrg-65rv-q3r7) Query redirected to the target class of a relation', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    const masterHeaders = { 'X-Parse-Master-Key': 'test' };
    const maintenanceHeaders = { 'X-Parse-Maintenance-Key': 'testing' };
    const forbidden = { code: Parse.Error.OPERATION_FORBIDDEN, error: 'Secret is not readable' };
    let parent;
    let visible;
    let hidden;

    const find = (className, where, options = {}, extraHeaders = {}) =>
      request({
        method: 'GET',
        url: `http://localhost:8378/1/classes/${className}`,
        headers: { ...headers, ...extraHeaders },
        qs: { where: JSON.stringify(where), ...options },
      }).then(
        response => response.data,
        error => error.data
      );
    const relatedTo = (object, key) => ({
      $relatedTo: {
        object: { __type: 'Pointer', className: object.className, objectId: object.id },
        key,
      },
    });
    const findRedirected = (options = {}, extraHeaders = {}) =>
      find(
        'Parent',
        relatedTo(parent, 'secrets'),
        { redirectClassNameForKey: 'secrets', ...options },
        extraHeaders
      );
    const denySecrets = () =>
      Parse.Cloud.beforeFind('Secret', () => {
        throw new Parse.Error(Parse.Error.OPERATION_FORBIDDEN, 'Secret is not readable');
      });

    beforeEach(async () => {
      visible = new Parse.Object('Secret', { name: 'visible', visible: true });
      hidden = new Parse.Object('Secret', { name: 'hidden', visible: false });
      await Parse.Object.saveAll([visible, hidden]);
      parent = new Parse.Object('Parent', { name: 'parent' });
      parent.relation('secrets').add([visible, hidden]);
      await parent.save();
    });

    it('runs the beforeFind trigger of the target class', async () => {
      denySecrets();
      expect(await find('Secret', relatedTo(parent, 'secrets'))).toEqual(forbidden);
      expect(await findRedirected()).toEqual(forbidden);
    });

    it('runs the beforeFind validator of the target class that requires the master key', async () => {
      Parse.Cloud.beforeFind('Secret', () => {}, { requireMaster: true });
      expect(await findRedirected()).toEqual({
        code: Parse.Error.VALIDATION_ERROR,
        error: 'Validation failed. Master key is required to complete this request.',
      });
      const response = await findRedirected({}, masterHeaders);
      expect(response.results.length).toBe(2);
    });

    it('runs the beforeFind validator of the target class that requires a user', async () => {
      Parse.Cloud.beforeFind('Secret', () => {}, { requireUser: true });
      expect(await findRedirected()).toEqual({
        code: Parse.Error.VALIDATION_ERROR,
        error: 'Validation failed. Please login to continue.',
      });
      const user = await Parse.User.signUp('user', 'password');
      const response = await findRedirected(
        {},
        { 'X-Parse-Session-Token': user.getSessionToken() }
      );
      expect(response.results.length).toBe(2);
    });

    it('applies the constraints that the beforeFind trigger of the target class adds', async () => {
      Parse.Cloud.beforeFind('Secret', req => {
        req.query.equalTo('visible', true);
      });
      const response = await findRedirected();
      expect(response.results.map(result => result.name)).toEqual(['visible']);
    });

    it('applies the options that the beforeFind trigger of the target class sets', async () => {
      Parse.Cloud.beforeFind('Secret', req => {
        req.query.select('name');
        req.query.ascending('name');
        req.query.limit(1);
      });
      const response = await findRedirected();
      expect(response.results.length).toBe(1);
      expect(response.results[0].name).toBe('hidden');
      expect(response.results[0].visible).toBeUndefined();
    });

    it('runs the beforeFind trigger of the target class for a count', async () => {
      const counts = [];
      Parse.Cloud.beforeFind('Secret', req => {
        counts.push(req.count);
        req.query.equalTo('visible', true);
      });
      const response = await findRedirected({ count: '1', limit: '0' });
      expect(response.count).toBe(1);
      expect(counts).toEqual([true]);
    });

    it('runs the beforeFind trigger of the target class with the master key and the maintenance key', async () => {
      const masters = [];
      Parse.Cloud.beforeFind('Secret', req => {
        masters.push(req.master);
      });
      expect((await findRedirected({}, masterHeaders)).results.length).toBe(2);
      expect((await findRedirected({}, maintenanceHeaders)).results.length).toBe(2);
      expect(masters).toEqual([true, false]);
    });

    it('runs the beforeFind trigger of the queried class before the trigger of the target class', async () => {
      const classNames = [];
      Parse.Cloud.beforeFind('Parent', req => {
        classNames.push(req.query.className);
      });
      Parse.Cloud.beforeFind('Secret', req => {
        classNames.push(req.query.className);
      });
      const response = await findRedirected();
      expect(response.results.length).toBe(2);
      expect(classNames).toEqual(['Parent', 'Secret']);
    });

    it('runs the beforeFind trigger once for a relation to the queried class', async () => {
      const friend = new Parse.Object('Parent', { name: 'friend' });
      await friend.save();
      parent.relation('friends').add(friend);
      await parent.save();
      const classNames = [];
      Parse.Cloud.beforeFind('Parent', req => {
        classNames.push(req.query.className);
      });
      const response = await find('Parent', relatedTo(parent, 'friends'), {
        redirectClassNameForKey: 'friends',
      });
      expect(response.results.map(result => result.objectId)).toEqual([friend.id]);
      expect(classNames).toEqual(['Parent']);
    });

    it('uses the objects that the beforeFind trigger of the target class returns', async () => {
      const user = await Parse.User.signUp('user', 'password');
      const other = new Parse.Object('Secret', { name: 'other' });
      const restricted = new Parse.Object('Secret', { name: 'restricted' });
      const owned = new Parse.Object('Secret', { name: 'owned' });
      restricted.setACL(new Parse.ACL());
      owned.setACL(new Parse.ACL(user));
      await Parse.Object.saveAll([other, restricted, owned]);
      Parse.Cloud.beforeFind('Secret', () => [other, restricted, owned]);
      Parse.Cloud.afterFind('Secret', req => {
        for (const object of req.objects) {
          object.set('afterFind', true);
        }
        return req.objects;
      });
      const summarize = response =>
        response.results.map(result => [result.name, result.className, result.afterFind]).sort();
      expect(summarize(await findRedirected())).toEqual([['other', 'Secret', true]]);
      const session = { 'X-Parse-Session-Token': user.getSessionToken() };
      expect(summarize(await findRedirected({}, session))).toEqual([
        ['other', 'Secret', true],
        ['owned', 'Secret', true],
      ]);
      for (const privileged of [masterHeaders, maintenanceHeaders]) {
        expect(summarize(await findRedirected({}, privileged))).toEqual([
          ['other', 'Secret', true],
          ['owned', 'Secret', true],
          ['restricted', 'Secret', true],
        ]);
      }
    });

    it('checks the objects that the beforeFind trigger of the queried class returns against the queried class', async () => {
      await reconfigureServer({ allowCustomObjectId: true });
      const create = (className, body) =>
        request({
          method: 'POST',
          url: `http://localhost:8378/1/classes/${className}`,
          headers: { ...headers, ...masterHeaders },
          body,
        });
      await create('Secret', { objectId: 'sharedId01', name: 'secret' });
      await create('Parent', { objectId: 'sharedId01', name: 'linker' });
      denySecrets();
      Parse.Cloud.beforeFind('Parent', () => [
        Parse.Object.extend('Parent').createWithoutData('sharedId01'),
      ]);
      const response = await findRedirected();
      expect(response.results.map(result => result.name)).toEqual(['linker']);
    });

    it('returns no objects when the beforeFind trigger of the target class returns an empty list', async () => {
      Parse.Cloud.beforeFind('Secret', () => []);
      const response = await findRedirected();
      expect(response.results).toEqual([]);
    });

    it('runs the beforeFind trigger of the target class for a relation query of an object that was not fetched', async () => {
      Parse.Cloud.beforeFind('Secret', req => {
        req.query.equalTo('visible', true);
      });
      const unfetched = Parse.Object.extend('Parent').createWithoutData(parent.id);
      const results = await unfetched.relation('secrets').query().find();
      expect(results.map(result => [result.className, result.get('name')])).toEqual([
        ['Secret', 'visible'],
      ]);
    });

    it('runs the beforeFind trigger of the target class of a relation that a client adds', async () => {
      denySecrets();
      const linker = new Parse.Object('Linker');
      linker.relation('linked').add(visible);
      await linker.save();
      const response = await find('Linker', relatedTo(linker, 'linked'), {
        redirectClassNameForKey: 'linked',
      });
      expect(response).toEqual(forbidden);
    });

    describe('in a subquery', () => {
      const subquery = () => ({
        className: 'Parent',
        where: relatedTo(parent, 'secrets'),
        redirectClassNameForKey: 'secrets',
      });
      const wheres = () => ({
        $inQuery: { secret: { $inQuery: subquery() } },
        $notInQuery: { secret: { $notInQuery: subquery() } },
        $select: { name: { $select: { query: subquery(), key: 'name' } } },
        $dontSelect: { name: { $dontSelect: { query: subquery(), key: 'name' } } },
      });

      beforeEach(async () => {
        await Parse.Object.saveAll([
          new Parse.Object('Holder', { name: 'visible', secret: visible }),
          new Parse.Object('Holder', { name: 'hidden', secret: hidden }),
        ]);
      });

      it('runs the beforeFind trigger of the target class', async () => {
        denySecrets();
        for (const [operator, where] of Object.entries(wheres())) {
          expect(await find('Holder', where))
            .withContext(operator)
            .toEqual(forbidden);
        }
      });

      it('runs the beforeFind validator of the target class', async () => {
        Parse.Cloud.beforeFind('Secret', () => {}, { requireUser: true });
        const user = await Parse.User.signUp('user', 'password');
        const session = { 'X-Parse-Session-Token': user.getSessionToken() };
        const expected = { $inQuery: 2, $notInQuery: 0, $select: 2, $dontSelect: 0 };
        for (const [operator, where] of Object.entries(wheres())) {
          expect(await find('Holder', where))
            .withContext(operator)
            .toEqual({
              code: Parse.Error.VALIDATION_ERROR,
              error: 'Validation failed. Please login to continue.',
            });
          const response = await find('Holder', where, {}, session);
          expect(response.results.length).withContext(operator).toBe(expected[operator]);
        }
      });

      it('applies the constraints that the beforeFind trigger of the target class adds', async () => {
        Parse.Cloud.beforeFind('Secret', req => {
          req.query.equalTo('visible', true);
        });
        const expected = {
          $inQuery: ['visible'],
          $notInQuery: ['hidden'],
          $select: ['visible'],
          $dontSelect: ['hidden'],
        };
        for (const [operator, where] of Object.entries(wheres())) {
          const response = await find('Holder', where);
          expect(response.results.map(result => result.name))
            .withContext(operator)
            .toEqual(expected[operator]);
        }
      });
    });
  });

  describe('(GHSA-3w8h-vhjc-mhmp) LiveQuery message with a long list of keys or watched fields', () => {
    const { sleep } = require('../lib/TestUtils');
    const { ParseLiveQueryServer } = require('../lib/LiveQuery/ParseLiveQueryServer');
    const strings = (prefix, length) => Array.from({ length }, (_, i) => `${prefix}${i}`);
    let sockets;

    beforeEach(async () => {
      sockets = [];
      await reconfigureServer({
        liveQuery: { classNames: ['Item'] },
        startLiveQueryServer: true,
        verbose: false,
        silent: true,
      });
    });

    afterEach(async () => {
      for (const socket of sockets) {
        if (socket.readyState !== ws.CLOSED) {
          await new Promise(resolve => {
            socket.once('close', resolve);
            socket.close();
          });
        }
      }
    });

    // Opens a WebSocket to the LiveQuery server and collects the messages it receives
    async function openSocket() {
      const socket = new ws('ws://localhost:8378/1');
      sockets.push(socket);
      const messages = [];
      socket.on('message', data => messages.push(JSON.parse(data.toString())));
      await new Promise((resolve, reject) => {
        socket.on('open', resolve);
        socket.on('error', reject);
      });
      const send = message => socket.send(JSON.stringify(message));
      const waitForMessage = async predicate => {
        for (let i = 0; i < 500 && !messages.some(predicate); i++) {
          await sleep(20);
        }
        return messages.find(predicate);
      };
      return { messages, send, waitForMessage };
    }

    async function connect() {
      const socket = await openSocket();
      socket.send({ op: 'connect', applicationId: Parse.applicationId });
      expect(await socket.waitForMessage(message => message.op === 'connected')).toBeDefined();
      return socket;
    }

    // Sends the message and returns the first error with the time until it arrived
    async function sendForError(socket, message) {
      const start = Date.now();
      socket.send(message);
      const error = await socket.waitForMessage(received => received.op === 'error');
      return { error, elapsed: Date.now() - start };
    }

    for (const op of ['subscribe', 'update']) {
      for (const field of ['keys', 'watch']) {
        it(`answers a ${op} message with a long ${field} list without a connect message in time`, async () => {
          const socket = await openSocket();
          const { error, elapsed } = await sendForError(socket, {
            op,
            requestId: 1,
            query: { className: 'Item', where: {}, [field]: strings('k', 50000) },
          });
          expect(error.code).toBe(2);
          expect(elapsed).toBeLessThan(1000);
        });

        it(`rejects a ${op} message with a repeated item at the end of a long ${field} list in time`, async () => {
          const socket = await openSocket();
          const { error, elapsed } = await sendForError(socket, {
            op,
            requestId: 1,
            query: { className: 'Item', where: {}, [field]: [...strings('k', 50000), 'k49999'] },
          });
          expect(error).toEqual({
            op: 'error',
            error: 'Array items are not unique (indices 49999 and 50000)',
            code: 1,
            reconnect: true,
            requestId: null,
          });
          expect(elapsed).toBeLessThan(1000);
        });
      }
    }

    for (const [type, items] of [
      ['number', Array.from({ length: 40000 }, (_, i) => i)],
      ['object', Array.from({ length: 20000 }, (_, i) => ({ k: i }))],
    ]) {
      it(`rejects a long keys list of ${type} items in time`, async () => {
        const socket = await openSocket();
        const { error, elapsed } = await sendForError(socket, {
          op: 'subscribe',
          requestId: 1,
          query: { className: 'Item', where: {}, keys: items },
        });
        expect(error).toEqual(
          jasmine.objectContaining({ code: 1, error: `Invalid type: ${type} (expected string)` })
        );
        expect(elapsed).toBeLessThan(1000);
      });
    }

    it('names the first item that occurs again in the error of a repeated item', async () => {
      const socket = await openSocket();
      const { error } = await sendForError(socket, {
        op: 'subscribe',
        requestId: 1,
        query: { className: 'Item', where: {}, keys: ['a', 'b', 'b', 'a'] },
      });
      expect(error).toEqual(
        jasmine.objectContaining({ code: 1, error: 'Array items are not unique (indices 0 and 3)' })
      );
    });

    it('rejects a subscription with a repeated watched field', async () => {
      const socket = await connect();
      const { error } = await sendForError(socket, {
        op: 'subscribe',
        requestId: 1,
        query: { className: 'Item', where: {}, watch: ['name', 'name'] },
      });
      expect(error).toEqual(
        jasmine.objectContaining({ code: 1, error: 'Array items are not unique (indices 0 and 1)' })
      );
      await sleep(100);
      expect(socket.messages.some(message => message.op === 'subscribed')).toBe(false);
    });

    it('rejects a list with more than 1,000,000 items', async () => {
      const socket = await openSocket();
      const { error } = await sendForError(socket, {
        op: 'subscribe',
        requestId: 1,
        query: { className: 'Item', where: {}, watch: Array(1000001).fill('a') },
      });
      expect(error).toEqual(
        jasmine.objectContaining({ code: 1, error: 'Array is too long (1000001), maximum 1000000' })
      );
    });

    it('accepts a list with 1,000,000 distinct items', async () => {
      const socket = await openSocket();
      const { error } = await sendForError(socket, {
        op: 'subscribe',
        requestId: 1,
        query: { className: 'Item', where: {}, keys: strings('k', 1000000) },
      });
      expect(error.code).toBe(2);
    });

    it('delivers events for a subscription with long lists of keys and watched fields', async () => {
      const socket = await connect();
      socket.send({
        op: 'subscribe',
        requestId: 1,
        query: {
          className: 'Item',
          where: {},
          keys: [...strings('k', 50000), 'name'],
          watch: [...strings('w', 50000), 'name'],
        },
      });
      expect(await socket.waitForMessage(message => message.op === 'subscribed')).toBeDefined();
      const item = await new Parse.Object('Item').save({ name: 'a', other: 1 });
      const created = await socket.waitForMessage(message => message.op === 'create');
      expect(created.object.name).toBe('a');
      expect(created.object.other).toBeUndefined();
      // Not a watched field, so no event; events of one client arrive in order
      await item.save({ other: 2 });
      await item.save({ name: 'b' });
      const updated = await socket.waitForMessage(message => message.op === 'update');
      expect(updated.object.name).toBe('b');
      expect(socket.messages.filter(message => message.op === 'update').length).toBe(1);
    });

    it('checks a long watch list against objects with many fields in time', () => {
      const object = attributes => {
        const parseObject = new Parse.Object('Item');
        parseObject._finishFetch({ className: 'Item', ...attributes });
        return parseObject;
      };
      const fields = Object.fromEntries(strings('f', 4000).map((name, i) => [name, i]));
      const client = { getSubscriptionInfo: () => ({ watch: [...strings('w', 4000), 'f3999'] }) };
      const check = message => {
        const start = Date.now();
        const changed = ParseLiveQueryServer.prototype._checkWatchFields.call({}, client, 1, message);
        return { changed, elapsed: Date.now() - start };
      };
      const unchanged = check({
        currentParseObject: object(fields),
        originalParseObject: object(fields),
      });
      const changed = check({
        currentParseObject: object({ ...fields, f3999: 'changed' }),
        originalParseObject: object(fields),
      });
      const created = check({ currentParseObject: object(fields) });
      expect(unchanged.changed).toBe(false);
      expect(changed.changed).toBe(true);
      expect(created.changed).toBe(true);
      expect(unchanged.elapsed + changed.elapsed + created.elapsed).toBeLessThan(1000);
    });
  });

  describe('(GHSA-qpq8-9589-f9p9) Array operation with many values', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    const send = async (method, path, body, extraHeaders) => {
      const start = Date.now();
      const response = await request({
        method,
        url: `${Parse.serverURL}${path}`,
        headers: { ...headers, ...extraHeaders },
        body: JSON.stringify(body),
      }).catch(e => e);
      return { status: response.status, data: response.data, elapsed: Date.now() - start };
    };
    const create = async (path, body) => {
      const response = await send('POST', path, body);
      expect(response.status).toBe(201);
      return response.data;
    };
    const strings = (prefix, count) => Array.from({ length: count }, (_, i) => `${prefix}${i}`);
    // Operations whose values the SDK compared pairwise
    const operations = {
      'an AddUnique of many values': () => ({
        __op: 'AddUnique',
        objects: strings('value', 100000),
      }),
      'a Remove of many values': () => ({ __op: 'Remove', objects: strings('value', 100000) }),
      'an AddRelation of many objects': () => ({
        __op: 'AddRelation',
        objects: strings('id', 100000),
      }),
      'a Batch of many operations': () => ({
        __op: 'Batch',
        ops: strings('id', 50000).map(id => ({ __op: 'AddRelation', objects: [id] })),
      }),
    };
    const addUnique = operations['an AddUnique of many values'];
    const remove = operations['a Remove of many values'];
    const user = { username: 'user', password: 'password' };
    const unknownProvider = { unknown: { id: 'id' } };
    const unsupportedService = {
      code: Parse.Error.UNSUPPORTED_SERVICE,
      error: 'This authentication method is unsupported.',
    };

    it('signs up a user with an AddUnique of many values in time', async () => {
      const response = await send('POST', '/users', { ...user, tags: addUnique() });
      expect(response.status).toBe(201);
      expect(response.elapsed).toBeLessThan(2000);
    });

    it('signs up a user with an email and a Remove of many values in time', async () => {
      const response = await send('POST', '/users', {
        ...user,
        email: 'user@example.com',
        tags: remove(),
      });
      expect(response.status).toBe(201);
      expect(response.elapsed).toBeLessThan(2000);
    });

    it('changes the email of a user with an AddUnique of many values in time', async () => {
      const { objectId, sessionToken } = await create('/users', user);
      const response = await send(
        'PUT',
        `/users/${objectId}`,
        { email: 'user@example.com', tags: addUnique() },
        { 'X-Parse-Session-Token': sessionToken }
      );
      expect(response.status).toBe(200);
      expect(response.elapsed).toBeLessThan(2000);
    });

    for (const [name, operation] of Object.entries(operations)) {
      it(`rejects a sign-up with auth data of an unknown provider and ${name} in time`, async () => {
        const response = await send('POST', '/users', {
          authData: unknownProvider,
          tags: operation(),
        });
        expect(response.data).toEqual(unsupportedService);
        expect(response.elapsed).toBeLessThan(2000);
      });
    }

    it('rejects a log-in with auth data of an unknown provider and an AddUnique of many values in time', async () => {
      await create('/users', { ...user, tags: strings('stored', 10000) });
      const response = await send('POST', '/login', {
        ...user,
        authData: unknownProvider,
        tags: addUnique(),
      });
      expect(response.data).toEqual(unsupportedService);
      expect(response.elapsed).toBeLessThan(2000);
    });

    it('rejects a log-in with auth data of an unknown provider and a Remove of a value stored many times in time', async () => {
      await create('/users', { ...user, tags: Array(200000).fill('value') });
      const response = await send('POST', '/login', {
        ...user,
        authData: unknownProvider,
        tags: { __op: 'Remove', objects: ['value'] },
      });
      expect(response.data).toEqual(unsupportedService);
      expect(response.elapsed).toBeLessThan(2000);
    });

    for (const [name, operation] of [
      ['an AddUnique of many values', addUnique],
      ['a Remove of many values', remove],
    ]) {
      for (const [trigger, withTrigger] of [
        ['beforeSave', 'a beforeSave'],
        ['afterSave', 'an afterSave'],
      ]) {
        it(`updates an object with ${name} on a class with ${withTrigger} trigger in time`, async () => {
          Parse.Cloud[trigger]('Item', () => {});
          const { objectId } = await create('/classes/Item', { tags: strings('stored', 10) });
          const response = await send('PUT', `/classes/Item/${objectId}`, { tags: operation() });
          expect(response.status).toBe(200);
          expect(response.elapsed).toBeLessThan(2000);
        });
      }

      it(`creates an object with ${name} on a LiveQuery class in time`, async () => {
        await reconfigureServer({ liveQuery: { classNames: ['Item'] } });
        const response = await send('POST', '/classes/Item', { tags: operation() });
        expect(response.status).toBe(201);
        expect(response.elapsed).toBeLessThan(2000);
      });
    }
  });

  describe('(GHSA-3m65-r3cm-m77q) Role write that is rejected', () => {
    const headers = {
      'Content-Type': 'application/json',
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
    };
    const masterHeaders = { ...headers, 'X-Parse-Master-Key': 'test' };
    const send = async (method, path, body, requestHeaders = headers) => {
      try {
        const response = await request({
          method,
          url: `${Parse.serverURL}${path}`,
          headers: requestHeaders,
          body,
          json: true,
        });
        return { status: response.status, data: response.data };
      } catch (error) {
        return { status: error.status, data: error.data };
      }
    };
    const marker = { stored: true };
    // Entries in the user and role cache that only a cache clear removes
    const putMarkers = async () => {
      const { cacheController } = Config.get(Parse.applicationId);
      await cacheController.user.put('marker', marker);
      await cacheController.role.put('marker', marker);
    };
    const getMarkers = async () => {
      const { cacheController } = Config.get(Parse.applicationId);
      return {
        user: await cacheController.user.get('marker'),
        role: await cacheController.role.get('marker'),
      };
    };
    const createRole = async (name, acl) => {
      const role = new Parse.Role(name, acl);
      await role.save(null, { useMasterKey: true });
      return role;
    };
    const readOnlyAcl = () => {
      const acl = new Parse.ACL();
      acl.setPublicReadAccess(true);
      return acl;
    };

    it('does not clear the cache on an update of a role without write access', async () => {
      const role = await createRole('Readable', readOnlyAcl());
      await putMarkers();
      const response = await send('PUT', `/roles/${role.id}`, {});
      expect(response.status).toBe(404);
      expect(response.data.code).toBe(Parse.Error.OBJECT_NOT_FOUND);
      expect(await getMarkers()).toEqual({ user: marker, role: marker });
    });

    it('does not clear the cache on an update of a role that does not exist', async () => {
      await putMarkers();
      const response = await send('PUT', '/roles/doesNotExist', {});
      expect(response.status).toBe(404);
      expect(response.data.code).toBe(Parse.Error.OBJECT_NOT_FOUND);
      expect(await getMarkers()).toEqual({ user: marker, role: marker });
    });

    it('does not clear the cache or the LiveQuery role cache on an update of a role by a user without write access', async () => {
      const user = await Parse.User.signUp('user', 'password');
      const role = await createRole('Readable', readOnlyAcl());
      await putMarkers();
      const { liveQueryController } = Config.get(Parse.applicationId);
      const clearCachedRoles = spyOn(liveQueryController, 'clearCachedRoles').and.callThrough();
      const response = await send('PUT', `/roles/${role.id}`, {}, {
        ...headers,
        'X-Parse-Session-Token': user.getSessionToken(),
      });
      expect(response.status).toBe(404);
      expect(response.data.code).toBe(Parse.Error.OBJECT_NOT_FOUND);
      expect(await getMarkers()).toEqual({ user: marker, role: marker });
      expect(clearCachedRoles).not.toHaveBeenCalled();
    });

    it('does not clear the cache on an update of a role with an unresolved ACL', async () => {
      const role = await createRole('Readable', readOnlyAcl());
      await putMarkers();
      const response = await send('PUT', `/roles/${role.id}`, {
        ACL: { '*unresolved': { read: true } },
      });
      expect(response.data.code).toBe(Parse.Error.INVALID_ACL);
      expect(await getMarkers()).toEqual({ user: marker, role: marker });
    });

    it('does not clear the cache on a creation of a role with a name that exists', async () => {
      // Creates the unique index on the role name
      await reconfigureServer();
      await createRole('Readable', readOnlyAcl());
      await putMarkers();
      const response = await send('POST', '/roles', {
        name: 'Readable',
        ACL: { '*': { read: true } },
      });
      expect(response.data.code).toBe(Parse.Error.DUPLICATE_VALUE);
      expect(await getMarkers()).toEqual({ user: marker, role: marker });
    });

    it('does not clear the cache on an update of a role that the class-level permissions do not allow', async () => {
      const role = await createRole('Readable', readOnlyAcl());
      await send(
        'PUT',
        '/schemas/_Role',
        {
          classLevelPermissions: {
            find: { '*': true },
            get: { '*': true },
            count: { '*': true },
            create: {},
            update: {},
            delete: {},
            addField: {},
            protectedFields: { '*': [] },
          },
        },
        masterHeaders
      );
      await putMarkers();
      const response = await send('PUT', `/roles/${role.id}`, {});
      expect(response.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      expect(await getMarkers()).toEqual({ user: marker, role: marker });
    });

    it('does not clear the cache on updates of roles without write access in a batch request', async () => {
      const role = await createRole('Readable', readOnlyAcl());
      await putMarkers();
      const response = await send('POST', '/batch', {
        requests: [
          { method: 'PUT', path: `/1/classes/_Role/${role.id}`, body: {} },
          { method: 'PUT', path: '/1/roles/doesNotExist', body: {} },
        ],
      });
      expect(response.status).toBe(200);
      expect(response.data.map(result => result.error?.code)).toEqual([
        Parse.Error.OBJECT_NOT_FOUND,
        Parse.Error.OBJECT_NOT_FOUND,
      ]);
      expect(await getMarkers()).toEqual({ user: marker, role: marker });
    });

    it('clears the role cache and the LiveQuery role cache after an update of a role by a user with write access', async () => {
      const user = await Parse.User.signUp('user', 'password');
      const acl = readOnlyAcl();
      acl.setWriteAccess(user, true);
      const role = await createRole('Writable', acl);
      await putMarkers();
      const { liveQueryController } = Config.get(Parse.applicationId);
      const clearCachedRoles = spyOn(liveQueryController, 'clearCachedRoles').and.callThrough();
      const response = await send('PUT', `/roles/${role.id}`, {}, {
        ...headers,
        'X-Parse-Session-Token': user.getSessionToken(),
      });
      expect(response.status).toBe(200);
      expect((await getMarkers()).role).toBeNull();
      expect(clearCachedRoles).toHaveBeenCalledTimes(1);
      expect(clearCachedRoles.calls.mostRecent().args[0].id).toBe(user.id);
    });

    it('clears the role cache after a creation of a role', async () => {
      await putMarkers();
      const response = await send(
        'POST',
        '/roles',
        { name: 'Created', ACL: { '*': { read: true } } },
        masterHeaders
      );
      expect(response.status).toBe(201);
      expect((await getMarkers()).role).toBeNull();
    });

    it('applies a removal of a user from a role to the next request of the user', async () => {
      const user = await Parse.User.signUp('member', 'password');
      const role = new Parse.Role('Reader', new Parse.ACL());
      role.getUsers().add(user);
      await role.save(null, { useMasterKey: true });
      const acl = new Parse.ACL();
      acl.setRoleReadAccess('Reader', true);
      const object = new Parse.Object('Secret');
      object.setACL(acl);
      await object.save(null, { useMasterKey: true });
      const sessionHeaders = { ...headers, 'X-Parse-Session-Token': user.getSessionToken() };
      const before = await send('GET', `/classes/Secret/${object.id}`, undefined, sessionHeaders);
      expect(before.status).toBe(200);
      const removal = await send(
        'PUT',
        `/roles/${role.id}`,
        {
          users: {
            __op: 'RemoveRelation',
            objects: [{ __type: 'Pointer', className: '_User', objectId: user.id }],
          },
        },
        masterHeaders
      );
      expect(removal.status).toBe(200);
      const after = await send('GET', `/classes/Secret/${object.id}`, undefined, sessionHeaders);
      expect(after.status).toBe(404);
      expect(after.data.code).toBe(Parse.Error.OBJECT_NOT_FOUND);
    });
  });

  describe('(GHSA-x3vp-846m-qmf3) Include and subquery of a class whose beforeFind trigger returns objects', () => {
    const headers = {
      'Content-Type': 'application/json',
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
    };
    const masterKey = { 'X-Parse-Master-Key': 'test' };
    const includeNotAllowed = {
      code: Parse.Error.INVALID_QUERY,
      error: 'Including the objects of pointer fields is not allowed',
    };
    let holder;

    const find = (params, extraHeaders = {}) =>
      request({
        url: 'http://localhost:8378/1/classes/Holder',
        headers: { ...headers, ...extraHeaders },
        qs: params,
      }).then(
        response => response.data,
        error => error.data
      );
    const graphQL = query =>
      fetch('http://localhost:8378/graphql', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Parse-Application-Id': 'test',
          'X-Parse-Javascript-Key': 'test',
        },
        body: JSON.stringify({ query }),
      }).then(response => response.json());
    // Subqueries on the class whose trigger returns objects
    const subqueries = () => {
      const relatedTo = {
        $relatedTo: {
          object: { __type: 'Pointer', className: 'Holder', objectId: holder.id },
          key: 'vaults',
        },
      };
      const secret = { code: { $regex: '^SEC' } };
      return {
        $inQuery: { vault: { $inQuery: { className: 'Vault', where: secret } } },
        $notInQuery: { vault: { $notInQuery: { className: 'Vault', where: secret } } },
        $select: {
          name: { $select: { query: { className: 'Vault', where: secret }, key: 'name' } },
        },
        $dontSelect: {
          name: { $dontSelect: { query: { className: 'Vault', where: secret }, key: 'name' } },
        },
        '$inQuery redirected to the class': {
          vault: {
            $inQuery: { className: 'Holder', where: relatedTo, redirectClassNameForKey: 'vaults' },
          },
        },
      };
    };

    beforeEach(async () => {
      await reconfigureServer({
        mountGraphQL: true,
        requestComplexity: { allowInclude: false, allowSubqueries: false },
      });
      const visible = new Parse.Object('Vault', { name: 'visible', code: 'PUB-111' });
      const hidden = new Parse.Object('Vault', { name: 'hidden', code: 'SECRET-777' });
      await Parse.Object.saveAll([visible, hidden]);
      holder = new Parse.Object('Holder', { name: 'hidden', vault: hidden });
      holder.relation('vaults').add([visible, hidden]);
      await holder.save();
      // The trigger returns only the visible object
      Parse.Cloud.beforeFind('Vault', () => [visible]);
    });

    it('rejects an include of the class without the master key when includes are not allowed', async () => {
      const options = {
        include: { include: 'vault' },
        'include=*': { include: '*' },
        keys: { keys: 'vault.code' },
        excludeKeys: { excludeKeys: 'vault.name' },
      };
      for (const [context, params] of Object.entries(options)) {
        expect(await find(params))
          .withContext(context)
          .toEqual(includeNotAllowed);
      }
    });

    it('rejects a subquery on the class without the master key when subqueries are not allowed', async () => {
      for (const [context, where] of Object.entries(subqueries())) {
        expect(await find({ where: JSON.stringify(where) }))
          .withContext(context)
          .toEqual({
            code: Parse.Error.INVALID_QUERY,
            error: `${context.split(' ')[0]} operator is not allowed`,
          });
      }
    });

    it('rejects an include and a subquery of the class through the GraphQL API without the master key', async () => {
      const include = await graphQL('{ holders { edges { node { vault { code } } } } }');
      expect(include.errors?.[0]?.extensions?.code).toBe(Parse.Error.INVALID_QUERY);
      expect(include.errors?.[0]?.message).toBe(includeNotAllowed.error);
      const subquery = await graphQL(
        '{ holders(where: { vault: { have: { code: { equalTo: "SECRET-777" } } } }) { edges { node { name } } } }'
      );
      expect(subquery.errors?.[0]?.extensions?.code).toBe(Parse.Error.INVALID_QUERY);
      expect(subquery.errors?.[0]?.message).toBe('$inQuery operator is not allowed');
    });

    it('allows a GraphQL query that selects no field of a pointer field when includes are not allowed', async () => {
      const response = await graphQL('{ holders { edges { node { name } } } }');
      expect(response.errors).toBeUndefined();
      expect(response.data.holders.edges.map(edge => edge.node.name)).toEqual(['hidden']);
    });

    it('allows an include and a subquery with the master key when they are not allowed for clients', async () => {
      const included = await find({ include: 'vault' }, masterKey);
      expect(included.results.map(result => result.vault.name)).toEqual(['hidden']);
      for (const [context, where] of Object.entries(subqueries())) {
        const response = await find({ where: JSON.stringify(where) }, masterKey);
        expect(response.results).withContext(context).toBeInstanceOf(Array);
      }
    });
  });

  describe('(GHSA-wf5f-gj9p-3m4h) Relation query of an object whose class has a beforeFind trigger', () => {
    const headers = {
      'Content-Type': 'application/json',
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
    };
    const notAllowed = {
      code: Parse.Error.INVALID_QUERY,
      error: '$relatedTo operator is not allowed',
    };
    let member;
    let team;

    const find = (className, where, extraHeaders = {}) =>
      request({
        url: `http://localhost:8378/1/classes/${className}`,
        headers: { ...headers, ...extraHeaders },
        qs: { where: JSON.stringify(where) },
      }).then(
        response => response.data,
        error => error.data
      );
    const relatedTo = () => ({
      $relatedTo: {
        object: { __type: 'Pointer', className: 'Team', objectId: team.id },
        key: 'members',
      },
    });

    beforeEach(async () => {
      await reconfigureServer({ requestComplexity: { allowRelatedTo: false } });
      member = new Parse.Object('Member', { name: 'member' });
      const other = new Parse.Object('Member', { name: 'other' });
      await Parse.Object.saveAll([member, other]);
      team = new Parse.Object('Team', { name: 'team' });
      team.relation('members').add(member);
      await team.save();
      await new Parse.Object('Badge', { name: 'badge', member }).save();
      // Clients cannot read the object that has the relation
      Parse.Cloud.beforeFind('Team', () => {}, { requireMaster: true });
    });

    it('rejects a relation query without the master key when relation queries are not allowed', async () => {
      expect((await find('Team', {})).code).toBe(Parse.Error.VALIDATION_ERROR);
      const wheres = {
        relation: relatedTo(),
        'relation and object ID': { ...relatedTo(), objectId: member.id },
        $or: { $or: [relatedTo(), { name: 'none' }] },
        $and: { $and: [relatedTo()] },
        $nor: { $nor: [relatedTo()] },
      };
      for (const [context, where] of Object.entries(wheres)) {
        expect(await find('Member', where))
          .withContext(context)
          .toEqual(notAllowed);
      }
    });

    it('rejects a relation query in a subquery without the master key when relation queries are not allowed', async () => {
      const query = { className: 'Member', where: relatedTo() };
      const wheres = {
        $inQuery: { member: { $inQuery: query } },
        $notInQuery: { member: { $notInQuery: query } },
        $select: { name: { $select: { query, key: 'name' } } },
        $dontSelect: { name: { $dontSelect: { query, key: 'name' } } },
      };
      for (const [context, where] of Object.entries(wheres)) {
        expect(await find('Badge', where))
          .withContext(context)
          .toEqual(notAllowed);
      }
    });

    it('rejects a relation query of the SDK without the master key when relation queries are not allowed', async () => {
      const query = team.relation('members').query();
      expect(query.className).toBe('Member');
      await expectAsync(query.find()).toBeRejectedWith(
        new Parse.Error(notAllowed.code, notAllowed.error)
      );
    });

    it('allows a relation query with the master key and the maintenance key when relation queries are not allowed for clients', async () => {
      for (const key of [
        { 'X-Parse-Master-Key': 'test' },
        { 'X-Parse-Maintenance-Key': 'testing' },
      ]) {
        const response = await find('Member', relatedTo(), key);
        expect(response.results.map(result => result.name))
          .withContext(Object.keys(key)[0])
          .toEqual(['member']);
      }
    });
  });

  describe('(GHSA-94mf-rrch-cwmc) Query with a "__proto__" key on a class with pointer permissions', () => {
    const headers = {
      'Content-Type': 'application/json',
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
    };
    const invalidKeyName = {
      code: Parse.Error.INVALID_KEY_NAME,
      error: 'Invalid key name: __proto__',
    };
    // Permissions that limit a query to the objects that point to the user
    const permissions = {
      ReadUserFields: { find: {}, count: {}, readUserFields: ['owner'] },
      PointerFields: { find: { pointerFields: ['owner'] }, count: { pointerFields: ['owner'] } },
      TwoFields: { find: {}, count: {}, readUserFields: ['owner', 'editor'] },
      ArrayField: { find: {}, count: {}, readUserFields: ['members'] },
    };
    // The computed key is an own key as in parsed JSON; a literal key would set the prototype
    const proto = constraints => ({ ['__proto__']: constraints });
    let other;
    let user;

    const send = (options, keys = { 'X-Parse-Session-Token': user.getSessionToken() }) =>
      request({ ...options, headers: { ...headers, ...keys } }).then(
        response => response.data,
        error => error.data
      );
    const find = (className, where, { keys, ...options } = {}) =>
      send(
        {
          url: `${Parse.serverURL}/classes/${className}`,
          qs: { where: JSON.stringify(where), ...options },
        },
        keys
      );
    const count = (className, where) => find(className, where, { count: 1, limit: 0 });

    beforeEach(async () => {
      // The default denylist already rejects the key before the query is processed
      await reconfigureServer({ requestKeywordDenylist: [] });
      other = await Parse.User.signUp('other', 'password');
      user = await Parse.User.signUp('user', 'password');
      for (const [className, permission] of Object.entries(permissions)) {
        const schema = new Parse.Schema(className)
          .addPointer('owner', '_User')
          .addPointer('editor', '_User')
          .addArray('members')
          .addString('name')
          .addString('secret');
        schema.setCLP({ ...permission, protectedFields: { '*': ['secret'] } });
        await schema.save();
        const objects = [other, user].map(owner => {
          const name = owner.getUsername();
          const pointer = owner.toPointer();
          return new Parse.Object(className, {
            owner: pointer,
            editor: pointer,
            members: [pointer],
            name,
            secret: name,
          });
        });
        await Parse.Object.saveAll(objects, { useMasterKey: true });
      }
    });

    it('rejects the key in a find and a count query', async () => {
      const wheres = {
        'stored pointer field': proto({ _p_owner: { $exists: true } }),
        'pointer field': proto({ owner: other.toPointer() }),
        'protected field': proto({ secret: { $regex: '^user' } }),
        $where: proto({ $where: 'return true;' }),
        $or: proto({ $or: [{ name: 'other' }, { secret: 'user' }] }),
        'next to another key': { name: 'user', ...proto({ secret: 'user' }) },
        nested: proto(proto({ secret: 'user' })),
      };
      for (const className of Object.keys(permissions)) {
        for (const [context, where] of Object.entries(wheres)) {
          expect(await find(className, where))
            .withContext(`find ${className}, ${context}`)
            .toEqual(invalidKeyName);
          expect(await count(className, where))
            .withContext(`count ${className}, ${context}`)
            .toEqual(invalidKeyName);
        }
      }
    });

    it('rejects the key in a query that is sent in a POST request or a batch request', async () => {
      const where = proto({ _p_owner: { $exists: true } });
      const post = await send({
        method: 'POST',
        url: `${Parse.serverURL}/classes/ReadUserFields`,
        body: JSON.stringify({ _method: 'GET', where }),
      });
      expect(post).toEqual(invalidKeyName);
      const batch = await send({
        method: 'POST',
        url: `${Parse.serverURL}/batch`,
        body: JSON.stringify({
          requests: [{ method: 'GET', path: '/1/classes/ReadUserFields', body: { where } }],
        }),
      });
      expect(batch).toEqual([{ error: invalidKeyName }]);
    });

    it('rejects the key in a subquery', async () => {
      const documents = await new Parse.Query('ReadUserFields').find({ useMasterKey: true });
      await Parse.Object.saveAll(
        documents.map(document => new Parse.Object('Note', { name: document.get('name'), document }))
      );
      const query = { className: 'ReadUserFields', where: proto({ _p_owner: { $exists: true } }) };
      const wheres = {
        $inQuery: { document: { $inQuery: query } },
        $notInQuery: { document: { $notInQuery: query } },
        $select: { name: { $select: { query, key: 'name' } } },
        $dontSelect: { name: { $dontSelect: { query, key: 'name' } } },
      };
      for (const [context, where] of Object.entries(wheres)) {
        expect(await find('Note', where))
          .withContext(context)
          .toEqual(invalidKeyName);
      }
    });

    it('rejects the key in a query for users', async () => {
      const schema = await new Parse.Schema('_User').get();
      await new Parse.Schema('_User')
        .addPointer('manager', '_User')
        .setCLP({
          ...schema.classLevelPermissions,
          find: { pointerFields: ['manager'] },
          protectedFields: { '*': ['email'] },
        })
        .update();
      const acl = new Parse.ACL();
      acl.setPublicReadAccess(true);
      await other.save(
        { manager: user.toPointer(), email: 'other@example.com', ACL: acl },
        { useMasterKey: true }
      );
      const response = await find('_User', {});
      expect(response.results.map(result => [result.username, result.email])).toEqual([
        ['other', undefined],
      ]);
      const where = proto({ objectId: user.id, _id: { $exists: true } });
      expect(await find('_User', where)).toEqual(invalidKeyName);
    });

    it('rejects a regular expression in the key when regular expressions are not allowed', async () => {
      await reconfigureServer({
        requestComplexity: { allowRegex: false },
        requestKeywordDenylist: [],
      });
      const notAllowed = {
        code: Parse.Error.INVALID_QUERY,
        error: '$regex operator is not allowed',
      };
      const constraint = { name: { $regex: '^user' } };
      expect(await find('ReadUserFields', constraint)).toEqual(notAllowed);
      expect(await find('ReadUserFields', proto(constraint))).toEqual(notAllowed);
    });

    it('rejects the key with the master key and the maintenance key', async () => {
      const where = proto({ _p_owner: { $exists: true } });
      for (const keys of [
        { 'X-Parse-Master-Key': 'test' },
        { 'X-Parse-Maintenance-Key': 'testing' },
      ]) {
        expect(await find('ReadUserFields', where, { keys }))
          .withContext(Object.keys(keys)[0])
          .toEqual(invalidKeyName);
      }
    });

    it('rejects the key with the default `requestKeywordDenylist`', async () => {
      await reconfigureServer();
      for (const className of Object.keys(permissions)) {
        expect(await find(className, proto({ _p_owner: { $exists: true } })))
          .withContext(className)
          .toEqual({
            code: Parse.Error.INVALID_KEY_NAME,
            error: 'Prohibited keyword in request data: {"key":"__proto__"}.',
          });
      }
    });

    it('returns only the objects that point to the user for a query without the key', async () => {
      for (const className of Object.keys(permissions)) {
        for (const [name, names] of [
          [undefined, ['user']],
          ['user', ['user']],
          ['other', []],
        ]) {
          const context = `${className}, ${name}`;
          const { results } = await find(className, { name });
          expect(results.map(result => result.name))
            .withContext(context)
            .toEqual(names);
          expect(results.some(result => 'secret' in result))
            .withContext(context)
            .toBeFalse();
          expect((await count(className, { name })).count)
            .withContext(context)
            .toBe(names.length);
        }
        expect((await find(className, {}, { keys: {} })).results)
          .withContext(`${className}, without a session`)
          .toEqual([]);
      }
    });
  });

  describe('(GHSA-xhxg-xrq9-866m) Array operation in a write and in its response for a caller without read access', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    // A body that is text is sent as it is, so that a value such as -0 arrives as written
    const send = async (method, path, body, extraHeaders) => {
      const start = Date.now();
      const response = await request({
        method,
        url: `${Parse.serverURL}${path}`,
        headers: { ...headers, ...extraHeaders },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }).catch(e => e);
      return { status: response.status, data: response.data, elapsed: Date.now() - start };
    };
    const create = async (path, body) => {
      const response = await send('POST', path, body);
      expect(response.status).toBe(201);
      return response.data;
    };
    // The object as it is stored
    const stored = async objectId =>
      (await send('GET', `/classes/Item/${objectId}`, undefined, { 'X-Parse-Master-Key': 'test' }))
        .data;
    // An ACL without read access, which the request sets on the object that it writes
    const ACL = { '*': { write: true } };
    const addUnique = objects => ({ __op: 'AddUnique', objects });
    const many = {
      strings: () => Array.from({ length: 100000 }, (_, i) => `value${i}`),
      objects: () => Array.from({ length: 20000 }, (_, i) => ({ index: i })),
    };

    for (const kind of ['strings', 'objects']) {
      it(`updates an object with an AddUnique of many ${kind} on a dot notation key in time`, async () => {
        const objects = many[kind]();
        const { objectId } = await create('/classes/Item', {});
        const response = await send('PUT', `/classes/Item/${objectId}`, {
          'field.items': addUnique(objects),
          ACL,
        });
        expect(response.status).toBe(200);
        expect(response.data.field.items.length).toBe(objects.length);
        expect(response.elapsed).toBeLessThan(2000);
      });
    }

    it('creates an object with an AddUnique of many strings on a dot notation key in time', async () => {
      const objects = many.strings();
      const response = await send('POST', '/classes/Item', {
        'field.items': addUnique(objects),
        ACL,
      });
      expect(response.status).toBe(201);
      expect(response.data.field.items.length).toBe(objects.length);
      expect(response.elapsed).toBeLessThan(2000);
    });

    it('creates an object with an AddUnique of many strings on a pointer permission field in time', async () => {
      const schema = new Parse.Schema('SharedItem');
      schema.addArray('readers');
      schema.setCLP({
        find: {},
        get: {},
        count: {},
        create: { '*': true },
        update: {},
        delete: {},
        addField: {},
        readUserFields: ['readers'],
      });
      await schema.save();
      const { sessionToken } = await create('/users', { username: 'user', password: 'password' });
      const response = await send(
        'POST',
        '/classes/SharedItem',
        { readers: addUnique(many.strings()) },
        { 'X-Parse-Session-Token': sessionToken }
      );
      expect(response.status).toBe(201);
      expect(response.data).toEqual({
        objectId: jasmine.any(String),
        createdAt: jasmine.any(String),
      });
      expect(response.elapsed).toBeLessThan(2000);
    });

    // PostgreSQL stores the operation of a dot notation key as it is written, also if its objects
    // are not an array
    it_only_db('postgres')(
      'updates an object with an AddUnique of a value that is not an array on a dot notation key in time',
      async () => {
        const { objectId } = await create('/classes/Item', {});
        let elapsed = 0;
        for (const objects of [{ length: 1000000000 }, 'value']) {
          const response = await send('PUT', `/classes/Item/${objectId}`, {
            'field.items': addUnique(objects),
            ACL,
          });
          const context = JSON.stringify(objects);
          expect(response.status).withContext(context).toBe(200);
          expect(response.data)
            .withContext(context)
            .toEqual({ updatedAt: jasmine.any(String), field: { items: objects } });
          elapsed += response.elapsed;
        }
        expect(elapsed).toBeLessThan(2000);
      }
    );

    // Writes an array and the keys below it by a caller who cannot read the object; PostgreSQL
    // accepts such keys in an update, MongoDB in a create
    const writeBelowArray = async keys => {
      const body = { 'field.items': addUnique([1]), ...keys, ACL };
      if (process.env.PARSE_SERVER_TEST_DB === 'postgres') {
        const { objectId } = await create('/classes/Item', {});
        return send('PUT', `/classes/Item/${objectId}`, body);
      }
      return send('POST', '/classes/Item', body);
    };

    for (const [name, [keys, items]] of Object.entries({
      'sets the length': [{ 'field.items.length': 200000000 }, { length: 200000000 }],
      'sets an element at a large index': [{ 'field.items.200000000': 2 }, { 200000000: 2 }],
    })) {
      it(`returns a response in time for a dot notation key that ${name} of an array of the request`, async () => {
        const response = await writeBelowArray(keys);
        expect(response.data.field).toEqual({ items });
        expect(response.elapsed).toBeLessThan(2000);
      });
    }

    for (const [name, [keys, items]] of Object.entries({
      'sets a negative length': [{ 'field.items.length': -1 }, { length: -1 }],
      'sets a key below the length': [{ 'field.items.length.key': 1 }, { length: { key: 1 } }],
    })) {
      it(`returns a response for a dot notation key that ${name} of an array of the request`, async () => {
        const response = await writeBelowArray(keys);
        expect(response.data.field).toEqual({ items });
      });
    }

    it_only_db('mongo')(
      'creates an object with a dot notation key that sets the length of an array value of the request in time',
      async () => {
        // The response is built from the request only if it has a field, which the Increment gives it
        const response = await send('POST', '/classes/Item', {
          count: { __op: 'Increment', amount: 1 },
          'field.items': [1],
          'field.items.length': 200000000,
          ACL,
        });
        expect(response.data).toEqual({
          objectId: jasmine.any(String),
          createdAt: jasmine.any(String),
          field: { items: { length: 200000000 } },
        });
        expect(response.elapsed).toBeLessThan(2000);
      }
    );

    for (const trigger of ['no trigger', 'beforeSave', 'afterSave']) {
      it(`stores each value of an AddUnique once in a create and in an update with ${trigger}`, async () => {
        if (trigger !== 'no trigger') {
          Parse.Cloud[trigger]('Item', () => {});
        }
        const tags = addUnique(['x', 'x', 'y']);
        const created = await create('/classes/Item', { tags });
        const { objectId } = await create('/classes/Item', {});
        const updated = await send('PUT', `/classes/Item/${objectId}`, { tags });
        expect(created.tags).toEqual(['x', 'y']);
        expect((await stored(created.objectId)).tags).toEqual(['x', 'y']);
        // The order of the values after an update is the order of the database
        expect(updated.data.tags).toEqual(jasmine.arrayWithExactContents(['x', 'y']));
        expect((await stored(objectId)).tags).toEqual(jasmine.arrayWithExactContents(['x', 'y']));
      });
    }

    it('stores each value once that a beforeSave trigger adds with an AddUnique', async () => {
      Parse.Cloud.beforeSave('Item', ({ object }) => {
        object.addAllUnique('tags', [{ a: 1, b: 2 }, { a: 1, b: 2 }, { b: 2, a: 1 }]);
      });
      const { objectId } = await create('/classes/Item', {});
      expect((await stored(objectId)).tags).toEqual([{ a: 1, b: 2 }]);
    });

    it('stores each value once in an update with an AddUnique of objects with their keys in another order', async () => {
      const { objectId } = await create('/classes/Item', {});
      const response = await send(
        'PUT',
        `/classes/Item/${objectId}`,
        '{"tags":{"__op":"AddUnique","objects":[{"a":1,"b":2},{"b":2,"a":1}]}}'
      );
      expect(response.status).toBe(200);
      expect(response.data.tags).toEqual([{ a: 1, b: 2 }]);
      expect((await stored(objectId)).tags).toEqual([{ a: 1, b: 2 }]);
    });

    it('returns each value once for an AddUnique of objects with their keys in another order on a dot notation key', async () => {
      const { objectId } = await create('/classes/Item', {});
      const response = await send(
        'PUT',
        `/classes/Item/${objectId}`,
        '{"field.items":{"__op":"AddUnique","objects":[{"a":1,"b":2},{"b":2,"a":1}]},"ACL":{"*":{"write":true}}}'
      );
      expect(response.status).toBe(200);
      expect(response.data.field.items).toEqual([{ a: 1, b: 2 }]);
    });

    it('returns each value once for an AddUnique of objects that differ in the sign of a zero on a dot notation key', async () => {
      const { objectId } = await create('/classes/Item', {});
      const response = await send(
        'PUT',
        `/classes/Item/${objectId}`,
        '{"field.items":{"__op":"AddUnique","objects":[{"n":0},{"n":-0},{"n":-0}]},"ACL":{"*":{"write":true}}}'
      );
      expect(response.status).toBe(200);
      expect(response.data.field.items).toEqual([{ n: 0 }]);
    });

    it('updates an object with an AddUnique of many arrays that differ in the signs of their zeros on a dot notation key in time', async () => {
      // Every sign pattern of 14 zeros
      const count = 2 ** 14;
      const objects = Array.from(
        { length: count },
        (_, i) => `[${Array.from({ length: 14 }, (_, bit) => ((i >> bit) & 1 ? '-0' : '0'))}]`
      );
      const { objectId } = await create('/classes/Item', {});
      const response = await send(
        'PUT',
        `/classes/Item/${objectId}`,
        `{"field.items":{"__op":"AddUnique","objects":[${objects}]},"ACL":{"*":{"write":true}}}`
      );
      expect(response.status).toBe(200);
      expect(response.data.field.items.length).toBe(1);
      expect(response.elapsed).toBeLessThan(2000);
    });

    it('updates an object with an AddUnique of many arrays that differ in numbers that are not finite on a dot notation key in time', async () => {
      // Every pattern of null and a number that is not finite in 14 places
      const count = 2 ** 14;
      const objects = Array.from(
        { length: count },
        (_, i) => `[${Array.from({ length: 14 }, (_, bit) => ((i >> bit) & 1 ? '1e999' : 'null'))}]`
      );
      const { objectId } = await create('/classes/Item', {});
      const response = await send(
        'PUT',
        `/classes/Item/${objectId}`,
        `{"field.items":{"__op":"AddUnique","objects":[${objects}]},"ACL":{"*":{"write":true}}}`
      );
      expect(response.status).toBe(200);
      expect(response.data.field.items.length).toBe(count);
      expect(response.elapsed).toBeLessThan(2000);
    });

    // Server code can pass values that have no JSON text, which cannot be compared
    it('writes an AddUnique of values without a JSON text as it writes an array of them', async () => {
      const auth = require('../lib/Auth');
      const rest = require('../lib/rest');
      const config = Config.get('test');
      const objects = () => [{ a: 1n }, { a: 1n }];
      // The number of values that are stored, or the error of the write
      const write = tags =>
        rest.create(config, auth.master(config), 'Item', { tags }).then(
          async ({ response }) => (await stored(response.objectId)).tags.length,
          error => error.message
        );
      expect(await write(addUnique(objects()))).toBe(await write(objects()));
    });

    it('rejects a create with an AddUnique of a value that is not an array', async () => {
      const response = await send('POST', '/classes/Item', { tags: addUnique('value') });
      expect(response.status).toBe(400);
      expect(response.data).toEqual({
        code: Parse.Error.INVALID_JSON,
        error: 'objects to add must be an array',
      });
    });

    // The values of an AddUnique as JSON text, and the values that a create stores for them
    const long = 'x'.repeat(2000);
    const repeated = {
      'strings in a mixed order': ['"b","a","b","c","a"', ['b', 'a', 'c']],
      'equal numbers': ['1,1.0,1e0', [1]],
      'zero and negative zero': ['0,-0', [0]],
      'null values': ['null,null', [null]],
      'a value and the string of its text': [
        '1,"1",true,"true",null,"null"',
        [1, '1', true, 'true', null, 'null'],
      ],
      'a number and the repeated string of its text': ['1,"1","1"', [1, '1']],
      'equal objects': ['{"a":1,"b":2},{"a":1,"b":2}', [{ a: 1, b: 2 }]],
      'objects with their keys in another order': ['{"a":1,"b":2},{"b":2,"a":1}', [{ a: 1, b: 2 }]],
      'nested objects with their keys in another order': [
        '{"a":{"b":1,"c":[{"d":2,"e":3}]}},{"a":{"c":[{"e":3,"d":2}],"b":1}}',
        [{ a: { b: 1, c: [{ d: 2, e: 3 }] } }],
      ],
      'pointers with their keys in another order': [
        '{"__type":"Pointer","className":"Other","objectId":"id"},' +
          '{"objectId":"id","className":"Other","__type":"Pointer"}',
        [{ __type: 'Pointer', className: 'Other', objectId: 'id' }],
      ],
      'objects that differ in a value': [
        '{"a":1,"b":2},{"b":3,"a":1}',
        [
          { a: 1, b: 2 },
          { a: 1, b: 3 },
        ],
      ],
      'equal arrays': ['[1,2],[1,2]', [[1, 2]]],
      'arrays of objects with their keys in another order': [
        '[{"a":1,"b":2}],[{"b":2,"a":1}]',
        [[{ a: 1, b: 2 }]],
      ],
      'arrays with their elements in another order': [
        '[1,2],[2,1]',
        [
          [1, 2],
          [2, 1],
        ],
      ],
      'equal objects with a null value': ['{"a":null},{"a":null}', [{ a: null }]],
      // A number that is not finite is read back as null
      'null and a number that is not finite': ['null,1e999', [null, null]],
      'objects that differ in a number that is not finite': [
        '{"a":null},{"a":1e999}',
        [{ a: null }, { a: null }],
      ],
      'arrays that differ in a number that is not finite': ['[null],[1e999]', [[null], [null]]],
      'objects that differ in the sign of a number that is not finite': [
        '{"a":1e999},{"a":-1e999}',
        [{ a: null }, { a: null }],
      ],
      // A zero and a negative zero are one value
      'objects that differ in the sign of a zero': ['{"n":0},{"n":-0},{"n":-0}', [{ n: 0 }]],
      'arrays that differ in the sign of a zero': ['[0],[-0],[-0]', [[0]]],
      'arrays that differ in the place of a negative zero': [
        '[0,-0],[-0,0],[0,-0],[-0,0]',
        [[0, 0]],
      ],
      'arrays of objects that differ in the sign of a zero': [
        '[{"n":0}],[{"n":-0}]',
        [[{ n: 0 }]],
      ],
      'nested objects that differ in the sign of a zero and in the order of their keys': [
        '{"a":{"b":0,"c":[1,-0]}},{"a":{"c":[1,0],"b":-0}},{"a":{"b":0,"c":[1,0]}}',
        [{ a: { b: 0, c: [1, 0] } }],
      ],
      'objects that differ in the sign of a zero and in another value': [
        '{"a":0,"b":1},{"a":-0,"b":2},{"a":-0,"b":1}',
        [
          { a: 0, b: 1 },
          { a: 0, b: 2 },
        ],
      ],
      'objects in a mixed order': [
        '{"n":0},{"n":1},{"n":2},{"n":0},{"n":1},{"n":2}',
        [{ n: 0 }, { n: 1 }, { n: 2 }],
      ],
      'equal long strings': [`"${long}a","${long}a"`, [`${long}a`]],
      'long strings that differ in their last character': [
        `"${long}a","${long}b"`,
        [`${long}a`, `${long}b`],
      ],
    };
    for (const [name, [objects, expected]] of Object.entries(repeated)) {
      it(`stores each value once in a create with an AddUnique of ${name}`, async () => {
        const { objectId } = await create(
          '/classes/Item',
          `{"tags":{"__op":"AddUnique","objects":[${objects}]}}`
        );
        expect((await stored(objectId)).tags).toEqual(expected);
      });
    }

    // PostgreSQL does not store a string with a lone surrogate
    it_only_db('mongo')(
      'returns each value once for an AddUnique of long strings that differ in a lone surrogate on a dot notation key',
      async () => {
        const { objectId } = await create('/classes/Item', {});
        const response = await send(
          'PUT',
          `/classes/Item/${objectId}`,
          `{"field.items":{"__op":"AddUnique","objects":["${long}\\ud800","${long}\\ud801","${long}\\ud801"]},"ACL":{"*":{"write":true}}}`
        );
        expect(response.status).toBe(200);
        expect(response.data.field.items).toEqual([`${long}\ud800`, `${long}\ud801`]);
      }
    );
  });

  describe('(GHSA-xhxg-xrq9-866m) Limits for the data of a write', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    const send = async (method, path, body, extraHeaders) => {
      const start = Date.now();
      const response = await request({
        method,
        url: `${Parse.serverURL}${path}`,
        headers: { ...headers, ...extraHeaders },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }).catch(e => e);
      return { status: response.status, data: response.data, elapsed: Date.now() - start };
    };
    // The number of stored objects; a count without a condition is an estimate on PostgreSQL
    const count = async () => (await new Parse.Query('Item').find({ useMasterKey: true })).length;
    const list = (length, element) => Array.from({ length }, (_, i) => element(i)).join(',');
    // A limit for each option, and a request body as JSON text whose data exceeds it
    const limits = { dataDepth: 100, dataArrayLength: 10000, dataObjectKeys: 10000, dataEntries: 100000 };
    const bodies = {
      dataDepth: () => `{"items":[${list(100, () => '['.repeat(2500) + ']'.repeat(2500))}]}`,
      dataArrayLength: () =>
        `{"items":{"__op":"AddUnique","objects":[${list(200000, i => `{"a":${i}}`)}]}}`,
      dataObjectKeys: () => `{"item":{${list(200000, i => `"key${i}":1`)}}}`,
      dataEntries: () =>
        `{${list(20, field => `"items${field}":[${list(10000, i => `{"a":${i}}`)}]`)}}`,
    };

    for (const option of Object.keys(limits)) {
      it(`rejects data beyond ${option} in time and stores nothing`, async () => {
        await reconfigureServer({ requestComplexity: { [option]: limits[option] } });
        const response = await send('POST', '/classes/Item', bodies[option]());
        expect(response.status).toBe(400);
        expect(response.data.code).toBe(Parse.Error.OBJECT_TOO_LARGE);
        expect(response.elapsed).toBeLessThan(2000);
        expect(await count()).toBe(0);
      });
    }

    describe('with every limit set to 1', () => {
      const data = { a: 1, list: [[1, 2]] };

      beforeEach(() =>
        reconfigureServer({
          requestComplexity: { dataDepth: 1, dataArrayLength: 1, dataObjectKeys: 1, dataEntries: 1 },
        })
      );

      it('rejects a create and an update', async () => {
        const item = await new Parse.Object('Item').save(null, { useMasterKey: true });
        for (const [method, path] of [
          ['POST', '/classes/Item'],
          ['PUT', `/classes/Item/${item.id}`],
        ]) {
          const response = await send(method, path, data);
          expect(response.status).withContext(method).toBe(400);
          expect(response.data.code).withContext(method).toBe(Parse.Error.OBJECT_TOO_LARGE);
        }
        expect(await count()).toBe(1);
      });

      it('rejects each request of a batch on its own', async () => {
        const response = await send('POST', '/batch', {
          requests: [
            { method: 'POST', path: '/1/classes/Item', body: data },
            { method: 'POST', path: '/1/classes/Item', body: { a: 1 } },
          ],
        });
        expect(response.status).toBe(200);
        expect(response.data[0].error.code).toBe(Parse.Error.OBJECT_TOO_LARGE);
        expect(response.data[1].success.objectId).toEqual(jasmine.any(String));
      });

      it('rejects a save in Cloud Code without the master key', async () => {
        Parse.Cloud.define('save', ({ params }) =>
          new Parse.Object('Item').save(data, { useMasterKey: params.useMasterKey })
        );
        await expectAsync(Parse.Cloud.run('save', { useMasterKey: false })).toBeRejectedWith(
          jasmine.objectContaining({ code: Parse.Error.OBJECT_TOO_LARGE })
        );
        await expectAsync(Parse.Cloud.run('save', { useMasterKey: true })).toBeResolved();
      });

      it('applies no limit with the master key or the maintenance key', async () => {
        for (const key of [{ 'X-Parse-Master-Key': 'test' }, { 'X-Parse-Maintenance-Key': 'testing' }]) {
          const response = await send('POST', '/classes/Item', data, key);
          expect(response.status).withContext(Object.keys(key)[0]).toBe(201);
        }
      });
    });

    it('applies no limit by default', async () => {
      const response = await send('POST', '/classes/Item', `{"items":[${list(20000, i => i)}]}`);
      expect(response.status).toBe(201);
    });
  });

  describe('(GHSA-q66x-x45g-6mr8) Typed value with an operation key in a write', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    const masterKey = { 'X-Parse-Master-Key': 'test' };
    const nestedKeyError = {
      code: Parse.Error.INVALID_NESTED_KEY,
      error: "Nested keys should not be named '__op'",
    };
    const send = async (method, path, body, extraHeaders) => {
      const response = await request({
        method,
        url: `${Parse.serverURL}${path}`,
        headers: { ...headers, ...extraHeaders },
        body: JSON.stringify(body),
      }).catch(e => e);
      return { status: response.status, data: response.data };
    };
    const create = async (fields, className = 'Item') =>
      (await send('POST', `/classes/${className}`, fields, masterKey)).data.objectId;
    const get = async path => (await send('GET', path, undefined, masterKey)).data;
    const signUp = async username =>
      (await send('POST', '/users', { username, password: 'password' })).data;
    const sessionToken = user => ({ 'X-Parse-Session-Token': user.sessionToken });
    // A value of each type that is sent as an object with a type
    const typedValues = {
      Bytes: { __type: 'Bytes', base64: 'AA==' },
      Date: { __type: 'Date', iso: '2020-01-01T00:00:00.000Z' },
      Pointer: { __type: 'Pointer', className: 'Other', objectId: 'abc' },
      GeoPoint: { __type: 'GeoPoint', latitude: 1, longitude: 2 },
      File: { __type: 'File', name: 'file.txt' },
      Polygon: { __type: 'Polygon', coordinates: [[0, 0], [0, 1], [1, 1], [1, 0], [0, 0]] },
    };
    const bytes = typedValues.Bytes;
    // An update with a typed value that has the keys of an operation on the key `data.x`
    const update = (name, value = bytes) => ({ 'data.x': { ...value, __op: name, arg: 'other' } });
    // The headers of a user, of the master key and of the maintenance key
    const credentials = async () => ({
      'session token': sessionToken(await signUp('user')),
      'master key': masterKey,
      'maintenance key': { 'X-Parse-Maintenance-Key': 'testing' },
    });

    describe('update', () => {
      let objectId;

      beforeEach(async () => {
        objectId = await create({ data: { x: 'a' }, other: 'b' });
      });

      // A request is handled in the process of the specs
      afterEach(() => {
        delete Object.prototype['data.x'];
        delete Object['data.x'];
      });

      const expectUnchanged = async () => {
        const item = await get(`/classes/Item/${objectId}`);
        expect(item.data).toEqual({ x: 'a' });
        expect(item.other).toBe('b');
        expect(item.updatedAt).toBe(item.createdAt);
      };

      for (const [type, value] of Object.entries(typedValues)) {
        it(`rejects a ${type} value with an operation key on a dot notation key`, async () => {
          const response = await send('PUT', `/classes/Item/${objectId}`, update('$rename', value));
          expect(response.status).toBe(400);
          expect(response.data).toEqual(nestedKeyError);
          await expectUnchanged();
        });
      }

      it('rejects an operation key whose value is not a string', async () => {
        for (const name of [['$rename'], [['$rename']], 1, null]) {
          const response = await send('PUT', `/classes/Item/${objectId}`, update(name));
          expect(response.status).withContext(JSON.stringify(name)).toBe(400);
          expect(response.data).withContext(JSON.stringify(name)).toEqual(nestedKeyError);
        }
        await expectUnchanged();
      });

      it('rejects the value on a key without a dot', async () => {
        const date = typedValues.Date;
        const id = await create({ date });
        for (const name of ['Delete', 'Increment', 'Unknown']) {
          const response = await send('PUT', `/classes/Item/${id}`, {
            date: { ...date, iso: '2021-01-01T00:00:00.000Z', __op: name, amount: 1 },
          });
          expect(response.status).withContext(name).toBe(400);
          expect(response.data).withContext(name).toEqual(nestedKeyError);
        }
        expect((await get(`/classes/Item/${id}`)).date).toEqual(date);
      });

      it('rejects the value with a session token, the master key and the maintenance key', async () => {
        for (const [name, key] of Object.entries(await credentials())) {
          const response = await send('PUT', `/classes/Item/${objectId}`, update('$rename'), key);
          expect(response.status).withContext(name).toBe(400);
          expect(response.data).withContext(name).toEqual(nestedKeyError);
        }
        await expectUnchanged();
      });

      it('rejects the value in a request of a batch', async () => {
        const response = await send('POST', '/batch', {
          requests: [
            { method: 'PUT', path: `/1/classes/Item/${objectId}`, body: update('$rename') },
          ],
        });
        expect(response.status).toBe(200);
        expect(response.data[0].error).toEqual(nestedKeyError);
        await expectUnchanged();
      });

      it('rejects the value as a parameter of the config', async () => {
        const params = { x: 'a', other: 'b' };
        const stored = await send('PUT', '/config', { params }, masterKey);
        expect(stored.status).toBe(200);
        const response = await send(
          'PUT',
          '/config',
          { params: { x: { ...bytes, __op: '$rename', arg: 'params.other' } } },
          masterKey
        );
        expect(response.status).toBe(400);
        expect(response.data).toEqual(nestedKeyError);
        expect((await get('/config')).params).toEqual(params);
      });

      it('rejects a relation value with an operation key', async () => {
        const other = await create({}, 'Other');
        const response = await send('PUT', `/classes/Item/${objectId}`, {
          others: {
            __type: 'Relation',
            className: 'Other',
            __op: 'AddRelation',
            objects: [{ __type: 'Pointer', className: 'Other', objectId: other }],
          },
        });
        expect(response.status).toBe(400);
        expect(response.data).toEqual(nestedKeyError);
        await expectUnchanged();
      });

      it('rejects the value as a Batch operation and in a Batch operation', async () => {
        const cases = [
          { 'data.x': { ...bytes, __op: 'Batch', ops: [] } },
          { others: { __op: 'Batch', ops: [{ ...bytes, __op: 'AddRelation', objects: [] }] } },
        ];
        for (const fields of cases) {
          const response = await send('PUT', `/classes/Item/${objectId}`, fields);
          expect(response.status).withContext(JSON.stringify(fields)).toBe(400);
          expect(response.data).withContext(JSON.stringify(fields)).toEqual(nestedKeyError);
        }
        await expectUnchanged();
      });

      it('rejects the value on a class with an afterSave trigger and does not run the trigger', async () => {
        let calls = 0;
        Parse.Cloud.afterSave('Item', () => {
          calls++;
        });
        for (const name of ['$rename', ['$rename']]) {
          const response = await send('PUT', `/classes/Item/${objectId}`, update(name));
          expect(response.status).withContext(JSON.stringify(name)).toBe(400);
          expect(response.data).withContext(JSON.stringify(name)).toEqual(nestedKeyError);
        }
        expect(calls).toBe(0);
        await expectUnchanged();
      });

      it('rejects an operation key whose value is not a string on a class with a beforeSave trigger before the trigger runs', async () => {
        let calls = 0;
        Parse.Cloud.beforeSave('Item', () => {
          calls++;
        });
        const response = await send('PUT', `/classes/Item/${objectId}`, update(['$rename']));
        expect(response.status).toBe(400);
        expect(response.data).toEqual(nestedKeyError);
        expect(calls).toBe(0);
        await expectUnchanged();
      });

      it('does not set a property on a built-in object', async () => {
        for (const name of ['__proto__', ['__proto__'], 'constructor']) {
          const response = await send('PUT', `/classes/Item/${objectId}`, update(name));
          const changed = [Object.prototype, Object].some(object => Object.hasOwn(object, 'data.x'));
          // Removed before the next request, which would be handled with the property
          delete Object.prototype['data.x'];
          delete Object['data.x'];
          expect(changed).withContext(JSON.stringify(name)).toBe(false);
          expect(response.status).withContext(JSON.stringify(name)).toBe(400);
          expect(response.data).withContext(JSON.stringify(name)).toEqual(nestedKeyError);
        }
        await expectUnchanged();
      });

      it('does not let a user take the name of another role', async () => {
        const administrators = await send(
          'POST',
          '/roles',
          { name: 'Administrators', ACL: {} },
          masterKey
        );
        expect(administrators.status).toBe(201);
        const secret = await create(
          { ACL: { 'role:Administrators': { read: true, write: true } } },
          'Secret'
        );
        expect((await get(`/classes/Secret/${secret}`)).objectId).toBe(secret);
        const user = (
          await send('POST', '/users', {
            authData: { anonymous: { id: '00000000-0000-4000-8000-000000000000' } },
          })
        ).data;
        const role = await send(
          'POST',
          '/roles',
          {
            name: 'Other',
            ACL: { [user.objectId]: { read: true, write: true } },
            users: {
              __op: 'AddRelation',
              objects: [{ __type: 'Pointer', className: '_User', objectId: user.objectId }],
            },
            data: { x: [['Administrators']] },
          },
          sessionToken(user)
        );
        expect(role.status).toBe(201);

        const response = await send(
          'PUT',
          `/roles/${role.data.objectId}`,
          { 'data.x': { ...bytes, __op: '$rename', arg: 'name' } },
          sessionToken(user)
        );
        expect(response.status).toBe(400);
        expect(response.data).toEqual(nestedKeyError);
        expect((await get(`/roles/${role.data.objectId}`)).name).toBe('Other');
        const read = await send('GET', `/classes/Secret/${secret}`, undefined, sessionToken(user));
        expect(read.status).toBe(404);
      });

      it('does not let a user set the user of the own session', async () => {
        const other = await signUp('other');
        const user = await signUp('user');
        const session = await send('GET', '/sessions/me', undefined, sessionToken(user));
        const path = `/sessions/${session.data.objectId}`;
        const stored = await send(
          'PUT',
          path,
          { data: { x: `_User$${other.objectId}` } },
          sessionToken(user)
        );
        expect(stored.status).toBe(200);

        const response = await send(
          'PUT',
          path,
          { 'data.x': { ...bytes, __op: '$rename', arg: '_p_user' } },
          sessionToken(user)
        );
        expect(response.status).toBe(400);
        expect(response.data).toEqual(nestedKeyError);
        // The session is read from the database again
        await Config.get(Parse.applicationId).cacheController.clear();
        const me = await send('GET', '/users/me', undefined, sessionToken(user));
        expect(me.data.objectId).toBe(user.objectId);
      });

      it('does not let a user log in as another user', async () => {
        const other = await signUp('other');
        const user = await signUp('user');
        const path = `/users/${user.objectId}`;
        const stored = await send('PUT', path, { data: { x: other.objectId } }, sessionToken(user));
        expect(stored.status).toBe(200);

        const response = await send(
          'PUT',
          path,
          { 'data.x': { ...bytes, __op: '$rename', arg: 'objectId' } },
          sessionToken(user)
        );
        expect(response.status).toBe(400);
        expect(response.data).toEqual(nestedKeyError);
        const login = await send('POST', '/login', { username: 'user', password: 'password' });
        expect(login.status).toBe(200);
        expect(login.data.objectId).toBe(user.objectId);
      });
    });

    describe('create', () => {
      const pointer = { __type: 'Pointer', className: '_User', objectId: 'abc' };
      const cases = {
        'a Pointer value with an Add operation': { ...pointer, __op: 'Add', objects: [1] },
        'a Date value with an Increment operation': {
          ...typedValues.Date,
          __op: 'Increment',
          amount: 1,
        },
        'a GeoPoint value with an AddUnique operation': {
          ...typedValues.GeoPoint,
          __op: 'AddUnique',
          objects: [1],
        },
        'a File value with a Remove operation': { ...typedValues.File, __op: 'Remove', objects: [1] },
        'a Bytes value with a Delete operation': { ...bytes, __op: 'Delete' },
      };
      const expectNothingStored = async (className = 'Item') => {
        const found = await send('GET', `/classes/${className}`, undefined, masterKey);
        expect(found.status).toBe(200);
        expect(found.data.results).toEqual([]);
      };

      for (const [name, value] of Object.entries(cases)) {
        it(`rejects ${name}`, async () => {
          const response = await send('POST', '/classes/Item', { field: value });
          expect(response.status).toBe(400);
          expect(response.data).toEqual(nestedKeyError);
          await expectNothingStored();
        });
      }

      it('rejects the value on a dot notation key', async () => {
        const response = await send('POST', '/classes/Item', update('$rename'));
        expect(response.status).toBe(400);
        expect(response.data).toEqual(nestedKeyError);
        await expectNothingStored();
      });

      describe('operation with a "$ne" key', () => {
        // The value of the key is a typed value, the other keys are those of an operation
        const operation = { __op: 'Add', objects: [1], $ne: pointer };

        it('stores the value of the operation in a field of its type', async () => {
          const response = await send('POST', '/classes/Item', { field: operation });
          expect(response.status).toBe(201);
          expect((await get('/schemas/Item')).fields.field).toEqual({ type: 'Array' });
          const found = await send('GET', '/classes/Item', undefined, masterKey);
          expect(found.status).toBe(200);
          expect(found.data.results.map(item => item.field)).toEqual([[1]]);
        });

        it('rejects a value that has only the "$ne" key', async () => {
          const response = await send('POST', '/classes/Item', { field: { $ne: pointer } });
          expect(response.status).toBe(400);
          expect(response.data.code).toBe(Parse.Error.INVALID_NESTED_KEY);
          await expectNothingStored();
        });

        it('rejects the operation on a field of the type of the typed value', async () => {
          const objectId = await create({ field: pointer });
          const response = await send('POST', '/classes/Item', { field: operation });
          expect(response.status).toBe(400);
          expect(response.data.code).toBe(Parse.Error.INCORRECT_TYPE);
          const found = await send('GET', '/classes/Item', undefined, masterKey);
          expect(found.status).toBe(200);
          expect(found.data.results.map(item => item.objectId)).toEqual([objectId]);
        });

        it('rejects the operation on sign-up for a field of the type of the typed value', async () => {
          const user = await signUp('other');
          const stored = await send(
            'PUT',
            `/users/${user.objectId}`,
            { field: pointer },
            sessionToken(user)
          );
          expect(stored.status).toBe(200);
          const response = await send('POST', '/users', {
            username: 'user',
            password: 'password',
            field: operation,
          });
          expect(response.status).toBe(400);
          expect(response.data.code).toBe(Parse.Error.INCORRECT_TYPE);
          const found = await send('GET', '/classes/_User', undefined, masterKey);
          expect(found.status).toBe(200);
          expect(found.data.results.map(item => item.objectId)).toEqual([user.objectId]);
        });
      });

      it('rejects the value with a session token, the master key and the maintenance key', async () => {
        for (const [name, key] of Object.entries(await credentials())) {
          const response = await send('POST', '/classes/Item', { field: Object.values(cases)[0] }, key);
          expect(response.status).withContext(name).toBe(400);
          expect(response.data).withContext(name).toEqual(nestedKeyError);
        }
        await expectNothingStored();
      });

      it('rejects the value in a request of a batch', async () => {
        const response = await send('POST', '/batch', {
          requests: [
            { method: 'POST', path: '/1/classes/Item', body: { field: Object.values(cases)[0] } },
          ],
        });
        expect(response.status).toBe(200);
        expect(response.data[0].error).toEqual(nestedKeyError);
        await expectNothingStored();
      });

      it('rejects the value on sign-up', async () => {
        const response = await send('POST', '/users', {
          username: 'user',
          password: 'password',
          field: Object.values(cases)[0],
        });
        expect(response.status).toBe(400);
        expect(response.data).toEqual(nestedKeyError);
        await expectNothingStored('_User');
      });
    });

    it_only_db('mongo')('stores the value as data in an update of the storage adapter', async () => {
      const objectId = await create({ data: { x: 'a' }, other: 'b' });
      const { database } = Config.get(Parse.applicationId);
      const schema = await (await database.loadSchema()).getOneSchema('Item');
      for (const name of ['$rename', ['$rename'], '__proto__']) {
        const value = { ...bytes, __op: name, arg: 'other' };
        let changed;
        try {
          await database.adapter.findOneAndUpdate('Item', schema, { objectId }, { 'data.x': value });
          changed = Object.hasOwn(Object.prototype, 'data.x');
        } finally {
          delete Object.prototype['data.x'];
        }
        expect(changed).withContext(JSON.stringify(name)).toBe(false);
        const item = await get(`/classes/Item/${objectId}`);
        expect(item.data).withContext(JSON.stringify(name)).toEqual({ x: value });
        expect(item.other).withContext(JSON.stringify(name)).toBe('b');
      }
    });

    describe('value that is a typed value or an operation', () => {
      for (const [type, value] of Object.entries(typedValues)) {
        it(`stores a ${type} value of a dot notation key`, async () => {
          const objectId = await create({ data: { a: 1 } });
          const response = await send('PUT', `/classes/Item/${objectId}`, { 'data.x': value });
          expect(response.status).toBe(200);
          const { data } = await get(`/classes/Item/${objectId}`);
          expect(data.a).toBe(1);
          expect(data.x).toEqual(jasmine.objectContaining(value));
        });
      }

      it('applies the operations of dot notation keys', async () => {
        const objectId = await create({ data: { count: 1, old: 1 } });
        const response = await send('PUT', `/classes/Item/${objectId}`, {
          'data.count': { __op: 'Increment', amount: 2 },
          'data.old': { __op: 'Delete' },
        });
        expect(response.status).toBe(200);
        expect((await get(`/classes/Item/${objectId}`)).data).toEqual({ count: 3 });
      });

      it('applies an operation whose objects are typed values', async () => {
        const pointer = { __type: 'Pointer', className: 'Other', objectId: await create({}, 'Other') };
        const objectId = await create({ list: [] });
        const response = await send('PUT', `/classes/Item/${objectId}`, {
          list: { __op: 'Add', objects: [pointer, typedValues.Date] },
          others: { __op: 'AddRelation', objects: [pointer] },
        });
        expect(response.status).toBe(200);
        const item = await get(`/classes/Item/${objectId}`);
        expect(item.list).toEqual([pointer, typedValues.Date]);
        expect(item.others).toEqual({ __type: 'Relation', className: 'Other' });
      });
    });
  });

  describe('(GHSA-gxf4-jwxj-c68g) Email address change that starts no email verification', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    const masterKey = { 'X-Parse-Master-Key': 'test' };
    const maintenanceKey = { 'X-Parse-Maintenance-Key': 'testing' };
    let sendVerificationEmail;
    const configure = options => {
      sendVerificationEmail = jasmine.createSpy('sendVerificationEmail');
      return reconfigureServer({
        appName: 'test',
        publicServerURL: Parse.serverURL,
        emailAdapter: {
          sendVerificationEmail,
          sendPasswordResetEmail: () => Promise.resolve(),
          sendMail: () => {},
        },
        ...options,
      });
    };
    const send = async (method, path, body, extraHeaders) => {
      const response = await request({
        method,
        url: `${Parse.serverURL}${path}`,
        headers: { ...headers, ...extraHeaders },
        body: JSON.stringify(body),
      }).catch(e => e);
      return { status: response.status, data: response.data };
    };
    const sessionToken = user => ({ 'X-Parse-Session-Token': user.sessionToken });
    const signUp = async username =>
      (await send('POST', '/users', {
        username,
        password: 'password',
        email: `${username}@example.com`,
      })).data;
    // The stored user with its internal fields
    const stored = async user =>
      (await send('GET', `/classes/_User/${user.objectId}`, undefined, maintenanceKey)).data;
    // An update that the server accepts
    const update = async (user, body, credentials = sessionToken(user)) => {
      const response = await send('PUT', `/users/${user.objectId}`, body, credentials);
      expect(response.status).toBe(200);
    };
    const openLink = token =>
      request({
        url: `${Parse.serverURL}/apps/test/verify_email?token=${token}`,
        followRedirects: false,
      }).catch(e => e);
    // The credentials that can write the email address of a user
    const credentials = {
      'session token': undefined,
      'master key': masterKey,
      'maintenance key': maintenanceKey,
    };
    const privileged = ['master key', 'maintenance key'];
    // The values that remove the email address
    const removals = { 'a delete operation': { __op: 'Delete' }, 'an empty string': '', null: null };

    describe('with email verification', () => {
      beforeEach(() => configure({ verifyUserEmails: true }));

      // Signs up a user and opens the verification link
      const signUpVerified = async username => {
        const user = await signUp(username);
        await openLink((await stored(user))._email_verify_token);
        expect((await stored(user)).emailVerified).toBe(true);
        return user;
      };
      // An update after which no verification email is sent; the email is sent after the response
      const updateWithoutEmail = async (user, body) => {
        sendVerificationEmail.calls.reset();
        await update(user, body);
        await jasmine.timeout();
        expect(sendVerificationEmail).not.toHaveBeenCalled();
      };
      // The auth data of the request, built for the user
      const authData = {
        'a provider that is not linked': () => ({ x: null }),
        'the anonymous provider and another provider': () => ({ anonymous: null, x: null }),
        'a linked provider as stored': async user => {
          const myoauth = { id: '12345', access_token: '12345' };
          await update(user, { authData: { myoauth } });
          return { myoauth };
        },
      };

      for (const [name, build] of Object.entries(authData)) {
        it(`resets the verified state on an email change with the auth data of ${name}`, async () => {
          const user = await signUpVerified('user');
          await updateWithoutEmail(user, {
            email: 'other@example.com',
            authData: await build(user),
          });
          const { email, emailVerified, _email_verify_token: token } = await stored(user);
          expect(email).toBe('other@example.com');
          expect(emailVerified).toBe(false);
          expect(token).toBeUndefined();
        });
      }

      for (const name of privileged) {
        it(`resets the verified state on an email change with auth data by the ${name}`, async () => {
          const user = await signUpVerified('user');
          await update(user, { email: 'other@example.com', authData: { x: null } }, credentials[name]);
          const { email, emailVerified } = await stored(user);
          expect(email).toBe('other@example.com');
          expect(emailVerified).toBe(false);
        });
      }

      it('keeps an unset verified state unset on an email change with auth data', async () => {
        const myoauth = { id: '12345', access_token: '12345' };
        const user = (await send('POST', '/users', { email: 'user@example.com', authData: { myoauth } }))
          .data;
        expect((await stored(user)).emailVerified).toBeUndefined();
        await update(user, { email: 'other@example.com', authData: { myoauth } });
        const { email, emailVerified } = await stored(user);
        expect(email).toBe('other@example.com');
        expect(emailVerified).toBeUndefined();
      });

      it('resets the verified state on an email change with auth data when the class has a beforeSave trigger', async () => {
        const user = await signUpVerified('user');
        Parse.Cloud.beforeSave(Parse.User, ({ object }) => {
          object.set('name', 'name');
        });
        await update(user, { email: 'other@example.com', authData: { x: null } });
        const { email, emailVerified, name } = await stored(user);
        expect(email).toBe('other@example.com');
        expect(emailVerified).toBe(false);
        expect(name).toBe('name');
      });

      it('refuses the login after an email change with auth data', async () => {
        await configure({ verifyUserEmails: true, preventLoginWithUnverifiedEmail: true });
        const user = await signUpVerified('user');
        const logIn = () => send('POST', '/login', { username: 'user', password: 'password' });
        const session = (await logIn()).data;
        expect(session.sessionToken).toBeDefined();
        await update(user, { email: 'other@example.com', authData: { x: null } }, sessionToken(session));
        const { status, data } = await logIn();
        expect(status).toBe(400);
        expect(data.code).toBe(Parse.Error.EMAIL_NOT_FOUND);
      });

      it('does not verify the address with a link that was sent to an earlier address', async () => {
        const user = await signUpVerified('user');
        await update(user, { email: 'second@example.com' });
        const { _email_verify_token: token } = await stored(user);
        expect(token).toBeDefined();
        await update(user, { email: 'other@example.com', authData: { x: null } });
        await openLink(token);
        const { email, emailVerified } = await stored(user);
        expect(email).toBe('other@example.com');
        expect(emailVerified).toBe(false);
      });

      it('discards the pending token and its expiry on an email change with auth data', async () => {
        await configure({ verifyUserEmails: true, emailVerifyTokenValidityDuration: 60 });
        const user = await signUp('user');
        const before = await stored(user);
        expect(before._email_verify_token).toBeDefined();
        expect(before._email_verify_token_expires_at).toBeDefined();
        await update(user, { email: 'other@example.com', authData: { x: null } });
        const after = await stored(user);
        expect(after.emailVerified).toBe(false);
        expect(after._email_verify_token).toBeUndefined();
        expect(after._email_verify_token_expires_at).toBeUndefined();
      });

      describe('and a verification function', () => {
        let verify;

        beforeEach(async () => {
          verify = true;
          await configure({ verifyUserEmails: () => verify });
        });

        it('resets the verified state on an email change that the function declines', async () => {
          const user = await signUpVerified('user');
          verify = false;
          await updateWithoutEmail(user, { email: 'other@example.com' });
          const { email, emailVerified, _email_verify_token: token } = await stored(user);
          expect(email).toBe('other@example.com');
          expect(emailVerified).toBe(false);
          expect(token).toBeUndefined();
        });

        it('discards the pending token on an email change that the function declines', async () => {
          const user = await signUp('user');
          const { _email_verify_token: token } = await stored(user);
          expect(token).toBeDefined();
          verify = false;
          await update(user, { email: 'other@example.com' });
          verify = true;
          await openLink(token);
          const { emailVerified, _email_verify_token: pending } = await stored(user);
          expect(emailVerified).toBe(false);
          expect(pending).toBeUndefined();
        });

        it('keeps an unset verified state unset on an email change that the function declines', async () => {
          verify = false;
          const user = await signUp('user');
          expect((await stored(user)).emailVerified).toBeUndefined();
          await update(user, { email: 'other@example.com' });
          const { email, emailVerified } = await stored(user);
          expect(email).toBe('other@example.com');
          expect(emailVerified).toBeUndefined();
        });

        it('keeps an unset verified state unset when the email is removed', async () => {
          verify = false;
          const user = await signUp('user');
          expect((await stored(user)).emailVerified).toBeUndefined();
          await update(user, { email: { __op: 'Delete' } });
          const { email, emailVerified } = await stored(user);
          expect(email).toBeUndefined();
          expect(emailVerified).toBeUndefined();
        });

        it('discards the token of a user with an unset verified state on an email change that the function declines', async () => {
          verify = false;
          const user = await signUp('user');
          await update(user, { _email_verify_token: 'token' }, maintenanceKey);
          const before = await stored(user);
          expect(before.emailVerified).toBeUndefined();
          expect(before._email_verify_token).toBe('token');
          await update(user, { email: 'other@example.com' });
          verify = true;
          await openLink('token');
          const { emailVerified, _email_verify_token: token } = await stored(user);
          expect(emailVerified).toBeUndefined();
          expect(token).toBeUndefined();
        });

        it('does not keep a verified state that is stored between the read and the write of an email change', async () => {
          const DatabaseController = require('../lib/Controllers/DatabaseController');
          verify = false;
          const user = await signUp('user');
          expect((await stored(user)).emailVerified).toBeUndefined();
          const databaseUpdate = DatabaseController.prototype.update;
          let concurrent;
          // Simulate a verified state that is stored between the read and the write of the update
          spyOn(DatabaseController.prototype, 'update').and.callFake(async function (...args) {
            const [className, , , , , validateOnly] = args;
            if (className === '_User' && !validateOnly && !concurrent) {
              concurrent = update(user, { emailVerified: true }, masterKey);
              await concurrent;
            }
            return databaseUpdate.apply(this, args);
          });
          await update(user, { email: 'other@example.com' });
          expect(concurrent).toBeDefined();
          const { email, emailVerified } = await stored(user);
          expect(email).toBe('other@example.com');
          expect(emailVerified).toBeUndefined();
        });

        it('keeps the verified state on an update of the same address that the function declines', async () => {
          const user = await signUpVerified('user');
          verify = false;
          await update(user, { email: 'user@example.com', name: 'name' });
          const { emailVerified, name } = await stored(user);
          expect(emailVerified).toBe(true);
          expect(name).toBe('name');
        });

        it('keeps a verified state that a beforeSave trigger sets on an email change that the function declines', async () => {
          const user = await signUp('user');
          expect((await stored(user)).emailVerified).toBe(false);
          Parse.Cloud.beforeSave(Parse.User, ({ object }) => {
            object.set('emailVerified', true);
          });
          verify = false;
          await update(user, { email: 'other@example.com' });
          const { email, emailVerified, _email_verify_token: token } = await stored(user);
          expect(email).toBe('other@example.com');
          expect(emailVerified).toBe(true);
          expect(token).toBeUndefined();
        });
      });

      it('discards the pending token on an email change while email verification is not set', async () => {
        const user = await signUp('user');
        expect((await stored(user))._email_verify_token).toBeDefined();
        await configure();
        await update(user, { email: 'other@example.com' });
        const { emailVerified, _email_verify_token: token } = await stored(user);
        expect(emailVerified).toBe(false);
        expect(token).toBeUndefined();
      });

      for (const [name, email] of Object.entries(removals)) {
        it(`resets the verified state when the email is removed with ${name}`, async () => {
          const user = await signUpVerified('user');
          await update(user, { email });
          expect((await stored(user)).emailVerified).toBe(false);
        });
      }

      for (const name of privileged) {
        it(`resets the verified state when the ${name} removes the email`, async () => {
          const user = await signUpVerified('user');
          await update(user, { email: { __op: 'Delete' } }, credentials[name]);
          const { email, emailVerified } = await stored(user);
          expect(email).toBeUndefined();
          expect(emailVerified).toBe(false);
        });
      }

      it('discards the pending token when the email is removed', async () => {
        const user = await signUp('user');
        const { _email_verify_token: token } = await stored(user);
        expect(token).toBeDefined();
        await update(user, { email: { __op: 'Delete' } });
        await openLink(token);
        const { emailVerified, _email_verify_token: pending } = await stored(user);
        expect(emailVerified).toBe(false);
        expect(pending).toBeUndefined();
      });

      it('keeps the verified state on an update with auth data that does not change the address', async () => {
        const user = await signUpVerified('user');
        await update(user, { email: 'user@example.com', name: 'name', authData: { x: null } });
        const { email, emailVerified, name } = await stored(user);
        expect(email).toBe('user@example.com');
        expect(emailVerified).toBe(true);
        expect(name).toBe('name');
      });

      it('keeps the verified state on an update with auth data that writes the address in another letter case, with emails stored in lower case', async () => {
        await configure({ verifyUserEmails: true, convertEmailToLowercase: true });
        const user = await signUpVerified('user');
        await update(user, { email: 'User@Example.com', name: 'name', authData: { x: null } });
        const { email, emailVerified, name } = await stored(user);
        expect(email).toBe('user@example.com');
        expect(emailVerified).toBe(true);
        expect(name).toBe('name');
      });

      it('keeps the verified state on an update with auth data that does not change an address stored before emails were stored in lower case', async () => {
        const user = await signUpVerified('User');
        await configure({ verifyUserEmails: true, convertEmailToLowercase: true });
        await update(user, { email: 'User@example.com', name: 'name', authData: { x: null } });
        const { emailVerified, name } = await stored(user);
        expect(emailVerified).toBe(true);
        expect(name).toBe('name');
      });

      it('keeps the pending token on an update with auth data that does not change the address', async () => {
        const user = await signUp('user');
        const { _email_verify_token: token } = await stored(user);
        expect(token).toBeDefined();
        await update(user, { email: 'user@example.com', name: 'name', authData: { x: null } });
        const { name, _email_verify_token: pending } = await stored(user);
        expect(pending).toBe(token);
        expect(name).toBe('name');
      });

      for (const name of privileged) {
        it(`keeps a verified state that the ${name} writes with the address and auth data`, async () => {
          const user = await signUp('user');
          await update(
            user,
            { email: 'other@example.com', emailVerified: true, authData: { x: null } },
            credentials[name]
          );
          const { email, emailVerified, _email_verify_token: token } = await stored(user);
          expect(email).toBe('other@example.com');
          expect(emailVerified).toBe(true);
          expect(token).toBeUndefined();
        });
      }

      it('does not write an unchanged address over a concurrent email change', async () => {
        const DatabaseController = require('../lib/Controllers/DatabaseController');
        const user = await signUp('user');
        const databaseUpdate = DatabaseController.prototype.update;
        let concurrent;
        // Simulate an email change that is stored between the read and the write of the update
        spyOn(DatabaseController.prototype, 'update').and.callFake(async function (...args) {
          const [className, , , , , validateOnly] = args;
          if (className === '_User' && !validateOnly && !concurrent) {
            concurrent = update(user, { email: 'own@example.com' });
            await concurrent;
          }
          return databaseUpdate.apply(this, args);
        });
        await update(user, { email: 'user@example.com', name: 'name', authData: { x: null } });
        expect(concurrent).toBeDefined();
        // The link that the concurrent change sent to its address
        await openLink((await stored(user))._email_verify_token);
        const { email, emailVerified, name } = await stored(user);
        expect(email).toBe('own@example.com');
        expect(emailVerified).toBe(true);
        expect(name).toBe('name');
      });

      it('writes the stored address with a verified state from a beforeSave trigger', async () => {
        const user = await signUp('user');
        const { _email_verify_token: token } = await stored(user);
        expect(token).toBeDefined();
        Parse.Cloud.beforeSave(Parse.User, ({ object }) => {
          if (object.dirty('email')) {
            object.set('emailVerified', false);
          }
        });
        await update(user, { email: 'user@example.com', name: 'name', authData: { x: null } });
        const { email, emailVerified, name, _email_verify_token: pending } = await stored(user);
        expect(email).toBe('user@example.com');
        expect(emailVerified).toBe(false);
        expect(name).toBe('name');
        expect(pending).toBe(token);
      });

      it('does not apply a verified state that a beforeSave trigger writes with the stored address to a concurrently changed address', async () => {
        const DatabaseController = require('../lib/Controllers/DatabaseController');
        const user = await signUp('user');
        Parse.Cloud.beforeSave(Parse.User, ({ object }) => {
          if (object.get('name')) {
            object.set('emailVerified', true);
          }
        });
        const databaseUpdate = DatabaseController.prototype.update;
        let concurrent;
        // Simulate an email change that is stored between the read and the write of the update
        spyOn(DatabaseController.prototype, 'update').and.callFake(async function (...args) {
          const [className, , , , , validateOnly] = args;
          if (className === '_User' && !validateOnly && !concurrent) {
            concurrent = update(user, { email: 'own@example.com' });
            await concurrent;
          }
          return databaseUpdate.apply(this, args);
        });
        const response = await send(
          'PUT',
          `/users/${user.objectId}`,
          { email: 'user@example.com', name: 'name', authData: { x: null } },
          sessionToken(user)
        );
        expect(concurrent).toBeDefined();
        expect(response.data.code).toBe(Parse.Error.SESSION_MISSING);
        const { email, emailVerified, name } = await stored(user);
        expect(email).toBe('own@example.com');
        expect(emailVerified).toBe(false);
        expect(name).toBeUndefined();
      });

      it('keeps the pending token on an update of the stored address with a verified state from the master key', async () => {
        const user = await signUp('user');
        const { _email_verify_token: token } = await stored(user);
        expect(token).toBeDefined();
        await update(
          user,
          { email: 'user@example.com', emailVerified: false, authData: { x: null } },
          masterKey
        );
        const { emailVerified, _email_verify_token: pending } = await stored(user);
        expect(emailVerified).toBe(false);
        expect(pending).toBe(token);
      });

      // What a response exposes: its internal fields, and whether it carries the token
      const exposed = (response, token) => ({
        internalFields: Object.keys(response.data).filter(key => key.startsWith('_')),
        token: JSON.stringify(response.data).includes(token),
      });

      it('does not return the verification token of an email change', async () => {
        await configure({ verifyUserEmails: true, emailVerifyTokenValidityDuration: 60 });
        const user = await signUpVerified('user');
        const response = await send(
          'PUT',
          `/users/${user.objectId}`,
          { email: 'other@example.com' },
          sessionToken(user)
        );
        expect(response.status).toBe(200);
        const { _email_verify_token: token, _email_verify_token_expires_at: expiry } =
          await stored(user);
        expect(token).toBeDefined();
        expect(expiry).toBeDefined();
        expect(exposed(response, token)).toEqual({ internalFields: [], token: false });
      });

      it('does not return the verification token fields of an email change that starts no verification', async () => {
        await configure({ verifyUserEmails: true, emailVerifyTokenValidityDuration: 60 });
        const user = await signUp('user');
        const { _email_verify_token: token } = await stored(user);
        expect(token).toBeDefined();
        const response = await send(
          'PUT',
          `/users/${user.objectId}`,
          { email: 'other@example.com', authData: { x: null } },
          sessionToken(user)
        );
        expect(response.status).toBe(200);
        expect(exposed(response, token)).toEqual({ internalFields: [], token: false });
      });

      it('does not return the verification token of an email change when a beforeSave trigger sets the verified state', async () => {
        const user = await signUpVerified('user');
        Parse.Cloud.beforeSave(Parse.User, ({ object }) => {
          if (object.dirty('email')) {
            object.set('emailVerified', false);
          }
        });
        // An email change that starts a verification, then one that starts none
        const change = await send(
          'PUT',
          `/users/${user.objectId}`,
          { email: 'other@example.com' },
          sessionToken(user)
        );
        const { _email_verify_token: token } = await stored(user);
        expect(token).toBeDefined();
        const changeWithoutVerification = await send(
          'PUT',
          `/users/${user.objectId}`,
          { email: 'another@example.com', authData: { x: null } },
          sessionToken(user)
        );
        for (const response of [change, changeWithoutVerification]) {
          expect(response.status).toBe(200);
          // The response has the field that the trigger changed
          expect(response.data.emailVerified).toBe(false);
          expect(exposed(response, token)).toEqual({ internalFields: [], token: false });
        }
      });

      it('does not pass the verification token to an afterSave trigger', async () => {
        const user = await signUp('user');
        const tokens = [(await stored(user))._email_verify_token];
        const objects = [];
        Parse.Cloud.afterSave(Parse.User, ({ object }) => {
          objects.push(object.toJSON());
        });
        // An email change that starts a verification, then one that starts none
        await update(user, { email: 'other@example.com' });
        tokens.push((await stored(user))._email_verify_token);
        await update(user, { email: 'another@example.com', authData: { x: null } });
        await jasmine.timeout();
        expect(tokens.every(token => typeof token === 'string')).toBe(true);
        expect(objects.length).toBe(2);
        for (const object of objects) {
          expect(Object.keys(object).filter(key => key.startsWith('_'))).toEqual([]);
          expect(tokens.some(token => JSON.stringify(object).includes(token))).toBe(false);
        }
      });
    });

    describe('without email verification', () => {
      beforeEach(() => configure());

      // Signs up a user whose verified state the master key writes
      const signUpWithState = async (username, emailVerified) => {
        const user = await signUp(username);
        if (emailVerified !== undefined) {
          await update(user, { emailVerified }, masterKey);
        }
        expect((await stored(user)).emailVerified).toBe(emailVerified);
        return user;
      };

      for (const name of Object.keys(credentials)) {
        it(`resets the verified state on an email change with the ${name}`, async () => {
          const user = await signUpWithState('user', true);
          await update(user, { email: 'other@example.com' }, credentials[name]);
          const { email, emailVerified } = await stored(user);
          expect(email).toBe('other@example.com');
          expect(emailVerified).toBe(false);
        });
      }

      for (const [name, email] of Object.entries(removals)) {
        it(`resets the verified state when the email is removed with ${name}`, async () => {
          const user = await signUpWithState('user', true);
          await update(user, { email });
          expect((await stored(user)).emailVerified).toBe(false);
        });
      }

      it('removes an email that is stored as an empty string', async () => {
        const user = await signUpWithState('user', true);
        await update(user, { email: '' });
        expect((await stored(user)).email).toBe('');
        await update(user, { email: { __op: 'Delete' } });
        const { email, emailVerified } = await stored(user);
        expect(email).toBeUndefined();
        expect(emailVerified).toBe(false);
      });

      it('keeps an unset verified state unset on an email change', async () => {
        const user = await signUpWithState('user');
        await update(user, { email: 'other@example.com' });
        const { email, emailVerified } = await stored(user);
        expect(email).toBe('other@example.com');
        expect(emailVerified).toBeUndefined();
      });

      it('keeps a false verified state on an email change', async () => {
        const user = await signUpWithState('user', false);
        await update(user, { email: 'other@example.com' });
        const { email, emailVerified } = await stored(user);
        expect(email).toBe('other@example.com');
        expect(emailVerified).toBe(false);
      });

      it('keeps the verified state on an update that does not change the address', async () => {
        const user = await signUpWithState('user', true);
        await update(user, { email: 'user@example.com', name: 'name' });
        const { email, emailVerified, name } = await stored(user);
        expect(email).toBe('user@example.com');
        expect(emailVerified).toBe(true);
        expect(name).toBe('name');
      });

      for (const name of privileged) {
        it(`keeps a verified state that the ${name} writes with the address`, async () => {
          const user = await signUpWithState('user');
          await update(user, { email: 'other@example.com', emailVerified: true }, credentials[name]);
          const { email, emailVerified } = await stored(user);
          expect(email).toBe('other@example.com');
          expect(emailVerified).toBe(true);
        });
      }

      it('does not apply a verified state that the master key writes with the stored address to a concurrently changed address', async () => {
        const DatabaseController = require('../lib/Controllers/DatabaseController');
        const user = await signUpWithState('user');
        const databaseUpdate = DatabaseController.prototype.update;
        let concurrent;
        // Simulate an email change that is stored between the read and the write of the update
        spyOn(DatabaseController.prototype, 'update').and.callFake(async function (...args) {
          const [className, , , , , validateOnly] = args;
          if (className === '_User' && !validateOnly && !concurrent) {
            concurrent = update(user, { email: 'other@example.com' });
            await concurrent;
          }
          return databaseUpdate.apply(this, args);
        });
        const response = await send(
          'PUT',
          `/users/${user.objectId}`,
          { email: 'user@example.com', emailVerified: true },
          masterKey
        );
        expect(concurrent).toBeDefined();
        expect(response.data.code).toBe(Parse.Error.OBJECT_NOT_FOUND);
        const { email, emailVerified } = await stored(user);
        expect(email).toBe('other@example.com');
        expect(emailVerified).toBeUndefined();
      });

      it('writes a verified state that the master key writes with the stored address', async () => {
        const user = await signUpWithState('user');
        await update(user, { email: 'user@example.com', emailVerified: true }, masterKey);
        const { email, emailVerified } = await stored(user);
        expect(email).toBe('user@example.com');
        expect(emailVerified).toBe(true);
      });

      it('writes only the token that the maintenance key writes with the stored address', async () => {
        const user = await signUpWithState('user', true);
        await update(user, { email: 'user@example.com', _email_verify_token: 'token' }, maintenanceKey);
        const { emailVerified, _email_verify_token: token } = await stored(user);
        expect(emailVerified).toBe(true);
        expect(token).toBe('token');
      });

      it('keeps a verification token and its expiry that the maintenance key writes with the address', async () => {
        const user = await signUpWithState('user', true);
        await update(
          user,
          {
            email: 'other@example.com',
            _email_verify_token: 'token',
            _email_verify_token_expires_at: { __type: 'Date', iso: '2030-01-01T00:00:00.000Z' },
          },
          maintenanceKey
        );
        const after = await stored(user);
        expect(after.emailVerified).toBe(false);
        expect(after._email_verify_token).toBe('token');
        expect(after._email_verify_token_expires_at).toBeDefined();
      });

      it('keeps a verified state that a beforeSave trigger sets on the email change', async () => {
        const user = await signUpWithState('user');
        Parse.Cloud.beforeSave(Parse.User, ({ object }) => {
          object.set('emailVerified', true);
        });
        await update(user, { email: 'other@example.com' });
        const { email, emailVerified } = await stored(user);
        expect(email).toBe('other@example.com');
        expect(emailVerified).toBe(true);
      });
    });

    it('rejects a client key below the verified state', async () => {
      const user = await signUp('user');
      Parse.Cloud.beforeSave(Parse.User, () => {});
      for (const value of [true, { __op: 'Delete' }]) {
        const response = await send(
          'PUT',
          `/users/${user.objectId}`,
          { email: 'other@example.com', authData: { x: null }, 'emailVerified.x': value },
          sessionToken(user)
        );
        expect(response.status).toBe(400);
        expect(response.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      }
      expect((await stored(user)).email).toBe('user@example.com');
    });
  });

  describe('(GHSA-mww6-5v9g-f56q) Save response for an internal field that a beforeSave trigger changes', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    const masterKey = { 'X-Parse-Master-Key': 'test' };
    const maintenanceKey = { 'X-Parse-Maintenance-Key': 'testing' };
    const configure = options =>
      reconfigureServer({
        appName: 'test',
        publicServerURL: Parse.serverURL,
        verifyUserEmails: true,
        emailVerifyTokenValidityDuration: 3600,
        emailAdapter: {
          sendVerificationEmail: () => {},
          sendPasswordResetEmail: () => Promise.resolve(),
          sendMail: () => {},
        },
        ...options,
      });
    const send = async (method, path, body, extraHeaders) => {
      const response = await request({
        method,
        url: `${Parse.serverURL}${path}`,
        headers: { ...headers, ...extraHeaders },
        body: JSON.stringify(body),
      }).catch(e => e);
      return { status: response.status, data: response.data };
    };
    const sessionToken = user => ({ 'X-Parse-Session-Token': user.sessionToken });
    const signUp = username =>
      send('POST', '/users', { username, password: 'password', email: `${username}@example.com` });
    const changeEmail = (user, credentials = sessionToken(user)) =>
      send('PUT', `/users/${user.objectId}`, { email: 'other@example.com' }, credentials);
    // The stored user with its internal fields
    const stored = async user =>
      (await send('GET', `/classes/_User/${user.objectId}`, undefined, maintenanceKey)).data;
    // The internal fields of a response
    const internalFields = data =>
      Object.keys(data).filter(key => key.startsWith('_') && key !== '__type');
    const tokenFields = ['_email_verify_token', '_email_verify_token_expires_at'];
    // What a trigger can do with an internal field in a request without the maintenance key
    const changes = {
      'unsets it': (object, key) => object.unset(key),
      'sets it to null': (object, key) => object.set(key, null),
    };
    // A beforeSave trigger that changes the token fields and a field of the app
    const addTrigger = (change = changes['unsets it'], { onSignUp = false } = {}) =>
      Parse.Cloud.beforeSave(Parse.User, ({ object, original }) => {
        if (original || onSignUp) {
          tokenFields.forEach(key => change(object, key));
          object.set('changed', true);
        }
      });

    describe('with email verification', () => {
      beforeEach(() => configure());

      for (const [name, change] of Object.entries(changes)) {
        it(`does not return the verification token of an email change if the trigger ${name}`, async () => {
          const { data: user } = await signUp('user');
          addTrigger(change);
          const response = await changeEmail(user);
          expect(response.status).toBe(200);
          const { _email_verify_token: token } = await stored(user);
          expect(typeof token).toBe('string');
          expect(internalFields(response.data)).toEqual([]);
          expect(JSON.stringify(response.data)).not.toContain(token);
          // Other fields that the trigger changes are returned
          expect(response.data.changed).toBe(true);
        });
      }

      it('does not return the verification token of a sign-up', async () => {
        addTrigger(changes['unsets it'], { onSignUp: true });
        const response = await signUp('user');
        expect(response.status).toBe(201);
        expect(response.data.sessionToken).toBeDefined();
        expect(typeof (await stored(response.data))._email_verify_token).toBe('string');
        expect(internalFields(response.data)).toEqual([]);
        expect(response.data.changed).toBe(true);
      });

      it('does not return the verification token to the master key', async () => {
        const { data: user } = await signUp('user');
        addTrigger();
        const response = await changeEmail(user, masterKey);
        expect(response.status).toBe(200);
        expect(typeof (await stored(user))._email_verify_token).toBe('string');
        expect(internalFields(response.data)).toEqual([]);
        expect(response.data.changed).toBe(true);
      });

      it('returns the verification token to the maintenance key', async () => {
        const { data: user } = await signUp('user');
        addTrigger();
        const response = await changeEmail(user, maintenanceKey);
        expect(response.status).toBe(200);
        const { _email_verify_token: token } = await stored(user);
        expect(typeof token).toBe('string');
        expect(internalFields(response.data).sort()).toEqual(tokenFields);
        expect(response.data._email_verify_token).toBe(token);
        expect(response.data.changed).toBe(true);
      });

      it('does not pass the verification token to an afterSave trigger nor return it after the trigger', async () => {
        const { data: user } = await signUp('user');
        addTrigger();
        let object;
        Parse.Cloud.afterSave(Parse.User, request => {
          object = request.object.toJSON();
        });
        const response = await changeEmail(user);
        expect(response.status).toBe(200);
        expect(typeof (await stored(user))._email_verify_token).toBe('string');
        expect(object.email).toBe('other@example.com');
        expect(internalFields(object)).toEqual([]);
        expect(internalFields(response.data)).toEqual([]);
        expect(response.data.changed).toBe(true);
      });

      const saveOptions = {
        'the session token': user => ({ sessionToken: user.getSessionToken() }),
        'the master key': () => ({ useMasterKey: true }),
      };
      for (const [name, options] of Object.entries(saveOptions)) {
        it(`does not return the verification token from a Cloud Function that saves the user with ${name}`, async () => {
          const { data: user } = await signUp('user');
          addTrigger();
          Parse.Cloud.define('changeEmail', async request => {
            request.user.set('email', request.params.email);
            await request.user.save(null, options(request.user));
            return request.user;
          });
          const response = await send(
            'POST',
            '/functions/changeEmail',
            { email: 'other@example.com' },
            sessionToken(user)
          );
          expect(response.status).toBe(200);
          expect(typeof (await stored(user))._email_verify_token).toBe('string');
          expect(response.data.result.email).toBe('other@example.com');
          expect(internalFields(response.data.result)).toEqual([]);
        });
      }
    });

    it('does not return the verification token of a sign-up that issues no session', async () => {
      await configure({ preventLoginWithUnverifiedEmail: true, enforcePrivateUsers: false });
      addTrigger(changes['unsets it'], { onSignUp: true });
      const response = await signUp('user');
      expect(response.status).toBe(201);
      expect(response.data.sessionToken).toBeUndefined();
      expect(typeof (await stored(response.data))._email_verify_token).toBe('string');
      expect(internalFields(response.data)).toEqual([]);
      expect(response.data.changed).toBe(true);
    });

    describe('with a password history', () => {
      beforeEach(() => reconfigureServer({ passwordPolicy: { maxPasswordHistory: 3 } }));

      const changePassword = (user, credentials, body) =>
        send('PUT', `/users/${user.objectId}`, { password: 'other', ...body }, credentials);
      const logIn = () => send('POST', '/login', { username: 'user', password: 'other' });

      it('does not return the hashed password and the password history of a password change', async () => {
        const { data: user } = await signUp('user');
        Parse.Cloud.beforeSave(Parse.User, ({ object }) => {
          object.unset('_hashed_password');
          object.unset('_password_history');
          object.set('changed', true);
        });
        const response = await changePassword(user, sessionToken(user));
        expect(response.status).toBe(200);
        expect((await logIn()).status).toBe(200);
        expect((await stored(user))._password_history.length).toBe(1);
        expect(internalFields(response.data)).toEqual([]);
        expect(response.data.changed).toBe(true);
      });

      it('does not return the password history to the master key nor pass it to an afterSave trigger if the trigger reverts a key below it', async () => {
        const { data: user } = await signUp('user');
        Parse.Cloud.beforeSave(Parse.User, request => {
          request.object.revert('_password_history.0');
          request.object.set('changed', true);
        });
        let object;
        Parse.Cloud.afterSave(Parse.User, request => {
          object = request.object.toJSON();
        });
        const response = await changePassword(user, masterKey, {
          '_password_history.0': { __op: 'Delete' },
        });
        expect(response.status).toBe(200);
        expect((await logIn()).status).toBe(200);
        expect((await stored(user))._password_history.length).toBe(1);
        expect(object.changed).toBe(true);
        expect(internalFields(object)).toEqual([]);
        expect(internalFields(response.data)).toEqual([]);
        expect(response.data.changed).toBe(true);
      });
    });

    it('does not return the delete marker of an internal field of another class', async () => {
      Parse.Cloud.beforeSave('TestObject', ({ object }) => {
        object.unset('_internal');
        object.set('changed', true);
      });
      const response = await send('POST', '/classes/TestObject', { key: 'value' });
      expect(response.status).toBe(201);
      expect(internalFields(response.data)).toEqual([]);
      expect(response.data.changed).toBe(true);
    });

    it('does not return the delete marker of an internal field that a beforeSave webhook changes', async () => {
      const port = 34567;
      const app = express();
      app.use(express.json({ type: '*/*' }));
      app.post('/BeforeSave', (req, res) => {
        res.json({
          success: { ...req.body.object, _internal: { __op: 'Delete' }, changed: true },
        });
      });
      const server = await new Promise((resolve, reject) => {
        const listening = app.listen(port, undefined, () => resolve(listening));
        listening.on('error', reject);
      });
      try {
        await Parse.Hooks.createTrigger(
          'TestObject',
          'beforeSave',
          `http://localhost:${port}/BeforeSave`
        );
        const response = await send('POST', '/classes/TestObject', { key: 'value' });
        expect(response.status).toBe(201);
        expect(internalFields(response.data)).toEqual([]);
        expect(response.data.changed).toBe(true);
      } finally {
        await new Promise(resolve => server.close(resolve));
      }
    });
  });

  describe('(GHSA-pwmg-p9cj-33j5) Sign-up with a dot notation key below authData', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
      'Content-Type': 'application/json',
    };
    const masterKey = { 'X-Parse-Master-Key': 'test' };
    const maintenanceKey = { 'X-Parse-Maintenance-Key': 'testing' };
    const send = async (method, path, body, extraHeaders) => {
      const response = await request({
        method,
        url: `${Parse.serverURL}${path}`,
        headers: { ...headers, ...extraHeaders },
        body: JSON.stringify(body),
      }).catch(e => e);
      return { status: response.status, data: response.data };
    };
    // An auth provider that accepts an ID only with the token that belongs to it
    const idp = {
      validateAppId: () => Promise.resolve(),
      validateAuthData: ({ id, token }) =>
        token === `token-of-${id}`
          ? Promise.resolve()
          : Promise.reject(new Parse.Error(Parse.Error.OBJECT_NOT_FOUND, 'Invalid token.')),
    };
    const user = { username: 'user', password: 'password' };
    // A key that names the provider, with an ID at the provider as value
    const key = { 'authData.idp': { id: 'id' } };
    const signUp = (body, credentials) => send('POST', '/users', { ...user, ...body }, credentials);
    // A login with the provider, which signs up the owner of the ID the first time
    const logInWithProvider = id =>
      send('POST', '/users', { authData: { idp: { id, token: `token-of-${id}` } } });
    const logInWithPassword = () => send('POST', '/login', user);
    // The stored users
    const users = async () => (await send('GET', '/users', undefined, masterKey)).data.results;
    const expectRejected = response => {
      expect(response.status).toBe(400);
      expect(response.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
    };
    let beforeSave;
    beforeEach(() => {
      beforeSave = jasmine.createSpy('beforeSave');
    });
    // A beforeSave trigger of the user class changes how the server processes the key
    const triggers = {
      'without a beforeSave trigger': () => {},
      'with a beforeSave trigger': () => Parse.Cloud.beforeSave(Parse.User, beforeSave),
    };

    for (const [triggerName, addTrigger] of Object.entries(triggers)) {
      describe(triggerName, () => {
        const configure = async options => {
          await reconfigureServer({ auth: { idp }, ...options });
          addTrigger();
        };
        // The spellings of a key that names an ID at the provider
        const keys = {
          'a provider': key,
          'the ID of a provider': { 'authData.idp.id': 'id' },
        };

        for (const [keyName, body] of Object.entries(keys)) {
          it(`rejects a sign-up with a key that names ${keyName}`, async () => {
            await configure();
            expectRejected(await signUp(body));
            expect(beforeSave).not.toHaveBeenCalled();
            expect(await users()).toEqual([]);
            // The owner of the ID signs up with the provider, and the password gives no access
            expect((await logInWithProvider('id')).status).toBe(201);
            expect((await logInWithPassword()).status).toBe(404);
          });
        }

        it('rejects a sign-up with a key whose value is a delete operation', async () => {
          await configure();
          expectRejected(await signUp({ 'authData.idp': { __op: 'Delete' } }));
          expect(await users()).toEqual([]);
        });

        it('rejects a sign-up with a key that names a provider that is not configured', async () => {
          await configure();
          expectRejected(await signUp({ 'authData.mfa': { id: 'id' } }));
          // The stored users can be queried
          expect(await users()).toEqual([]);
        });

        it('rejects a sign-up with a key that names the anonymous provider if anonymous users are disabled', async () => {
          await configure({ enableAnonymousUsers: false });
          expectRejected(await signUp({ 'authData.anonymous': { id: 'id' } }));
          expect(await users()).toEqual([]);
        });

        it('rejects a sign-up with a key and valid auth data of another provider', async () => {
          await configure();
          const response = await send('POST', '/users', {
            authData: { anonymous: { id: '00000000-0000-4000-8000-000000000000' } },
            ...key,
          });
          expectRejected(response);
          expect(await users()).toEqual([]);
        });

        it('answers the same for an ID that is linked to a user and for one that is not', async () => {
          await configure();
          expect((await logInWithProvider('linked')).status).toBe(201);
          const linked = await signUp({ 'authData.idp': { id: 'linked' } });
          expectRejected(linked);
          expect(linked).toEqual(await signUp({ 'authData.idp': { id: 'free' } }));
        });

        it('does not store the value of a key in a login with auth data', async () => {
          await configure();
          expect((await logInWithProvider('linked')).status).toBe(201);
          const stored = await users();
          // A login stores only the auth data that the auth adapter has validated
          const response = await send('POST', '/users', {
            authData: { idp: { id: 'linked', token: 'token-of-linked' } },
            'authData.anonymous': { id: 'id' },
          });
          expect(response.status).toBe(200);
          expect(await users()).toEqual(stored);
        });

        it('rejects a sign-up with a key if the email verification depends on the auth data of the user', async () => {
          await configure({
            appName: 'test',
            publicServerURL: Parse.serverURL,
            emailAdapter: {
              sendVerificationEmail: () => {},
              sendPasswordResetEmail: () => Promise.resolve(),
              sendMail: () => {},
            },
            // Only a user without auth data has to verify the email address
            verifyUserEmails: ({ object }) => object.get('authData') === undefined,
            preventLoginWithUnverifiedEmail: true,
          });
          expectRejected(await signUp({ email: 'user@example.com', ...key }));
          expect(await users()).toEqual([]);
        });

        // The credentials that a sign-up request can carry
        const credentials = {
          'a session token': async () => ({
            'X-Parse-Session-Token': (await signUp({ username: 'other' })).data.sessionToken,
          }),
          'the master key': () => masterKey,
          'the maintenance key': () => maintenanceKey,
        };

        for (const [credentialsName, getCredentials] of Object.entries(credentials)) {
          it(`rejects a sign-up with a key and ${credentialsName}`, async () => {
            await configure();
            const requestCredentials = await getCredentials();
            const stored = await users();
            expectRejected(await signUp(key, requestCredentials));
            expect(await users()).toEqual(stored);
          });
        }

        it('rejects a create request with a key to the class endpoint', async () => {
          await configure();
          expectRejected(await send('POST', '/classes/_User', { ...user, ...key }));
          expect(await users()).toEqual([]);
        });

        it('rejects a create request with a key in a batch', async () => {
          await configure();
          const response = await send('POST', '/batch', {
            requests: [{ method: 'POST', path: '/1/users', body: { ...user, ...key } }],
          });
          expect(response.status).toBe(200);
          expect(response.data?.[0]?.error?.code).toBe(Parse.Error.INVALID_KEY_NAME);
          expect(await users()).toEqual([]);
        });
      });
    }

    it('rejects a sign-up if a beforeSave trigger sets a key', async () => {
      await reconfigureServer({ auth: { idp } });
      Parse.Cloud.beforeSave(Parse.User, ({ object }) => {
        object.set('authData.idp', { id: 'id' });
      });
      expectRejected(await signUp());
      expect(await users()).toEqual([]);
    });

    it('accepts a dot notation key below a field named authData of another class', async () => {
      const response = await send('POST', '/classes/TestObject', key);
      expect(response.status).toBe(201);
    });
  });
});
