'use strict';
// These tests check the "find" functionality of the REST API.
const auth = require('../lib/Auth');
const Config = require('../lib/Config');
const rest = require('../lib/rest');
const RestQuery = require('../lib/RestQuery');
const request = require('../lib/request');
const querystring = require('querystring');

let config;
let database;
const nobody = auth.nobody(config);

describe('rest query', () => {
  beforeEach(() => {
    config = Config.get('test');
    database = config.database;
  });

  it('basic query', done => {
    rest
      .create(config, nobody, 'TestObject', {})
      .then(() => {
        return rest.find(config, nobody, 'TestObject', {});
      })
      .then(response => {
        expect(response.results.length).toEqual(1);
        done();
      });
  });

  it('rejects malformed where before running subqueries', async () => {
    spyOn(database, 'find').and.callThrough();
    const where = {
      $or: { 0: { ptr: { $inQuery: { className: 'OtherObject', where: {} } } }, length: 1 },
    };
    await expectAsync(rest.find(config, auth.master(config), 'TestObject', where)).toBeRejectedWith(
      jasmine.objectContaining({
        code: Parse.Error.INVALID_QUERY,
        message: 'Bad $or format - use an array value.',
      })
    );
    expect(database.find).not.toHaveBeenCalled();
  });

  it('query with limit', done => {
    rest
      .create(config, nobody, 'TestObject', { foo: 'baz' })
      .then(() => {
        return rest.create(config, nobody, 'TestObject', { foo: 'qux' });
      })
      .then(() => {
        return rest.find(config, nobody, 'TestObject', {}, { limit: 1 });
      })
      .then(response => {
        expect(response.results.length).toEqual(1);
        expect(response.results[0].foo).toBeTruthy();
        done();
      });
  });

  const data = {
    username: 'blah',
    password: 'pass',
    sessionToken: 'abc123',
  };

  it_exclude_dbs(['postgres'])(
    'query for user w/ legacy credentials without masterKey has them stripped from results',
    done => {
      database
        .create('_User', data)
        .then(() => {
          return rest.find(config, nobody, '_User');
        })
        .then(result => {
          const user = result.results[0];
          expect(user.username).toEqual('blah');
          expect(user.sessionToken).toBeUndefined();
          expect(user.password).toBeUndefined();
          done();
        });
    }
  );

  it_exclude_dbs(['postgres'])(
    'query for user w/ legacy credentials with masterKey has them stripped from results',
    done => {
      database
        .create('_User', data)
        .then(() => {
          return rest.find(config, { isMaster: true }, '_User');
        })
        .then(result => {
          const user = result.results[0];
          expect(user.username).toEqual('blah');
          expect(user.sessionToken).toBeUndefined();
          expect(user.password).toBeUndefined();
          done();
        });
    }
  );

  // Created to test a scenario in AnyPic
  it_exclude_dbs(['postgres'])('query with include', done => {
    let photo = {
      foo: 'bar',
    };
    let user = {
      username: 'aUsername',
      password: 'aPassword',
      ACL: { '*': { read: true } },
    };
    const activity = {
      type: 'comment',
      photo: {
        __type: 'Pointer',
        className: 'TestPhoto',
        objectId: '',
      },
      fromUser: {
        __type: 'Pointer',
        className: '_User',
        objectId: '',
      },
    };
    const queryWhere = {
      photo: {
        __type: 'Pointer',
        className: 'TestPhoto',
        objectId: '',
      },
      type: 'comment',
    };
    const queryOptions = {
      include: 'fromUser',
      order: 'createdAt',
      limit: 30,
    };
    rest
      .create(config, nobody, 'TestPhoto', photo)
      .then(p => {
        photo = p;
        return rest.create(config, nobody, '_User', user);
      })
      .then(u => {
        user = u.response;
        activity.photo.objectId = photo.objectId;
        activity.fromUser.objectId = user.objectId;
        return rest.create(config, nobody, 'TestActivity', activity);
      })
      .then(() => {
        queryWhere.photo.objectId = photo.objectId;
        return rest.find(config, nobody, 'TestActivity', queryWhere, queryOptions);
      })
      .then(response => {
        const results = response.results;
        expect(results.length).toEqual(1);
        expect(typeof results[0].objectId).toEqual('string');
        expect(typeof results[0].photo).toEqual('object');
        expect(typeof results[0].fromUser).toEqual('object');
        expect(typeof results[0].fromUser.username).toEqual('string');
        done();
      })
      .catch(error => {
        console.log(error);
      });
  });

  it('query non-existent class when disabled client class creation', done => {
    const logger = require('../lib/logger').default;
    const loggerErrorSpy = spyOn(logger, 'error').and.callThrough();

    const customConfig = Object.assign({}, config, {
      allowClientClassCreation: false,
    });
    loggerErrorSpy.calls.reset();
    rest.find(customConfig, auth.nobody(customConfig), 'ClientClassCreation', {}).then(
      () => {
        fail('Should throw an error');
        done();
      },
      err => {
        expect(err.code).toEqual(Parse.Error.OPERATION_FORBIDDEN);
        expect(err.message).toEqual('Permission denied');
        expect(loggerErrorSpy).toHaveBeenCalledWith('Sanitized error:', jasmine.stringContaining('This user is not allowed to access ' + 'non-existent class: ClientClassCreation'));
        done();
      }
    );
  });

  it('query existent class when disabled client class creation', async () => {
    const customConfig = Object.assign({}, config, {
      allowClientClassCreation: false,
    });
    const schema = await config.database.loadSchema();
    const actualSchema = await schema.addClassIfNotExists('ClientClassCreation', {});
    expect(actualSchema.className).toEqual('ClientClassCreation');

    await schema.reloadData({ clearCache: true });
    // Should not throw
    const result = await rest.find(
      customConfig,
      auth.nobody(customConfig),
      'ClientClassCreation',
      {}
    );
    expect(result.results.length).toEqual(0);
  });

  describe('class without schema and disabled client class creation', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
    };
    const masterHeaders = { 'X-Parse-Application-Id': 'test', 'X-Parse-Master-Key': 'test' };
    const maintenanceHeaders = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-Maintenance-Key': 'testing',
    };
    const get = (path, requestHeaders) =>
      request({ url: `http://localhost:8378/1/classes/${path}`, headers: requestHeaders }).catch(
        e => e
      );

    beforeEach(async () => {
      await reconfigureServer({ allowClientClassCreation: false });
      config = Config.get('test');
    });

    it('finds with the master key', async () => {
      const result = await rest.find(config, auth.master(config), 'NoSchema', {});
      expect(result.results).toEqual([]);
    });

    it('finds with the maintenance key', async () => {
      const result = await rest.find(config, auth.maintenance(config), 'NoSchema', {});
      expect(result.results).toEqual([]);
    });

    it('gets with the master key and the maintenance key the same answer', async () => {
      for (const authentication of [auth.master(config), auth.maintenance(config)]) {
        const result = await rest.get(config, authentication, 'NoSchema', 'abc', {});
        expect(result.results).toEqual([]);
      }
    });

    it('finds and gets with the maintenance key through the REST API', async () => {
      const find = await get('NoSchema', maintenanceHeaders);
      expect(find.status).toBe(200);
      expect(find.data.results).toEqual([]);
      const object = await get('NoSchema/abc', maintenanceHeaders);
      expect(object.data.code).toBe(Parse.Error.OBJECT_NOT_FOUND);
    });

    it('finds and gets with the master key through the REST API', async () => {
      const find = await get('NoSchema', masterHeaders);
      expect(find.status).toBe(200);
      expect(find.data.results).toEqual([]);
      const object = await get('NoSchema/abc', masterHeaders);
      expect(object.data.code).toBe(Parse.Error.OBJECT_NOT_FOUND);
    });

    it('rejects find and get without the master key or the maintenance key', async () => {
      const user = await Parse.User.signUp('user', 'password');
      const sessionHeaders = { ...headers, 'X-Parse-Session-Token': user.getSessionToken() };
      for (const requestHeaders of [headers, sessionHeaders]) {
        const find = await get('NoSchema', requestHeaders);
        expect(find.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
        const object = await get('NoSchema/abc', requestHeaders);
        expect(object.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      }
    });

    it('finds and gets in a class with a schema without the master key or the maintenance key', async () => {
      await new Parse.Schema('HasSchema').save();
      const object = new Parse.Object('HasSchema');
      await object.save();
      const find = await get('HasSchema', headers);
      expect(find.data.results.length).toBe(1);
      const result = await get(`HasSchema/${object.id}`, headers);
      expect(result.data.objectId).toBe(object.id);
    });

    it('does not restrict system classes', async () => {
      const result = await rest.find(config, auth.nobody(config), '_Product', {});
      expect(result.results).toEqual([]);
    });
  });

  it('query internal field', async () => {
    const internalFields = [
      '_email_verify_token',
      '_perishable_token',
      '_tombstone',
      '_email_verify_token_expires_at',
      '_failed_login_count',
      '_account_lockout_expires_at',
      '_password_changed_at',
      '_password_history',
    ];
    // Run rejection and success queries sequentially to avoid orphaned promises
    // that can cause unhandled rejections when Promise.all short-circuits
    for (const field of internalFields) {
      await expectAsync(new Parse.Query(Parse.User).exists(field).find()).toBeRejectedWith(
        new Parse.Error(Parse.Error.INVALID_KEY_NAME, `Invalid key name: ${field}`)
      );
    }
    for (const field of internalFields) {
      await new Parse.Query(Parse.User).exists(field).find({ useMasterKey: true });
    }
  });

  it('query internal field that has no database column', async () => {
    const user = new Parse.User();
    user.setUsername('user1');
    user.setPassword('password');
    await user.signUp();
    // _tombstone is registered as an internal field but has no column in the
    // Postgres _User table. Querying it with master key should return empty
    // results (consistent with MongoDB behavior), not throw an error.
    const results = await new Parse.Query(Parse.User).exists('_tombstone').find({ useMasterKey: true });
    expect(results.length).toBe(0);
  });

  it('count internal field that has no database column', async () => {
    const user = new Parse.User();
    user.setUsername('user1');
    user.setPassword('password');
    await user.signUp();
    const count = await new Parse.Query(Parse.User).exists('_tombstone').count({ useMasterKey: true });
    expect(count).toBe(0);
  });

  it('query protected field', async () => {
    const user = new Parse.User();
    user.setUsername('username1');
    user.setPassword('password');
    await user.signUp();
    const config = Config.get(Parse.applicationId);
    const obj = new Parse.Object('Test');

    obj.set('owner', user);
    obj.set('test', 'test');
    obj.set('zip', 1234);
    await obj.save();

    const schema = await config.database.loadSchema();
    await schema.updateClass(
      'Test',
      {},
      {
        get: { '*': true },
        find: { '*': true },
        protectedFields: { [user.id]: ['zip'] },
      }
    );
    await Promise.all([
      new Parse.Query('Test').exists('test').find(),
      expectAsync(new Parse.Query('Test').exists('zip').find()).toBeRejectedWith(
        new Parse.Error(
          Parse.Error.OPERATION_FORBIDDEN,
          'Permission denied'
        )
      ),
    ]);
  });

  it('query protected field with matchesQuery', async () => {
    const user = new Parse.User();
    user.setUsername('username1');
    user.setPassword('password');
    await user.signUp();
    const test = new Parse.Object('TestObject', { user });
    await test.save();
    const subQuery = new Parse.Query(Parse.User);
    subQuery.exists('_perishable_token');
    await expectAsync(
      new Parse.Query('TestObject').matchesQuery('user', subQuery).find()
    ).toBeRejectedWith(
      new Parse.Error(Parse.Error.INVALID_KEY_NAME, 'Invalid key name: _perishable_token')
    );
  });

  it('query with wrongly encoded parameter', done => {
    rest
      .create(config, nobody, 'TestParameterEncode', { foo: 'bar' })
      .then(() => {
        return rest.create(config, nobody, 'TestParameterEncode', {
          foo: 'baz',
        });
      })
      .then(() => {
        const headers = {
          'X-Parse-Application-Id': 'test',
          'X-Parse-REST-API-Key': 'rest',
        };

        const p0 = request({
          headers: headers,
          url:
            'http://localhost:8378/1/classes/TestParameterEncode?' +
            querystring
              .stringify({
                where: '{"foo":{"$ne": "baz"}}',
                limit: 1,
              })
              .replace('=', '%3D'),
        }).then(fail, response => {
          const error = response.data;
          expect(error.code).toEqual(Parse.Error.INVALID_QUERY);
        });

        const p1 = request({
          headers: headers,
          url:
            'http://localhost:8378/1/classes/TestParameterEncode?' +
            querystring
              .stringify({
                limit: 1,
              })
              .replace('=', '%3D'),
        }).then(fail, response => {
          const error = response.data;
          expect(error.code).toEqual(Parse.Error.INVALID_QUERY);
        });
        return Promise.all([p0, p1]);
      })
      .then(done)
      .catch(err => {
        jfail(err);
        fail('should not fail');
        done();
      });
  });

  it('query with limit = 0', done => {
    rest
      .create(config, nobody, 'TestObject', { foo: 'baz' })
      .then(() => {
        return rest.create(config, nobody, 'TestObject', { foo: 'qux' });
      })
      .then(() => {
        return rest.find(config, nobody, 'TestObject', {}, { limit: 0 });
      })
      .then(response => {
        expect(response.results.length).toEqual(0);
        done();
      });
  });

  it('query with limit = 0 and count = 1', done => {
    rest
      .create(config, nobody, 'TestObject', { foo: 'baz' })
      .then(() => {
        return rest.create(config, nobody, 'TestObject', { foo: 'qux' });
      })
      .then(() => {
        return rest.find(config, nobody, 'TestObject', {}, { limit: 0, count: 1 });
      })
      .then(response => {
        expect(response.results.length).toEqual(0);
        expect(response.count).toEqual(2);
        done();
      });
  });

  it('makes sure null pointers are handed correctly #2189', done => {
    const object = new Parse.Object('AnObject');
    const anotherObject = new Parse.Object('AnotherObject');
    anotherObject
      .save()
      .then(() => {
        object.set('values', [null, null, anotherObject]);
        return object.save();
      })
      .then(() => {
        const query = new Parse.Query('AnObject');
        query.include('values');
        return query.first();
      })
      .then(
        result => {
          const values = result.get('values');
          expect(values.length).toBe(3);
          let anotherObjectFound = false;
          let nullCounts = 0;
          for (const value of values) {
            if (value === null) {
              nullCounts++;
            } else if (value instanceof Parse.Object) {
              anotherObjectFound = true;
            }
          }
          expect(nullCounts).toBe(2);
          expect(anotherObjectFound).toBeTruthy();
          done();
        },
        err => {
          console.error(err);
          fail(err);
          done();
        }
      );
  });

  it('battle test parallel include with 100 nested includes', async () => {
    await reconfigureServer({ requestComplexity: { includeCount: 200 } });
    const RootObject = Parse.Object.extend('RootObject');
    const Level1Object = Parse.Object.extend('Level1Object');
    const Level2Object = Parse.Object.extend('Level2Object');

    // Create 100 level2 objects (10 per level1 object)
    const level2Objects = [];
    for (let i = 0; i < 100; i++) {
      const level2 = new Level2Object({
        index: i,
        value: `level2_${i}`,
      });
      level2Objects.push(level2);
    }
    await Parse.Object.saveAll(level2Objects);

    // Create 10 level1 objects, each with 10 pointers to level2 objects
    const level1Objects = [];
    for (let i = 0; i < 10; i++) {
      const level1 = new Level1Object({
        index: i,
        value: `level1_${i}`,
      });
      // Set 10 pointer fields (level2_0 through level2_9)
      for (let j = 0; j < 10; j++) {
        level1.set(`level2_${j}`, level2Objects[i * 10 + j]);
      }
      level1Objects.push(level1);
    }
    await Parse.Object.saveAll(level1Objects);

    // Create 1 root object with 10 pointers to level1 objects
    const rootObject = new RootObject({
      value: 'root',
    });
    for (let i = 0; i < 10; i++) {
      rootObject.set(`level1_${i}`, level1Objects[i]);
    }
    await rootObject.save();

    // Build include paths: level1_0 through level1_9, and level1_0.level2_0 through level1_9.level2_9
    const includePaths = [];
    for (let i = 0; i < 10; i++) {
      includePaths.push(`level1_${i}`);
      for (let j = 0; j < 10; j++) {
        includePaths.push(`level1_${i}.level2_${j}`);
      }
    }

    // Query with all includes
    const query = new Parse.Query(RootObject);
    query.equalTo('objectId', rootObject.id);
    for (const path of includePaths) {
      query.include(path);
    }
    console.time('query.find');
    const results = await query.find();
    console.timeEnd('query.find');
    expect(results.length).toBe(1);

    const result = results[0];
    expect(result.id).toBe(rootObject.id);

    // Verify all 10 level1 objects are included
    for (let i = 0; i < 10; i++) {
      const level1Field = result.get(`level1_${i}`);
      expect(level1Field).toBeDefined();
      expect(level1Field instanceof Parse.Object).toBe(true);
      expect(level1Field.get('index')).toBe(i);
      expect(level1Field.get('value')).toBe(`level1_${i}`);

      // Verify all 10 level2 objects are included for each level1 object
      for (let j = 0; j < 10; j++) {
        const level2Field = level1Field.get(`level2_${j}`);
        expect(level2Field).toBeDefined();
        expect(level2Field instanceof Parse.Object).toBe(true);
        expect(level2Field.get('index')).toBe(i * 10 + j);
        expect(level2Field.get('value')).toBe(`level2_${i * 10 + j}`);
      }
    }
  });

  describe('requestKeywordDenylist in field lists', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
    };
    const probe = 'restQueryDenylistProbe';
    let objectId;

    const find = params =>
      request({
        headers,
        url: 'http://localhost:8378/1/classes/TestObject?' + querystring.stringify(params),
      });

    const expectProhibited = async (promise, keyword) => {
      const response = await promise.then(fail, e => e);
      expect(response.status).toBe(400);
      expect(response.data).toEqual({
        code: Parse.Error.INVALID_KEY_NAME,
        error: `Prohibited keyword in request data: ${JSON.stringify(keyword)}.`,
      });
    };

    beforeEach(async () => {
      const obj = new Parse.Object('TestObject');
      obj.set('meta', { title: 'a' });
      await obj.save();
      objectId = obj.id;
    });

    afterEach(() => {
      delete Object.prototype[probe];
    });

    it('rejects a prohibited keyword in keys', async () => {
      await expectProhibited(find({ keys: `__proto__.${probe}` }), { key: '__proto__' });
      await expectProhibited(find({ keys: `meta.__proto__.${probe}` }), { key: '__proto__' });
      await expectProhibited(find({ keys: `constructor.prototype.${probe}.x` }), {
        key: 'constructor',
      });
      await expectProhibited(find({ keys: `meta.constructor.${probe}` }), { key: 'constructor' });
      expect(probe in {}).toBe(false);
    });

    it('rejects a prohibited keyword in include', async () => {
      await expectProhibited(find({ include: `__proto__.${probe}` }), { key: '__proto__' });
      await expectProhibited(find({ include: 'constructor' }), { key: 'constructor' });
    });

    it('rejects a prohibited keyword in excludeKeys', async () => {
      await expectProhibited(find({ excludeKeys: `__proto__.${probe}.x` }), { key: '__proto__' });
      await expectProhibited(find({ excludeKeys: 'meta.constructor' }), { key: 'constructor' });
    });

    it('rejects a prohibited keyword in keys of a get request', async () => {
      await expectProhibited(
        request({
          headers,
          url:
            `http://localhost:8378/1/classes/TestObject/${objectId}?` +
            querystring.stringify({ keys: `__proto__.${probe}` }),
        }),
        { key: '__proto__' }
      );
    });

    it('rejects a prohibited keyword in a query select', async () => {
      const error = new Parse.Error(
        Parse.Error.INVALID_KEY_NAME,
        'Prohibited keyword in request data: {"key":"__proto__"}.'
      );
      for (const keys of [`__proto__.${probe}`, `meta.__proto__.${probe}`]) {
        await expectAsync(new Parse.Query('TestObject').select(keys).find()).toBeRejectedWith(
          error
        );
        await expectAsync(Parse.Query.fromJSON('TestObject', { keys }).find()).toBeRejectedWith(
          error
        );
      }
      expect(probe in {}).toBe(false);
    });

    it('rejects a prohibited keyword in keys of a query run by a beforeFind trigger', async () => {
      Parse.Cloud.beforeFind(
        'TestObject',
        async req => {
          await req.query.find({ useMasterKey: true });
        },
        { skipWithMasterKey: true }
      );
      const response = await find({ keys: `__proto__.${probe}` }).then(fail, e => e);
      expect(response.data.code).toBe(Parse.Error.INVALID_KEY_NAME);
      expect(probe in {}).toBe(false);
    });

    it('applies a custom requestKeywordDenylist to field lists', async () => {
      await reconfigureServer({ requestKeywordDenylist: [{ key: 'blocked' }] });
      await expectProhibited(find({ keys: 'blocked' }), { key: 'blocked' });
      await expectProhibited(find({ include: 'meta.blocked' }), { key: 'blocked' });
      await expectProhibited(find({ excludeKeys: 'blocked' }), { key: 'blocked' });
    });

    it('does not apply value entries of requestKeywordDenylist to field lists', async () => {
      await reconfigureServer({
        requestKeywordDenylist: [{ key: 'meta', value: true }, { value: 'meta' }],
      });
      const response = await find({ keys: 'meta.title' });
      expect(response.data.results[0].meta).toEqual({ title: 'a' });
    });

    it('allows field lists without a prohibited keyword', async () => {
      const response = await find({ keys: 'meta.title', include: 'meta', excludeKeys: 'foo' });
      expect(response.data.results[0].meta).toEqual({ title: 'a' });
    });
  });

  describe('requestKeywordDenylist in query conditions', () => {
    const headers = {
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
    };
    const find = (where, { keys, ...options } = {}) =>
      request({
        headers: { ...headers, ...keys },
        url: 'http://localhost:8378/1/classes/TestObject',
        qs: { where: JSON.stringify(where), ...options },
      }).then(
        response => response.data,
        error => error.data
      );
    const graphQL = async (query, { keys, variables } = {}) => {
      const response = await request({
        method: 'POST',
        headers: { ...headers, ...keys, 'Content-Type': 'application/json' },
        url: 'http://localhost:8378/graphql',
        body: JSON.stringify({ query, variables }),
      }).catch(error => error);
      return response.data;
    };
    const prohibited = keyword => ({
      code: Parse.Error.INVALID_KEY_NAME,
      error: `Prohibited keyword in request data: ${JSON.stringify(keyword)}.`,
    });
    // The computed key is an own key as in parsed JSON; a literal key would set the prototype
    const proto = value => ({ ['__proto__']: value });

    beforeEach(async () => {
      await new Parse.Object('TestObject', { name: 'a', title: 'b', meta: { c: 1 } }).save();
    });

    it('rejects a prohibited keyword in the conditions of a find and a count query', async () => {
      const code = { _bsontype: 'Code', code: 'return true;' };
      const subquery = { className: 'TestObject', where: { constructor: 'a' } };
      for (const [where, keyword] of [
        [proto('a'), { key: '__proto__' }],
        [{ constructor: 'a' }, { key: 'constructor' }],
        [{ 'meta.constructor.name': 'a' }, { key: 'constructor' }],
        [{ $or: [{ name: 'a' }, proto({ name: 'a' })] }, { key: '__proto__' }],
        [{ name: { $in: ['a', { constructor: 'a' }] } }, { key: 'constructor' }],
        [{ name: { $select: { query: subquery, key: 'name' } } }, { key: 'constructor' }],
        [{ owner: { $inQuery: subquery } }, { key: 'constructor' }],
        [{ meta: code }, { key: '_bsontype', value: 'Code' }],
        [{ meta: { $ne: code } }, { key: '_bsontype', value: 'Code' }],
      ]) {
        const context = JSON.stringify(where);
        expect(await find(where))
          .withContext(context)
          .toEqual(prohibited(keyword));
        expect(await find(where, { count: 1, limit: 0 }))
          .withContext(`count ${context}`)
          .toEqual(prohibited(keyword));
      }
      const response = await request({
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        url: 'http://localhost:8378/1/classes/TestObject',
        body: { _method: 'GET', where: JSON.stringify({ constructor: 'a' }) },
      }).catch(error => error);
      expect(response.data).toEqual(prohibited({ key: 'constructor' }));
    });

    it('rejects a prohibited keyword in the conditions of a GraphQL query', async () => {
      await reconfigureServer({ mountGraphQL: true, requestKeywordDenylist: [{ key: 'title' }] });
      const count = where => graphQL(`{ testObjects(where: { ${where} }) { count } }`);
      expect((await count('name: { equalTo: "a" }')).data).toEqual({ testObjects: { count: 1 } });
      const { errors } = await count('title: { equalTo: "b" }');
      expect(errors?.[0].message).toBe(prohibited({ key: 'title' }).error);
    });

    it('does not apply requestKeywordDenylist to a query with the master key or the maintenance key', async () => {
      await reconfigureServer({ requestKeywordDenylist: [{ key: 'title' }] });
      expect(await find({ title: 'b' })).toEqual(prohibited({ key: 'title' }));
      for (const keys of [
        { 'X-Parse-Master-Key': 'test' },
        { 'X-Parse-Maintenance-Key': 'testing' },
      ]) {
        expect((await find({ title: 'b' }, { keys })).results?.length)
          .withContext(Object.keys(keys)[0])
          .toBe(1);
      }
    });

    it('rejects a prohibited keyword in a Cloud Code query', async () => {
      Parse.Cloud.define('query', async ({ params }) => {
        const query = new Parse.Query('TestObject').equalTo('constructor', 'a');
        return query[params.method]();
      });
      for (const method of ['find', 'first', 'count']) {
        await expectAsync(Parse.Cloud.run('query', { method }))
          .withContext(method)
          .toBeRejectedWith(
            new Parse.Error(
              Parse.Error.INVALID_KEY_NAME,
              'Prohibited keyword in request data: {"key":"constructor"}.'
            )
          );
      }
    });

    it('rejects a prohibited keyword before a beforeFind trigger changes the conditions', async () => {
      const trigger = jasmine.createSpy('trigger').and.callFake(({ query }) => {
        const copy = Object.assign({}, query.toJSON().where);
        return query.withJSON({ where: { $and: [copy, { title: 'b' }] } });
      });
      Parse.Cloud.beforeFind('TestObject', trigger);
      expect(await find(proto({ name: 'a' }))).toEqual(prohibited({ key: '__proto__' }));
      expect(trigger).not.toHaveBeenCalled();
      expect((await find({ name: 'a' })).results?.length).toBe(1);
      expect(trigger).toHaveBeenCalledTimes(1);
    });

    it('does not apply requestKeywordDenylist to a condition that a beforeFind trigger adds', async () => {
      await reconfigureServer({ requestKeywordDenylist: [{ key: 'title' }] });
      Parse.Cloud.beforeFind('TestObject', ({ query }) => {
        query.equalTo('title', 'b');
      });
      expect((await find({ name: 'a' })).results?.length).toBe(1);
      expect(await find({ title: 'b' })).toEqual(prohibited({ key: 'title' }));
    });

    it('applies a custom requestKeywordDenylist to query conditions', async () => {
      const key = { key: 'a[K]ey' };
      const value = { value: 'aValue[123]' };
      const keyAndValue = { key: 'title', value: '^x' };
      await reconfigureServer({ requestKeywordDenylist: [key, value, keyAndValue] });
      expect(await find({ aKey: 'a' })).toEqual(prohibited(key));
      expect(await find({ name: { $in: ['a', 'aValue1'] } })).toEqual(prohibited(value));
      expect(await find({ title: 'xyz' })).toEqual(prohibited(keyAndValue));
      for (const where of [{ title: 'b' }, { name: { $ne: 'xyz' } }, { name: { $ne: 'aKey' } }]) {
        expect((await find(where)).results?.length)
          .withContext(JSON.stringify(where))
          .toBe(1);
      }
    });

    it('does not apply requestKeywordDenylist to the lookups of a session, role or include', async () => {
      const user = await Parse.User.signUp('user', 'password');
      const session = { 'X-Parse-Session-Token': user.getSessionToken() };
      const child = new Parse.Role('Child', new Parse.ACL());
      child.getUsers().add(user);
      await child.save(null, { useMasterKey: true });
      const parent = new Parse.Role('Parent', new Parse.ACL());
      parent.getRoles().add(child);
      await parent.save(null, { useMasterKey: true });
      const acl = new Parse.ACL();
      acl.setRoleReadAccess(parent, true);
      const other = await new Parse.Object('OtherObject', { name: 'c' }).save();
      const object = new Parse.Object('TestObject', { name: 'd', other });
      await object.save({ ACL: acl }, { useMasterKey: true });
      const requestKeywordDenylist = [
        'sessionToken',
        'users',
        'roles',
        'objectId',
        '__type',
        '\\$',
      ].map(key => ({ key }));
      await reconfigureServer({ requestKeywordDenylist });
      const { results } = await find({ name: 'd' }, { keys: session, include: 'other' });
      expect(results?.map(result => [result.name, result.other.name])).toEqual([['d', 'c']]);
      expect(await find({ name: { $ne: 'd' } }, { keys: session })).toEqual(
        prohibited({ key: '\\$' })
      );
    });

    it('does not apply requestKeywordDenylist to the lookup of the current user and session', async () => {
      const user = await Parse.User.signUp('user', 'password');
      const session = { 'X-Parse-Session-Token': user.getSessionToken() };
      await reconfigureServer({
        mountGraphQL: true,
        requestKeywordDenylist: [{ key: 'sessionToken' }, { value: user.id }],
      });
      const send = options =>
        request({ headers: { ...headers, ...session }, ...options }).catch(error => error);
      const url = 'http://localhost:8378/1';
      expect((await send({ url: `${url}/users/me` })).data.objectId).toBe(user.id);
      expect((await send({ url: `${url}/sessions/me` })).data.user?.objectId).toBe(user.id);
      expect((await graphQL('{ viewer { user { objectId } } }', { keys: session })).data).toEqual({
        viewer: { user: { objectId: user.id } },
      });
      expect((await send({ url: `${url}/logout`, method: 'POST' })).data).toEqual({});
    });

    it('does not apply requestKeywordDenylist to the condition of a GraphQL relation field', async () => {
      const child = await new Parse.Object('TestObject', { name: 'child' }).save();
      const parent = new Parse.Object('TestObject', { name: 'parent' });
      parent.relation('children').add(child);
      await parent.save();
      await reconfigureServer({
        mountGraphQL: true,
        requestKeywordDenylist: [{ key: 'relatedTo' }, { key: 'title' }],
      });
      const children = where =>
        graphQL(`{ testObject(id: "${parent.id}") { children${where} { edges { node { name } } } } }`);
      expect((await children('')).data?.testObject).toEqual({
        children: { edges: [{ node: { name: 'child' } }] },
      });
      const { errors } = await children('(where: { title: { equalTo: "b" } })');
      expect(errors?.[0].message).toBe(prohibited({ key: 'title' }).error);
    });

    it('uses the checked conditions for every object of a GraphQL relation field', async () => {
      const parents = [];
      for (const name of ['parent1', 'parent2']) {
        const child = new Parse.Object('TestObject', { name: `child of ${name}`, meta: { c: 2 } });
        const parent = new Parse.Object('TestObject', { name });
        parent.relation('children').add(await child.save());
        parents.push(await parent.save());
      }
      await reconfigureServer({ mountGraphQL: true });
      // The objects share the conditions of the variable
      const { data, errors } = await graphQL(
        `query ($ids: [ID!], $where: TestObjectWhereInput) {
          testObjects(where: { objectId: { in: $ids } }, order: [name_ASC]) {
            edges { node { children(where: $where) { edges { node { name } } } } }
          }
        }`,
        {
          variables: {
            ids: parents.map(parent => parent.id),
            where: { meta: { equalTo: { key: 'c', value: 2 } } },
          },
        }
      );
      expect(errors).toBeUndefined();
      expect(data?.testObjects.edges.map(edge => edge.node.children.edges)).toEqual([
        [{ node: { name: 'child of parent1' } }],
        [{ node: { name: 'child of parent2' } }],
      ]);
    });

    it('does not apply requestKeywordDenylist to the condition that the server adds for a push', async () => {
      const send = jasmine.createSpy('send').and.resolveTo([]);
      const push = { adapter: { send, getValidPushTypes: () => ['ios'] } };
      await reconfigureServer({ push, requestKeywordDenylist: [{ key: 'exists' }] });
      const installation = { deviceType: 'ios', deviceToken: 'a', installationId: 'b' };
      await new Parse.Installation(installation).save(null, { useMasterKey: true });
      const id = await Parse.Push.send({ where: {}, data: { alert: 'a' } }, { useMasterKey: true });
      let status;
      while (!['succeeded', 'failed'].includes(status)) {
        await jasmine.timeout(50);
        status = (await Parse.Push.getPushStatus(id, { useMasterKey: true })).get('status');
      }
      expect(status).toBe('succeeded');
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('does not apply requestKeywordDenylist to the object ID of a get request', async () => {
      const { id } = await new Parse.Object('TestObject', { name: 'c' }).save();
      const url = `http://localhost:8378/1/classes/TestObject/${id}`;
      for (const keyword of [{ key: 'objectId' }, { key: 'objectId', value: id }, { value: id }]) {
        await reconfigureServer({ requestKeywordDenylist: [keyword] });
        const response = await request({ headers, url }).catch(error => error);
        expect(response.data.name).withContext(JSON.stringify(keyword)).toBe('c');
        expect(await find({ objectId: id })).toEqual(prohibited(keyword));
      }
    });

    it('allows query conditions without a prohibited keyword', async () => {
      for (const where of [
        {},
        { name: 'a', title: { $exists: true }, 'meta.c': { $gt: 0 } },
        { $or: [{ name: 'constructor' }, { name: { $regex: '^a' } }] },
        { name: { $in: ['a', '__proto__', '_bsontype'] } },
      ]) {
        expect((await find(where)).results?.length)
          .withContext(JSON.stringify(where))
          .toBe(1);
      }
    });
  });
});

describe('RestQuery.each', () => {
  beforeEach(() => {
    config = Config.get('test');
  });
  it_id('3416c90b-ee2e-4bb5-9231-46cd181cd0a2')(it)('should run each', async () => {
    const objects = [];
    while (objects.length != 10) {
      objects.push(new Parse.Object('Object', { value: objects.length }));
    }
    const config = Config.get('test');
    await Parse.Object.saveAll(objects);
    const query = await RestQuery({
      method: RestQuery.Method.find,
      config,
      auth: auth.master(config),
      className: 'Object',
      restWhere: { value: { $gt: 2 } },
      restOptions: { limit: 2 },
    });
    const spy = spyOn(query, 'execute').and.callThrough();
    const classSpy = spyOn(RestQuery._UnsafeRestQuery.prototype, 'execute').and.callThrough();
    const results = [];
    await query.each(result => {
      expect(result.value).toBeGreaterThan(2);
      results.push(result);
    });
    expect(spy.calls.count()).toBe(0);
    expect(classSpy.calls.count()).toBe(4);
    expect(results.length).toBe(7);
  });

  it_id('0fe22501-4b18-461e-b87d-82ceac4a496e')(it)('should work with query on relations', async () => {
    const objectA = new Parse.Object('Letter', { value: 'A' });
    const objectB = new Parse.Object('Letter', { value: 'B' });

    const object1 = new Parse.Object('Number', { value: '1' });
    const object2 = new Parse.Object('Number', { value: '2' });
    const object3 = new Parse.Object('Number', { value: '3' });
    const object4 = new Parse.Object('Number', { value: '4' });
    await Parse.Object.saveAll([object1, object2, object3, object4]);

    objectA.relation('numbers').add(object1);
    objectB.relation('numbers').add(object2);
    await Parse.Object.saveAll([objectA, objectB]);

    const config = Config.get('test');

    /**
     * Two queries needed since objectId are sorted and we can't know which one
     * going to be the first and then skip by the $gt added by each
     */
    const queryOne = await RestQuery({
      method: RestQuery.Method.get,
      config,
      auth: auth.master(config),
      className: 'Letter',
      restWhere: {
        numbers: {
          __type: 'Pointer',
          className: 'Number',
          objectId: object1.id,
        },
      },
      restOptions: { limit: 1 },
    });

    const queryTwo = await RestQuery({
      method: RestQuery.Method.get,
      config,
      auth: auth.master(config),
      className: 'Letter',
      restWhere: {
        numbers: {
          __type: 'Pointer',
          className: 'Number',
          objectId: object2.id,
        },
      },
      restOptions: { limit: 1 },
    });

    const classSpy = spyOn(RestQuery._UnsafeRestQuery.prototype, 'execute').and.callThrough();
    const resultsOne = [];
    const resultsTwo = [];
    await queryOne.each(result => {
      resultsOne.push(result);
    });
    await queryTwo.each(result => {
      resultsTwo.push(result);
    });
    expect(classSpy.calls.count()).toBe(4);
    expect(resultsOne.length).toBe(1);
    expect(resultsTwo.length).toBe(1);
  });

  it('test afterSave response object is return', done => {
    Parse.Cloud.beforeSave('TestObject2', function (req) {
      req.object.set('tobeaddbefore', true);
      req.object.set('tobeaddbeforeandremoveafter', true);
    });

    Parse.Cloud.afterSave('TestObject2', function (req) {
      const jsonObject = req.object.toJSON();
      delete jsonObject.todelete;
      delete jsonObject.tobeaddbeforeandremoveafter;
      jsonObject.toadd = true;

      return jsonObject;
    });

    rest.create(config, nobody, 'TestObject2', { todelete: true, tokeep: true }).then(response => {
      expect(response.response.toadd).toBeTruthy();
      expect(response.response.tokeep).toBeTruthy();
      expect(response.response.tobeaddbefore).toBeTruthy();
      expect(response.response.tobeaddbeforeandremoveafter).toBeUndefined();
      expect(response.response.todelete).toBeUndefined();
      done();
    });
  });

  it('test afterSave should not affect save response', async () => {
    Parse.Cloud.beforeSave('TestObject2', ({ object }) => {
      object.set('addedBeforeSave', true);
    });
    Parse.Cloud.afterSave('TestObject2', ({ object }) => {
      object.set('addedAfterSave', true);
      object.unset('initialToRemove');
    });
    const { response } = await rest.create(config, nobody, 'TestObject2', {
      initialSave: true,
      initialToRemove: true,
    });
    expect(Object.keys(response).sort()).toEqual([
      'addedAfterSave',
      'addedBeforeSave',
      'createdAt',
      'initialToRemove',
      'objectId',
    ]);
  });
});

describe('redirectClassNameForKey security', () => {
  let config;

  beforeEach(() => {
    config = Config.get('test');
  });

  it('should scope _Session results to the current user when redirected via redirectClassNameForKey', async () => {
    // Create two users with sessions (without logging out, to preserve sessions)
    const user1 = await Parse.User.signUp('user1', 'password1');
    const sessionToken1 = user1.getSessionToken();

    // Sign up user2 via REST to avoid logging out user1
    await request({
      method: 'POST',
      url: Parse.serverURL + '/users',
      headers: {
        'X-Parse-Application-Id': Parse.applicationId,
        'X-Parse-REST-API-Key': 'rest',
        'Content-Type': 'application/json',
      },
      body: { username: 'user2', password: 'password2' },
    });

    // Create a public class with a relation field pointing to _Session
    // (using masterKey to create the object and relation schema)
    const obj = new Parse.Object('PublicData');
    const relation = obj.relation('pivot');
    // Add a fake pointer to _Session to establish the relation schema
    relation.add(Parse.Object.fromJSON({ className: '_Session', objectId: 'fakeId' }));
    await obj.save(null, { useMasterKey: true });

    // Authenticated user queries with redirectClassNameForKey
    const userAuth = await auth.getAuthForSessionToken({
      config,
      sessionToken: sessionToken1,
    });
    const result = await rest.find(config, userAuth, 'PublicData', {}, { redirectClassNameForKey: 'pivot' });

    // Should only see user1's own session, not user2's
    expect(result.results.length).toBe(1);
    expect(result.results[0].user.objectId).toBe(user1.id);
  });

  it('should reject unauthenticated access to _Session via redirectClassNameForKey', async () => {
    // Create a user so a session exists
    await Parse.User.signUp('victim', 'password123');
    await Parse.User.logOut();

    // Create a public class with a relation to _Session
    const obj = new Parse.Object('PublicData');
    const relation = obj.relation('pivot');
    relation.add(Parse.Object.fromJSON({ className: '_Session', objectId: 'fakeId' }));
    await obj.save(null, { useMasterKey: true });

    // Unauthenticated query with redirectClassNameForKey
    await expectAsync(
      rest.find(config, auth.nobody(config), 'PublicData', {}, { redirectClassNameForKey: 'pivot' })
    ).toBeRejectedWith(
      jasmine.objectContaining({ code: Parse.Error.INVALID_SESSION_TOKEN })
    );
  });

  it('should block redirectClassNameForKey to master-only classes', async () => {
    // Create a public class with a relation to _JobStatus (master-only)
    const obj = new Parse.Object('PublicData');
    const relation = obj.relation('jobPivot');
    relation.add(Parse.Object.fromJSON({ className: '_JobStatus', objectId: 'fakeId' }));
    await obj.save(null, { useMasterKey: true });

    // Create a user for authenticated access
    const user = await Parse.User.signUp('attacker', 'password123');
    const sessionToken = user.getSessionToken();
    const userAuth = await auth.getAuthForSessionToken({ config, sessionToken });

    // Authenticated query should be blocked
    await expectAsync(
      rest.find(config, userAuth, 'PublicData', {}, { redirectClassNameForKey: 'jobPivot' })
    ).toBeRejectedWith(
      jasmine.objectContaining({ code: Parse.Error.OPERATION_FORBIDDEN })
    );
  });

  it('should allow redirectClassNameForKey between regular classes', async () => {
    // Create target class objects
    const wheel1 = new Parse.Object('Wheel');
    await wheel1.save();

    // Create source class with relation to Wheel
    const car = new Parse.Object('Car');
    const relation = car.relation('wheels');
    relation.add(wheel1);
    await car.save();

    // Query with redirectClassNameForKey should work normally
    const result = await rest.find(config, auth.nobody(config), 'Car', {}, { redirectClassNameForKey: 'wheels' });
    expect(result.results.length).toBe(1);
    expect(result.results[0].objectId).toBe(wheel1.id);
  });
});
