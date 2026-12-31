'use strict';
const Config = require('../lib/Config');
const Parse = require('parse/node');
const ParseServer = require('../lib/index').ParseServer;
const request = require('../lib/request');
const InMemoryCacheAdapter = require('../lib/Adapters/Cache/InMemoryCacheAdapter')
  .InMemoryCacheAdapter;
const Utils = require('../lib/Utils');

const mockAdapter = {
  createFile: async filename => ({
    name: filename,
    location: `http://www.somewhere.com/${filename}`,
  }),
  deleteFile: () => { },
  getFileData: () => { },
  getFileLocation: (config, filename) => `http://www.somewhere.com/${filename}`,
  validateFilename: () => {
    return null;
  },
};

describe('Cloud Code', () => {
  describe('nested sibling snapshot after Increment', () => {
    for (const before of [false, true]) {
      it(`matches stored nested siblings after Increment with preceding value=${before}`, async () => {
        const initial = { views: 5, untouched: { enabled: true } };
        const obj = await new Parse.Object('IncrementSnapshot').save({ stats: initial });
        const seen = [];
        Parse.Cloud.afterSave('IncrementSnapshot', ({ object }) => {
          seen.push(object.get('stats'));
        });
        const body = {};
        if (before) {
          body['stats.title'] = 'before';
        }
        body['stats.views'] = { __op: 'Increment', amount: 1 };
        body['stats.label'] = 'after';
        body['stats.active'] = false;
        body['stats.tags'] = ['a', 'b'];
        body['stats.metadata'] = { source: 'rest', priority: 2 };
        const response = await request({
          method: 'PUT',
          url: `http://localhost:8378/1/classes/IncrementSnapshot/${obj.id}`,
          headers: {
            'X-Parse-Application-Id': 'test',
            'X-Parse-Master-Key': 'test',
            'Content-Type': 'application/json',
          },
          body,
        });
        const stored = await new Parse.Query('IncrementSnapshot').get(obj.id, { useMasterKey: true });
        const expected = {
          ...initial,
          views: 6,
          ...(before ? { title: 'before' } : {}),
          label: 'after',
          active: false,
          tags: ['a', 'b'],
          metadata: { source: 'rest', priority: 2 },
        };
        expect(stored.get('stats')).toEqual(expected);
        expect(seen.length).toBe(1);
        expect(seen[0]).toEqual(stored.get('stats'));
        expect(response.data.stats).toEqual(stored.get('stats'));
      });
    }
  });

  it('can load absolute cloud code file', done => {
    reconfigureServer({
      cloud: __dirname + '/cloud/cloudCodeRelativeFile.js',
    }).then(() => {
      Parse.Cloud.run('cloudCodeInFile', {}).then(result => {
        expect(result).toEqual('It is possible to define cloud code in a file.');
        done();
      });
    });
  });

  it('can load relative cloud code file', done => {
    reconfigureServer({ cloud: './spec/cloud/cloudCodeAbsoluteFile.js' }).then(() => {
      Parse.Cloud.run('cloudCodeInFile', {}).then(result => {
        expect(result).toEqual('It is possible to define cloud code in a file.');
        done();
      });
    });
  });

  it('can load cloud code as a module', async () => {
    process.env.npm_package_type = 'module';
    await reconfigureServer({ appId: 'test1', cloud: './spec/cloud/cloudCodeModuleFile.js' });
    const result = await Parse.Cloud.run('cloudCodeInFile');
    expect(result).toEqual('It is possible to define cloud code in a file.');
    delete process.env.npm_package_type;
  });

  it('cloud code must be valid type', async () => {
    spyOn(console, 'error').and.callFake(() => { });
    await expectAsync(reconfigureServer({ cloud: true })).toBeRejectedWith(
      "argument 'cloud' must either be a string or a function"
    );
  });

  it('should wait for cloud code to load', async () => {
    await reconfigureServer({ appId: 'test3' });
    const initiated = new Date();
    const parseServer = await new ParseServer({
      ...defaultConfiguration,
      appId: 'test3',
      masterKey: 'test',
      serverURL: 'http://localhost:12668/parse',
      async cloud() {
        await new Promise(resolve => setTimeout(resolve, 1000));
        Parse.Cloud.beforeSave('Test', () => {
          throw 'Cannot save.';
        });
      },
    }).start();
    const express = require('express');
    const app = express();
    app.use('/parse', parseServer.app);
    const server = app.listen(12668);
    const now = new Date();
    expect(now.getTime() - initiated.getTime() > 1000).toBeTrue();
    await expectAsync(new Parse.Object('Test').save()).toBeRejectedWith(
      new Parse.Error(141, 'Cannot save.')
    );
    await new Promise(resolve => server.close(resolve));
  });

  it('can create functions', done => {
    Parse.Cloud.define('hello', () => {
      return 'Hello world!';
    });

    Parse.Cloud.run('hello', {}).then(result => {
      expect(result).toEqual('Hello world!');
      done();
    });
  });

  it('can get config', () => {
    const config = Parse.Server;
    let currentConfig = Config.get('test');
    const server = require('../lib/cloud-code/Parse.Server');
    expect(Object.keys(config)).toEqual(Object.keys({ ...currentConfig, ...server }));
    config.silent = false;
    Parse.Server = config;
    currentConfig = Config.get('test');
    expect(currentConfig.silent).toBeFalse();
  });

  it('can get curent version', () => {
    const version = require('../package.json').version;
    const currentConfig = Config.get('test');
    expect(Parse.Server.version).toBeDefined();
    expect(currentConfig.version).toBeDefined();
    expect(Parse.Server.version).toEqual(version);
  });

  it('show warning on duplicate cloud functions', done => {
    const logger = require('../lib/logger').logger;
    spyOn(logger, 'warn').and.callFake(() => { });
    Parse.Cloud.define('hello', () => {
      return 'Hello world!';
    });
    Parse.Cloud.define('hello', () => {
      return 'Hello world!';
    });
    expect(logger.warn).toHaveBeenCalledWith(
      'Warning: Duplicate cloud functions exist for hello. Only the last one will be used and the others will be ignored.'
    );
    done();
  });

  it('is cleared cleared after the previous test', done => {
    Parse.Cloud.run('hello', {}).catch(error => {
      expect(error.code).toEqual(Parse.Error.SCRIPT_FAILED);
      done();
    });
  });

  it('basic beforeSave rejection', function (done) {
    Parse.Cloud.beforeSave('BeforeSaveFail', function () {
      throw new Error('You shall not pass!');
    });

    const obj = new Parse.Object('BeforeSaveFail');
    obj.set('foo', 'bar');
    obj.save().then(
      () => {
        fail('Should not have been able to save BeforeSaveFailure class.');
        done();
      },
      () => {
        done();
      }
    );
  });

  it('returns an error', done => {
    Parse.Cloud.define('cloudCodeWithError', () => {
      /* eslint-disable no-undef */
      foo.bar();
      /* eslint-enable no-undef */
      return 'I better throw an error.';
    });

    Parse.Cloud.run('cloudCodeWithError').then(
      () => done.fail('should not succeed'),
      e => {
        expect(e).toEqual(new Parse.Error(Parse.Error.SCRIPT_FAILED, 'foo is not defined'));
        done();
      }
    );
  });

  it('returns an empty error', done => {
    Parse.Cloud.define('cloudCodeWithError', () => {
      throw null;
    });

    Parse.Cloud.run('cloudCodeWithError').then(
      () => done.fail('should not succeed'),
      e => {
        expect(e.code).toEqual(Parse.Error.SCRIPT_FAILED);
        expect(e.message).toEqual('Script failed.');
        done();
      }
    );
  });

  it('beforeFind can throw string', async function (done) {
    Parse.Cloud.beforeFind('beforeFind', () => {
      throw 'throw beforeFind';
    });
    const obj = new Parse.Object('beforeFind');
    obj.set('foo', 'bar');
    await obj.save();
    expect(obj.get('foo')).toBe('bar');
    try {
      const query = new Parse.Query('beforeFind');
      await query.first();
    } catch (e) {
      expect(e.code).toBe(Parse.Error.SCRIPT_FAILED);
      expect(e.message).toBe('throw beforeFind');
      done();
    }
  });

  describe('beforeFind without DB operations', () => {
    let findSpy;

    beforeEach(() => {
      const config = Config.get('test');
      const databaseAdapter = config.database.adapter;
      findSpy = spyOn(databaseAdapter, 'find').and.callThrough();
    });

    it('beforeFind can return object without DB operation', async () => {
      Parse.Cloud.beforeFind('TestObject', () => {
        return new Parse.Object('TestObject', { foo: 'bar' });
      });
      Parse.Cloud.afterFind('TestObject', req => {
        expect(req.objects).toBeDefined();
        expect(req.objects[0].get('foo')).toBe('bar');
      });

      const newObj = await new Parse.Query('TestObject').first();
      expect(newObj.className).toBe('TestObject');
      expect(newObj.toJSON()).toEqual({ foo: 'bar' });
      expect(findSpy).not.toHaveBeenCalled();
      await newObj.save();
    });

    it('beforeFind can return array of objects without DB operation', async () => {
      Parse.Cloud.beforeFind('TestObject', () => {
        return [new Parse.Object('TestObject', { foo: 'bar' })];
      });
      Parse.Cloud.afterFind('TestObject', req => {
        expect(req.objects).toBeDefined();
        expect(req.objects[0].get('foo')).toBe('bar');
      });

      const newObj = await new Parse.Query('TestObject').first();
      expect(newObj.className).toBe('TestObject');
      expect(newObj.toJSON()).toEqual({ foo: 'bar' });
      expect(findSpy).not.toHaveBeenCalled();
      await newObj.save();
    });

    it('beforeFind can return object for get query without DB operation', async () => {
      Parse.Cloud.beforeFind('TestObject', () => {
        return [new Parse.Object('TestObject', { foo: 'bar' })];
      });
      Parse.Cloud.afterFind('TestObject', req => {
        expect(req.objects).toBeDefined();
        expect(req.objects[0].get('foo')).toBe('bar');
      });

      const testObj = new Parse.Object('TestObject');
      await testObj.save();
      findSpy.calls.reset();

      const newObj = await new Parse.Query('TestObject').get(testObj.id);
      expect(newObj.className).toBe('TestObject');
      expect(newObj.toJSON()).toEqual({ foo: 'bar' });
      expect(findSpy).not.toHaveBeenCalled();
      await newObj.save();
    });

    it('beforeFind can return empty array without DB operation', async () => {
      Parse.Cloud.beforeFind('TestObject', () => {
        return [];
      });
      Parse.Cloud.afterFind('TestObject', req => {
        expect(req.objects.length).toBe(0);
      });

      const obj = new Parse.Object('TestObject');
      await obj.save();
      findSpy.calls.reset();

      const newObj = await new Parse.Query('TestObject').first();
      expect(newObj).toBeUndefined();
      expect(findSpy).not.toHaveBeenCalled();
    });
  });

  describe('beforeFind security with returned objects', () => {
    let userA;
    let userB;
    let secret;

    beforeEach(async () => {
      userA = new Parse.User();
      userA.setUsername('userA_' + Date.now());
      userA.setPassword('passA');
      await userA.signUp();

      userB = new Parse.User();
      userB.setUsername('userB_' + Date.now());
      userB.setPassword('passB');
      await userB.signUp();

      // Create an object readable only by userB
      const acl = new Parse.ACL();
      acl.setPublicReadAccess(false);
      acl.setPublicWriteAccess(false);
      acl.setReadAccess(userB.id, true);
      acl.setWriteAccess(userB.id, true);

      secret = new Parse.Object('SecretDoc');
      secret.set('title', 'top');
      secret.set('content', 'classified');
      secret.setACL(acl);
      await secret.save(null, { sessionToken: userB.getSessionToken() });

      Parse.Cloud.beforeFind('SecretDoc', () => {
        return [secret];
      });
    });

    it('should not expose objects not readable by current user', async () => {
      const q = new Parse.Query('SecretDoc');
      const results = await q.find({ sessionToken: userA.getSessionToken() });
      expect(results.length).toBe(0);
    });

    it('should allow authorized user to see their objects', async () => {
      const q = new Parse.Query('SecretDoc');
      const results = await q.find({ sessionToken: userB.getSessionToken() });
      expect(results.length).toBe(1);
      expect(results[0].id).toBe(secret.id);
      expect(results[0].get('title')).toBe('top');
      expect(results[0].get('content')).toBe('classified');
    });

    it('should return OBJECT_NOT_FOUND on get() for unauthorized user', async () => {
      const q = new Parse.Query('SecretDoc');
      await expectAsync(
        q.get(secret.id, { sessionToken: userA.getSessionToken() })
      ).toBeRejectedWith(jasmine.objectContaining({ code: Parse.Error.OBJECT_NOT_FOUND }));
    });

    it('should allow master key to bypass ACL filtering when returning objects', async () => {
      const q = new Parse.Query('SecretDoc');
      const results = await q.find({ useMasterKey: true });
      expect(results.length).toBe(1);
      expect(results[0].id).toBe(secret.id);
    });

    it('should apply protectedFields masking after re-filtering', async () => {
      // Configure protectedFields for SecretMask: mask `secretField` for everyone
      const protectedFields = { SecretMask: { '*': ['secretField'] } };
      await reconfigureServer({ protectedFields });

      const user = new Parse.User();
      user.setUsername('pfUser');
      user.setPassword('pfPass');
      await user.signUp();

      // Object is publicly readable but has a protected field
      const doc = new Parse.Object('SecretMask');
      doc.set('name', 'visible');
      doc.set('secretField', 'hiddenValue');
      await doc.save(null, { useMasterKey: true });

      Parse.Cloud.beforeFind('SecretMask', () => {
        return [doc];
      });

      // Query as normal user; after re-filtering, secretField should be removed
      const res = await new Parse.Query('SecretMask').first({ sessionToken: user.getSessionToken() });
      expect(res).toBeDefined();
      expect(res.get('name')).toBe('visible');
      expect(res.get('secretField')).toBeUndefined();
      const json = res.toJSON();
      expect(Object.prototype.hasOwnProperty.call(json, 'secretField')).toBeFalse();
    });
  });
  const { maybeRunAfterFindTrigger } = require('../lib/triggers');

  describe('maybeRunAfterFindTrigger - direct function tests', () => {
    const testConfig = {
      applicationId: 'test',
      logLevels: { triggerBeforeSuccess: 'info', triggerAfter: 'info' },
    };

    it('should convert Parse.Object instances to JSON when no trigger defined', async () => {
      const className = 'TestParseObjectDirect_' + Date.now();

      const parseObj1 = new Parse.Object(className);
      parseObj1.set('name', 'test1');
      parseObj1.id = 'obj1';

      const parseObj2 = new Parse.Object(className);
      parseObj2.set('name', 'test2');
      parseObj2.id = 'obj2';

      const result = await maybeRunAfterFindTrigger(
        'afterFind',
        null,
        className,
        [parseObj1, parseObj2],
        testConfig,
        null,
        {}
      );

      expect(result).toBeDefined();
      expect(Array.isArray(result)).toBe(true);
      expect(result.length).toBe(2);
      expect(result[0].name).toBe('test1');
      expect(result[1].name).toBe('test2');
    });

    it('should handle null/undefined objectsInput when no trigger', async () => {
      const className = 'TestNullDirect_' + Date.now();

      const resultNull = await maybeRunAfterFindTrigger(
        'afterFind',
        null,
        className,
        null,
        testConfig,
        null,
        {}
      );
      expect(resultNull).toEqual([]);

      const resultUndefined = await maybeRunAfterFindTrigger(
        'afterFind',
        null,
        className,
        undefined,
        testConfig,
        null,
        {}
      );
      expect(resultUndefined).toEqual([]);

      const resultEmpty = await maybeRunAfterFindTrigger(
        'afterFind',
        null,
        className,
        [],
        testConfig,
        null,
        {}
      );
      expect(resultEmpty).toEqual([]);
    });

    it('should handle plain object query with where clause', async () => {
      const className = 'TestQueryWhereDirect_' + Date.now();
      let receivedQuery = null;

      Parse.Cloud.afterFind(className, req => {
        receivedQuery = req.query;
        return req.objects;
      });

      const mockObject = { id: 'test123', className: className, name: 'test' };

      const result = await maybeRunAfterFindTrigger(
        'afterFind',
        null,
        className,
        [mockObject],
        testConfig,
        { where: { name: 'test' }, limit: 10 },
        {}
      );

      expect(receivedQuery).toBeInstanceOf(Parse.Query);
      expect(result).toBeDefined();
    });

    it('should handle plain object query without where clause', async () => {
      const className = 'TestQueryNoWhereDirect_' + Date.now();
      let receivedQuery = null;

      Parse.Cloud.afterFind(className, req => {
        receivedQuery = req.query;
        return req.objects;
      });

      const mockObject = { id: 'test456', className: className, name: 'test' };
      const pq = new Parse.Query(className).withJSON({ limit: 5, skip: 1 });

      const result = await maybeRunAfterFindTrigger(
        'afterFind',
        null,
        className,
        [mockObject],
        testConfig,
        pq,
        {}
      );

      expect(receivedQuery).toBeInstanceOf(Parse.Query);
      const qJSON = receivedQuery.toJSON();
      expect(qJSON.limit).toBe(5);
      expect(qJSON.skip).toBe(1);
      expect(qJSON.where).toEqual({});
      expect(result).toBeDefined();
    });

    it('should create default query for invalid query parameter', async () => {
      const className = 'TestInvalidQueryDirect_' + Date.now();
      let receivedQuery = null;

      Parse.Cloud.afterFind(className, req => {
        receivedQuery = req.query;
        return req.objects;
      });

      const mockObject = { id: 'test789', className: className, name: 'test' };

      await maybeRunAfterFindTrigger(
        'afterFind',
        null,
        className,
        [mockObject],
        testConfig,
        'invalid_query_string',
        {}
      );

      expect(receivedQuery).toBeInstanceOf(Parse.Query);
      expect(receivedQuery.className).toBe(className);

      receivedQuery = null;

      await maybeRunAfterFindTrigger(
        'afterFind',
        null,
        className,
        [mockObject],
        testConfig,
        null,
        {}
      );

      expect(receivedQuery).toBeInstanceOf(Parse.Query);
      expect(receivedQuery.className).toBe(className);
    });
  });

  it('beforeSave rejection with custom error code', function (done) {
    Parse.Cloud.beforeSave('BeforeSaveFailWithErrorCode', function () {
      throw new Parse.Error(999, 'Nope');
    });

    const obj = new Parse.Object('BeforeSaveFailWithErrorCode');
    obj.set('foo', 'bar');
    obj.save().then(
      function () {
        fail('Should not have been able to save BeforeSaveFailWithErrorCode class.');
        done();
      },
      function (error) {
        expect(error.code).toEqual(999);
        expect(error.message).toEqual('Nope');
        done();
      }
    );
  });

  it('basic beforeSave rejection via promise', function (done) {
    Parse.Cloud.beforeSave('BeforeSaveFailWithPromise', function () {
      const query = new Parse.Query('Yolo');
      return query.find().then(
        () => {
          throw 'Nope';
        },
        () => {
          return Promise.response();
        }
      );
    });

    const obj = new Parse.Object('BeforeSaveFailWithPromise');
    obj.set('foo', 'bar');
    obj.save().then(
      function () {
        fail('Should not have been able to save BeforeSaveFailure class.');
        done();
      },
      function (error) {
        expect(error.code).toEqual(Parse.Error.SCRIPT_FAILED);
        expect(error.message).toEqual('Nope');
        done();
      }
    );
  });

  it('test beforeSave changed object success', function (done) {
    Parse.Cloud.beforeSave('BeforeSaveChanged', function (req) {
      req.object.set('foo', 'baz');
    });

    const obj = new Parse.Object('BeforeSaveChanged');
    obj.set('foo', 'bar');
    obj.save().then(
      function () {
        const query = new Parse.Query('BeforeSaveChanged');
        query.get(obj.id).then(
          function (objAgain) {
            expect(objAgain.get('foo')).toEqual('baz');
            done();
          },
          function (error) {
            fail(error);
            done();
          }
        );
      },
      function (error) {
        fail(error);
        done();
      }
    );
  });

  it('test beforeSave with invalid field', async () => {
    Parse.Cloud.beforeSave('BeforeSaveChanged', function (req) {
      req.object.set('length', 0);
    });

    const obj = new Parse.Object('BeforeSaveChanged');
    obj.set('foo', 'bar');
    try {
      await obj.save();
      fail('should not succeed');
    } catch (e) {
      expect(e.message).toBe('Invalid field name: length.');
    }
  });

  it("test beforeSave changed object fail doesn't change object", async function () {
    Parse.Cloud.beforeSave('BeforeSaveChanged', function (req) {
      if (req.object.has('fail')) {
        return Promise.reject(new Error('something went wrong'));
      }

      return Promise.resolve();
    });

    const obj = new Parse.Object('BeforeSaveChanged');
    obj.set('foo', 'bar');
    await obj.save();
    obj.set('foo', 'baz').set('fail', true);
    try {
      await obj.save();
    } catch (e) {
      await obj.fetch();
      expect(obj.get('foo')).toBe('bar');
    }
  });

  it('test beforeSave returns value on create and update', done => {
    Parse.Cloud.beforeSave('BeforeSaveChanged', function (req) {
      req.object.set('foo', 'baz');
    });

    const obj = new Parse.Object('BeforeSaveChanged');
    obj.set('foo', 'bing');
    obj.save().then(() => {
      expect(obj.get('foo')).toEqual('baz');
      obj.set('foo', 'bar');
      return obj.save().then(() => {
        expect(obj.get('foo')).toEqual('baz');
        done();
      });
    });
  });

  it('test beforeSave applies changes when beforeSave returns true', done => {
    Parse.Cloud.beforeSave('Insurance', function (req) {
      req.object.set('rate', '$49.99/Month');
      return true;
    });

    const insurance = new Parse.Object('Insurance');
    insurance.set('rate', '$5.00/Month');
    insurance.save().then(insurance => {
      expect(insurance.get('rate')).toEqual('$49.99/Month');
      done();
    });
  });

  it('test beforeSave applies changes and resolves returned promise', done => {
    Parse.Cloud.beforeSave('Insurance', function (req) {
      req.object.set('rate', '$49.99/Month');
      return new Parse.Query('Pet').get(req.object.get('pet').id).then(pet => {
        pet.set('healthy', true);
        return pet.save();
      });
    });

    const pet = new Parse.Object('Pet');
    pet.set('healthy', false);
    pet.save().then(pet => {
      const insurance = new Parse.Object('Insurance');
      insurance.set('pet', pet);
      insurance.set('rate', '$5.00/Month');
      insurance.save().then(insurance => {
        expect(insurance.get('rate')).toEqual('$49.99/Month');
        new Parse.Query('Pet').get(insurance.get('pet').id).then(pet => {
          expect(pet.get('healthy')).toEqual(true);
          done();
        });
      });
    });
  });

  it('beforeSave should be called only if user fulfills permissions', async () => {
    const triggeruser = new Parse.User();
    triggeruser.setUsername('triggeruser');
    triggeruser.setPassword('triggeruser');
    await triggeruser.signUp();

    const triggeruser2 = new Parse.User();
    triggeruser2.setUsername('triggeruser2');
    triggeruser2.setPassword('triggeruser2');
    await triggeruser2.signUp();

    const triggeruser3 = new Parse.User();
    triggeruser3.setUsername('triggeruser3');
    triggeruser3.setPassword('triggeruser3');
    await triggeruser3.signUp();

    const triggeruser4 = new Parse.User();
    triggeruser4.setUsername('triggeruser4');
    triggeruser4.setPassword('triggeruser4');
    await triggeruser4.signUp();

    const triggeruser5 = new Parse.User();
    triggeruser5.setUsername('triggeruser5');
    triggeruser5.setPassword('triggeruser5');
    await triggeruser5.signUp();

    const triggerroleacl = new Parse.ACL();
    triggerroleacl.setPublicReadAccess(true);

    const triggerrole = new Parse.Role();
    triggerrole.setName('triggerrole');
    triggerrole.setACL(triggerroleacl);
    triggerrole.getUsers().add(triggeruser);
    triggerrole.getUsers().add(triggeruser3);
    await triggerrole.save();

    const config = Config.get('test');
    const schema = await config.database.loadSchema();
    await schema.addClassIfNotExists(
      'triggerclass',
      {
        someField: { type: 'String' },
        pointerToUser: { type: 'Pointer', targetClass: '_User' },
      },
      {
        find: {
          'role:triggerrole': true,
          [triggeruser.id]: true,
          [triggeruser2.id]: true,
        },
        create: {
          'role:triggerrole': true,
          [triggeruser.id]: true,
          [triggeruser2.id]: true,
        },
        get: {
          'role:triggerrole': true,
          [triggeruser.id]: true,
          [triggeruser2.id]: true,
        },
        update: {
          'role:triggerrole': true,
          [triggeruser.id]: true,
          [triggeruser2.id]: true,
        },
        addField: {
          'role:triggerrole': true,
          [triggeruser.id]: true,
          [triggeruser2.id]: true,
        },
        delete: {
          'role:triggerrole': true,
          [triggeruser.id]: true,
          [triggeruser2.id]: true,
        },
        readUserFields: ['pointerToUser'],
        writeUserFields: ['pointerToUser'],
      },
      {}
    );

    let called = 0;
    Parse.Cloud.beforeSave('triggerclass', () => {
      called++;
    });

    const triggerobject = new Parse.Object('triggerclass');
    triggerobject.set('someField', 'someValue');
    triggerobject.set('someField2', 'someValue');
    const triggerobjectacl = new Parse.ACL();
    triggerobjectacl.setPublicReadAccess(false);
    triggerobjectacl.setPublicWriteAccess(false);
    triggerobjectacl.setRoleReadAccess(triggerrole, true);
    triggerobjectacl.setRoleWriteAccess(triggerrole, true);
    triggerobjectacl.setReadAccess(triggeruser.id, true);
    triggerobjectacl.setWriteAccess(triggeruser.id, true);
    triggerobjectacl.setReadAccess(triggeruser2.id, true);
    triggerobjectacl.setWriteAccess(triggeruser2.id, true);
    triggerobject.setACL(triggerobjectacl);

    await triggerobject.save(undefined, {
      sessionToken: triggeruser.getSessionToken(),
    });
    expect(called).toBe(1);
    await triggerobject.save(undefined, {
      sessionToken: triggeruser.getSessionToken(),
    });
    expect(called).toBe(2);
    await triggerobject.save(undefined, {
      sessionToken: triggeruser2.getSessionToken(),
    });
    expect(called).toBe(3);
    await triggerobject.save(undefined, {
      sessionToken: triggeruser3.getSessionToken(),
    });
    expect(called).toBe(4);

    const triggerobject2 = new Parse.Object('triggerclass');
    triggerobject2.set('someField', 'someValue');
    triggerobject2.set('someField22', 'someValue');
    const triggerobjectacl2 = new Parse.ACL();
    triggerobjectacl2.setPublicReadAccess(false);
    triggerobjectacl2.setPublicWriteAccess(false);
    triggerobjectacl2.setReadAccess(triggeruser.id, true);
    triggerobjectacl2.setWriteAccess(triggeruser.id, true);
    triggerobjectacl2.setReadAccess(triggeruser2.id, true);
    triggerobjectacl2.setWriteAccess(triggeruser2.id, true);
    triggerobjectacl2.setReadAccess(triggeruser5.id, true);
    triggerobjectacl2.setWriteAccess(triggeruser5.id, true);
    triggerobject2.setACL(triggerobjectacl2);

    await triggerobject2.save(undefined, {
      sessionToken: triggeruser2.getSessionToken(),
    });
    expect(called).toBe(5);
    await triggerobject2.save(undefined, {
      sessionToken: triggeruser2.getSessionToken(),
    });
    expect(called).toBe(6);
    await triggerobject2.save(undefined, {
      sessionToken: triggeruser.getSessionToken(),
    });
    expect(called).toBe(7);

    let catched = false;
    try {
      await triggerobject2.save(undefined, {
        sessionToken: triggeruser3.getSessionToken(),
      });
    } catch (e) {
      catched = true;
      expect(e.code).toBe(Parse.Error.OBJECT_NOT_FOUND);
    }
    expect(catched).toBe(true);
    expect(called).toBe(7);

    catched = false;
    try {
      await triggerobject2.save(undefined, {
        sessionToken: triggeruser4.getSessionToken(),
      });
    } catch (e) {
      catched = true;
      expect(e.code).toBe(Parse.Error.OBJECT_NOT_FOUND);
    }
    expect(catched).toBe(true);
    expect(called).toBe(7);

    catched = false;
    try {
      await triggerobject2.save(undefined, {
        sessionToken: triggeruser5.getSessionToken(),
      });
    } catch (e) {
      catched = true;
      expect(e.code).toBe(Parse.Error.OBJECT_NOT_FOUND);
    }
    expect(catched).toBe(true);
    expect(called).toBe(7);

    const triggerobject3 = new Parse.Object('triggerclass');
    triggerobject3.set('someField', 'someValue');
    triggerobject3.set('someField33', 'someValue');

    catched = false;
    try {
      await triggerobject3.save(undefined, {
        sessionToken: triggeruser4.getSessionToken(),
      });
    } catch (e) {
      catched = true;
      expect(e.code).toBe(119);
    }
    expect(catched).toBe(true);
    expect(called).toBe(7);

    catched = false;
    try {
      await triggerobject3.save(undefined, {
        sessionToken: triggeruser5.getSessionToken(),
      });
    } catch (e) {
      catched = true;
      expect(e.code).toBe(119);
    }
    expect(catched).toBe(true);
    expect(called).toBe(7);
  });

  it('test afterSave ran and created an object', function (done) {
    Parse.Cloud.afterSave('AfterSaveTest', function (req) {
      const obj = new Parse.Object('AfterSaveProof');
      obj.set('proof', req.object.id);
      obj.save().then(test);
    });

    const obj = new Parse.Object('AfterSaveTest');
    obj.save();

    function test() {
      const query = new Parse.Query('AfterSaveProof');
      query.equalTo('proof', obj.id);
      query.find().then(
        function (results) {
          expect(results.length).toEqual(1);
          done();
        },
        function (error) {
          fail(error);
          done();
        }
      );
    }
  });

  it('test afterSave ran on created object and returned a promise', function (done) {
    Parse.Cloud.afterSave('AfterSaveTest2', function (req) {
      const obj = req.object;
      if (!obj.existed()) {
        return new Promise(resolve => {
          setTimeout(function () {
            obj.set('proof', obj.id);
            obj.save().then(function () {
              resolve();
            });
          }, 1000);
        });
      }
    });

    const obj = new Parse.Object('AfterSaveTest2');
    obj.save().then(function () {
      const query = new Parse.Query('AfterSaveTest2');
      query.equalTo('proof', obj.id);
      query.find().then(
        function (results) {
          expect(results.length).toEqual(1);
          const savedObject = results[0];
          expect(savedObject.get('proof')).toEqual(obj.id);
          done();
        },
        function (error) {
          fail(error);
          done();
        }
      );
    });
  });

  // TODO: Fails on CI randomly as racing
  xit('test afterSave ignoring promise, object not found', function (done) {
    Parse.Cloud.afterSave('AfterSaveTest2', function (req) {
      const obj = req.object;
      if (!obj.existed()) {
        return new Promise(resolve => {
          setTimeout(function () {
            obj.set('proof', obj.id);
            obj.save().then(function () {
              resolve();
            });
          }, 1000);
        });
      }
    });

    const obj = new Parse.Object('AfterSaveTest2');
    obj.save().then(function () {
      done();
    });

    const query = new Parse.Query('AfterSaveTest2');
    query.equalTo('proof', obj.id);
    query.find().then(
      function (results) {
        expect(results.length).toEqual(0);
      },
      function (error) {
        fail(error);
      }
    );
  });

  it('test afterSave rejecting promise', function (done) {
    Parse.Cloud.afterSave('AfterSaveTest2', function () {
      return new Promise((resolve, reject) => {
        setTimeout(function () {
          reject('THIS SHOULD BE IGNORED');
        }, 1000);
      });
    });

    const obj = new Parse.Object('AfterSaveTest2');
    obj.save().then(
      function () {
        done();
      },
      function (error) {
        fail(error);
        done();
      }
    );
  });

  it('test afterDelete returning promise, object is deleted when destroy resolves', function (done) {
    Parse.Cloud.afterDelete('AfterDeleteTest2', function (req) {
      return new Promise(resolve => {
        setTimeout(function () {
          const obj = new Parse.Object('AfterDeleteTestProof');
          obj.set('proof', req.object.id);
          obj.save().then(function () {
            resolve();
          });
        }, 1000);
      });
    });

    const errorHandler = function (error) {
      fail(error);
      done();
    };

    const obj = new Parse.Object('AfterDeleteTest2');
    obj.save().then(function () {
      obj.destroy().then(function () {
        const query = new Parse.Query('AfterDeleteTestProof');
        query.equalTo('proof', obj.id);
        query.find().then(function (results) {
          expect(results.length).toEqual(1);
          const deletedObject = results[0];
          expect(deletedObject.get('proof')).toEqual(obj.id);
          done();
        }, errorHandler);
      }, errorHandler);
    }, errorHandler);
  });

  it('test afterDelete ignoring promise, object is not yet deleted', function (done) {
    Parse.Cloud.afterDelete('AfterDeleteTest2', function (req) {
      return new Promise(resolve => {
        setTimeout(function () {
          const obj = new Parse.Object('AfterDeleteTestProof');
          obj.set('proof', req.object.id);
          obj.save().then(function () {
            resolve();
          });
        }, 1000);
      });
    });

    const errorHandler = function (error) {
      fail(error);
      done();
    };

    const obj = new Parse.Object('AfterDeleteTest2');
    obj.save().then(function () {
      obj.destroy().then(function () {
        done();
      });

      const query = new Parse.Query('AfterDeleteTestProof');
      query.equalTo('proof', obj.id);
      query.find().then(function (results) {
        expect(results.length).toEqual(0);
      }, errorHandler);
    }, errorHandler);
  });

  it('test beforeSave happens on update', function (done) {
    Parse.Cloud.beforeSave('BeforeSaveChanged', function (req) {
      req.object.set('foo', 'baz');
    });

    const obj = new Parse.Object('BeforeSaveChanged');
    obj.set('foo', 'bar');
    obj
      .save()
      .then(function () {
        obj.set('foo', 'bar');
        return obj.save();
      })
      .then(
        function () {
          const query = new Parse.Query('BeforeSaveChanged');
          return query.get(obj.id).then(function (objAgain) {
            expect(objAgain.get('foo')).toEqual('baz');
            done();
          });
        },
        function (error) {
          fail(error);
          done();
        }
      );
  });

  it('test beforeDelete failure', function (done) {
    Parse.Cloud.beforeDelete('BeforeDeleteFail', function () {
      throw 'Nope';
    });

    const obj = new Parse.Object('BeforeDeleteFail');
    let id;
    obj.set('foo', 'bar');
    obj
      .save()
      .then(() => {
        id = obj.id;
        return obj.destroy();
      })
      .then(
        () => {
          fail('obj.destroy() should have failed, but it succeeded');
          done();
        },
        error => {
          expect(error.code).toEqual(Parse.Error.SCRIPT_FAILED);
          expect(error.message).toEqual('Nope');

          const objAgain = new Parse.Object('BeforeDeleteFail', {
            objectId: id,
          });
          return objAgain.fetch();
        }
      )
      .then(
        objAgain => {
          if (objAgain) {
            expect(objAgain.get('foo')).toEqual('bar');
          } else {
            fail('unable to fetch the object ', id);
          }
          done();
        },
        error => {
          // We should have been able to fetch the object again
          fail(error);
        }
      );
  });

  it('basic beforeDelete rejection via promise', function (done) {
    Parse.Cloud.beforeSave('BeforeDeleteFailWithPromise', function () {
      const query = new Parse.Query('Yolo');
      return query.find().then(() => {
        throw 'Nope';
      });
    });

    const obj = new Parse.Object('BeforeDeleteFailWithPromise');
    obj.set('foo', 'bar');
    obj.save().then(
      function () {
        fail('Should not have been able to save BeforeSaveFailure class.');
        done();
      },
      function (error) {
        expect(error.code).toEqual(Parse.Error.SCRIPT_FAILED);
        expect(error.message).toEqual('Nope');

        done();
      }
    );
  });

  it('test afterDelete ran and created an object', function (done) {
    Parse.Cloud.afterDelete('AfterDeleteTest', function (req) {
      const obj = new Parse.Object('AfterDeleteProof');
      obj.set('proof', req.object.id);
      obj.save().then(test);
    });

    const obj = new Parse.Object('AfterDeleteTest');
    obj.save().then(function () {
      obj.destroy();
    });

    function test() {
      const query = new Parse.Query('AfterDeleteProof');
      query.equalTo('proof', obj.id);
      query.find().then(
        function (results) {
          expect(results.length).toEqual(1);
          done();
        },
        function (error) {
          fail(error);
          done();
        }
      );
    }
  });

  it('test cloud function return types', function (done) {
    Parse.Cloud.define('foo', function () {
      return {
        object: {
          __type: 'Object',
          className: 'Foo',
          objectId: '123',
          x: 2,
          relation: {
            __type: 'Object',
            className: 'Bar',
            objectId: '234',
            x: 3,
          },
        },
        array: [
          {
            __type: 'Object',
            className: 'Bar',
            objectId: '345',
            x: 2,
          },
        ],
        a: 2,
      };
    });

    Parse.Cloud.run('foo').then(result => {
      expect(result.object instanceof Parse.Object).toBeTruthy();
      if (!result.object) {
        fail('Unable to run foo');
        done();
        return;
      }
      expect(result.object.className).toEqual('Foo');
      expect(result.object.get('x')).toEqual(2);
      const bar = result.object.get('relation');
      expect(bar instanceof Parse.Object).toBeTruthy();
      expect(bar.className).toEqual('Bar');
      expect(bar.get('x')).toEqual(3);
      expect(Array.isArray(result.array)).toEqual(true);
      expect(result.array[0] instanceof Parse.Object).toBeTruthy();
      expect(result.array[0].get('x')).toEqual(2);
      done();
    });
  });

  it('test cloud function request params types', function (done) {
    Parse.Cloud.define('params', function (req) {
      expect(Utils.isDate(req.params.date)).toBe(true);
      expect(req.params.date.getTime()).toBe(1463907600000);
      expect(Utils.isDate(req.params.dateList[0])).toBe(true);
      expect(req.params.dateList[0].getTime()).toBe(1463907600000);
      expect(Utils.isDate(req.params.complexStructure.date[0])).toBe(true);
      expect(req.params.complexStructure.date[0].getTime()).toBe(1463907600000);
      expect(Utils.isDate(req.params.complexStructure.deepDate.date[0])).toBe(true);
      expect(req.params.complexStructure.deepDate.date[0].getTime()).toBe(1463907600000);
      expect(Utils.isDate(req.params.complexStructure.deepDate2[0].date)).toBe(true);
      expect(req.params.complexStructure.deepDate2[0].date.getTime()).toBe(1463907600000);
      // Regression for #2294
      expect(req.params.file instanceof Parse.File).toBe(true);
      expect(req.params.file.url()).toEqual('https://some.url');
      // Regression for #2204
      expect(req.params.array).toEqual(['a', 'b', 'c']);
      expect(Array.isArray(req.params.array)).toBe(true);
      expect(req.params.arrayOfArray).toEqual([
        ['a', 'b', 'c'],
        ['d', 'e', 'f'],
      ]);
      expect(Array.isArray(req.params.arrayOfArray)).toBe(true);
      expect(Array.isArray(req.params.arrayOfArray[0])).toBe(true);
      expect(Array.isArray(req.params.arrayOfArray[1])).toBe(true);
      return {};
    });

    const params = {
      date: {
        __type: 'Date',
        iso: '2016-05-22T09:00:00.000Z',
      },
      dateList: [
        {
          __type: 'Date',
          iso: '2016-05-22T09:00:00.000Z',
        },
      ],
      lol: 'hello',
      complexStructure: {
        date: [
          {
            __type: 'Date',
            iso: '2016-05-22T09:00:00.000Z',
          },
        ],
        deepDate: {
          date: [
            {
              __type: 'Date',
              iso: '2016-05-22T09:00:00.000Z',
            },
          ],
        },
        deepDate2: [
          {
            date: {
              __type: 'Date',
              iso: '2016-05-22T09:00:00.000Z',
            },
          },
        ],
      },
      file: Parse.File.fromJSON({
        __type: 'File',
        name: 'name',
        url: 'https://some.url',
      }),
      array: ['a', 'b', 'c'],
      arrayOfArray: [
        ['a', 'b', 'c'],
        ['d', 'e', 'f'],
      ],
    };
    Parse.Cloud.run('params', params).then(() => {
      done();
    });
  });

  it('test cloud function should echo keys', function (done) {
    Parse.Cloud.define('echoKeys', function () {
      return {
        applicationId: Parse.applicationId,
        masterKey: Parse.masterKey,
        javascriptKey: Parse.javascriptKey,
      };
    });

    Parse.Cloud.run('echoKeys').then(result => {
      expect(result.applicationId).toEqual(Parse.applicationId);
      expect(result.masterKey).toEqual(Parse.masterKey);
      expect(result.javascriptKey).toEqual(Parse.javascriptKey);
      done();
    });
  });

  it('should properly create an object in before save', done => {
    Parse.Cloud.beforeSave('BeforeSaveChanged', function (req) {
      req.object.set('foo', 'baz');
    });

    Parse.Cloud.define('createBeforeSaveChangedObject', function () {
      const obj = new Parse.Object('BeforeSaveChanged');
      return obj.save().then(() => {
        return obj;
      });
    });

    Parse.Cloud.run('createBeforeSaveChangedObject').then(res => {
      expect(res.get('foo')).toEqual('baz');
      done();
    });
  });

  it('dirtyKeys are set on update', done => {
    let triggerTime = 0;
    // Register a mock beforeSave hook
    Parse.Cloud.beforeSave('GameScore', req => {
      const object = req.object;
      expect(object instanceof Parse.Object).toBeTruthy();
      expect(object.get('fooAgain')).toEqual('barAgain');
      if (triggerTime == 0) {
        // Create
        expect(object.get('foo')).toEqual('bar');
      } else if (triggerTime == 1) {
        // Update
        expect(object.dirtyKeys()).toEqual(['foo']);
        expect(object.dirty('foo')).toBeTruthy();
        expect(object.get('foo')).toEqual('baz');
      } else {
        throw new Error();
      }
      triggerTime++;
    });

    const obj = new Parse.Object('GameScore');
    obj.set('foo', 'bar');
    obj.set('fooAgain', 'barAgain');
    obj
      .save()
      .then(() => {
        // We only update foo
        obj.set('foo', 'baz');
        return obj.save();
      })
      .then(
        () => {
          // Make sure the checking has been triggered
          expect(triggerTime).toBe(2);
          done();
        },
        function (error) {
          fail(error);
          done();
        }
      );
  });

  it('test beforeSave unchanged success', function (done) {
    Parse.Cloud.beforeSave('BeforeSaveUnchanged', function () {
      return;
    });

    const obj = new Parse.Object('BeforeSaveUnchanged');
    obj.set('foo', 'bar');
    obj.save().then(
      function () {
        done();
      },
      function (error) {
        fail(error);
        done();
      }
    );
  });

  it('test beforeDelete success', function (done) {
    Parse.Cloud.beforeDelete('BeforeDeleteTest', function () {
      return;
    });

    const obj = new Parse.Object('BeforeDeleteTest');
    obj.set('foo', 'bar');
    obj
      .save()
      .then(function () {
        return obj.destroy();
      })
      .then(
        function () {
          const objAgain = new Parse.Object('BeforeDeleteTest', obj.id);
          return objAgain.fetch().then(fail, () => done());
        },
        function (error) {
          fail(error);
          done();
        }
      );
  });

  it('test save triggers get user', async done => {
    Parse.Cloud.beforeSave('SaveTriggerUser', function (req) {
      if (req.user && req.user.id) {
        return;
      } else {
        throw new Error('No user present on request object for beforeSave.');
      }
    });

    Parse.Cloud.afterSave('SaveTriggerUser', function (req) {
      if (!req.user || !req.user.id) {
        console.log('No user present on request object for afterSave.');
      }
    });

    const user = new Parse.User();
    user.set('password', 'asdf');
    user.set('email', 'asdf@example.com');
    user.set('username', 'zxcv');
    await user.signUp();
    const obj = new Parse.Object('SaveTriggerUser');
    obj.save().then(
      function () {
        done();
      },
      function (error) {
        fail(error);
        done();
      }
    );
  });

  it('beforeSave change propagates through the save response', done => {
    Parse.Cloud.beforeSave('ChangingObject', function (request) {
      request.object.set('foo', 'baz');
    });
    const obj = new Parse.Object('ChangingObject');
    obj.save({ foo: 'bar' }).then(
      objAgain => {
        expect(objAgain.get('foo')).toEqual('baz');
        done();
      },
      () => {
        fail('Should not have failed to save.');
        done();
      }
    );
  });

  it('beforeSave change propagates through the afterSave #1931', done => {
    Parse.Cloud.beforeSave('ChangingObject', function (request) {
      request.object.unset('file');
      request.object.unset('date');
    });

    Parse.Cloud.afterSave('ChangingObject', function (request) {
      expect(request.object.has('file')).toBe(false);
      expect(request.object.has('date')).toBe(false);
      expect(request.object.get('file')).toBeUndefined();
      return Promise.resolve();
    });
    const file = new Parse.File('yolo.txt', [1, 2, 3], 'text/plain');
    file
      .save()
      .then(() => {
        const obj = new Parse.Object('ChangingObject');
        return obj.save({ file, date: new Date() });
      })
      .then(
        () => {
          done();
        },
        () => {
          fail();
          done();
        }
      );
  });

  it('test cloud function parameter validation success', done => {
    // Register a function with validation
    Parse.Cloud.define(
      'functionWithParameterValidation',
      () => {
        return 'works';
      },
      request => {
        return request.params.success === 100;
      }
    );

    Parse.Cloud.run('functionWithParameterValidation', { success: 100 }).then(
      () => {
        done();
      },
      () => {
        fail('Validation should not have failed.');
        done();
      }
    );
  });

  it('doesnt receive stale user in cloud code functions after user has been updated with master key (regression test for #1836)', done => {
    Parse.Cloud.define('testQuery', function (request) {
      return request.user.get('data');
    });

    Parse.User.signUp('user', 'pass')
      .then(user => {
        user.set('data', 'AAA');
        return user.save();
      })
      .then(() => Parse.Cloud.run('testQuery'))
      .then(result => {
        expect(result).toEqual('AAA');
        Parse.User.current().set('data', 'BBB');
        return Parse.User.current().save(null, { useMasterKey: true });
      })
      .then(() => Parse.Cloud.run('testQuery'))
      .then(result => {
        expect(result).toEqual('BBB');
        done();
      });
  });

  it('clears out the user cache for all sessions when the user is changed', done => {
    let session1;
    let session2;
    let user;
    const cacheAdapter = new InMemoryCacheAdapter({ ttl: 100000000 });
    reconfigureServer({ cacheAdapter })
      .then(() => {
        Parse.Cloud.define('checkStaleUser', request => {
          return request.user.get('data');
        });

        user = new Parse.User();
        user.set('username', 'test');
        user.set('password', 'moon-y');
        user.set('data', 'first data');
        return user.signUp();
      })
      .then(user => {
        session1 = user.getSessionToken();
        return request({
          url: 'http://localhost:8378/1/login?username=test&password=moon-y',
          headers: {
            'X-Parse-Application-Id': 'test',
            'X-Parse-REST-API-Key': 'rest',
          },
        });
      })
      .then(response => {
        session2 = response.data.sessionToken;
        //Ensure both session tokens are in the cache
        return Parse.Cloud.run('checkStaleUser', { sessionToken: session2 });
      })
      .then(() =>
        request({
          method: 'POST',
          url: 'http://localhost:8378/1/functions/checkStaleUser',
          headers: {
            'X-Parse-Application-Id': 'test',
            'X-Parse-REST-API-Key': 'rest',
            'X-Parse-Session-Token': session2,
          },
        })
      )
      .then(() =>
        Promise.all([
          cacheAdapter.get('test:user:' + session1),
          cacheAdapter.get('test:user:' + session2),
        ])
      )
      .then(cachedVals => {
        expect(cachedVals[0].objectId).toEqual(user.id);
        expect(cachedVals[1].objectId).toEqual(user.id);

        //Change with session 1 and then read with session 2.
        user.set('data', 'second data');
        return user.save();
      })
      .then(() =>
        request({
          method: 'POST',
          url: 'http://localhost:8378/1/functions/checkStaleUser',
          headers: {
            'X-Parse-Application-Id': 'test',
            'X-Parse-REST-API-Key': 'rest',
            'X-Parse-Session-Token': session2,
          },
        })
      )
      .then(response => {
        expect(response.data.result).toEqual('second data');
        done();
      })
      .catch(done.fail);
  });

  it('trivial beforeSave should not affect fetched pointers (regression test for #1238)', done => {
    Parse.Cloud.beforeSave('BeforeSaveUnchanged', () => { });

    const TestObject = Parse.Object.extend('TestObject');
    const NoBeforeSaveObject = Parse.Object.extend('NoBeforeSave');
    const BeforeSaveObject = Parse.Object.extend('BeforeSaveUnchanged');

    const aTestObject = new TestObject();
    aTestObject.set('foo', 'bar');
    aTestObject
      .save()
      .then(aTestObject => {
        const aNoBeforeSaveObj = new NoBeforeSaveObject();
        aNoBeforeSaveObj.set('aTestObject', aTestObject);
        expect(aNoBeforeSaveObj.get('aTestObject').get('foo')).toEqual('bar');
        return aNoBeforeSaveObj.save();
      })
      .then(aNoBeforeSaveObj => {
        expect(aNoBeforeSaveObj.get('aTestObject').get('foo')).toEqual('bar');

        const aBeforeSaveObj = new BeforeSaveObject();
        aBeforeSaveObj.set('aTestObject', aTestObject);
        expect(aBeforeSaveObj.get('aTestObject').get('foo')).toEqual('bar');
        return aBeforeSaveObj.save();
      })
      .then(aBeforeSaveObj => {
        expect(aBeforeSaveObj.get('aTestObject').get('foo')).toEqual('bar');
        done();
      });
  });

  it('should encode Parse Objects in cloud functions', async () => {
    const user = new Parse.User();
    user.setUsername('username');
    user.setPassword('password');
    user.set('deleted', false);
    await user.signUp();
    Parse.Cloud.define(
      'deleteAccount',
      async req => {
        expect(req.params.object instanceof Parse.Object).toBeTrue();
        req.params.object.set('deleted', true);
        await req.params.object.save(null, { useMasterKey: true });
        return 'Object deleted';
      },
      {
        requireMaster: true,
      }
    );
    await Parse.Cloud.run('deleteAccount', { object: user.toPointer() }, { useMasterKey: true });
  });

  it('beforeSave should not affect fetched pointers', done => {
    Parse.Cloud.beforeSave('BeforeSaveUnchanged', () => { });

    Parse.Cloud.beforeSave('BeforeSaveChanged', function (req) {
      req.object.set('foo', 'baz');
    });

    const TestObject = Parse.Object.extend('TestObject');
    const BeforeSaveUnchangedObject = Parse.Object.extend('BeforeSaveUnchanged');
    const BeforeSaveChangedObject = Parse.Object.extend('BeforeSaveChanged');

    const aTestObject = new TestObject();
    aTestObject.set('foo', 'bar');
    aTestObject
      .save()
      .then(aTestObject => {
        const aBeforeSaveUnchangedObject = new BeforeSaveUnchangedObject();
        aBeforeSaveUnchangedObject.set('aTestObject', aTestObject);
        expect(aBeforeSaveUnchangedObject.get('aTestObject').get('foo')).toEqual('bar');
        return aBeforeSaveUnchangedObject.save();
      })
      .then(aBeforeSaveUnchangedObject => {
        expect(aBeforeSaveUnchangedObject.get('aTestObject').get('foo')).toEqual('bar');

        const aBeforeSaveChangedObject = new BeforeSaveChangedObject();
        aBeforeSaveChangedObject.set('aTestObject', aTestObject);
        expect(aBeforeSaveChangedObject.get('aTestObject').get('foo')).toEqual('bar');
        return aBeforeSaveChangedObject.save();
      })
      .then(aBeforeSaveChangedObject => {
        expect(aBeforeSaveChangedObject.get('aTestObject').get('foo')).toEqual('bar');
        expect(aBeforeSaveChangedObject.get('foo')).toEqual('baz');
        done();
      });
  });

  it('should fully delete objects when using `unset` with beforeSave (regression test for #1840)', done => {
    const TestObject = Parse.Object.extend('TestObject');
    const NoBeforeSaveObject = Parse.Object.extend('NoBeforeSave');
    const BeforeSaveObject = Parse.Object.extend('BeforeSaveChanged');

    Parse.Cloud.beforeSave('BeforeSaveChanged', req => {
      const object = req.object;
      object.set('before', 'save');
    });

    Parse.Cloud.define('removeme', () => {
      const testObject = new TestObject();
      return testObject
        .save()
        .then(testObject => {
          const object = new NoBeforeSaveObject({ remove: testObject });
          return object.save();
        })
        .then(object => {
          object.unset('remove');
          return object.save();
        });
    });

    Parse.Cloud.define('removeme2', () => {
      const testObject = new TestObject();
      return testObject
        .save()
        .then(testObject => {
          const object = new BeforeSaveObject({ remove: testObject });
          return object.save();
        })
        .then(object => {
          object.unset('remove');
          return object.save();
        });
    });

    Parse.Cloud.run('removeme')
      .then(aNoBeforeSaveObj => {
        expect(aNoBeforeSaveObj.get('remove')).toEqual(undefined);

        return Parse.Cloud.run('removeme2');
      })
      .then(aBeforeSaveObj => {
        expect(aBeforeSaveObj.get('before')).toEqual('save');
        expect(aBeforeSaveObj.get('remove')).toEqual(undefined);
        done();
      })
      .catch(err => {
        jfail(err);
        done();
      });
  });

  /*
    TODO: fix for Postgres
    trying to delete a field that doesn't exists doesn't play nice
   */
  it_exclude_dbs(['postgres'])(
    'should fully delete objects when using `unset` and `set` with beforeSave (regression test for #1840)',
    done => {
      const TestObject = Parse.Object.extend('TestObject');
      const BeforeSaveObject = Parse.Object.extend('BeforeSaveChanged');

      Parse.Cloud.beforeSave('BeforeSaveChanged', req => {
        const object = req.object;
        object.set('before', 'save');
        object.unset('remove');
      });

      let object;
      const testObject = new TestObject({ key: 'value' });
      testObject
        .save()
        .then(() => {
          object = new BeforeSaveObject();
          return object.save().then(() => {
            object.set({ remove: testObject });
            return object.save();
          });
        })
        .then(objectAgain => {
          expect(objectAgain.get('remove')).toBeUndefined();
          expect(object.get('remove')).toBeUndefined();
          done();
        })
        .catch(err => {
          jfail(err);
          done();
        });
    }
  );

  it('should not include relation op (regression test for #1606)', done => {
    const TestObject = Parse.Object.extend('TestObject');
    const BeforeSaveObject = Parse.Object.extend('BeforeSaveChanged');
    let testObj;
    Parse.Cloud.beforeSave('BeforeSaveChanged', req => {
      const object = req.object;
      object.set('before', 'save');
      testObj = new TestObject();
      return testObj.save().then(() => {
        object.relation('testsRelation').add(testObj);
      });
    });

    const object = new BeforeSaveObject();
    object
      .save()
      .then(objectAgain => {
        // Originally it would throw as it would be a non-relation
        expect(() => {
          objectAgain.relation('testsRelation');
        }).not.toThrow();
        done();
      })
      .catch(err => {
        jfail(err);
        done();
      });
  });

  /**
   * Checks that incrementing a value to a zero in a beforeSave hook
   * does not result in that key being omitted from the response.
   */
  it('before save increment does not return undefined', done => {
    Parse.Cloud.define('cloudIncrementClassFunction', function (req) {
      const CloudIncrementClass = Parse.Object.extend('CloudIncrementClass');
      const obj = new CloudIncrementClass();
      obj.id = req.params.objectId;
      return obj.save();
    });

    Parse.Cloud.beforeSave('CloudIncrementClass', function (req) {
      const obj = req.object;
      if (!req.master) {
        obj.increment('points', -10);
        obj.increment('num', -9);
      }
    });

    const CloudIncrementClass = Parse.Object.extend('CloudIncrementClass');
    const obj = new CloudIncrementClass();
    obj.set('points', 10);
    obj.set('num', 10);
    obj.save(null, { useMasterKey: true }).then(function () {
      Parse.Cloud.run('cloudIncrementClassFunction', { objectId: obj.id }).then(function (
        savedObj
      ) {
        expect(savedObj.get('num')).toEqual(1);
        expect(savedObj.get('points')).toEqual(0);
        done();
      });
    });
  });

  it('before save can revert fields', async () => {
    Parse.Cloud.beforeSave('TestObject', ({ object }) => {
      object.revert('foo');
      return object;
    });

    Parse.Cloud.afterSave('TestObject', ({ object }) => {
      expect(object.get('foo')).toBeUndefined();
      return object;
    });

    const obj = new TestObject();
    obj.set('foo', 'bar');
    await obj.save();

    expect(obj.get('foo')).toBeUndefined();
    await obj.fetch();

    expect(obj.get('foo')).toBeUndefined();
  });

  it('before save can revert fields with existing object', async () => {
    Parse.Cloud.beforeSave(
      'TestObject',
      ({ object }) => {
        object.revert('foo');
        return object;
      },
      {
        skipWithMasterKey: true,
      }
    );

    Parse.Cloud.afterSave(
      'TestObject',
      ({ object }) => {
        expect(object.get('foo')).toBe('bar');
        return object;
      },
      {
        skipWithMasterKey: true,
      }
    );

    const obj = new TestObject();
    obj.set('foo', 'bar');
    await obj.save(null, { useMasterKey: true });

    expect(obj.get('foo')).toBe('bar');
    obj.set('foo', 'yolo');
    await obj.save();
    expect(obj.get('foo')).toBe('bar');
  });

  it('before save can revert a dot notation operation without skipping afterSave', async () => {
    const obj = await new Parse.Object('BeforeSaveRevert').save({
      field: { sub: 'original', other: 1 },
      count: 0,
    });
    Parse.Cloud.beforeSave('BeforeSaveRevert', ({ object }) => {
      object.revert('field.sub');
    });
    const afterSave = jasmine.createSpy('afterSave');
    Parse.Cloud.afterSave('BeforeSaveRevert', afterSave);

    const response = await request({
      method: 'PUT',
      url: `http://localhost:8378/1/classes/BeforeSaveRevert/${obj.id}`,
      headers: {
        'X-Parse-Application-Id': 'test',
        'X-Parse-REST-API-Key': 'rest',
        'Content-Type': 'application/json',
      },
      body: {
        'field.sub': { __op: 'Delete' },
        'field.other': { __op: 'Increment', amount: 1 },
        count: { __op: 'Increment', amount: 1 },
      },
    }).catch(error => error);

    expect(response.status).toBe(200);
    expect(response.data['field.sub']).toBe('original');
    expect(afterSave).toHaveBeenCalledTimes(1);
    if (afterSave.calls.count()) {
      const { object, original } = afterSave.calls.first().args[0];
      expect(object.get('field')).toEqual({ sub: 'original', other: 2 });
      expect(object.get('count')).toBe(1);
      expect(original.get('field')).toEqual({ sub: 'original', other: 1 });
    }
    await obj.fetch();
    expect(obj.get('field')).toEqual({ sub: 'original', other: 2 });
    expect(obj.get('count')).toBe(1);
  });

  describe('before save reverts dot notation operations', () => {
    let liveQueryClient;

    afterEach(async () => {
      await liveQueryClient?.close();
      liveQueryClient = undefined;
    });

    const putObject = (className, objectId, body) =>
      request({
        method: 'PUT',
        url: `http://localhost:8378/1/classes/${className}/${objectId}`,
        headers: {
          'X-Parse-Application-Id': 'test',
          'X-Parse-REST-API-Key': 'rest',
          'Content-Type': 'application/json',
        },
        body,
      }).catch(error => error);

    for (const withAfterSave of [false, true]) {
      for (const change of ['replace', 'remove child', 'unset']) {
        it(`preserves a beforeSave parent ${change} with afterSave=${withAfterSave}`, async () => {
          const original = { sub: 'original', other: 1 };
          const replacement = change === 'replace' ? { sub: 'replacement', other: 2 } : { other: 2 };
          const expected = change === 'unset' ? undefined : replacement;
          const obj = await new Parse.Object('BeforeSaveRevert').save({ field: { ...original }, count: 0 });
          Parse.Cloud.beforeSave('BeforeSaveRevert', ({ object }) => {
            object.revert('field.sub');
            if (change === 'unset') {
              object.unset('field');
            } else {
              object.set('field', replacement);
            }
          });
          const afterSave = jasmine.createSpy('afterSave');
          if (withAfterSave) {
            Parse.Cloud.afterSave('BeforeSaveRevert', afterSave);
          }

          obj.unset('field.sub');
          obj.increment('count');
          await obj.save();

          expect(obj.get('field')).toEqual(expected);
          expect(obj.get('count')).toBe(1);
          if (withAfterSave) {
            expect(afterSave).toHaveBeenCalledTimes(1);
            const { object, original: originalObject } = afterSave.calls.first().args[0];
            expect(object.get('field')).toEqual(expected);
            expect(originalObject.get('field')).toEqual(original);
          }
          await obj.fetch();
          expect(obj.get('field')).toEqual(expected);
          expect(obj.get('count')).toBe(1);
        });
      }
    }

    for (const change of ['replace', 'remove child', 'unset']) {
      for (const transport of ['SDK', 'REST']) {
        it(`preserves an afterSave parent ${change} in the ${transport} response`, async () => {
          const original = { sub: 'response-secret', other: 1 };
          const replacement = change === 'replace' ? { sub: 'redacted', other: 1 } : { other: 1 };
          const expected = change === 'unset' ? undefined : replacement;
          const obj = await new Parse.Object('BeforeSaveRevert').save({ field: { ...original }, count: 0 });
          Parse.Cloud.beforeSave('BeforeSaveRevert', ({ object }) => {
            object.revert('field.sub');
          });
          Parse.Cloud.afterSave('BeforeSaveRevert', ({ object }) => {
            expect(object.get('field')).toEqual(original);
            if (change === 'unset') {
              object.unset('field');
            } else {
              object.set('field', replacement);
            }
          });

          if (transport === 'SDK') {
            obj.unset('field.sub');
            obj.increment('count');
            await obj.save();
            expect(obj.get('field')).toEqual(expected);
            expect(obj.get('count')).toBe(1);
          } else {
            const response = await putObject('BeforeSaveRevert', obj.id, {
              'field.sub': { __op: 'Delete' },
              count: { __op: 'Increment', amount: 1 },
            });
            expect(response.status).toBe(200);
            expect(JSON.stringify(response.data)).not.toContain('response-secret');
            expect(response.data.field).toEqual(expected || { __op: 'Delete' });
          }
          await obj.fetch();
          expect(obj.get('field')).toEqual(original);
          expect(obj.get('count')).toBe(1);
        });
      }
    }

    for (const returned of ['request object', 'clone']) {
      it(`preserves an afterSave parent replacement in a returned ${returned}`, async () => {
        const original = { sub: 'response-secret', other: 1 };
        const obj = await new Parse.Object('BeforeSaveRevert').save({ field: { ...original }, count: 0 });
        Parse.Cloud.beforeSave('BeforeSaveRevert', ({ object }) => {
          object.revert('field.sub');
        });
        Parse.Cloud.afterSave('BeforeSaveRevert', ({ object }) => {
          const result = returned === 'clone' ? object.clone() : object;
          result.set('field', 'redacted');
          return result;
        });

        const response = await putObject('BeforeSaveRevert', obj.id, {
          'field.sub': { __op: 'Delete' },
          count: { __op: 'Increment', amount: 1 },
        });
        expect(response.status).toBe(200);
        expect(JSON.stringify(response.data)).not.toContain('response-secret');

        obj.unset('field.sub');
        obj.increment('count');
        await obj.save();
        expect(obj.get('field')).toBe('redacted');
        expect(obj.get('count')).toBe(2);
        await obj.fetch();
        expect(obj.get('field')).toEqual(original);
      });
    }

    it('restores a reverted dot notation key when afterSave returns an object without the field', async () => {
      const obj = await new Parse.Object('BeforeSaveRevert').save({
        field: { sub: 'stored', other: 1 },
        count: 0,
      });
      Parse.Cloud.beforeSave('BeforeSaveRevert', ({ object }) => {
        object.revert('field.sub');
      });
      Parse.Cloud.afterSave('BeforeSaveRevert', ({ object }) =>
        new Parse.Query('BeforeSaveRevert').select('count').get(object.id, { useMasterKey: true })
      );

      obj.unset('field.sub');
      obj.increment('count');
      await obj.save();
      expect(obj.get('field')).toEqual({ sub: 'stored', other: 1 });

      obj.increment('count');
      await obj.save();
      await obj.fetch();
      expect(obj.get('field')).toEqual({ sub: 'stored', other: 1 });
      expect(obj.get('count')).toBe(2);
    });

    for (const change of ['replace', 'unset']) {
      it(`preserves a beforeSave intermediate parent ${change}`, async () => {
        const obj = await new Parse.Object('BeforeSaveRevert').save({
          field: { nested: { sub: 'original', other: 1 }, sibling: 'unchanged' },
        });
        Parse.Cloud.beforeSave('BeforeSaveRevert', ({ object }) => {
          object.revert('field.nested.sub');
          if (change === 'unset') {
            object.unset('field.nested');
          } else {
            object.set('field.nested', { sub: 'replacement', other: 2 });
          }
        });
        const afterSave = jasmine.createSpy('afterSave');
        Parse.Cloud.afterSave('BeforeSaveRevert', afterSave);
        obj.unset('field.nested.sub');
        await obj.save();

        const expected = { sibling: 'unchanged' };
        if (change !== 'unset') {
          expected.nested = { sub: 'replacement', other: 2 };
        }
        expect(obj.get('field')).toEqual(expected);
        expect(afterSave).toHaveBeenCalledTimes(1);
        expect(afterSave.calls.first().args[0].object.get('field')).toEqual(expected);
        await obj.fetch();
        expect(obj.get('field')).toEqual(expected);
      });
    }

    // Postgres stores an op on a dot notation key literally
    for (const withAfterSave of [false, true]) {
      it_only_db('mongo')(`preserves a computed beforeSave ancestor with afterSave=${withAfterSave}`, async () => {
        const obj = await new Parse.Object('BeforeSaveRevert').save({
          field: { nested: [{ sub: 'original' }], sibling: 'unchanged' },
        });
        Parse.Cloud.beforeSave('BeforeSaveRevert', ({ object }) => {
          object.revert('field.nested.0.sub');
          object.add('field.nested', { sub: 'added' });
        });
        const afterSave = jasmine.createSpy('afterSave');
        if (withAfterSave) {
          Parse.Cloud.afterSave('BeforeSaveRevert', afterSave);
        }
        obj.unset('field.nested.0.sub');
        await obj.save();

        const expected = { nested: [{ sub: 'original' }, { sub: 'added' }], sibling: 'unchanged' };
        expect(obj.get('field')).toEqual(expected);
        if (withAfterSave) {
          expect(afterSave).toHaveBeenCalledTimes(1);
          expect(afterSave.calls.first().args[0].object.get('field')).toEqual(expected);
        }
        await obj.fetch();
        expect(obj.get('field')).toEqual(expected);
      });
    }

    for (const change of ['unset child', 'unset intermediate parent', 'null', 'pointer']) {
      it(`preserves an afterSave ${change} with multiple reverted children`, async () => {
        const original = { nested: { a: 'secret-a', b: 'secret-b' }, sibling: 'unchanged' };
        const obj = await new Parse.Object('BeforeSaveRevert').save({ field: structuredClone(original) });
        const pointer = change === 'pointer' ? await new Parse.Object('Target').save() : undefined;
        Parse.Cloud.beforeSave('BeforeSaveRevert', ({ object }) => {
          object.revert('field.nested.a', 'field.nested.b');
        });
        Parse.Cloud.afterSave('BeforeSaveRevert', ({ object }) => {
          if (change === 'unset child') {
            object.unset('field.nested.a');
          } else if (change === 'unset intermediate parent') {
            object.unset('field.nested');
          } else {
            object.set('field', pointer || null);
          }
        });
        obj.unset('field.nested.a');
        obj.unset('field.nested.b');
        await obj.save();

        if (change === 'unset child') {
          expect(obj.get('field')).toEqual({ nested: { b: 'secret-b' }, sibling: 'unchanged' });
        } else if (change === 'unset intermediate parent') {
          expect(obj.get('field')).toEqual({ sibling: 'unchanged' });
        } else if (change === 'pointer') {
          expect(obj.get('field').id).toBe(pointer.id);
          expect(obj.get('field').className).toBe('Target');
        } else {
          expect(obj.get('field')).toBeNull();
        }
        await obj.fetch();
        expect(obj.get('field')).toEqual(original);
      });
    }

    const cases = [
      { name: 'Delete on a string', value: 'original', op: { __op: 'Delete' } },
      { name: 'Delete on zero', value: 0, op: { __op: 'Delete' } },
      { name: 'Delete on false', value: false, op: { __op: 'Delete' } },
      { name: 'Delete on null', value: null, op: { __op: 'Delete' } },
      { name: 'Delete on an object', value: { nested: 'original' }, op: { __op: 'Delete' } },
      { name: 'Increment', value: 5, op: { __op: 'Increment', amount: 1 } },
      { name: 'Add', value: ['original'], op: { __op: 'Add', objects: ['new'] } },
      { name: 'AddUnique', value: ['original'], op: { __op: 'AddUnique', objects: ['new'] } },
      { name: 'Remove', value: ['original'], op: { __op: 'Remove', objects: ['original'] } },
      { name: 'Increment on a missing field', op: { __op: 'Increment', amount: 1 } },
    ];

    for (const { name, value, op } of cases) {
      it(`restores the SDK and afterSave object for ${name}`, async () => {
        const field = { other: 'unchanged' };
        if (value !== undefined) {
          field.sub = value;
        }
        const obj = await new Parse.Object('BeforeSaveRevert').save({ field });
        Parse.Cloud.beforeSave('BeforeSaveRevert', ({ object }) => {
          object.revert('field.sub');
        });
        const afterSave = jasmine.createSpy('afterSave');
        Parse.Cloud.afterSave('BeforeSaveRevert', afterSave);

        obj.set('field.sub', op);
        await obj.save();

        expect(obj.get('field')).toEqual(field);
        expect(afterSave).toHaveBeenCalledTimes(1);
        expect(afterSave.calls.first().args[0].object.get('field')).toEqual(field);
        await obj.fetch();
        expect(obj.get('field')).toEqual(field);
      });
    }

    it('restores a deeply nested field without an afterSave trigger', async () => {
      const field = { nested: { sub: 5, other: 'unchanged' } };
      const obj = await new Parse.Object('BeforeSaveRevert').save({ field });
      Parse.Cloud.beforeSave('BeforeSaveRevert', ({ object }) => {
        object.revert('field.nested.sub');
      });

      obj.increment('field.nested.sub');
      await obj.save();

      expect(obj.get('field')).toEqual(field);
      await obj.fetch();
      expect(obj.get('field')).toEqual(field);
    });

    it('reverts all operations on a new object', async () => {
      Parse.Cloud.beforeSave('BeforeSaveRevert', ({ object }) => {
        object.revert();
      });
      const afterSave = jasmine.createSpy('afterSave');
      Parse.Cloud.afterSave('BeforeSaveRevert', afterSave);
      const obj = new Parse.Object('BeforeSaveRevert');
      obj.increment('field.sub');
      obj.increment('count');
      await obj.save();

      expect(obj.get('field')).toBeUndefined();
      expect(obj.get('count')).toBeUndefined();
      expect(afterSave).toHaveBeenCalledTimes(1);
      expect(afterSave.calls.first().args[0].object.get('field')).toBeUndefined();
      await obj.fetch();
      expect(obj.get('field')).toBeUndefined();
      expect(obj.get('count')).toBeUndefined();
    });

    it('reverts a dot notation operation on an installation pointer', async () => {
      const pointer = await new Parse.Object('Target').save();
      const obj = await new Parse.Object('_Installation').save({
        deviceType: 'ios',
        deviceToken: '11433856eed2f1285fb3aa11136718c1198ed5647875096952c66bf8cb976306',
        field: pointer,
      });
      Parse.Cloud.beforeSave('_Installation', ({ object }) => {
        object.revert('field.sub');
      });
      const afterSave = jasmine.createSpy('afterSave');
      Parse.Cloud.afterSave('_Installation', afterSave);

      const response = await putObject('_Installation', obj.id, { 'field.sub': { __op: 'Delete' } });

      expect(response.status).toBe(200);
      expect(response.data['field.sub']).toEqual({ __op: 'Delete' });
      expect(afterSave).toHaveBeenCalledTimes(1);
      expect(afterSave.calls.first().args[0].object.get('field').id).toBe(pointer.id);
      await obj.fetch({ useMasterKey: true });
      expect(obj.get('field').id).toBe(pointer.id);
    });

    it('reverts an ACL change on an object without an ACL', async () => {
      const obj = await new Parse.Object('BeforeSaveRevert').save({ count: 0 });
      Parse.Cloud.beforeSave('BeforeSaveRevert', ({ object }) => {
        object.revert('ACL');
      });

      obj.setACL(new Parse.ACL({ '*': { read: true, write: true } }));
      obj.increment('count');
      await obj.save();
      expect(obj.get('count')).toBe(1);

      const response = await putObject('BeforeSaveRevert', obj.id, {
        ACL: { '*': { read: true } },
        count: { __op: 'Increment', amount: 1 },
      });
      expect(response.status).toBe(200);
      expect(response.data.ACL).toBeUndefined();
      await obj.fetch();
      expect(obj.getACL()).toBeNull();
      expect(obj.get('count')).toBe(2);
    });

    for (const { name, className, create, withAfterSave } of [
      { name: 'a create', className: 'BeforeSaveRevert', create: true, withAfterSave: false },
      { name: 'a create with afterSave', className: 'BeforeSaveRevert', create: true, withAfterSave: true },
      { name: 'an update with afterSave', className: 'BeforeSaveRevert', create: false, withAfterSave: true },
      { name: 'an update with LiveQuery', className: 'TestObject', create: false, withAfterSave: false },
    ]) {
      it(`reverts an ACL change without a stored ACL on ${name}`, async () => {
        const obj = create
          ? new Parse.Object(className)
          : await new Parse.Object(className).save({ count: 0 });
        Parse.Cloud.beforeSave(className, ({ object }) => {
          object.revert('ACL');
        });
        const afterSave = jasmine.createSpy('afterSave');
        if (withAfterSave) {
          Parse.Cloud.afterSave(className, afterSave);
        }

        obj.setACL(new Parse.ACL({ '*': { read: true, write: true } }));
        obj.increment('count');
        await obj.save();

        expect(obj.get('count')).toBe(1);
        expect(afterSave).toHaveBeenCalledTimes(withAfterSave ? 1 : 0);
        const stored = await new Parse.Query(className).get(obj.id, { useMasterKey: true });
        expect(stored.getACL()).toBeNull();
        expect(stored.get('count')).toBe(1);
      });
    }

    it('reverts a dot notation ACL operation on a new object', async () => {
      Parse.Cloud.beforeSave('BeforeSaveRevert', ({ object }) => {
        object.revert('ACL.role');
      });
      const afterSave = jasmine.createSpy('afterSave');
      Parse.Cloud.afterSave('BeforeSaveRevert', afterSave);

      const response = await request({
        method: 'POST',
        url: 'http://localhost:8378/1/classes/BeforeSaveRevert',
        headers: {
          'X-Parse-Application-Id': 'test',
          'X-Parse-REST-API-Key': 'rest',
          'Content-Type': 'application/json',
        },
        body: { 'ACL.role': { __op: 'Delete' }, count: 1 },
      }).catch(error => error);

      expect(response.status).toBe(201);
      expect(response.data.ACL).toBeUndefined();
      expect(afterSave).toHaveBeenCalledTimes(1);
    });

    it('reverts a dot notation ACL operation without a stored ACL', async () => {
      const obj = await new Parse.Object('BeforeSaveRevert').save({ count: 0 });
      Parse.Cloud.beforeSave('BeforeSaveRevert', ({ object }) => {
        object.revert('ACL.role');
      });
      const afterSave = jasmine.createSpy('afterSave');
      Parse.Cloud.afterSave('BeforeSaveRevert', afterSave);

      const response = await putObject('BeforeSaveRevert', obj.id, {
        'ACL.role': { __op: 'Delete' },
        count: { __op: 'Increment', amount: 1 },
      });

      expect(response.status).toBe(200);
      expect(response.data.ACL).toBeUndefined();
      expect(afterSave).toHaveBeenCalledTimes(1);
      await obj.fetch();
      expect(obj.getACL()).toBeNull();
      expect(obj.get('count')).toBe(1);
    });

    // Postgres returns a null field as undefined
    it_only_db('mongo')('reverts a dot notation operation beneath a null parent', async () => {
      const obj = await new Parse.Object('BeforeSaveRevert').save({ field: null, count: 0 });
      Parse.Cloud.beforeSave('BeforeSaveRevert', ({ object }) => {
        object.revert('field.sub');
      });
      const afterSave = jasmine.createSpy('afterSave');
      Parse.Cloud.afterSave('BeforeSaveRevert', afterSave);

      const response = await putObject('BeforeSaveRevert', obj.id, {
        'field.sub': { __op: 'Delete' },
        count: { __op: 'Increment', amount: 1 },
      });

      expect(response.status).toBe(200);
      expect(afterSave).toHaveBeenCalledTimes(1);
      expect(afterSave.calls.first().args[0].object.get('field')).toBeNull();
      await obj.fetch();
      expect(obj.get('field')).toBeNull();
      expect(obj.get('count')).toBe(1);
    });

    for (const { parent, field, key } of [
      { parent: 'string', field: 'original', key: 'sub' },
      { parent: 'object', field: { sub: 'original' }, key: 'toString' },
    ]) {
      it(`reverts a dot notation operation on a built-in ${parent} property name`, async () => {
        const obj = await new Parse.Object('BeforeSaveRevert').save({ field, count: 0 });
        Parse.Cloud.beforeSave('BeforeSaveRevert', ({ object }) => {
          object.revert(`field.${key}`);
        });
        const afterSave = jasmine.createSpy('afterSave');
        Parse.Cloud.afterSave('BeforeSaveRevert', afterSave);

        const response = await putObject('BeforeSaveRevert', obj.id, {
          [`field.${key}`]: { __op: 'Delete' },
          count: { __op: 'Increment', amount: 1 },
        });

        expect(response.status).toBe(200);
        expect(afterSave).toHaveBeenCalledTimes(1);
        expect(afterSave.calls.first().args[0].object.get('field')).toEqual(field);
        await obj.fetch();
        expect(obj.get('field')).toEqual(field);
        expect(obj.get('count')).toBe(1);
      });
    }

    it('does not create a missing parent when reverting a dot notation operation', async () => {
      const obj = await new Parse.Object('BeforeSaveRevert').save({ other: { x: 1 }, count: 0 });
      Parse.Cloud.beforeSave('BeforeSaveRevert', ({ object }) => {
        object.revert('field.sub', 'other.a.b');
      });
      const afterSave = jasmine.createSpy('afterSave');
      Parse.Cloud.afterSave('BeforeSaveRevert', afterSave);

      obj.increment('field.sub');
      obj.increment('other.a.b');
      obj.increment('count');
      await obj.save();

      expect(obj.get('field')).toBeUndefined();
      expect(obj.get('other')).toEqual({ x: 1 });
      expect(afterSave).toHaveBeenCalledTimes(1);
      const { object } = afterSave.calls.first().args[0];
      expect(object.get('field')).toBeUndefined();
      expect(object.get('other')).toEqual({ x: 1 });
      await obj.fetch();
      expect(obj.get('field')).toBeUndefined();
      expect(obj.get('other')).toEqual({ x: 1 });
      expect(obj.get('count')).toBe(1);
    });

    it('reverts a dot notation operation beneath a parent that another key creates', async () => {
      const obj = await new Parse.Object('BeforeSaveRevert').save({ prefs: { x: 1 } });
      Parse.Cloud.beforeSave('BeforeSaveRevert', ({ object }) => {
        object.revert('prefs.a.c');
      });

      obj.increment('prefs.a.c');
      obj.set('prefs.a.d', null);
      await obj.save();

      expect(obj.get('prefs')).toEqual({ x: 1, a: { d: null } });
      await obj.fetch();
      expect(obj.get('prefs')).toEqual({ x: 1, a: { d: null } });
    });

    it('reverts dot notation operations beneath a missing parent beside a null sibling', async () => {
      await new Parse.Object('BeforeSaveRevert').save({ prefs: { z: 1 } });
      const obj = await new Parse.Object('BeforeSaveRevert').save({ count: 0 });
      Parse.Cloud.beforeSave('BeforeSaveRevert', ({ object }) => {
        object.revert('prefs.a', 'prefs.c.d');
      });

      obj.increment('prefs.a');
      obj.increment('prefs.c.d');
      obj.set('prefs.b', null);
      await obj.save();

      expect(obj.get('prefs')).toEqual({ b: null });
      await obj.fetch();
      expect(obj.get('prefs')).toEqual({ b: null });
    });

    it('does not create an intermediate object for nested reverted keys', async () => {
      const obj = await new Parse.Object('BeforeSaveRevert').save({ field: { a: { x: 1 } } });
      Parse.Cloud.beforeSave('BeforeSaveRevert', ({ object }) => {
        object.revert();
      });
      const afterSave = jasmine.createSpy('afterSave');
      Parse.Cloud.afterSave('BeforeSaveRevert', afterSave);

      obj.unset('field.a');
      obj.increment('field.a.c.d');
      await obj.save();

      expect(obj.get('field')).toEqual({ a: { x: 1 } });
      expect(afterSave).toHaveBeenCalledTimes(1);
      expect(afterSave.calls.first().args[0].object.get('field')).toEqual({ a: { x: 1 } });
      await obj.fetch();
      expect(obj.get('field')).toEqual({ a: { x: 1 } });
    });

    it('restores a reverted index beneath an unchanged computed ancestor', async () => {
      const obj = await new Parse.Object('BeforeSaveRevert').save({ field: [{ sub: 'a' }] });
      Parse.Cloud.beforeSave('BeforeSaveRevert', ({ object }) => {
        object.revert('field.0.sub');
        object.addUnique('field', { sub: 'a' });
      });

      obj.unset('field.0.sub');
      await obj.save();
      expect(obj.get('field')).toEqual([{ sub: 'a' }]);

      obj.set('count', 1);
      await obj.save();
      await obj.fetch();
      expect(obj.get('field')).toEqual([{ sub: 'a' }]);
    });

    it('reverts a dot notation operation beside a computed operation that creates the parent', async () => {
      await new Parse.Object('BeforeSaveRevert').save({ field: { seed: 1 } });
      const obj = await new Parse.Object('BeforeSaveRevert').save({ count: 0 });
      Parse.Cloud.beforeSave('BeforeSaveRevert', ({ object }) => {
        object.revert('field.b');
      });

      obj.increment('field.a');
      obj.increment('field.b');
      await obj.save();

      expect(obj.get('field')).toEqual({ a: 1 });
      await obj.fetch();
      expect(obj.get('field')).toEqual({ a: 1 });
    });

    it('reverts a dot notation operation on a missing array index', async () => {
      const obj = await new Parse.Object('BeforeSaveRevert').save({ field: [{ sub: 'x' }], count: 0 });
      Parse.Cloud.beforeSave('BeforeSaveRevert', ({ object }) => {
        object.revert('field.1.sub');
      });

      obj.unset('field.1.sub');
      await obj.save();
      expect(obj.get('field')).toEqual([{ sub: 'x' }]);

      obj.increment('count');
      await obj.save();
      await obj.fetch();
      expect(obj.get('field')).toEqual([{ sub: 'x' }]);
      expect(obj.get('count')).toBe(1);
    });

    it('reverts an operation on a field missing from the stored object', async () => {
      const obj = await new Parse.Object('BeforeSaveRevert').save({ count: 0 });
      Parse.Cloud.beforeSave('BeforeSaveRevert', ({ object }) => {
        object.revert('missing');
      });

      obj.increment('missing');
      obj.increment('count');
      await obj.save();

      expect(obj.get('missing')).toBeUndefined();
      expect(obj.get('count')).toBe(1);
      await obj.fetch();
      expect(obj.get('missing')).toBeUndefined();
    });

    // Postgres returns a null field as undefined
    it_only_db('mongo')('preserves a beforeSave parent set to null', async () => {
      const obj = await new Parse.Object('BeforeSaveRevert').save({ field: { sub: 'original' }, count: 0 });
      Parse.Cloud.beforeSave('BeforeSaveRevert', ({ object }) => {
        object.revert('field.sub');
        object.set('field', null);
      });
      const afterSave = jasmine.createSpy('afterSave');
      Parse.Cloud.afterSave('BeforeSaveRevert', afterSave);

      obj.unset('field.sub');
      obj.increment('count');
      await obj.save();

      expect(obj.get('field')).toBeNull();
      expect(afterSave).toHaveBeenCalledTimes(1);
      expect(afterSave.calls.first().args[0].object.get('field')).toBeNull();
      await obj.fetch();
      expect(obj.get('field')).toBeNull();
      expect(obj.get('count')).toBe(1);
    });

    it('delivers a LiveQuery update without an afterSave trigger', async () => {
      const obj = await new TestObject().save({ field: { sub: 'original' }, count: 0 });
      Parse.Cloud.beforeSave('TestObject', ({ object }) => {
        object.revert('field.sub');
      });
      liveQueryClient = await Parse.CoreManager.getLiveQueryController().getDefaultLiveQueryClient();
      const subscription = await new Parse.Query('TestObject').equalTo('objectId', obj.id).subscribe();
      const update = new Promise(resolve => subscription.on('update', resolve));
      obj.unset('field.sub');
      obj.increment('count');
      await obj.save();

      const updatedObject = await update;
      expect(updatedObject.get('field')).toEqual({ sub: 'original' });
      expect(updatedObject.get('count')).toBe(1);
      expect(obj.get('field')).toEqual({ sub: 'original' });
    });

    it('delivers a LiveQuery update with the beforeSave parent replacement', async () => {
      const obj = await new TestObject().save({ field: { sub: 'original' }, count: 0 });
      const replacement = { sub: 'replacement' };
      Parse.Cloud.beforeSave('TestObject', ({ object }) => {
        object.revert('field.sub');
        object.set('field', replacement);
      });
      liveQueryClient = await Parse.CoreManager.getLiveQueryController().getDefaultLiveQueryClient();
      const subscription = await new Parse.Query('TestObject').equalTo('objectId', obj.id).subscribe();
      const update = new Promise(resolve => subscription.on('update', resolve));
      obj.unset('field.sub');
      obj.increment('count');
      await obj.save();

      const updatedObject = await update;
      expect(updatedObject.get('field')).toEqual(replacement);
      expect(updatedObject.get('count')).toBe(1);
      expect(obj.get('field')).toEqual(replacement);
      await obj.fetch();
      expect(obj.get('field')).toEqual(replacement);
    });
  });

  describe('dot notation values with triggers', () => {
    let liveQueryClient;

    afterEach(async () => {
      await liveQueryClient?.close();
      liveQueryClient = undefined;
    });

    for (const trigger of ['beforeSave', 'afterSave']) {
      it(`saves a dot notation null in ${trigger}`, async () => {
        const obj = await new Parse.Object('DotNotationNull').save({
          field: { sub: 'original', other: 1 },
          count: 0,
        });
        const hook = jasmine.createSpy(trigger);
        Parse.Cloud[trigger]('DotNotationNull', hook);

        obj.set('field.sub', null);
        obj.increment('count');
        await obj.save();

        expect(hook).toHaveBeenCalledTimes(1);
        expect(hook.calls.first().args[0].object.get('field')).toEqual({ sub: null, other: 1 });
        await obj.fetch();
        expect(obj.get('field')).toEqual({ sub: null, other: 1 });
        expect(obj.get('count')).toBe(1);
      });
    }

    // Postgres replaces the intermediate object of a deep dot notation set
    it_only_db('mongo')('saves a nested dot notation null with a beforeSave trigger', async () => {
      const obj = await new Parse.Object('DotNotationNull').save({
        field: { nested: { sub: 'original', other: 1 } },
      });
      Parse.Cloud.beforeSave('DotNotationNull', () => {});

      obj.set('field.nested.sub', null);
      await obj.save();

      await obj.fetch();
      expect(obj.get('field')).toEqual({ nested: { sub: null, other: 1 } });
    });

    for (const { name, op, expected, trigger } of [
      { name: 'null', op: null, expected: null, trigger: 'afterSave' },
      { name: 'an increment', op: { __op: 'Increment', amount: 1 }, expected: 2, trigger: 'afterSave' },
      { name: 'null', op: null, expected: null, trigger: 'beforeSave' },
      { name: 'an increment', op: { __op: 'Increment', amount: 1 }, expected: 2, trigger: 'beforeSave' },
    ]) {
      it(`saves ${name} on a dot notation sub-key with a hyphen in ${trigger}`, async () => {
        const obj = await new Parse.Object('DotNotationNull').save({ field: { 'a-b': 1, other: 1 } });
        const hook = jasmine.createSpy(trigger);
        Parse.Cloud[trigger]('DotNotationNull', hook);

        const response = await request({
          method: 'PUT',
          url: `http://localhost:8378/1/classes/DotNotationNull/${obj.id}`,
          headers: {
            'X-Parse-Application-Id': 'test',
            'X-Parse-REST-API-Key': 'rest',
            'Content-Type': 'application/json',
          },
          body: { 'field.a-b': op },
        }).catch(error => error);

        expect(response.status).toBe(200);
        expect(hook).toHaveBeenCalledTimes(1);
        expect(hook.calls.first().args[0].object.get('field')).toEqual({ 'a-b': expected, other: 1 });
        await obj.fetch();
        expect(obj.get('field')).toEqual({ 'a-b': expected, other: 1 });
      });
    }

    it('reverts a dot notation null in beforeSave', async () => {
      const obj = await new Parse.Object('DotNotationNull').save({ field: { sub: 'original', other: 1 } });
      Parse.Cloud.beforeSave('DotNotationNull', ({ object }) => {
        object.revert('field.sub');
      });

      obj.set('field.sub', null);
      await obj.save();

      expect(obj.get('field')).toEqual({ sub: 'original', other: 1 });
      await obj.fetch();
      expect(obj.get('field')).toEqual({ sub: 'original', other: 1 });
    });

    it('saves a dot notation key that beforeSave sets to undefined with an afterSave trigger', async () => {
      const obj = await new Parse.Object('DotNotationNull').save({ field: { sub: 'original' }, count: 0 });
      Parse.Cloud.beforeSave('DotNotationNull', ({ object }) => {
        object.set('field.sub', undefined);
      });
      const afterSave = jasmine.createSpy('afterSave');
      Parse.Cloud.afterSave('DotNotationNull', afterSave);

      obj.increment('count');
      await obj.save();

      expect(afterSave).toHaveBeenCalledTimes(1);
      await obj.fetch();
      expect(obj.get('count')).toBe(1);
    });

    it('delivers a LiveQuery update for a dot notation null', async () => {
      const obj = await new TestObject().save({ field: { sub: 'original', other: 1 } });
      liveQueryClient = await Parse.CoreManager.getLiveQueryController().getDefaultLiveQueryClient();
      const subscription = await new Parse.Query('TestObject').equalTo('objectId', obj.id).subscribe();
      const update = new Promise(resolve => subscription.on('update', resolve));
      obj.set('field.sub', null);
      await obj.save();

      const updatedObject = await update;
      expect(updatedObject.get('field')).toEqual({ sub: null, other: 1 });
    });
  });

  it('create role with name and ACL and a beforeSave', async () => {
    Parse.Cloud.beforeSave(Parse.Role, ({ object }) => {
      return object;
    });

    const obj = new Parse.Role('TestRole', new Parse.ACL({ '*': { read: true, write: true } }));
    await obj.save();

    expect(obj.getACL()).toEqual(new Parse.ACL({ '*': { read: true, write: true } }));
    expect(obj.get('name')).toEqual('TestRole');
    await obj.fetch();

    expect(obj.getACL()).toEqual(new Parse.ACL({ '*': { read: true, write: true } }));
    expect(obj.get('name')).toEqual('TestRole');
  });

  it('can unset in afterSave', async () => {
    Parse.Cloud.beforeSave('TestObject', ({ object }) => {
      if (!object.existed()) {
        object.set('secret', true);
        return object;
      }
      object.revert('secret');
    });

    Parse.Cloud.afterSave('TestObject', ({ object }) => {
      object.unset('secret');
    });

    Parse.Cloud.beforeFind(
      'TestObject',
      ({ query }) => {
        query.exclude('secret');
      },
      {
        skipWithMasterKey: true,
      }
    );

    const obj = new TestObject();
    await obj.save();
    expect(obj.get('secret')).toBeUndefined();
    await obj.fetch();
    expect(obj.get('secret')).toBeUndefined();
    await obj.fetch({ useMasterKey: true });
    expect(obj.get('secret')).toBe(true);
  });

  it('can unset a reverted field in afterSave on update', async () => {
    const obj = await new TestObject().save({ secret: 'stored' });
    Parse.Cloud.beforeSave('TestObject', ({ object }) => {
      object.revert('secret');
    });
    Parse.Cloud.afterSave('TestObject', ({ object }) => {
      object.unset('secret');
    });
    const response = await request({
      method: 'PUT',
      url: `http://localhost:8378/1/classes/TestObject/${obj.id}`,
      headers: {
        'X-Parse-Application-Id': 'test',
        'X-Parse-REST-API-Key': 'rest',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ secret: 'new' }),
    });
    expect(response.data.secret).toBeUndefined();
    await obj.fetch();
    expect(obj.get('secret')).toBe('stored');
  });

  it('should revert in beforeSave', async () => {
    Parse.Cloud.beforeSave('MyObject', ({ object }) => {
      if (!object.existed()) {
        object.set('count', 0);
        return object;
      }
      object.revert('count');
      return object;
    });
    const obj = await new Parse.Object('MyObject').save();
    expect(obj.get('count')).toBe(0);
    obj.set('count', 10);
    await obj.save();
    expect(obj.get('count')).toBe(0);
    await obj.fetch();
    expect(obj.get('count')).toBe(0);
  });

  it('pointer should not be cleared by triggers', async () => {
    Parse.Cloud.afterSave('MyObject', () => { });
    const foo = await new Parse.Object('Test', { foo: 'bar' }).save();
    const obj = await new Parse.Object('MyObject', { foo }).save();
    const foo2 = obj.get('foo');
    expect(foo2.get('foo')).toBe('bar');
  });

  it('can set a pointer in triggers', async () => {
    Parse.Cloud.beforeSave('MyObject', () => { });
    Parse.Cloud.afterSave(
      'MyObject',
      async ({ object }) => {
        const foo = await new Parse.Object('Test', { foo: 'bar' }).save();
        object.set({ foo });
        await object.save(null, { useMasterKey: true });
      },
      {
        skipWithMasterKey: true,
      }
    );
    const obj = await new Parse.Object('MyObject').save();
    const foo2 = obj.get('foo');
    expect(foo2.get('foo')).toBe('bar');
  });

  it('beforeSave should not sanitize database', async done => {
    const { adapter } = Config.get(Parse.applicationId).database;
    const spy = spyOn(adapter, 'findOneAndUpdate').and.callThrough();
    spy.calls.saveArgumentsByValue();

    let count = 0;
    Parse.Cloud.beforeSave('CloudIncrementNested', req => {
      count += 1;
      req.object.set('foo', 'baz');
      expect(typeof req.object.get('objectField').number).toBe('number');
    });

    Parse.Cloud.afterSave('CloudIncrementNested', req => {
      expect(typeof req.object.get('objectField').number).toBe('number');
    });

    const obj = new Parse.Object('CloudIncrementNested');
    obj.set('objectField', { number: 5 });
    obj.set('foo', 'bar');
    await obj.save();

    obj.increment('objectField.number', 10);
    await obj.save();

    const [
      ,
      ,
      ,
      /* className */ /* schema */ /* query */ update,
    ] = adapter.findOneAndUpdate.calls.first().args;
    expect(update).toEqual({
      'objectField.number': { __op: 'Increment', amount: 10 },
      foo: 'baz',
      updatedAt: obj.updatedAt.toISOString(),
    });

    count === 2 ? done() : fail();
  });

  /**
   * Verifies that an afterSave hook throwing an exception
   * will not prevent a successful save response from being returned
   */
  it('should succeed on afterSave exception', done => {
    Parse.Cloud.afterSave('AfterSaveTestClass', function () {
      throw 'Exception';
    });
    const AfterSaveTestClass = Parse.Object.extend('AfterSaveTestClass');
    const obj = new AfterSaveTestClass();
    obj.save().then(done, done.fail);
  });

  describe('cloud jobs', () => {
    it('should define a job', done => {
      expect(() => {
        Parse.Cloud.job('myJob', ({ message }) => {
          message('Hello, world!!!');
        });
      }).not.toThrow();

      request({
        method: 'POST',
        url: 'http://localhost:8378/1/jobs/myJob',
        headers: {
          'X-Parse-Application-Id': Parse.applicationId,
          'X-Parse-Master-Key': Parse.masterKey,
        },
      })
        .then(async response => {
          const jobStatusId = response.headers['x-parse-job-status-id'];
          const checkJobStatus = async () => {
            const jobStatus = await getJobStatus(jobStatusId);
            return jobStatus.get('finishedAt') && jobStatus.get('message') === 'Hello, world!!!';
          };
          while (!(await checkJobStatus())) {
            await new Promise(resolve => setTimeout(resolve, 100));
          }
        })
        .then(done)
        .catch(done.fail);
    });

    it('should not run without master key', done => {
      expect(() => {
        Parse.Cloud.job('myJob', () => { });
      }).not.toThrow();

      request({
        method: 'POST',
        url: 'http://localhost:8378/1/jobs/myJob',
        headers: {
          'X-Parse-Application-Id': Parse.applicationId,
          'X-Parse-REST-API-Key': 'rest',
        },
      }).then(
        () => {
          fail('Expected to be unauthorized');
          done();
        },
        err => {
          expect(err.status).toBe(403);
          done();
        }
      );
    });

    it('should run with master key', done => {
      expect(() => {
        Parse.Cloud.job('myJob', (req, res) => {
          expect(req.functionName).toBeUndefined();
          expect(req.jobName).toBe('myJob');
          expect(typeof req.jobId).toBe('string');
          expect(typeof req.message).toBe('function');
          expect(typeof res).toBe('undefined');
        });
      }).not.toThrow();

      request({
        method: 'POST',
        url: 'http://localhost:8378/1/jobs/myJob',
        headers: {
          'X-Parse-Application-Id': Parse.applicationId,
          'X-Parse-Master-Key': Parse.masterKey,
        },
      })
        .then(async response => {
          const jobStatusId = response.headers['x-parse-job-status-id'];
          const checkJobStatus = async () => {
            const jobStatus = await getJobStatus(jobStatusId);
            return jobStatus.get('finishedAt');
          };
          while (!(await checkJobStatus())) {
            await new Promise(resolve => setTimeout(resolve, 100));
          }
        })
        .then(done)
        .catch(done.fail);
    });

    it('should run with master key basic auth', done => {
      expect(() => {
        Parse.Cloud.job('myJob', (req, res) => {
          expect(req.functionName).toBeUndefined();
          expect(req.jobName).toBe('myJob');
          expect(typeof req.jobId).toBe('string');
          expect(typeof req.message).toBe('function');
          expect(typeof res).toBe('undefined');
        });
      }).not.toThrow();

      request({
        method: 'POST',
        url: `http://${Parse.applicationId}:${Parse.masterKey}@localhost:8378/1/jobs/myJob`,
      })
        .then(async response => {
          const jobStatusId = response.headers['x-parse-job-status-id'];
          const checkJobStatus = async () => {
            const jobStatus = await getJobStatus(jobStatusId);
            return jobStatus.get('finishedAt');
          };
          while (!(await checkJobStatus())) {
            await new Promise(resolve => setTimeout(resolve, 100));
          }
        })
        .then(done)
        .catch(done.fail);
    });

    it('should set the message / success on the job', done => {
      Parse.Cloud.job('myJob', req => {
        return req
          .message('hello')
          .then(() => {
            return getJobStatus(req.jobId);
          })
          .then(jobStatus => {
            expect(jobStatus.get('message')).toEqual('hello');
            expect(jobStatus.get('status')).toEqual('running');
          });
      });

      request({
        method: 'POST',
        url: 'http://localhost:8378/1/jobs/myJob',
        headers: {
          'X-Parse-Application-Id': Parse.applicationId,
          'X-Parse-Master-Key': Parse.masterKey,
        },
      })
        .then(async response => {
          const jobStatusId = response.headers['x-parse-job-status-id'];
          const checkJobStatus = async () => {
            const jobStatus = await getJobStatus(jobStatusId);
            return (
              jobStatus.get('finishedAt') &&
              jobStatus.get('message') === 'hello' &&
              jobStatus.get('status') === 'succeeded'
            );
          };
          while (!(await checkJobStatus())) {
            await new Promise(resolve => setTimeout(resolve, 100));
          }
        })
        .then(done)
        .catch(done.fail);
    });

    it('should set the failure on the job', done => {
      Parse.Cloud.job('myJob', () => {
        return Promise.reject('Something went wrong');
      });

      request({
        method: 'POST',
        url: 'http://localhost:8378/1/jobs/myJob',
        headers: {
          'X-Parse-Application-Id': Parse.applicationId,
          'X-Parse-Master-Key': Parse.masterKey,
        },
      })
        .then(async response => {
          const jobStatusId = response.headers['x-parse-job-status-id'];
          const checkJobStatus = async () => {
            const jobStatus = await getJobStatus(jobStatusId);
            return (
              jobStatus.get('finishedAt') &&
              jobStatus.get('message') === 'Something went wrong' &&
              jobStatus.get('status') === 'failed'
            );
          };
          while (!(await checkJobStatus())) {
            await new Promise(resolve => setTimeout(resolve, 100));
          }
        })
        .then(done)
        .catch(done.fail);
    });

    it('should set the failure message on the job error', async () => {
      Parse.Cloud.job('myJobError', () => {
        throw new Parse.Error(Parse.Error.OBJECT_NOT_FOUND, 'Something went wrong');
      });
      const job = await Parse.Cloud.startJob('myJobError');
      let jobStatus, status;
      while (status !== 'failed') {
        if (jobStatus) {
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        jobStatus = await Parse.Cloud.getJobStatus(job);
        status = jobStatus.get('status');
      }
      expect(jobStatus.get('message')).toEqual('Something went wrong');
    });

    function getJobStatus(jobId) {
      const q = new Parse.Query('_JobStatus');
      return q.get(jobId, { useMasterKey: true });
    }
  });
});

describe('cloud functions', () => {
  it('Should have request ip', done => {
    Parse.Cloud.define('myFunction', req => {
      expect(req.ip).toBeDefined();
      return 'success';
    });

    Parse.Cloud.run('myFunction', {}).then(() => done());
  });

  it('should have request config', async () => {
    Parse.Cloud.define('myConfigFunction', req => {
      expect(req.config).toBeDefined();
      return 'success';
    });
    await Parse.Cloud.run('myConfigFunction', {});
  });
});

describe('beforeSave hooks', () => {
  it('should have request headers', done => {
    Parse.Cloud.beforeSave('MyObject', req => {
      expect(req.headers).toBeDefined();
    });

    const MyObject = Parse.Object.extend('MyObject');
    const myObject = new MyObject();
    myObject.save().then(() => done());
  });

  it('should have request ip', done => {
    Parse.Cloud.beforeSave('MyObject', req => {
      expect(req.ip).toBeDefined();
    });

    const MyObject = Parse.Object.extend('MyObject');
    const myObject = new MyObject();
    myObject.save().then(() => done());
  });

  it('should have request config', async () => {
    Parse.Cloud.beforeSave('MyObject', req => {
      expect(req.config).toBeDefined();
    });

    const MyObject = Parse.Object.extend('MyObject');
    const myObject = new MyObject();
    await myObject.save();
  });

  it('should respect custom object ids (#6733)', async () => {
    Parse.Cloud.beforeSave('TestObject', req => {
      expect(req.object.id).toEqual('test_6733');
    });

    await reconfigureServer({ allowCustomObjectId: true });

    const req = request({
      // Parse JS SDK does not currently support custom object ids (see #1097), so we do a REST request
      method: 'POST',
      url: 'http://localhost:8378/1/classes/TestObject',
      headers: {
        'X-Parse-Application-Id': 'test',
        'X-Parse-REST-API-Key': 'rest',
      },
      body: {
        objectId: 'test_6733',
        foo: 'bar',
      },
    });

    {
      const res = await req;
      expect(res.data.objectId).toEqual('test_6733');
    }

    const query = new Parse.Query('TestObject');
    query.equalTo('objectId', 'test_6733');
    const res = await query.find();
    expect(res.length).toEqual(1);
    expect(res[0].get('foo')).toEqual('bar');
  });

  it('should have access to plaintext password on signup for password policy enforcement', async () => {
    let receivedPassword;
    Parse.Cloud.beforeSave(Parse.User, req => {
      receivedPassword = req.object.get('password');
    });

    const user = new Parse.User();
    user.setUsername('testuser');
    user.setPassword('securePassword123');
    await user.signUp();

    expect(receivedPassword).toBe('securePassword123');
  });

  it('should have access to plaintext password on password change for password policy enforcement', async () => {
    const user = new Parse.User();
    user.setUsername('testuser');
    user.setPassword('originalPassword');
    await user.signUp();

    let receivedPassword;
    Parse.Cloud.beforeSave(Parse.User, req => {
      receivedPassword = req.object.get('password');
    });

    user.setPassword('newPassword456');
    await user.save(null, { sessionToken: user.getSessionToken() });

    expect(receivedPassword).toBe('newPassword456');
  });

  it('should not expose plaintext password in API response', async () => {
    Parse.Cloud.beforeSave(Parse.User, () => {});

    const user = new Parse.User();
    user.setUsername('testuser');
    user.setPassword('securePassword123');
    const result = await user.signUp();

    expect(result.get('password')).toBeUndefined();
    expect(result.get('_hashed_password')).toBeUndefined();
  });
});

describe('afterSave hooks', () => {
  it('should have request headers', done => {
    Parse.Cloud.afterSave('MyObject', req => {
      expect(req.headers).toBeDefined();
    });

    const MyObject = Parse.Object.extend('MyObject');
    const myObject = new MyObject();
    myObject.save().then(() => done());
  });

  it('should have request ip', done => {
    Parse.Cloud.afterSave('MyObject', req => {
      expect(req.ip).toBeDefined();
    });

    const MyObject = Parse.Object.extend('MyObject');
    const myObject = new MyObject();
    myObject.save().then(() => done());
  });

  it('should have request config', async () => {
    Parse.Cloud.afterSave('MyObject', req => {
      expect(req.config).toBeDefined();
    });

    const MyObject = Parse.Object.extend('MyObject');
    const myObject = new MyObject();
    await myObject.save();
  });

  it('should unset in afterSave', async () => {
    Parse.Cloud.afterSave(
      'MyObject',
      ({ object }) => {
        object.unset('secret');
      },
      {
        skipWithMasterKey: true,
      }
    );
    const obj = new Parse.Object('MyObject');
    obj.set('secret', 'bar');
    await obj.save();
    expect(obj.get('secret')).toBeUndefined();
    await obj.fetch();
    expect(obj.get('secret')).toBe('bar');
  });

  it('should unset', async () => {
    Parse.Cloud.beforeSave('MyObject', ({ object }) => {
      object.set('secret', 'hidden');
    });

    Parse.Cloud.afterSave('MyObject', ({ object }) => {
      object.unset('secret');
    });
    const obj = await new Parse.Object('MyObject').save();
    expect(obj.get('secret')).toBeUndefined();
  });
});

describe('beforeDelete hooks', () => {
  it('should have request headers', done => {
    Parse.Cloud.beforeDelete('MyObject', req => {
      expect(req.headers).toBeDefined();
    });

    const MyObject = Parse.Object.extend('MyObject');
    const myObject = new MyObject();
    myObject
      .save()
      .then(myObj => myObj.destroy())
      .then(() => done());
  });

  it('should have request ip', done => {
    Parse.Cloud.beforeDelete('MyObject', req => {
      expect(req.ip).toBeDefined();
    });

    const MyObject = Parse.Object.extend('MyObject');
    const myObject = new MyObject();
    myObject
      .save()
      .then(myObj => myObj.destroy())
      .then(() => done());
  });

  it('should have request config', async () => {
    Parse.Cloud.beforeDelete('MyObject', req => {
      expect(req.config).toBeDefined();
    });

    const MyObject = Parse.Object.extend('MyObject');
    const myObject = new MyObject();
    await myObject.save();
    await myObject.destroy();
  });
});

describe('afterDelete hooks', () => {
  it('should have request headers', done => {
    Parse.Cloud.afterDelete('MyObject', req => {
      expect(req.headers).toBeDefined();
    });

    const MyObject = Parse.Object.extend('MyObject');
    const myObject = new MyObject();
    myObject
      .save()
      .then(myObj => myObj.destroy())
      .then(() => done());
  });

  it('should have request ip', done => {
    Parse.Cloud.afterDelete('MyObject', req => {
      expect(req.ip).toBeDefined();
    });

    const MyObject = Parse.Object.extend('MyObject');
    const myObject = new MyObject();
    myObject
      .save()
      .then(myObj => myObj.destroy())
      .then(() => done());
  });

  it('should have request config', async () => {
    Parse.Cloud.afterDelete('MyObject', req => {
      expect(req.config).toBeDefined();
    });

    const MyObject = Parse.Object.extend('MyObject');
    const myObject = new MyObject();
    await myObject.save();
    await myObject.destroy();
  });
});

describe('beforeFind hooks', () => {
  it('should add beforeFind trigger', done => {
    Parse.Cloud.beforeFind('MyObject', req => {
      const q = req.query;
      expect(q instanceof Parse.Query).toBe(true);
      const jsonQuery = q.toJSON();
      expect(jsonQuery.where.key).toEqual('value');
      expect(jsonQuery.where.some).toEqual({ $gt: 10 });
      expect(jsonQuery.include).toEqual('otherKey,otherValue');
      expect(jsonQuery.excludeKeys).toBe('exclude');
      expect(jsonQuery.limit).toEqual(100);
      expect(jsonQuery.skip).toBe(undefined);
      expect(jsonQuery.order).toBe('key');
      expect(jsonQuery.keys).toBe('select');
      expect(jsonQuery.readPreference).toBe('PRIMARY');
      expect(jsonQuery.includeReadPreference).toBe('SECONDARY');
      expect(jsonQuery.subqueryReadPreference).toBe('SECONDARY_PREFERRED');

      expect(req.isGet).toEqual(false);
    });

    const query = new Parse.Query('MyObject');
    query.equalTo('key', 'value');
    query.greaterThan('some', 10);
    query.include('otherKey');
    query.include('otherValue');
    query.ascending('key');
    query.select('select');
    query.exclude('exclude');
    query.readPreference('PRIMARY', 'SECONDARY', 'SECONDARY_PREFERRED');
    query.find().then(() => {
      done();
    });
  });

  it('should use modify', done => {
    Parse.Cloud.beforeFind('MyObject', req => {
      const q = req.query;
      q.equalTo('forced', true);
    });

    const obj0 = new Parse.Object('MyObject');
    obj0.set('forced', false);

    const obj1 = new Parse.Object('MyObject');
    obj1.set('forced', true);
    Parse.Object.saveAll([obj0, obj1]).then(() => {
      const query = new Parse.Query('MyObject');
      query.equalTo('forced', false);
      query.find().then(results => {
        expect(results.length).toBe(1);
        const firstResult = results[0];
        expect(firstResult.get('forced')).toBe(true);
        done();
      });
    });
  });

  it('should use the modified the query', done => {
    Parse.Cloud.beforeFind('MyObject', req => {
      const q = req.query;
      const otherQuery = new Parse.Query('MyObject');
      otherQuery.equalTo('forced', true);
      return Parse.Query.or(q, otherQuery);
    });

    const obj0 = new Parse.Object('MyObject');
    obj0.set('forced', false);

    const obj1 = new Parse.Object('MyObject');
    obj1.set('forced', true);
    Parse.Object.saveAll([obj0, obj1]).then(() => {
      const query = new Parse.Query('MyObject');
      query.equalTo('forced', false);
      query.find().then(results => {
        expect(results.length).toBe(2);
        done();
      });
    });
  });

  it('should reject malformed query set by beforeFind trigger', async () => {
    Parse.Cloud.beforeFind('MyObject', req => {
      req.query.withJSON({ where: { $or: [null] } });
    });
    await expectAsync(new Parse.Query('MyObject').find()).toBeRejectedWith(
      jasmine.objectContaining({
        code: Parse.Error.INVALID_QUERY,
        message: 'Bad $or format - use an array of objects.',
      })
    );
  });

  it('should have object found with nested relational data query', async () => {
    const obj1 = Parse.Object.extend('TestObject');
    const obj2 = Parse.Object.extend('TestObject2');
    let item2 = new obj2();
    item2 = await item2.save();
    let item1 = new obj1();
    const relation = item1.relation('rel');
    relation.add(item2);
    item1 = await item1.save();
    Parse.Cloud.beforeFind('TestObject', req => {
      const additionalQ = new Parse.Query('TestObject');
      additionalQ.equalTo('rel', item2);
      return Parse.Query.and(req.query, additionalQ);
    });
    const q = new Parse.Query('TestObject');
    const res = await q.first();
    expect(res.id).toEqual(item1.id);
  });

  it('should use the modified exclude query', async () => {
    Parse.Cloud.beforeFind('MyObject', req => {
      const q = req.query;
      q.exclude('number');
    });

    const obj = new Parse.Object('MyObject');
    obj.set('number', 100);
    obj.set('string', 'hello');
    await obj.save();

    const query = new Parse.Query('MyObject');
    query.equalTo('objectId', obj.id);
    const results = await query.find();
    expect(results.length).toBe(1);
    expect(results[0].get('number')).toBeUndefined();
    expect(results[0].get('string')).toBe('hello');
  });

  it('should reject queries', done => {
    Parse.Cloud.beforeFind('MyObject', () => {
      return Promise.reject('Do not run that query');
    });

    const query = new Parse.Query('MyObject');
    query.find().then(
      () => {
        fail('should not succeed');
        done();
      },
      err => {
        expect(err.code).toBe(Parse.Error.SCRIPT_FAILED);
        expect(err.message).toEqual('Do not run that query');
        done();
      }
    );
  });

  it_id('6ef0d226-af30-4dfd-8306-972a1b4becd3')(it)('should handle empty where', done => {
    Parse.Cloud.beforeFind('MyObject', req => {
      const otherQuery = new Parse.Query('MyObject');
      otherQuery.equalTo('some', true);
      return Parse.Query.or(req.query, otherQuery);
    });

    request({
      url: 'http://localhost:8378/1/classes/MyObject',
      headers: {
        'X-Parse-Application-Id': Parse.applicationId,
        'X-Parse-REST-API-Key': 'rest',
      },
    }).then(
      () => {
        done();
      },
      err => {
        fail(err);
        done();
      }
    );
  });

  it('should handle sorting where', done => {
    Parse.Cloud.beforeFind('MyObject', req => {
      const query = req.query;
      query.ascending('score');
      return query;
    });

    const count = 20;
    const objects = [];
    while (objects.length != count) {
      const object = new Parse.Object('MyObject');
      object.set('score', Math.floor(Math.random() * 100));
      objects.push(object);
    }
    Parse.Object.saveAll(objects)
      .then(() => {
        const query = new Parse.Query('MyObject');
        return query.find();
      })
      .then(objects => {
        let lastScore = -1;
        objects.forEach(element => {
          expect(element.get('score') >= lastScore).toBe(true);
          lastScore = element.get('score');
        });
      })
      .then(done)
      .catch(done.fail);
  });

  it('should add beforeFind trigger using get API', done => {
    const hook = {
      method: function (req) {
        expect(req.isGet).toEqual(true);
        return Promise.resolve();
      },
    };
    spyOn(hook, 'method').and.callThrough();
    Parse.Cloud.beforeFind('MyObject', hook.method);
    const obj = new Parse.Object('MyObject');
    obj.set('secretField', 'SSID');
    obj.save().then(function () {
      request({
        method: 'GET',
        url: 'http://localhost:8378/1/classes/MyObject/' + obj.id,
        headers: {
          'X-Parse-Application-Id': 'test',
          'X-Parse-REST-API-Key': 'rest',
        },
        json: true,
      }).then(response => {
        const body = response.data;
        expect(body.secretField).toEqual('SSID');
        expect(hook.method).toHaveBeenCalled();
        done();
      });
    });
  });

  it('sets correct beforeFind trigger isGet parameter for Parse.Object.fetch request', async () => {
    const hook = {
      method: req => {
        expect(req.isGet).toEqual(true);
        return Promise.resolve();
      },
    };
    spyOn(hook, 'method').and.callThrough();
    Parse.Cloud.beforeFind('MyObject', hook.method);
    const obj = new Parse.Object('MyObject');
    await obj.save();
    const getObj = await obj.fetch();
    expect(getObj).toBeInstanceOf(Parse.Object);
    expect(hook.method).toHaveBeenCalledTimes(1);
  });

  it('sets correct beforeFind trigger isGet parameter for Parse.Query.get request', async () => {
    const hook = {
      method: req => {
        expect(req.isGet).toEqual(false);
        return Promise.resolve();
      },
    };
    spyOn(hook, 'method').and.callThrough();
    Parse.Cloud.beforeFind('MyObject', hook.method);
    const obj = new Parse.Object('MyObject');
    await obj.save();
    const query = new Parse.Query('MyObject');
    const getObj = await query.get(obj.id);
    expect(getObj).toBeInstanceOf(Parse.Object);
    expect(hook.method).toHaveBeenCalledTimes(1);
  });

  it('sets correct beforeFind trigger isGet parameter for Parse.Query.find request', async () => {
    const hook = {
      method: req => {
        expect(req.isGet).toEqual(false);
        return Promise.resolve();
      },
    };
    spyOn(hook, 'method').and.callThrough();
    Parse.Cloud.beforeFind('MyObject', hook.method);
    const obj = new Parse.Object('MyObject');
    await obj.save();
    const query = new Parse.Query('MyObject');
    const findObjs = await query.find();
    expect(findObjs?.[0]).toBeInstanceOf(Parse.Object);
    expect(hook.method).toHaveBeenCalledTimes(1);
  });

  it('should have request headers', done => {
    Parse.Cloud.beforeFind('MyObject', req => {
      expect(req.headers).toBeDefined();
    });

    const MyObject = Parse.Object.extend('MyObject');
    const myObject = new MyObject();
    myObject
      .save()
      .then(myObj => {
        const query = new Parse.Query('MyObject');
        query.equalTo('objectId', myObj.id);
        return Promise.all([query.get(myObj.id), query.first(), query.find()]);
      })
      .then(() => done());
  });

  it('should have request ip', done => {
    Parse.Cloud.beforeFind('MyObject', req => {
      expect(req.ip).toBeDefined();
    });

    const MyObject = Parse.Object.extend('MyObject');
    const myObject = new MyObject();
    myObject
      .save()
      .then(myObj => {
        const query = new Parse.Query('MyObject');
        query.equalTo('objectId', myObj.id);
        return Promise.all([query.get(myObj.id), query.first(), query.find()]);
      })
      .then(() => done());
  });

  it('should have request config', async () => {
    Parse.Cloud.beforeFind('MyObject', req => {
      expect(req.config).toBeDefined();
    });

    const MyObject = Parse.Object.extend('MyObject');
    const myObject = new MyObject();
    await myObject.save();
    const query = new Parse.Query('MyObject');
    query.equalTo('objectId', myObject.id);
    await Promise.all([query.get(myObject.id), query.first(), query.find()]);
  })
  it('should run beforeFind on pointers and array of pointers from an object', async () => {
    const obj1 = new Parse.Object('TestObject');
    const obj2 = new Parse.Object('TestObject2');
    const obj3 = new Parse.Object('TestObject');
    obj2.set('aField', 'aFieldValue');
    await obj2.save();
    obj1.set('pointerField', obj2);
    obj3.set('pointerFieldArray', [obj2]);
    await obj1.save();
    await obj3.save();
    const spy = jasmine.createSpy('beforeFindSpy');
    Parse.Cloud.beforeFind('TestObject2', spy);
    const query = new Parse.Query('TestObject');
    await query.get(obj1.id);
    // Pointer not included in query so we don't expect beforeFind to be called
    expect(spy).not.toHaveBeenCalled();
    const query2 = new Parse.Query('TestObject');
    query2.include('pointerField');
    const res = await query2.get(obj1.id);
    expect(res.get('pointerField').get('aField')).toBe('aFieldValue');
    // Pointer included in query so we expect beforeFind to be called
    expect(spy).toHaveBeenCalledTimes(1);
    const query3 = new Parse.Query('TestObject');
    query3.include('pointerFieldArray');
    const res2 = await query3.get(obj3.id);
    expect(res2.get('pointerFieldArray')[0].get('aField')).toBe('aFieldValue');
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('should have access to context in include query in beforeFind hook', async () => {
    let beforeFindTestObjectCalled = false;
    let beforeFindTestObject2Called = false;
    const obj1 = new Parse.Object('TestObject');
    const obj2 = new Parse.Object('TestObject2');
    obj2.set('aField', 'aFieldValue');
    await obj2.save();
    obj1.set('pointerField', obj2);
    await obj1.save();
    Parse.Cloud.beforeFind('TestObject', req => {
      expect(req.context).toBeDefined();
      expect(req.context.a).toEqual('a');
      beforeFindTestObjectCalled = true;
    });
    Parse.Cloud.beforeFind('TestObject2', req => {
      expect(req.context).toBeDefined();
      expect(req.context.a).toEqual('a');
      beforeFindTestObject2Called = true;
    });
    const query = new Parse.Query('TestObject');
    await query.include('pointerField').find({ context: { a: 'a' } });
    expect(beforeFindTestObjectCalled).toBeTrue();
    expect(beforeFindTestObject2Called).toBeTrue();
  });
});

describe('afterFind hooks', () => {
  it('should add afterFind trigger', done => {
    Parse.Cloud.afterFind('MyObject', req => {
      const q = req.query;
      expect(q instanceof Parse.Query).toBe(true);
      const jsonQuery = q.toJSON();
      expect(jsonQuery.where.key).toEqual('value');
      expect(jsonQuery.where.some).toEqual({ $gt: 10 });
      expect(jsonQuery.include).toEqual('otherKey,otherValue');
      expect(jsonQuery.excludeKeys).toBe('exclude');
      expect(jsonQuery.limit).toEqual(100);
      expect(jsonQuery.skip).toBe(undefined);
      expect(jsonQuery.order).toBe('key');
      expect(jsonQuery.keys).toBe('select');
      expect(jsonQuery.readPreference).toBe('PRIMARY');
      expect(jsonQuery.includeReadPreference).toBe('SECONDARY');
      expect(jsonQuery.subqueryReadPreference).toBe('SECONDARY_PREFERRED');
    });

    const query = new Parse.Query('MyObject');
    query.equalTo('key', 'value');
    query.greaterThan('some', 10);
    query.include('otherKey');
    query.include('otherValue');
    query.ascending('key');
    query.select('select');
    query.exclude('exclude');
    query.readPreference('PRIMARY', 'SECONDARY', 'SECONDARY_PREFERRED');
    query.find().then(() => {
      done();
    });
  });
  it('should add afterFind trigger using get', done => {
    Parse.Cloud.afterFind('MyObject', req => {
      for (let i = 0; i < req.objects.length; i++) {
        req.objects[i].set('secretField', '###');
      }
      return req.objects;
    });
    const obj = new Parse.Object('MyObject');
    obj.set('secretField', 'SSID');
    obj.save().then(
      function () {
        const query = new Parse.Query('MyObject');
        query.get(obj.id).then(
          function (result) {
            expect(result.get('secretField')).toEqual('###');
            done();
          },
          function (error) {
            fail(error);
            done();
          }
        );
      },
      function (error) {
        fail(error);
        done();
      }
    );
  });

  it('should add afterFind trigger using find', done => {
    Parse.Cloud.afterFind('MyObject', req => {
      for (let i = 0; i < req.objects.length; i++) {
        req.objects[i].set('secretField', '###');
      }
      return req.objects;
    });
    const obj = new Parse.Object('MyObject');
    obj.set('secretField', 'SSID');
    obj.save().then(
      function () {
        const query = new Parse.Query('MyObject');
        query.equalTo('objectId', obj.id);
        query.find().then(
          function (results) {
            expect(results[0].get('secretField')).toEqual('###');
            done();
          },
          function (error) {
            fail(error);
            done();
          }
        );
      },
      function (error) {
        fail(error);
        done();
      }
    );
  });

  it('should filter out results', done => {
    Parse.Cloud.afterFind('MyObject', req => {
      const filteredResults = [];
      for (let i = 0; i < req.objects.length; i++) {
        if (req.objects[i].get('secretField') === 'SSID1') {
          filteredResults.push(req.objects[i]);
        }
      }
      return filteredResults;
    });
    const obj0 = new Parse.Object('MyObject');
    obj0.set('secretField', 'SSID1');
    const obj1 = new Parse.Object('MyObject');
    obj1.set('secretField', 'SSID2');
    Parse.Object.saveAll([obj0, obj1]).then(
      function () {
        const query = new Parse.Query('MyObject');
        query.find().then(
          function (results) {
            expect(results[0].get('secretField')).toEqual('SSID1');
            expect(results.length).toEqual(1);
            done();
          },
          function (error) {
            fail(error);
            done();
          }
        );
      },
      function (error) {
        fail(error);
        done();
      }
    );
  });

  it('should handle failures', done => {
    Parse.Cloud.afterFind('MyObject', () => {
      throw new Parse.Error(Parse.Error.SCRIPT_FAILED, 'It should fail');
    });
    const obj = new Parse.Object('MyObject');
    obj.set('secretField', 'SSID');
    obj.save().then(
      function () {
        const query = new Parse.Query('MyObject');
        query.equalTo('objectId', obj.id);
        query.find().then(
          function () {
            fail('AfterFind should handle response failure correctly');
            done();
          },
          function () {
            done();
          }
        );
      },
      function () {
        done();
      }
    );
  });

  it('should also work with promise', done => {
    Parse.Cloud.afterFind('MyObject', req => {
      return new Promise(resolve => {
        setTimeout(function () {
          for (let i = 0; i < req.objects.length; i++) {
            req.objects[i].set('secretField', '###');
          }
          resolve(req.objects);
        }, 1000);
      });
    });
    const obj = new Parse.Object('MyObject');
    obj.set('secretField', 'SSID');
    obj.save().then(
      function () {
        const query = new Parse.Query('MyObject');
        query.equalTo('objectId', obj.id);
        query.find().then(
          function (results) {
            expect(results[0].get('secretField')).toEqual('###');
            done();
          },
          function (error) {
            fail(error);
          }
        );
      },
      function (error) {
        fail(error);
      }
    );
  });

  it('should alter select', done => {
    Parse.Cloud.beforeFind('MyObject', req => {
      req.query.select('white');
      return req.query;
    });

    const obj0 = new Parse.Object('MyObject').set('white', true).set('black', true);
    obj0.save().then(() => {
      new Parse.Query('MyObject').first().then(result => {
        expect(result.get('white')).toBe(true);
        expect(result.get('black')).toBe(undefined);
        done();
      });
    });
  });

  it('should not alter select', done => {
    const obj0 = new Parse.Object('MyObject').set('white', true).set('black', true);
    obj0.save().then(() => {
      new Parse.Query('MyObject').first().then(result => {
        expect(result.get('white')).toBe(true);
        expect(result.get('black')).toBe(true);
        done();
      });
    });
  });

  it('should set count to true on beforeFind hooks if query is count', done => {
    const hook = {
      method: function (req) {
        expect(req.count).toBe(true);
        return Promise.resolve();
      },
    };
    spyOn(hook, 'method').and.callThrough();
    Parse.Cloud.beforeFind('Stuff', hook.method);
    new Parse.Query('Stuff').count().then(count => {
      expect(count).toBe(0);
      expect(hook.method).toHaveBeenCalled();
      done();
    });
  });

  it('should set count to false on beforeFind hooks if query is not count', done => {
    const hook = {
      method: function (req) {
        expect(req.count).toBe(false);
        return Promise.resolve();
      },
    };
    spyOn(hook, 'method').and.callThrough();
    Parse.Cloud.beforeFind('Stuff', hook.method);
    new Parse.Query('Stuff').find().then(res => {
      expect(res.length).toBe(0);
      expect(hook.method).toHaveBeenCalled();
      done();
    });
  });

  it('can set a pointer object in afterFind', async () => {
    const obj = new Parse.Object('MyObject');
    await obj.save();
    Parse.Cloud.afterFind('MyObject', async ({ objects }) => {
      const otherObject = new Parse.Object('Test');
      otherObject.set('foo', 'bar');
      await otherObject.save();
      objects[0].set('Pointer', otherObject);
      objects[0].set('xyz', 'yolo');
      expect(objects[0].get('Pointer').get('foo')).toBe('bar');
    });
    const query = new Parse.Query('MyObject');
    query.equalTo('objectId', obj.id);
    const obj2 = await query.first();
    expect(obj2.get('xyz')).toBe('yolo');
    const pointer = obj2.get('Pointer');
    expect(pointer.get('foo')).toBe('bar');
  });

  it('can set invalid object in afterFind', async () => {
    const obj = new Parse.Object('MyObject');
    await obj.save();
    Parse.Cloud.afterFind('MyObject', () => [{}]);
    const query = new Parse.Query('MyObject');
    query.equalTo('objectId', obj.id);
    const obj2 = await query.first();
    expect(obj2).toBeDefined();
    expect(obj2.toJSON()).toEqual({});
    expect(obj2.id).toBeUndefined();
  });

  it('can return a unsaved object in afterFind', async () => {
    const obj = new Parse.Object('MyObject');
    await obj.save();
    Parse.Cloud.afterFind('MyObject', async () => {
      const otherObject = new Parse.Object('Test');
      otherObject.set('foo', 'bar');
      return [otherObject];
    });
    const query = new Parse.Query('MyObject');
    const obj2 = await query.first();
    expect(obj2.get('foo')).toEqual('bar');
    expect(obj2.id).toBeUndefined();
    await obj2.save();
    expect(obj2.id).toBeDefined();
  });

  it('should have request headers', done => {
    Parse.Cloud.afterFind('MyObject', req => {
      expect(req.headers).toBeDefined();
    });

    const MyObject = Parse.Object.extend('MyObject');
    const myObject = new MyObject();
    myObject
      .save()
      .then(myObj => {
        const query = new Parse.Query('MyObject');
        query.equalTo('objectId', myObj.id);
        return Promise.all([query.get(myObj.id), query.first(), query.find()]);
      })
      .then(() => done());
  });

  it('should have request ip', done => {
    Parse.Cloud.afterFind('MyObject', req => {
      expect(req.ip).toBeDefined();
    });

    const MyObject = Parse.Object.extend('MyObject');
    const myObject = new MyObject();
    myObject
      .save()
      .then(myObj => {
        const query = new Parse.Query('MyObject');
        query.equalTo('objectId', myObj.id);
        return Promise.all([query.get(myObj.id), query.first(), query.find()]);
      })
      .then(() => done())
      .catch(done.fail);
  });

  it('should have request config', async () => {
    Parse.Cloud.afterFind('MyObject', req => {
      expect(req.config).toBeDefined();
    });

    const MyObject = Parse.Object.extend('MyObject');
    const myObject = new MyObject();
    await myObject.save();
    const query = new Parse.Query('MyObject');
    query.equalTo('objectId', myObject.id);
    await Promise.all([query.get(myObject.id), query.first(), query.find()]);
  });

  it('should validate triggers correctly', () => {
    expect(() => {
      Parse.Cloud.beforeSave('_Session', () => { });
    }).toThrow('Only the afterLogout trigger is allowed for the _Session class.');
    expect(() => {
      Parse.Cloud.afterSave('_Session', () => { });
    }).toThrow('Only the afterLogout trigger is allowed for the _Session class.');
    expect(() => {
      Parse.Cloud.beforeSave('_PushStatus', () => { });
    }).toThrow('Only afterSave is allowed on _PushStatus');
    expect(() => {
      Parse.Cloud.afterSave('_PushStatus', () => { });
    }).not.toThrow();
    expect(() => {
      Parse.Cloud.beforeLogin(() => { });
    }).not.toThrow('Only the _User class is allowed for the beforeLogin and afterLogin triggers');
    expect(() => {
      Parse.Cloud.beforeLogin('_User', () => { });
    }).not.toThrow('Only the _User class is allowed for the beforeLogin and afterLogin triggers');
    expect(() => {
      Parse.Cloud.beforeLogin(Parse.User, () => { });
    }).not.toThrow('Only the _User class is allowed for the beforeLogin and afterLogin triggers');
    expect(() => {
      Parse.Cloud.beforeLogin('SomeClass', () => { });
    }).toThrow('Only the _User class is allowed for the beforeLogin, afterLogin, and beforePasswordResetRequest triggers');
    expect(() => {
      Parse.Cloud.afterLogin(() => { });
    }).not.toThrow('Only the _User class is allowed for the beforeLogin, afterLogin, and beforePasswordResetRequest triggers');
    expect(() => {
      Parse.Cloud.afterLogin('_User', () => { });
    }).not.toThrow('Only the _User class is allowed for the beforeLogin, afterLogin, and beforePasswordResetRequest triggers');
    expect(() => {
      Parse.Cloud.afterLogin(Parse.User, () => { });
    }).not.toThrow('Only the _User class is allowed for the beforeLogin, afterLogin, and beforePasswordResetRequest triggers');
    expect(() => {
      Parse.Cloud.afterLogin('SomeClass', () => { });
    }).toThrow('Only the _User class is allowed for the beforeLogin, afterLogin, and beforePasswordResetRequest triggers');
    expect(() => {
      Parse.Cloud.afterLogout(() => { });
    }).not.toThrow();
    expect(() => {
      Parse.Cloud.afterLogout('_Session', () => { });
    }).not.toThrow();
    expect(() => {
      Parse.Cloud.afterLogout('_User', () => { });
    }).toThrow('Only the _Session class is allowed for the afterLogout trigger.');
    expect(() => {
      Parse.Cloud.afterLogout('SomeClass', () => { });
    }).toThrow('Only the _Session class is allowed for the afterLogout trigger.');
  });

  it_id('c16159b5-e8ee-42d5-8fe3-e2f7c006881d')(it)('should skip afterFind hooks for aggregate', done => {
    const hook = {
      method: function () {
        return Promise.reject();
      },
    };
    spyOn(hook, 'method').and.callThrough();
    Parse.Cloud.afterFind('MyObject', hook.method);
    const obj = new Parse.Object('MyObject');
    const pipeline = [
      {
        $group: { _id: {} },
      },
    ];
    obj
      .save()
      .then(() => {
        const query = new Parse.Query('MyObject');
        return query.aggregate(pipeline);
      })
      .then(results => {
        expect(results[0].objectId).toEqual(null);
        expect(hook.method).not.toHaveBeenCalled();
        done();
      });
  });

  it_id('ca55c90d-36db-422c-9060-a30583ce5224')(it)('should skip afterFind hooks for distinct', done => {
    const hook = {
      method: function () {
        return Promise.reject();
      },
    };
    spyOn(hook, 'method').and.callThrough();
    Parse.Cloud.afterFind('MyObject', hook.method);
    const obj = new Parse.Object('MyObject');
    obj.set('score', 10);
    obj
      .save()
      .then(() => {
        const query = new Parse.Query('MyObject');
        return query.distinct('score');
      })
      .then(results => {
        expect(results[0]).toEqual(10);
        expect(hook.method).not.toHaveBeenCalled();
        done();
      });
  });

  it('should throw error if context header is malformed', async () => {
    let calledBefore = false;
    let calledAfter = false;
    Parse.Cloud.beforeSave('TestObject', () => {
      calledBefore = true;
    });
    Parse.Cloud.afterSave('TestObject', () => {
      calledAfter = true;
    });
    const req = request({
      method: 'POST',
      url: 'http://localhost:8378/1/classes/TestObject',
      headers: {
        'X-Parse-Application-Id': 'test',
        'X-Parse-REST-API-Key': 'rest',
        'X-Parse-Cloud-Context': 'key',
      },
      body: {
        foo: 'bar',
      },
    });
    try {
      await req;
      fail('Should have thrown error');
    } catch (e) {
      expect(e).toBeDefined();
      expect(e.data.code).toEqual(Parse.Error.INVALID_JSON);
    }
    expect(calledBefore).toBe(false);
    expect(calledAfter).toBe(false);
  });

  it('should throw error if context header is string "1"', async () => {
    let calledBefore = false;
    let calledAfter = false;
    Parse.Cloud.beforeSave('TestObject', () => {
      calledBefore = true;
    });
    Parse.Cloud.afterSave('TestObject', () => {
      calledAfter = true;
    });
    const req = request({
      method: 'POST',
      url: 'http://localhost:8378/1/classes/TestObject',
      headers: {
        'X-Parse-Application-Id': 'test',
        'X-Parse-REST-API-Key': 'rest',
        'X-Parse-Cloud-Context': '1',
      },
      body: {
        foo: 'bar',
      },
    });
    try {
      await req;
      fail('Should have thrown error');
    } catch (e) {
      expect(e).toBeDefined();
      expect(e.data.code).toEqual(Parse.Error.INVALID_JSON);
    }
    expect(calledBefore).toBe(false);
    expect(calledAfter).toBe(false);
  });

  it_id('55ef1741-cf72-4a7c-a029-00cb75f53233')(it)('should expose context in beforeSave/afterSave via header', async () => {
    let calledBefore = false;
    let calledAfter = false;
    Parse.Cloud.beforeSave('TestObject', req => {
      expect(req.object.get('foo')).toEqual('bar');
      expect(req.context.otherKey).toBe(1);
      expect(req.context.key).toBe('value');
      calledBefore = true;
    });
    Parse.Cloud.afterSave('TestObject', req => {
      expect(req.object.get('foo')).toEqual('bar');
      expect(req.context.otherKey).toBe(1);
      expect(req.context.key).toBe('value');
      calledAfter = true;
    });
    const req = request({
      method: 'POST',
      url: 'http://localhost:8378/1/classes/TestObject',
      headers: {
        'X-Parse-Application-Id': 'test',
        'X-Parse-REST-API-Key': 'rest',
        'X-Parse-Cloud-Context': '{"key":"value","otherKey":1}',
      },
      body: {
        foo: 'bar',
      },
    });
    await req;
    expect(calledBefore).toBe(true);
    expect(calledAfter).toBe(true);
  });

  it('should override header context with body context in beforeSave/afterSave', async () => {
    let calledBefore = false;
    let calledAfter = false;
    Parse.Cloud.beforeSave('TestObject', req => {
      expect(req.object.get('foo')).toEqual('bar');
      expect(req.context.otherKey).toBe(10);
      expect(req.context.key).toBe('hello');
      calledBefore = true;
    });
    Parse.Cloud.afterSave('TestObject', req => {
      expect(req.object.get('foo')).toEqual('bar');
      expect(req.context.otherKey).toBe(10);
      expect(req.context.key).toBe('hello');
      calledAfter = true;
    });
    const req = request({
      method: 'POST',
      url: 'http://localhost:8378/1/classes/TestObject',
      headers: {
        'X-Parse-REST-API-Key': 'rest',
        'X-Parse-Cloud-Context': '{"key":"value","otherKey":1}',
      },
      body: {
        foo: 'bar',
        _ApplicationId: 'test',
        _context: '{"key":"hello","otherKey":10}',
      },
    });
    await req;
    expect(calledBefore).toBe(true);
    expect(calledAfter).toBe(true);
  });

  it('should throw error if context body is malformed', async () => {
    let calledBefore = false;
    let calledAfter = false;
    Parse.Cloud.beforeSave('TestObject', () => {
      calledBefore = true;
    });
    Parse.Cloud.afterSave('TestObject', () => {
      calledAfter = true;
    });
    const req = request({
      method: 'POST',
      url: 'http://localhost:8378/1/classes/TestObject',
      headers: {
        'X-Parse-REST-API-Key': 'rest',
        'X-Parse-Cloud-Context': '{"key":"value","otherKey":1}',
      },
      body: {
        foo: 'bar',
        _ApplicationId: 'test',
        _context: 'key',
      },
    });
    try {
      await req;
      fail('Should have thrown error');
    } catch (e) {
      expect(e).toBeDefined();
      expect(e.data.code).toEqual(Parse.Error.INVALID_JSON);
    }
    expect(calledBefore).toBe(false);
    expect(calledAfter).toBe(false);
  });

  it('should throw error if context body is string "true"', async () => {
    let calledBefore = false;
    let calledAfter = false;
    Parse.Cloud.beforeSave('TestObject', () => {
      calledBefore = true;
    });
    Parse.Cloud.afterSave('TestObject', () => {
      calledAfter = true;
    });
    const req = request({
      method: 'POST',
      url: 'http://localhost:8378/1/classes/TestObject',
      headers: {
        'X-Parse-REST-API-Key': 'rest',
        'X-Parse-Cloud-Context': '{"key":"value","otherKey":1}',
      },
      body: {
        foo: 'bar',
        _ApplicationId: 'test',
        _context: 'true',
      },
    });
    try {
      await req;
      fail('Should have thrown error');
    } catch (e) {
      expect(e).toBeDefined();
      expect(e.data.code).toEqual(Parse.Error.INVALID_JSON);
    }
    expect(calledBefore).toBe(false);
    expect(calledAfter).toBe(false);
  });

  it('should expose context in before and afterSave', async () => {
    let calledBefore = false;
    let calledAfter = false;
    Parse.Cloud.beforeSave('MyClass', req => {
      req.context = {
        key: 'value',
        otherKey: 1,
      };
      calledBefore = true;
    });
    Parse.Cloud.afterSave('MyClass', req => {
      expect(req.context.otherKey).toBe(1);
      expect(req.context.key).toBe('value');
      calledAfter = true;
    });

    const object = new Parse.Object('MyClass');
    await object.save();
    expect(calledBefore).toBe(true);
    expect(calledAfter).toBe(true);
  });

  it('should expose context in before and afterSave and let keys be set individually', async () => {
    let calledBefore = false;
    let calledAfter = false;
    Parse.Cloud.beforeSave('MyClass', req => {
      req.context.some = 'value';
      req.context.yolo = 1;
      calledBefore = true;
    });
    Parse.Cloud.afterSave('MyClass', req => {
      expect(req.context.yolo).toBe(1);
      expect(req.context.some).toBe('value');
      calledAfter = true;
    });

    const object = new Parse.Object('MyClass');
    await object.save();
    expect(calledBefore).toBe(true);
    expect(calledAfter).toBe(true);
  });
});

describe('beforeLogin hook', () => {
  it('should run beforeLogin with correct credentials', async done => {
    let hit = 0;
    Parse.Cloud.beforeLogin(req => {
      hit++;
      expect(req.object.get('username')).toEqual('tupac');
    });

    await Parse.User.signUp('tupac', 'shakur');
    const user = await Parse.User.logIn('tupac', 'shakur');
    expect(hit).toBe(1);
    expect(user).toBeDefined();
    expect(user.getUsername()).toBe('tupac');
    expect(user.getSessionToken()).toBeDefined();
    done();
  });

  it('should be able to block login if an error is thrown', async done => {
    let hit = 0;
    Parse.Cloud.beforeLogin(req => {
      hit++;
      if (req.object.get('isBanned')) {
        throw new Error('banned account');
      }
    });

    const user = await Parse.User.signUp('tupac', 'shakur');
    await user.save({ isBanned: true });

    try {
      await Parse.User.logIn('tupac', 'shakur');
      throw new Error('should not have been logged in.');
    } catch (e) {
      expect(e.message).toBe('banned account');
    }
    expect(hit).toBe(1);
    done();
  });

  it('should be able to block login if an error is thrown even if the user has a attached file', async done => {
    let hit = 0;
    Parse.Cloud.beforeLogin(req => {
      hit++;
      if (req.object.get('isBanned')) {
        throw new Error('banned account');
      }
    });

    const user = await Parse.User.signUp('tupac', 'shakur');
    const base64 = 'V29ya2luZyBhdCBQYXJzZSBpcyBncmVhdCE=';
    const file = new Parse.File('myfile.txt', { base64 });
    await file.save();
    await user.save({ isBanned: true, file });

    try {
      await Parse.User.logIn('tupac', 'shakur');
      throw new Error('should not have been logged in.');
    } catch (e) {
      expect(e.message).toBe('banned account');
    }
    expect(hit).toBe(1);
    done();
  });

  it('should not run beforeLogin with incorrect credentials', async done => {
    let hit = 0;
    Parse.Cloud.beforeLogin(req => {
      hit++;
      expect(req.object.get('username')).toEqual('tupac');
    });

    await Parse.User.signUp('tupac', 'shakur');
    try {
      await Parse.User.logIn('tony', 'shakur');
    } catch (e) {
      expect(e.code).toBe(Parse.Error.OBJECT_NOT_FOUND);
    }
    expect(hit).toBe(0);
    done();
  });

  it('should not run beforeLogin on sign up', async done => {
    let hit = 0;
    Parse.Cloud.beforeLogin(req => {
      hit++;
      expect(req.object.get('username')).toEqual('tupac');
    });

    const user = await Parse.User.signUp('tupac', 'shakur');
    expect(user).toBeDefined();
    expect(hit).toBe(0);
    done();
  });

  it('should trigger afterLogout hook on logout', async done => {
    let userId;
    Parse.Cloud.afterLogout(req => {
      expect(req.object.className).toEqual('_Session');
      expect(req.object.id).toBeDefined();
      const user = req.object.get('user');
      expect(user).toBeDefined();
      userId = user.id;
    });

    const user = await Parse.User.signUp('user', 'pass');
    await Parse.User.logOut();
    expect(user.id).toBe(userId);
    done();
  });

  it('does not crash server when throwing in afterLogin hook', async () => {
    const error = new Parse.Error(2000, 'afterLogin error');
    const trigger = {
      afterLogin() {
        throw error;
      },
    };
    const spy = spyOn(trigger, 'afterLogin').and.callThrough();
    Parse.Cloud.afterLogin(trigger.afterLogin);
    await Parse.User.signUp('user', 'pass');
    const response = await Parse.User.logIn('user', 'pass').catch(e => e);
    expect(spy).toHaveBeenCalled();
    expect(response).toEqual(error);
  });

  it('does not crash server when throwing in afterLogout hook', async () => {
    const error = new Parse.Error(2000, 'afterLogout error');
    const trigger = {
      afterLogout() {
        throw error;
      },
    };
    const spy = spyOn(trigger, 'afterLogout').and.callThrough();
    Parse.Cloud.afterLogout(trigger.afterLogout);
    await Parse.User.signUp('user', 'pass');
    const response = await Parse.User.logOut().catch(e => e);
    expect(spy).toHaveBeenCalled();
    expect(response).toEqual(error);
  });

  it_id('5656d6d7-65ef-43d1-8ca6-6942ae3614d5')(it)('should have expected data in request in beforeLogin', async done => {
    Parse.Cloud.beforeLogin(req => {
      expect(req.object).toBeDefined();
      expect(req.user).toBeUndefined();
      expect(req.headers).toBeDefined();
      expect(req.ip).toBeDefined();
      expect(req.installationId).toBeDefined();
      expect(req.context).toBeDefined();
      expect(req.config).toBeDefined();
    });

    await Parse.User.signUp('tupac', 'shakur');
    await Parse.User.logIn('tupac', 'shakur');
    done();
  });

  it('afterFind should not be triggered when saving an object', async () => {
    let beforeSaves = 0;
    Parse.Cloud.beforeSave('SavingTest', () => {
      beforeSaves++;
    });

    let afterSaves = 0;
    Parse.Cloud.afterSave('SavingTest', () => {
      afterSaves++;
    });

    let beforeFinds = 0;
    Parse.Cloud.beforeFind('SavingTest', () => {
      beforeFinds++;
    });

    let afterFinds = 0;
    Parse.Cloud.afterFind('SavingTest', () => {
      afterFinds++;
    });

    const obj = new Parse.Object('SavingTest');
    obj.set('someField', 'some value 1');
    await obj.save();

    expect(beforeSaves).toEqual(1);
    expect(afterSaves).toEqual(1);
    expect(beforeFinds).toEqual(0);
    expect(afterFinds).toEqual(0);

    obj.set('someField', 'some value 2');
    await obj.save();

    expect(beforeSaves).toEqual(2);
    expect(afterSaves).toEqual(2);
    expect(beforeFinds).toEqual(0);
    expect(afterFinds).toEqual(0);

    await obj.fetch();

    expect(beforeSaves).toEqual(2);
    expect(afterSaves).toEqual(2);
    expect(beforeFinds).toEqual(1);
    expect(afterFinds).toEqual(1);

    obj.set('someField', 'some value 3');
    await obj.save();

    expect(beforeSaves).toEqual(3);
    expect(afterSaves).toEqual(3);
    expect(beforeFinds).toEqual(1);
    expect(afterFinds).toEqual(1);
  });
});

describe('afterLogin hook', () => {
  it('should run afterLogin after successful login', async done => {
    let hit = 0;
    Parse.Cloud.afterLogin(req => {
      hit++;
      expect(req.object.get('username')).toEqual('testuser');
    });

    await Parse.User.signUp('testuser', 'p@ssword');
    const user = await Parse.User.logIn('testuser', 'p@ssword');
    expect(hit).toBe(1);
    expect(user).toBeDefined();
    expect(user.getUsername()).toBe('testuser');
    expect(user.getSessionToken()).toBeDefined();
    done();
  });

  it('should not run afterLogin after unsuccessful login', async done => {
    let hit = 0;
    Parse.Cloud.afterLogin(req => {
      hit++;
      expect(req.object.get('username')).toEqual('testuser');
    });

    await Parse.User.signUp('testuser', 'p@ssword');
    try {
      await Parse.User.logIn('testuser', 'badpassword');
    } catch (e) {
      expect(e.code).toBe(Parse.Error.OBJECT_NOT_FOUND);
    }
    expect(hit).toBe(0);
    done();
  });

  it('should not run afterLogin on sign up', async done => {
    let hit = 0;
    Parse.Cloud.afterLogin(req => {
      hit++;
      expect(req.object.get('username')).toEqual('testuser');
    });

    const user = await Parse.User.signUp('testuser', 'p@ssword');
    expect(user).toBeDefined();
    expect(hit).toBe(0);
    done();
  });

  it_id('e86155c4-62e1-4c6e-ab4a-9ac6c87c60f2')(it)('should have expected data in request in afterLogin', async done => {
    Parse.Cloud.afterLogin(req => {
      expect(req.object).toBeDefined();
      expect(req.user).toBeDefined();
      expect(req.headers).toBeDefined();
      expect(req.ip).toBeDefined();
      expect(req.installationId).toBeDefined();
      expect(req.context).toBeDefined();
      expect(req.config).toBeDefined();
    });

    await Parse.User.signUp('testuser', 'p@ssword');
    await Parse.User.logIn('testuser', 'p@ssword');
    done();
  });

  it('rejects a _context object property when saving a new object with header authentication', async () => {
    const beforeSave = jasmine.createSpy('beforeSave');
    const afterSave = jasmine.createSpy('afterSave');
    Parse.Cloud.beforeSave('TestObject', beforeSave);
    Parse.Cloud.afterSave('TestObject', afterSave);
    const response = await request({
      url: 'http://localhost:8378/1/classes/TestObject',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Parse-Application-Id': 'test',
        'X-Parse-REST-API-Key': 'rest',
        'X-Parse-Cloud-Context': '{"a":"a"}',
      },
      body: JSON.stringify({ _context: { hello: 'world' } }),
    }).catch(e => e);
    expect(response.data).toEqual({
      code: Parse.Error.INVALID_KEY_NAME,
      error: 'Invalid field name: _context.',
    });
    expect(beforeSave).not.toHaveBeenCalled();
    expect(afterSave).not.toHaveBeenCalled();
  });

  it('treats a null save context as no context', async () => {
    const contexts = [];
    Parse.Cloud.beforeSave('TestObject', req => {
      contexts.push(req.context);
    });
    const obj = await new Parse.Object('TestObject').save({ foo: 'bar' }, { context: null });
    await obj.save({ foo: 'baz' }, { context: null });
    expect(contexts).toEqual([{}, {}]);
  });

  it('should have access to context when saving a new object', async () => {
    Parse.Cloud.beforeSave('TestObject', req => {
      expect(req.context.a).toEqual('a');
    });
    Parse.Cloud.afterSave('TestObject', req => {
      expect(req.context.a).toEqual('a');
    });
    const obj = new TestObject();
    await obj.save(null, { context: { a: 'a' } });
  });

  it('should have access to context when saving an existing object', async () => {
    const obj = new TestObject();
    await obj.save(null);
    Parse.Cloud.beforeSave('TestObject', req => {
      expect(req.context.a).toEqual('a');
    });
    Parse.Cloud.afterSave('TestObject', req => {
      expect(req.context.a).toEqual('a');
    });
    await obj.save(null, { context: { a: 'a' } });
  });

  it('should have access to context when saving a new object in a trigger', async () => {
    Parse.Cloud.beforeSave('TestObject', req => {
      expect(req.context.a).toEqual('a');
    });
    Parse.Cloud.afterSave('TestObject', req => {
      expect(req.context.a).toEqual('a');
    });
    Parse.Cloud.afterSave('TriggerObject', async () => {
      const obj = new TestObject();
      await obj.save(null, { context: { a: 'a' } });
    });
    const obj = new Parse.Object('TriggerObject');
    await obj.save(null);
  });

  it('should have access to context when cascade-saving objects', async () => {
    Parse.Cloud.beforeSave('TestObject', req => {
      expect(req.context.a).toEqual('a');
    });
    Parse.Cloud.afterSave('TestObject', req => {
      expect(req.context.a).toEqual('a');
    });
    Parse.Cloud.beforeSave('TestObject2', req => {
      expect(req.context.a).toEqual('a');
    });
    Parse.Cloud.afterSave('TestObject2', req => {
      expect(req.context.a).toEqual('a');
    });
    const obj = new Parse.Object('TestObject');
    const obj2 = new Parse.Object('TestObject2');
    obj.set('obj2', obj2);
    await obj.save(null, { context: { a: 'a' } });
  });

  it('should have access to context as saveAll argument', async () => {
    Parse.Cloud.beforeSave('TestObject', req => {
      expect(req.context.a).toEqual('a');
    });
    Parse.Cloud.afterSave('TestObject', req => {
      expect(req.context.a).toEqual('a');
    });
    const obj1 = new TestObject();
    const obj2 = new TestObject();
    await Parse.Object.saveAll([obj1, obj2], { context: { a: 'a' } });
  });

  it('should have access to context as destroyAll argument', async () => {
    Parse.Cloud.beforeDelete('TestObject', req => {
      expect(req.context.a).toEqual('a');
    });
    Parse.Cloud.afterDelete('TestObject', req => {
      expect(req.context.a).toEqual('a');
    });
    const obj1 = new TestObject();
    const obj2 = new TestObject();
    await Parse.Object.saveAll([obj1, obj2]);
    await Parse.Object.destroyAll([obj1, obj2], { context: { a: 'a' } });
  });

  it('should have access to context as destroy a object', async () => {
    Parse.Cloud.beforeDelete('TestObject', req => {
      expect(req.context.a).toEqual('a');
    });
    Parse.Cloud.afterDelete('TestObject', req => {
      expect(req.context.a).toEqual('a');
    });
    const obj = new TestObject();
    await obj.save();
    await obj.destroy({ context: { a: 'a' } });
  });

  it('should have access to context in beforeFind hook', async () => {
    Parse.Cloud.beforeFind('TestObject', req => {
      expect(req.context.a).toEqual('a');
    });
    const query = new Parse.Query('TestObject');
    return query.find({ context: { a: 'a' } });
  });

  it('should have access to context when cloud function is called.', async () => {
    Parse.Cloud.define('contextTest', async req => {
      expect(req.context.a).toEqual('a');
      return {};
    });

    await Parse.Cloud.run('contextTest', {}, { context: { a: 'a' } });
  });

  it('afterFind should have access to context', async () => {
    Parse.Cloud.afterFind('TestObject', req => {
      expect(req.context.a).toEqual('a');
    });
    const obj = new TestObject();
    await obj.save();
    const query = new Parse.Query(TestObject);
    await query.find({ context: { a: 'a' } });
  });

  it('beforeFind and afterFind should have access to context while making fetch call', async () => {
    Parse.Cloud.beforeFind('TestObject', req => {
      expect(req.context.a).toEqual('a');
      expect(req.context.b).toBeUndefined();
      req.context.b = 'b';
    });
    Parse.Cloud.afterFind('TestObject', req => {
      expect(req.context.a).toEqual('a');
      expect(req.context.b).toEqual('b');
    });
    const obj = new TestObject();
    await obj.save();
    await obj.fetch({ context: { a: 'a' } });
  });
});

describe('saveFile hooks', () => {
  it('beforeSave(Parse.File)  should return file that is already saved and not save anything to files adapter', async () => {
    await reconfigureServer({ filesAdapter: mockAdapter });
    const createFileSpy = spyOn(mockAdapter, 'createFile').and.callThrough();
    Parse.Cloud.beforeSave(Parse.File, () => {
      const newFile = new Parse.File('some-file.txt');
      newFile._url = 'http://www.somewhere.com/parse/files/some-app-id/some-file.txt';
      return newFile;
    });
    const file = new Parse.File('popeye.txt', [1, 2, 3], 'text/plain');
    const result = await file.save({ useMasterKey: true });
    expect(result).toBe(file);
    expect(result._name).toBe('some-file.txt');
    expect(result._url).toBe('http://www.somewhere.com/parse/files/some-app-id/some-file.txt');
    expect(createFileSpy).not.toHaveBeenCalled();
  });

  it('beforeSave(Parse.File)  should throw error', async () => {
    await reconfigureServer({ filesAdapter: mockAdapter });
    Parse.Cloud.beforeSave(Parse.File, () => {
      throw new Parse.Error(400, 'some-error-message');
    });
    const file = new Parse.File('popeye.txt', [1, 2, 3], 'text/plain');
    try {
      await file.save({ useMasterKey: true });
    } catch (error) {
      expect(error.message).toBe('some-error-message');
    }
  });

  it('beforeSaveFile should have config', async () => {
    await reconfigureServer({ filesAdapter: mockAdapter });
    Parse.Cloud.beforeSave(Parse.File, req => {
      expect(req.config).toBeDefined();
    });
    const file = new Parse.File('popeye.txt', [1, 2, 3], 'text/plain');
    await file.save({ useMasterKey: true });
  });

  it('beforeSave(Parse.File)  should change values of uploaded file by editing fileObject directly', async () => {
    await reconfigureServer({ filesAdapter: mockAdapter });
    const createFileSpy = spyOn(mockAdapter, 'createFile').and.callThrough();
    Parse.Cloud.beforeSave(Parse.File, async req => {
      expect(req.triggerName).toEqual('beforeSave');
      expect(req.master).toBe(true);
      req.file.addMetadata('foo', 'bar');
      req.file.addTag('tagA', 'some-tag');
    });
    const file = new Parse.File('popeye.txt', [1, 2, 3], 'text/plain');
    const result = await file.save({ useMasterKey: true });
    expect(result).toBe(file);
    const newData = new Buffer([1, 2, 3]);
    const newOptions = {
      tags: {
        tagA: 'some-tag',
      },
      metadata: {
        foo: 'bar',
      },
    };
    expect(createFileSpy).toHaveBeenCalledWith(
      jasmine.any(String),
      newData,
      'text/plain',
      newOptions
    );
  });

  it('beforeSave(Parse.File)  should change values by returning new fileObject', async () => {
    await reconfigureServer({ filesAdapter: mockAdapter });
    const createFileSpy = spyOn(mockAdapter, 'createFile').and.callThrough();
    Parse.Cloud.beforeSave(Parse.File, async req => {
      expect(req.triggerName).toEqual('beforeSave');
      expect(req.fileSize).toBe(3);
      const newFile = new Parse.File('donald_duck.pdf', [4, 5, 6], 'application/pdf');
      newFile.setMetadata({ foo: 'bar' });
      newFile.setTags({ tagA: 'some-tag' });
      return newFile;
    });
    const file = new Parse.File('popeye.txt', [1, 2, 3], 'text/plain');
    const result = await file.save({ useMasterKey: true });
    expect(result).toBeInstanceOf(Parse.File);
    const newData = new Buffer([4, 5, 6]);
    const newContentType = 'application/pdf';
    const newOptions = {
      tags: {
        tagA: 'some-tag',
      },
      metadata: {
        foo: 'bar',
      },
    };
    expect(createFileSpy).toHaveBeenCalledWith(
      jasmine.any(String),
      newData,
      newContentType,
      newOptions
    );
    const expectedFileName = 'donald_duck.pdf';
    expect(file._name.indexOf(expectedFileName)).toBe(file._name.length - expectedFileName.length);
  });

  it('beforeSave(Parse.File)  should contain metadata and tags saved from client', async () => {
    await reconfigureServer({ filesAdapter: mockAdapter });
    const createFileSpy = spyOn(mockAdapter, 'createFile').and.callThrough();
    Parse.Cloud.beforeSave(Parse.File, async req => {
      expect(req.triggerName).toEqual('beforeSave');
      expect(req.fileSize).toBe(3);
      expect(req.file).toBeInstanceOf(Parse.File);
      expect(req.file.name()).toBe('popeye.txt');
      expect(req.file.metadata()).toEqual({ foo: 'bar' });
      expect(req.file.tags()).toEqual({ bar: 'foo' });
    });
    const file = new Parse.File('popeye.txt', [1, 2, 3], 'text/plain');
    file.setMetadata({ foo: 'bar' });
    file.setTags({ bar: 'foo' });
    const result = await file.save({ useMasterKey: true });
    expect(result).toBeInstanceOf(Parse.File);
    const options = {
      metadata: { foo: 'bar' },
      tags: { bar: 'foo' },
    };
    expect(createFileSpy).toHaveBeenCalledWith(
      jasmine.any(String),
      jasmine.any(Buffer),
      'text/plain',
      options
    );
  });

  it('beforeSave(Parse.File)  should return same file data with new file name', async () => {
    await reconfigureServer({ filesAdapter: mockAdapter });
    const config = Config.get('test');
    config.filesController.options.preserveFileName = true;
    Parse.Cloud.beforeSave(Parse.File, async ({ file }) => {
      expect(file.name()).toBe('popeye.txt');
      const fileData = await file.getData();
      const newFile = new Parse.File('2020-04-01.txt', { base64: fileData });
      return newFile;
    });
    const file = new Parse.File('popeye.txt', [1, 2, 3], 'text/plain');
    const result = await file.save({ useMasterKey: true });
    expect(result.name()).toBe('2020-04-01.txt');
  });

  it('afterSave(Parse.File)  should set fileSize to null if beforeSave returns an already saved file', async () => {
    await reconfigureServer({ filesAdapter: mockAdapter });
    const createFileSpy = spyOn(mockAdapter, 'createFile').and.callThrough();
    Parse.Cloud.beforeSave(Parse.File, req => {
      expect(req.fileSize).toBe(3);
      const newFile = new Parse.File('some-file.txt');
      newFile._url = 'http://www.somewhere.com/parse/files/some-app-id/some-file.txt';
      return newFile;
    });
    Parse.Cloud.afterSave(Parse.File, req => {
      expect(req.fileSize).toBe(null);
    });
    const file = new Parse.File('popeye.txt', [1, 2, 3], 'text/plain');
    const result = await file.save({ useMasterKey: true });
    expect(result).toBe(result);
    expect(result._name).toBe('some-file.txt');
    expect(result._url).toBe('http://www.somewhere.com/parse/files/some-app-id/some-file.txt');
    expect(createFileSpy).not.toHaveBeenCalled();
  });

  it('afterSave(Parse.File)  should throw error', async () => {
    await reconfigureServer({ filesAdapter: mockAdapter });
    Parse.Cloud.afterSave(Parse.File, async () => {
      throw new Parse.Error(400, 'some-error-message');
    });
    const filename = 'donald_duck.pdf';
    const file = new Parse.File(filename, [1, 2, 3], 'text/plain');
    try {
      await file.save({ useMasterKey: true });
    } catch (error) {
      expect(error.message).toBe('some-error-message');
    }
  });

  it('afterSave(Parse.File)  should call with fileObject', async done => {
    await reconfigureServer({ filesAdapter: mockAdapter });
    Parse.Cloud.beforeSave(Parse.File, async req => {
      req.file.setTags({ tagA: 'some-tag' });
      req.file.setMetadata({ foo: 'bar' });
    });
    Parse.Cloud.afterSave(Parse.File, async req => {
      expect(req.master).toBe(true);
      expect(req.file._tags).toEqual({ tagA: 'some-tag' });
      expect(req.file._metadata).toEqual({ foo: 'bar' });
      done();
    });
    const file = new Parse.File('popeye.txt', [1, 2, 3], 'text/plain');
    await file.save({ useMasterKey: true });
  });

  it('afterSave(Parse.File)  should change fileSize when file data changes', async done => {
    await reconfigureServer({ filesAdapter: mockAdapter });
    Parse.Cloud.beforeSave(Parse.File, async req => {
      expect(req.fileSize).toBe(3);
      expect(req.master).toBe(true);
      const newFile = new Parse.File('donald_duck.pdf', [4, 5, 6, 7, 8, 9], 'application/pdf');
      return newFile;
    });
    Parse.Cloud.afterSave(Parse.File, async req => {
      expect(req.fileSize).toBe(6);
      expect(req.master).toBe(true);
      done();
    });
    const file = new Parse.File('popeye.txt', [1, 2, 3], 'text/plain');
    await file.save({ useMasterKey: true });
  });

  it('beforeDelete(Parse.File)  should call with fileObject', async () => {
    await reconfigureServer({ filesAdapter: mockAdapter });
    Parse.Cloud.beforeDelete(Parse.File, req => {
      expect(req.file).toBeInstanceOf(Parse.File);
      expect(req.file._name).toEqual('popeye.txt');
      expect(req.file._url).toEqual('http://www.somewhere.com/popeye.txt');
      expect(req.fileSize).toBe(null);
    });
    const file = new Parse.File('popeye.txt');
    await file.destroy({ useMasterKey: true });
  });

  it('beforeDelete(Parse.File)  should throw error', async done => {
    await reconfigureServer({ filesAdapter: mockAdapter });
    Parse.Cloud.beforeDelete(Parse.File, () => {
      throw new Error('some error message');
    });
    const file = new Parse.File('popeye.txt');
    try {
      await file.destroy({ useMasterKey: true });
    } catch (error) {
      expect(error.message).toBe('some error message');
      done();
    }
  });

  it('afterDelete(Parse.File)  should call with fileObject', async done => {
    await reconfigureServer({ filesAdapter: mockAdapter });
    Parse.Cloud.beforeDelete(Parse.File, req => {
      expect(req.file).toBeInstanceOf(Parse.File);
      expect(req.file._name).toEqual('popeye.txt');
      expect(req.file._url).toEqual('http://www.somewhere.com/popeye.txt');
    });
    Parse.Cloud.afterDelete(Parse.File, req => {
      expect(req.file).toBeInstanceOf(Parse.File);
      expect(req.file._name).toEqual('popeye.txt');
      expect(req.file._url).toEqual('http://www.somewhere.com/popeye.txt');
      done();
    });
    const file = new Parse.File('popeye.txt');
    await file.destroy({ useMasterKey: true });
  });

  it('beforeSave(Parse.File)  should not change file if nothing is returned', async () => {
    await reconfigureServer({ filesAdapter: mockAdapter });
    Parse.Cloud.beforeSave(Parse.File, () => {
      return;
    });
    const file = new Parse.File('popeye.txt', [1, 2, 3], 'text/plain');
    const result = await file.save({ useMasterKey: true });
    expect(result).toBe(file);
  });

  it('throw custom error from beforeSave(Parse.File) ', async done => {
    Parse.Cloud.beforeSave(Parse.File, () => {
      throw new Parse.Error(Parse.Error.SCRIPT_FAILED, 'It should fail');
    });
    try {
      const file = new Parse.File('popeye.txt', [1, 2, 3], 'text/plain');
      await file.save({ useMasterKey: true });
      fail('error should have thrown');
    } catch (e) {
      expect(e.code).toBe(Parse.Error.SCRIPT_FAILED);
      done();
    }
  });

  it('throw empty error from beforeSave(Parse.File)', async done => {
    Parse.Cloud.beforeSave(Parse.File, () => {
      throw null;
    });
    try {
      const file = new Parse.File('popeye.txt', [1, 2, 3], 'text/plain');
      await file.save({ useMasterKey: true });
      fail('error should have thrown');
    } catch (e) {
      expect(e.code).toBe(130);
      done();
    }
  });
});

describe('Parse.File hooks', () => {
  it('find hooks should run', async () => {
    const file = new Parse.File('popeye.txt', [1, 2, 3], 'text/plain');
    await file.save({ useMasterKey: true });
    const user = await Parse.User.signUp('username', 'password');
    const hooks = {
      beforeFind(req) {
        expect(req).toBeDefined();
        expect(req.file).toBeDefined();
        expect(req.triggerName).toBe('beforeFind');
        expect(req.master).toBeFalse();
        expect(req.log).toBeDefined();
      },
      afterFind(req) {
        expect(req).toBeDefined();
        expect(req.file).toBeDefined();
        expect(req.triggerName).toBe('afterFind');
        expect(req.master).toBeFalse();
        expect(req.log).toBeDefined();
        expect(req.forceDownload).toBeFalse();
      },
    };
    for (const hook in hooks) {
      spyOn(hooks, hook).and.callThrough();
      Parse.Cloud[hook](Parse.File, hooks[hook]);
    }
    await request({
      url: file.url(),
      headers: {
        'X-Parse-Application-Id': 'test',
        'X-Parse-REST-API-Key': 'rest',
        'X-Parse-Session-Token': user.getSessionToken(),
      },
    });
    for (const hook in hooks) {
      expect(hooks[hook]).toHaveBeenCalled();
    }
  });

  it('beforeFind can throw', async () => {
    const file = new Parse.File('popeye.txt', [1, 2, 3], 'text/plain');
    await file.save({ useMasterKey: true });
    const user = await Parse.User.signUp('username', 'password');
    const hooks = {
      beforeFind() {
        throw 'unauthorized';
      },
      afterFind() { },
    };
    for (const hook in hooks) {
      spyOn(hooks, hook).and.callThrough();
      Parse.Cloud[hook](Parse.File, hooks[hook]);
    }
    await expectAsync(
      request({
        url: file.url(),
        headers: {
          'X-Parse-Application-Id': 'test',
          'X-Parse-REST-API-Key': 'rest',
          'X-Parse-Session-Token': user.getSessionToken(),
        },
      }).catch(e => {
        throw new Parse.Error(e.data.code, e.data.error);
      })
    ).toBeRejectedWith(new Parse.Error(Parse.Error.SCRIPT_FAILED, 'unauthorized'));

    expect(hooks.beforeFind).toHaveBeenCalled();
    expect(hooks.afterFind).not.toHaveBeenCalled();
  });

  it('afterFind can throw', async () => {
    const file = new Parse.File('popeye.txt', [1, 2, 3], 'text/plain');
    await file.save({ useMasterKey: true });
    const user = await Parse.User.signUp('username', 'password');
    const hooks = {
      beforeFind() { },
      afterFind() {
        throw 'unauthorized';
      },
    };
    for (const hook in hooks) {
      spyOn(hooks, hook).and.callThrough();
      Parse.Cloud[hook](Parse.File, hooks[hook]);
    }
    await expectAsync(
      request({
        url: file.url(),
        headers: {
          'X-Parse-Application-Id': 'test',
          'X-Parse-REST-API-Key': 'rest',
          'X-Parse-Session-Token': user.getSessionToken(),
        },
      }).catch(e => {
        throw new Parse.Error(e.data.code, e.data.error);
      })
    ).toBeRejectedWith(new Parse.Error(Parse.Error.SCRIPT_FAILED, 'unauthorized'));
    for (const hook in hooks) {
      expect(hooks[hook]).toHaveBeenCalled();
    }
  });

  it('can force download', async () => {
    const file = new Parse.File('popeye.txt', [1, 2, 3], 'text/plain');
    await file.save({ useMasterKey: true });
    const user = await Parse.User.signUp('username', 'password');
    Parse.Cloud.afterFind(Parse.File, req => {
      req.forceDownload = true;
    });
    const response = await request({
      url: file.url(),
      headers: {
        'X-Parse-Application-Id': 'test',
        'X-Parse-REST-API-Key': 'rest',
        'X-Parse-Session-Token': user.getSessionToken(),
      },
    });
    expect(response.headers['content-disposition']).toBe(`attachment;filename=${file._name}`);
  });

  it('can set custom response headers in afterFind', async () => {
    const file = new Parse.File('popeye.txt', [1, 2, 3], 'text/plain');
    await file.save({ useMasterKey: true });
    Parse.Cloud.afterFind(Parse.File, req => {
      req.responseHeaders['X-Custom-Header'] = 'custom-value';
    });
    const response = await request({
      url: file.url(),
      headers: {
        'X-Parse-Application-Id': 'test',
        'X-Parse-REST-API-Key': 'rest',
      },
    });
    expect(response.headers['x-custom-header']).toBe('custom-value');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
  });

  it('can override default response headers in afterFind', async () => {
    const file = new Parse.File('popeye.txt', [1, 2, 3], 'text/plain');
    await file.save({ useMasterKey: true });
    Parse.Cloud.afterFind(Parse.File, req => {
      delete req.responseHeaders['X-Content-Type-Options'];
    });
    const response = await request({
      url: file.url(),
      headers: {
        'X-Parse-Application-Id': 'test',
        'X-Parse-REST-API-Key': 'rest',
      },
    });
    expect(response.headers['x-content-type-options']).toBeUndefined();
  });

  it('beforeFind blocks metadata endpoint', async () => {
    const file = new Parse.File('popeye.txt', [1, 2, 3], 'text/plain');
    await file.save({ useMasterKey: true });
    Parse.Cloud.beforeFind(Parse.File, () => {
      throw 'unauthorized';
    });
    await expectAsync(
      request({
        url: `http://localhost:8378/1/files/test/metadata/${file._name}`,
      }).catch(e => {
        throw new Parse.Error(e.data.code, e.data.error);
      })
    ).toBeRejectedWith(new Parse.Error(Parse.Error.SCRIPT_FAILED, 'unauthorized'));
  });

  describe('find trigger return value', () => {
    let file;
    let otherFile;

    const download = (range, url = file.url()) =>
      request({ url, headers: range ? { Range: 'bytes=0-100' } : {} });

    beforeEach(async () => {
      const base64 = text => Buffer.from(text).toString('base64');
      file = new Parse.File('popeye.txt', { base64: base64('original') }, 'text/plain');
      await file.save({ useMasterKey: true });
      otherFile = new Parse.File('olive.csv', { base64: base64('other') }, 'text/csv');
      await otherFile.save({ useMasterKey: true });
    });

    for (const range of [false, true]) {
      const type = range ? 'range request' : 'request';
      // A range request for the stored file is streamed if the files adapter supports it
      const storedFileStatus = () =>
        range && Config.get('test').filesController.adapter.handleFileStream ? 206 : 200;

      it(`applies response settings if afterFind returns a value that is not an object on ${type}`, async () => {
        let value;
        Parse.Cloud.afterFind(Parse.File, req => {
          req.forceDownload = true;
          req.responseHeaders['X-Custom-Header'] = 'custom-value';
          return value;
        });
        for (value of [true, 1, 'text']) {
          const response = await download(range);
          expect(response.status).toBe(storedFileStatus());
          expect(response.text).toBe('original');
          expect(response.headers['content-disposition']).toBe(`attachment;filename=${file._name}`);
          expect(response.headers['x-custom-header']).toBe('custom-value');
          expect(response.headers['x-content-type-options']).toBe('nosniff');
        }
      });

      it(`does not replace the file if afterFind returns a file on ${type}`, async () => {
        Parse.Cloud.afterFind(Parse.File, req => {
          req.forceDownload = true;
          return otherFile;
        });
        const response = await download(range);
        expect(response.status).toBe(storedFileStatus());
        expect(response.text).toBe('original');
        expect(response.headers['content-disposition']).toBe(`attachment;filename=${file._name}`);
        expect(response.headers['x-content-type-options']).toBe('nosniff');
      });

      it(`serves the file of the object that afterFind returns on ${type}`, async () => {
        Parse.Cloud.afterFind(Parse.File, () => ({ file: otherFile }));
        const response = await download(range);
        expect(response.status).toBe(200);
        expect(response.text).toBe('other');
        expect(response.headers['content-type']).toMatch(/^text\/csv/);
        expect(response.headers['content-disposition']).toBeUndefined();
        expect(response.headers['x-content-type-options']).toBe('nosniff');
      });

      it(`serves the file of the object that afterFind returns if it is created from a buffer on ${type}`, async () => {
        Parse.Cloud.afterFind(Parse.File, () => ({
          file: new Parse.File('olive.csv', Buffer.from('other')),
        }));
        const response = await download(range);
        expect(response.status).toBe(200);
        expect(response.text).toBe('other');
        expect(response.headers['content-type']).toMatch(/^text\/csv/);
      });

      it(`rejects if the file of the object that afterFind returns contains no data on ${type}`, async () => {
        Parse.Cloud.afterFind(Parse.File, () => ({ file: new Parse.File('olive.csv') }));
        const response = await download(range).catch(e => e);
        expect(response.status).toBe(403);
        expect(response.data).toEqual({
          code: Parse.Error.SCRIPT_FAILED,
          error: 'File provided by afterFind trigger contains no data.',
        });
      });

      it(`answers that the file is not found if afterFind returns a file for a missing file on ${type}`, async () => {
        Parse.Cloud.afterFind(Parse.File, () => ({ file: otherFile }));
        const url = file.url().replace(file._name, 'missing.txt');
        const response = await download(range, url).catch(e => e);
        expect(response.status).toBe(404);
        expect(response.text).toBe('File not found.');
      });

      it(`applies response settings of the request that the object returned by afterFind does not set on ${type}`, async () => {
        Parse.Cloud.afterFind(Parse.File, req => {
          req.forceDownload = true;
          req.responseHeaders['X-Custom-Header'] = 'custom-value';
          return { file: otherFile };
        });
        const response = await download(range);
        expect(response.status).toBe(200);
        expect(response.text).toBe('other');
        expect(response.headers['content-disposition']).toBe(
          `attachment;filename=${otherFile._name}`
        );
        expect(response.headers['x-custom-header']).toBe('custom-value');
        expect(response.headers['x-content-type-options']).toBe('nosniff');
      });

      it(`applies response settings of the object returned by afterFind over those of the request on ${type}`, async () => {
        Parse.Cloud.afterFind(Parse.File, req => {
          req.forceDownload = true;
          req.responseHeaders['X-Custom-Header'] = 'request-value';
          return { forceDownload: false, responseHeaders: { 'X-Custom-Header': 'returned-value' } };
        });
        const response = await download(range);
        expect(response.status).toBe(storedFileStatus());
        expect(response.text).toBe('original');
        expect(response.headers['content-disposition']).toBeUndefined();
        expect(response.headers['x-custom-header']).toBe('returned-value');
        expect(response.headers['x-content-type-options']).toBeUndefined();
      });

      it(`serves the stored file if the object returned by afterFind does not set a file on ${type}`, async () => {
        let value;
        Parse.Cloud.afterFind(Parse.File, () => value);
        for (value of [
          { forceDownload: true },
          { file: null, forceDownload: true, responseHeaders: null },
        ]) {
          const response = await download(range);
          expect(response.status).toBe(storedFileStatus());
          expect(response.text).toBe('original');
          expect(response.headers['content-disposition']).toBe(`attachment;filename=${file._name}`);
          expect(response.headers['x-content-type-options']).toBe('nosniff');
        }
      });

      it(`applies response settings if afterFind returns the request on ${type}`, async () => {
        Parse.Cloud.afterFind(Parse.File, req => {
          req.forceDownload = true;
          return req;
        });
        const response = await download(range);
        expect(response.status).toBe(storedFileStatus());
        expect(response.text).toBe('original');
        expect(response.headers['content-disposition']).toBe(`attachment;filename=${file._name}`);
        expect(response.headers['x-content-type-options']).toBe('nosniff');
      });

      it(`can remove default response headers by assigning a new object in afterFind on ${type}`, async () => {
        Parse.Cloud.afterFind(Parse.File, req => {
          req.responseHeaders = {};
        });
        const response = await download(range);
        expect(response.status).toBe(storedFileStatus());
        expect(response.text).toBe('original');
        expect(response.headers['x-content-type-options']).toBeUndefined();
      });

      it(`ignores a value returned by beforeFind that is not an object with a file on ${type}`, async () => {
        let value;
        Parse.Cloud.beforeFind(Parse.File, () => value);
        const settings = {
          forceDownload: true,
          responseHeaders: { 'X-Custom-Header': 'custom-value' },
        };
        for (value of [true, 'text', otherFile, {}, settings]) {
          const response = await download(range);
          expect(response.status).toBe(storedFileStatus());
          expect(response.text).toBe('original');
          expect(response.headers['content-disposition']).toBeUndefined();
          expect(response.headers['x-custom-header']).toBeUndefined();
          expect(response.headers['x-content-type-options']).toBe('nosniff');
        }
      });

      it(`serves the stored file that the object returned by beforeFind names on ${type}`, async () => {
        let afterFind;
        Parse.Cloud.beforeFind(Parse.File, () => ({ file: otherFile }));
        Parse.Cloud.afterFind(Parse.File, req => afterFind(req));
        for (afterFind of [
          req => {
            req.forceDownload = true;
          },
          () => ({ forceDownload: true }),
        ]) {
          const response = await download(range);
          expect(response.status).toBe(storedFileStatus());
          expect(response.text).toBe('other');
          expect(response.headers['content-type']).toMatch(/^text\/csv/);
          expect(response.headers['content-disposition']).toBe(
            `attachment;filename=${otherFile._name}`
          );
        }
      });
    }
  });

  describe('find trigger file data', () => {
    let file;
    let otherFile;
    let adapter;

    const base64 = text => Buffer.from(text).toString('base64');
    const text = data => Buffer.from(data, 'base64').toString();
    const urlOf = name => file.url().replace(file._name, name);
    const download = (range, url = file.url()) =>
      request({ url, headers: range ? { Range: 'bytes=0-100' } : {} });
    const getMetadata = name =>
      request({ url: `http://localhost:8378/1/files/test/metadata/${name}` });

    beforeEach(async () => {
      file = new Parse.File('popeye.txt', { base64: base64('original') }, 'text/plain');
      await file.save({ useMasterKey: true });
      otherFile = new Parse.File('olive.csv', { base64: base64('other') }, 'text/csv');
      await otherFile.save({ useMasterKey: true });
      adapter = Config.get('test').filesController.adapter;
      spyOn(adapter, 'getFileData').and.callThrough();
    });

    afterEach(async () => {
      for (const name of ['empty.txt', 'created.txt']) {
        await adapter.deleteFile(name).catch(() => {});
      }
    });

    for (const range of [false, true]) {
      const type = range ? 'range request' : 'request';
      // A range request for the stored file is streamed if the files adapter supports it
      const isStreamed = () => range && !!adapter.handleFileStream;

      for (const trigger of ['beforeFind', 'afterFind']) {
        it(`provides the file data in ${trigger} on ${type}`, async () => {
          const data = [];
          Parse.Cloud[trigger](Parse.File, async req => {
            data.push(text(await req.file.getData()));
          });
          const response = await download(range);
          expect(response.status).toBe(isStreamed() ? 206 : 200);
          expect(response.text).toBe('original');
          expect(data).toEqual(['original']);
        });
      }

      it(`answers that the file is not found if beforeFind asks for the data of a missing file on ${type}`, async () => {
        Parse.Cloud.beforeFind(Parse.File, async req => {
          await req.file.getData();
        });
        const response = await download(range, urlOf('missing.txt')).catch(e => e);
        expect(response.status).toBe(404);
        expect(response.text).toBe('File not found.');
      });

      it(`serves a file that beforeFind stores after it asked for the data of the missing file on ${type}`, async () => {
        const data = [];
        Parse.Cloud.beforeFind(Parse.File, async req => {
          await req.file.getData().catch(() => {});
          await adapter.createFile(req.file.name(), Buffer.from('created'), 'text/plain');
          data.push(text(await req.file.getData()));
        });
        const response = await download(range, urlOf('created.txt'));
        expect(response.text).toBe('created');
        expect(data).toEqual(['created']);
      });

      it(`reads the stored file once if both triggers ask for the file data on ${type}`, async () => {
        const data = [];
        const trigger = async req => {
          const results = await Promise.all([req.file.getData(), req.file.getData()]);
          data.push(...results.map(text));
        };
        Parse.Cloud.beforeFind(Parse.File, trigger);
        Parse.Cloud.afterFind(Parse.File, trigger);
        const response = await download(range);
        expect(response.text).toBe('original');
        expect(data).toEqual(['original', 'original', 'original', 'original']);
        expect(adapter.getFileData).toHaveBeenCalledTimes(1);
      });

      it(`reads the stored file only to serve it if no trigger asks for the file data on ${type}`, async () => {
        Parse.Cloud.beforeFind(Parse.File, () => {});
        Parse.Cloud.afterFind(Parse.File, () => {});
        const response = await download(range);
        expect(response.text).toBe('original');
        expect(adapter.getFileData).toHaveBeenCalledTimes(isStreamed() ? 0 : 1);
      });

      it(`provides the data of the stored file that beforeFind names in afterFind on ${type}`, async () => {
        const data = [];
        Parse.Cloud.beforeFind(Parse.File, () => ({ file: otherFile }));
        Parse.Cloud.afterFind(Parse.File, async req => {
          data.push(text(await req.file.getData()));
        });
        const response = await download(range);
        expect(response.text).toBe('other');
        expect(data).toEqual(['other']);
      });

      it(`provides the data of each stored file if beforeFind asks for the file data and names another file on ${type}`, async () => {
        const data = [];
        Parse.Cloud.beforeFind(Parse.File, async req => {
          data.push(text(await req.file.getData()));
          return { file: otherFile };
        });
        Parse.Cloud.afterFind(Parse.File, async req => {
          data.push(text(await req.file.getData()));
        });
        const response = await download(range);
        expect(response.text).toBe('other');
        expect(data).toEqual(['original', 'other']);
        expect(adapter.getFileData.calls.allArgs()).toEqual([[file._name], [otherFile._name]]);
      });

      it(`serves a file that afterFind creates from the file data on ${type}`, async () => {
        Parse.Cloud.afterFind(Parse.File, async req => {
          const changed = text(await req.file.getData()).toUpperCase();
          return { file: new Parse.File('copy.txt', { base64: base64(changed) }) };
        });
        const response = await download(range);
        expect(response.status).toBe(200);
        expect(response.text).toBe('ORIGINAL');
        expect(adapter.getFileData).toHaveBeenCalledTimes(1);
      });
    }

    // afterFind runs for a missing file only if the download is streamed
    it_only_db('mongo')(
      'answers that the file is not found if afterFind asks for the data of a missing file on range request',
      async () => {
        Parse.Cloud.afterFind(Parse.File, async req => {
          await req.file.getData();
        });
        const response = await download(true, urlOf('missing.txt')).catch(e => e);
        expect(response.status).toBe(404);
        expect(response.text).toBe('File not found.');
      }
    );

    it('answers with the error that a trigger throws after it asked for the data of a missing file', async () => {
      Parse.Cloud.beforeFind(Parse.File, async req => {
        await req.file.getData().catch(() => {});
        throw 'unauthorized';
      });
      const response = await download(false, urlOf('missing.txt')).catch(e => e);
      expect(response.status).toBe(403);
      expect(response.data).toEqual({ code: Parse.Error.SCRIPT_FAILED, error: 'unauthorized' });
    });

    const changes = {
      'base64 data': changedFile => {
        changedFile._data = base64('changed');
      },
      'a buffer': changedFile => {
        changedFile._data = undefined;
        changedFile._source = { format: 'buffer', buffer: Buffer.from('changed') };
      },
    };
    for (const [form, change] of Object.entries(changes)) {
      it(`provides ${form} that afterFind sets on the file`, async () => {
        const data = [];
        Parse.Cloud.afterFind(Parse.File, async req => {
          change(req.file);
          data.push(text(await req.file.getData()));
        });
        const response = await download(false);
        expect(response.text).toBe('changed');
        expect(data).toEqual(['changed']);
      });
    }

    it('does not provide the stored data for a file that afterFind empties', async () => {
      const data = [];
      Parse.Cloud.afterFind(Parse.File, async req => {
        req.file._data = '';
        data.push(await req.file.getData().catch(() => undefined));
      });
      const response = await download(false);
      expect(response.status).toBe(200);
      expect(response.text).toBe('');
      expect(data).not.toEqual([base64('original')]);
    });

    it('rejects with a file read error if a trigger asks for the data of a missing file', async () => {
      let error;
      Parse.Cloud.beforeFind(Parse.File, async req => {
        error = await req.file.getData().catch(e => e);
      });
      const response = await download(false, urlOf('missing.txt')).catch(e => e);
      expect(response.status).toBe(404);
      expect(error).toBeInstanceOf(Parse.Error);
      expect(error.code).toBe(Parse.Error.FILE_READ_ERROR);
    });

    for (const trigger of ['beforeFind', 'afterFind']) {
      it(`provides the data of an empty file in ${trigger}`, async () => {
        await adapter.createFile('empty.txt', Buffer.alloc(0), 'text/plain');
        const data = [];
        Parse.Cloud[trigger](Parse.File, async req => {
          data.push(await req.file.getData());
        });
        const response = await download(false, urlOf('empty.txt'));
        expect(response.status).toBe(200);
        expect(data).toEqual(['']);
      });

      it(`provides the file data in ${trigger} of a file metadata request`, async () => {
        const data = [];
        Parse.Cloud[trigger](Parse.File, async req => {
          data.push(text(await req.file.getData()));
        });
        const response = await getMetadata(file._name);
        expect(response.status).toBe(200);
        expect(data).toEqual(['original']);
      });

      it(`answers a file metadata request for a missing file with an empty object if ${trigger} asks for the file data`, async () => {
        Parse.Cloud[trigger](Parse.File, async req => {
          await req.file.getData();
        });
        const response = await getMetadata('missing.txt');
        expect(response.status).toBe(200);
        expect(response.data).toEqual({});
      });
    }

    it('reads the stored file once if both triggers ask for the file data in a file metadata request', async () => {
      const data = [];
      const trigger = async req => {
        data.push(text(await req.file.getData()));
      };
      Parse.Cloud.beforeFind(Parse.File, trigger);
      Parse.Cloud.afterFind(Parse.File, trigger);
      const response = await getMetadata(file._name);
      expect(response.status).toBe(200);
      expect(data).toEqual(['original', 'original']);
      expect(adapter.getFileData).toHaveBeenCalledTimes(1);
    });

    it('does not read the stored file in a file metadata request if no trigger asks for the file data', async () => {
      Parse.Cloud.beforeFind(Parse.File, () => {});
      Parse.Cloud.afterFind(Parse.File, () => {});
      const response = await getMetadata(file._name);
      expect(response.status).toBe(200);
      expect(adapter.getFileData).not.toHaveBeenCalled();
    });

    const namings = {
      'a returned file': () => ({ file: otherFile }),
      'the name of the file': req => {
        req.file._name = otherFile._name;
      },
    };
    for (const [naming, beforeFind] of Object.entries(namings)) {
      it(`provides the stored file that beforeFind names with ${naming} in afterFind of a file metadata request`, async () => {
        const files = [];
        Parse.Cloud.beforeFind(Parse.File, beforeFind);
        Parse.Cloud.afterFind(Parse.File, async req => {
          files.push([req.file.name(), text(await req.file.getData())]);
        });
        const response = await getMetadata(file._name);
        expect(response.status).toBe(200);
        expect(files).toEqual([[otherFile._name, 'other']]);
      });
    }

    it('provides the file of beforeFind in afterFind of a file metadata request if beforeFind names no other file', async () => {
      const files = [];
      const trigger = req => {
        files.push(req.file);
      };
      Parse.Cloud.beforeFind(Parse.File, trigger);
      Parse.Cloud.afterFind(Parse.File, trigger);
      const response = await getMetadata(file._name);
      expect(response.status).toBe(200);
      expect(files.length).toBe(2);
      expect(files[1]).toBe(files[0]);
    });

    it('answers a file metadata request with the error that a trigger throws after it asked for the data of a missing file', async () => {
      Parse.Cloud.afterFind(Parse.File, async req => {
        await req.file.getData().catch(() => {});
        throw 'unauthorized';
      });
      const response = await getMetadata('missing.txt').catch(e => e);
      expect(response.status).toBe(403);
      expect(response.data).toEqual({ code: Parse.Error.SCRIPT_FAILED, error: 'unauthorized' });
    });
  });

  describe('find trigger request', () => {
    let file;

    const requests = {
      'file download': () => ({ url: file.url() }),
      'file download with a range': () => ({ url: file.url(), headers: { Range: 'bytes=0-1' } }),
      'file metadata request': () => ({
        url: `http://localhost:8378/1/files/test/metadata/${file._name}`,
      }),
    };
    const send = (name, headers) => {
      const options = requests[name]();
      return request({ ...options, headers: { ...options.headers, ...headers } });
    };

    beforeEach(async () => {
      file = new Parse.File('popeye.txt', [1, 2, 3], 'text/plain');
      await file.save({ useMasterKey: true });
    });

    for (const trigger of ['beforeFind', 'afterFind']) {
      for (const name of Object.keys(requests)) {
        it(`provides the request headers and the client IP address in ${trigger} of a ${name}`, async () => {
          await reconfigureServer({ trustProxy: true });
          const triggerRequests = [];
          Parse.Cloud[trigger](Parse.File, req => {
            triggerRequests.push({ header: req.headers?.['x-custom-header'], ip: req.ip });
          });
          await send(name, { 'X-Custom-Header': 'custom-value', 'X-Forwarded-For': '203.0.113.7' });
          expect(triggerRequests).toEqual([{ header: 'custom-value', ip: '203.0.113.7' }]);
        });
      }
    }

    it('provides the IP address of the connection in a find trigger if no proxy is trusted', async () => {
      const ips = [];
      Parse.Cloud.beforeFind(Parse.File, req => {
        ips.push(req.ip);
      });
      await send('file download', { 'X-Forwarded-For': '203.0.113.7' });
      expect(ips.length).toBe(1);
      expect(['127.0.0.1', '::1', '::ffff:127.0.0.1']).toContain(ips[0]);
    });
  });
});

describe('Cloud Config hooks', () => {
  function testConfig() {
    return Parse.Config.save({ internal: 'i', string: 's', number: 12 }, { internal: true });
  }

  it_id('997fe20a-96f7-454a-a5b0-c155b8d02f05')(it)('beforeSave(Parse.Config) can run hook with new config', async () => {
    let count = 0;
    Parse.Cloud.beforeSave(Parse.Config, (req) => {
      expect(req.object).toBeDefined();
      expect(req.original).toBeUndefined();
      expect(req.user).toBeUndefined();
      expect(req.headers).toBeDefined();
      expect(req.ip).toBeDefined();
      expect(req.installationId).toBeDefined();
      expect(req.context).toBeDefined();
      const config = req.object;
      expect(config.get('internal')).toBe('i');
      expect(config.get('string')).toBe('s');
      expect(config.get('number')).toBe(12);
      count += 1;
    });
    await testConfig();
    const config = await Parse.Config.get({ useMasterKey: true });
    expect(config.get('internal')).toBe('i');
    expect(config.get('string')).toBe('s');
    expect(config.get('number')).toBe(12);
    expect(count).toBe(1);
  });

  it_id('06a9b66c-ffb4-43d1-a025-f7d2192500e7')(it)('beforeSave(Parse.Config) can run hook with existing config', async () => {
    let count = 0;
    Parse.Cloud.beforeSave(Parse.Config, (req) => {
      if (count === 0) {
        expect(req.object.get('number')).toBe(12);
        expect(req.original).toBeUndefined();
      }
      if (count === 1) {
        expect(req.object.get('number')).toBe(13);
        expect(req.original.get('number')).toBe(12);
      }
      count += 1;
    });
    await testConfig();
    await Parse.Config.save({ number: 13 });
    expect(count).toBe(2);
  });

  it_id('ca76de8e-671b-4c2d-9535-bd28a855fa1a')(it)('beforeSave(Parse.Config) should not change config if nothing is returned', async () => {
    let count = 0;
    Parse.Cloud.beforeSave(Parse.Config, () => {
      count += 1;
      return;
    });
    await testConfig();
    const config = await Parse.Config.get({ useMasterKey: true });
    expect(config.get('internal')).toBe('i');
    expect(config.get('string')).toBe('s');
    expect(config.get('number')).toBe(12);
    expect(count).toBe(1);
  });

  it('beforeSave(Parse.Config) throw custom error', async () => {
    Parse.Cloud.beforeSave(Parse.Config, () => {
      throw new Parse.Error(Parse.Error.SCRIPT_FAILED, 'It should fail');
    });
    try {
      await testConfig();
      fail('error should have thrown');
    } catch (e) {
      expect(e.code).toBe(Parse.Error.SCRIPT_FAILED);
      expect(e.message).toBe('It should fail');
    }
  });

  it('beforeSave(Parse.Config) throw string error', async () => {
    Parse.Cloud.beforeSave(Parse.Config, () => {
      throw 'before save failed';
    });
    try {
      await testConfig();
      fail('error should have thrown');
    } catch (e) {
      expect(e.code).toBe(Parse.Error.SCRIPT_FAILED);
      expect(e.message).toBe('before save failed');
    }
  });

  it('beforeSave(Parse.Config) throw empty error', async () => {
    Parse.Cloud.beforeSave(Parse.Config, () => {
      throw null;
    });
    try {
      await testConfig();
      fail('error should have thrown');
    } catch (e) {
      expect(e.code).toBe(Parse.Error.SCRIPT_FAILED);
      expect(e.message).toBe('Script failed. Unknown error.');
    }
  });

  it_id('3e7a75c0-6c2e-4c7e-b042-6eb5f23acf94')(it)('afterSave(Parse.Config) can run hook with new config', async () => {
    let count = 0;
    Parse.Cloud.afterSave(Parse.Config, (req) => {
      expect(req.object).toBeDefined();
      expect(req.original).toBeUndefined();
      expect(req.user).toBeUndefined();
      expect(req.headers).toBeDefined();
      expect(req.ip).toBeDefined();
      expect(req.installationId).toBeDefined();
      expect(req.context).toBeDefined();
      const config = req.object;
      expect(config.get('internal')).toBe('i');
      expect(config.get('string')).toBe('s');
      expect(config.get('number')).toBe(12);
      count += 1;
    });
    await testConfig();
    const config = await Parse.Config.get({ useMasterKey: true });
    expect(config.get('internal')).toBe('i');
    expect(config.get('string')).toBe('s');
    expect(config.get('number')).toBe(12);
    expect(count).toBe(1);
  });

  it_id('5cffb28a-2924-4857-84bb-f5778d80372a')(it)('afterSave(Parse.Config) can run hook with existing config', async () => {
    let count = 0;
    Parse.Cloud.afterSave(Parse.Config, (req) => {
      if (count === 0) {
        expect(req.object.get('number')).toBe(12);
        expect(req.original).toBeUndefined();
      }
      if (count === 1) {
        expect(req.object.get('number')).toBe(13);
        expect(req.original.get('number')).toBe(12);
      }
      count += 1;
    });
    await testConfig();
    await Parse.Config.save({ number: 13 });
    expect(count).toBe(2);
  });

  it_id('49883992-ce91-4797-85f9-7cce1f819407')(it)('afterSave(Parse.Config) should throw error', async () => {
    Parse.Cloud.afterSave(Parse.Config, () => {
      throw new Parse.Error(400, 'It should fail');
    });
    try {
      await testConfig();
      fail('error should have thrown');
    } catch (e) {
      expect(e.code).toBe(400);
      expect(e.message).toBe('It should fail');
    }
  });
});

describe('sendEmail', () => {
  it('can send email via Parse.Cloud', async done => {
    const emailAdapter = {
      sendMail: mailData => {
        expect(mailData).toBeDefined();
        expect(mailData.to).toBe('test');
        reconfigureServer().then(done, done);
      },
    };
    await reconfigureServer({
      emailAdapter: emailAdapter,
    });
    const mailData = { to: 'test' };
    await Parse.Cloud.sendEmail(mailData);
  });

  it('cannot send email without adapter', async () => {
    const logger = require('../lib/logger').logger;
    spyOn(logger, 'error').and.callFake(() => { });
    await Parse.Cloud.sendEmail({});
    expect(logger.error).toHaveBeenCalledWith(
      'Failed to send email because no mail adapter is configured for Parse Server.'
    );
  });
});

describe('beforePasswordResetRequest hook', () => {
  it('should run beforePasswordResetRequest with valid user', async () => {
    let hit = 0;
    let sendPasswordResetEmailCalled = false;
    const emailAdapter = {
      sendVerificationEmail: () => Promise.resolve(),
      sendPasswordResetEmail: () => {
        sendPasswordResetEmailCalled = true;
      },
      sendMail: () => {},
    };

    await reconfigureServer({
      appName: 'test',
      emailAdapter: emailAdapter,
      publicServerURL: 'http://localhost:8378/1',
    });

    Parse.Cloud.beforePasswordResetRequest(req => {
      hit++;
      expect(req.object).toBeDefined();
      expect(req.object.get('email')).toEqual('test@example.com');
      expect(req.object.get('username')).toEqual('testuser');
    });

    const user = new Parse.User();
    user.setUsername('testuser');
    user.setPassword('password');
    user.set('email', 'test@example.com');
    await user.signUp();

    await Parse.User.requestPasswordReset('test@example.com');
    expect(hit).toBe(1);
    expect(sendPasswordResetEmailCalled).toBe(true);
  });

  it('should be able to block password reset request if an error is thrown', async () => {
    let hit = 0;
    let sendPasswordResetEmailCalled = false;
    const emailAdapter = {
      sendVerificationEmail: () => Promise.resolve(),
      sendPasswordResetEmail: () => {
        sendPasswordResetEmailCalled = true;
      },
      sendMail: () => {},
    };

    await reconfigureServer({
      appName: 'test',
      emailAdapter: emailAdapter,
      publicServerURL: 'http://localhost:8378/1',
    });

    Parse.Cloud.beforePasswordResetRequest(req => {
      hit++;
      throw new Error('password reset blocked');
    });

    const user = new Parse.User();
    user.setUsername('testuser');
    user.setPassword('password');
    user.set('email', 'test@example.com');
    await user.signUp();

    try {
      await Parse.User.requestPasswordReset('test@example.com');
      throw new Error('should not have sent password reset email.');
    } catch (e) {
      expect(e.message).toBe('password reset blocked');
    }
    expect(hit).toBe(1);
    expect(sendPasswordResetEmailCalled).toBe(false);
  });

  it('should not run beforePasswordResetRequest if email does not exist', async () => {
    let hit = 0;
    const emailAdapter = {
      sendVerificationEmail: () => Promise.resolve(),
      sendPasswordResetEmail: () => {},
      sendMail: () => {},
    };

    await reconfigureServer({
      appName: 'test',
      emailAdapter: emailAdapter,
      publicServerURL: 'http://localhost:8378/1',
    });

    Parse.Cloud.beforePasswordResetRequest(req => {
      hit++;
    });

    await Parse.User.requestPasswordReset('nonexistent@example.com');

    expect(hit).toBe(0);
  });

  it('should have expected data in request in beforePasswordResetRequest', async () => {
    const emailAdapter = {
      sendVerificationEmail: () => Promise.resolve(),
      sendPasswordResetEmail: () => {},
      sendMail: () => {},
    };

    await reconfigureServer({
      appName: 'test',
      emailAdapter: emailAdapter,
      publicServerURL: 'http://localhost:8378/1',
    });

    const base64 = 'V29ya2luZyBhdCBQYXJzZSBpcyBncmVhdCE=';
    const file = new Parse.File('myfile.txt', { base64 });
    await file.save();

    Parse.Cloud.beforePasswordResetRequest(req => {
      expect(req.object).toBeDefined();
      expect(req.object.get('email')).toBeDefined();
      expect(req.object.get('email')).toBe('test2@example.com');
      expect(req.object.get('file')).toBeDefined();
      expect(req.object.get('file')).toBeInstanceOf(Parse.File);
      expect(req.object.get('file').name()).toContain('myfile.txt');
      expect(req.headers).toBeDefined();
      expect(req.ip).toBeDefined();
      expect(req.installationId).toBeDefined();
      expect(req.context).toBeDefined();
      expect(req.config).toBeDefined();
    });

    const user = new Parse.User();
    user.setUsername('testuser2');
    user.setPassword('password');
    user.set('email', 'test2@example.com');
    user.set('file', file);
    await user.signUp();

    await Parse.User.requestPasswordReset('test2@example.com');
  });

  it('should validate that only _User class is allowed for beforePasswordResetRequest', () => {
    expect(() => {
      Parse.Cloud.beforePasswordResetRequest('SomeClass', () => { });
    }).toThrow('Only the _User class is allowed for the beforeLogin, afterLogin, and beforePasswordResetRequest triggers');
    expect(() => {
      Parse.Cloud.beforePasswordResetRequest(() => { });
    }).not.toThrow();
    expect(() => {
      Parse.Cloud.beforePasswordResetRequest('_User', () => { });
    }).not.toThrow();
    expect(() => {
      Parse.Cloud.beforePasswordResetRequest(Parse.User, () => { });
    }).not.toThrow();
  });

  describe('Express-style cloud functions with (req, res) parameters', () => {
    it('should support express-style cloud function with res.success()', async () => {
      Parse.Cloud.define('expressStyleFunction', (req, res) => {
        res.success({ message: 'Hello from express style!' });
      });

      const result = await Parse.Cloud.run('expressStyleFunction', {});
      expect(result.message).toEqual('Hello from express style!');
    });

    it('should support express-style cloud function with res.error()', async () => {
      Parse.Cloud.define('expressStyleError', (req, res) => {
        res.error('Custom error message');
      });

      await expectAsync(Parse.Cloud.run('expressStyleError', {})).toBeRejectedWith(
        new Parse.Error(Parse.Error.SCRIPT_FAILED, 'Custom error message')
      );
    });

    it('should support setting custom HTTP status code with res.status().success()', async () => {
      Parse.Cloud.define('customStatusCode', (req, res) => {
        res.status(201).success({ created: true });
      });

      const response = await request({
        method: 'POST',
        url: 'http://localhost:8378/1/functions/customStatusCode',
        headers: {
          'X-Parse-Application-Id': 'test',
          'X-Parse-REST-API-Key': 'rest',
        },
        json: true,
        body: {},
      });

      expect(response.status).toBe(201);
      expect(response.data.result.created).toBe(true);
    });

    it('should support 401 unauthorized status code with error', async () => {
      Parse.Cloud.define('unauthorizedFunction', (req, res) => {
        if (!req.user) {
          res.status(401).error('Unauthorized access');
        } else {
          res.success({ message: 'Authorized' });
        }
      });

      await expectAsync(
        request({
          method: 'POST',
          url: 'http://localhost:8378/1/functions/unauthorizedFunction',
          headers: {
            'X-Parse-Application-Id': 'test',
            'X-Parse-REST-API-Key': 'rest',
          },
          json: true,
          body: {},
        })
      ).toBeRejected();
    });

    it('should support 404 not found status code with error', async () => {
      Parse.Cloud.define('notFoundFunction', (req, res) => {
        res.status(404).error('Resource not found');
      });

      await expectAsync(
        request({
          method: 'POST',
          url: 'http://localhost:8378/1/functions/notFoundFunction',
          headers: {
            'X-Parse-Application-Id': 'test',
            'X-Parse-REST-API-Key': 'rest',
          },
          json: true,
          body: {},
        })
      ).toBeRejected();
    });

    it('should default to 200 status code when not specified', async () => {
      Parse.Cloud.define('defaultStatusCode', (req, res) => {
        res.success({ message: 'Default status' });
      });

      const response = await request({
        method: 'POST',
        url: 'http://localhost:8378/1/functions/defaultStatusCode',
        headers: {
          'X-Parse-Application-Id': 'test',
          'X-Parse-REST-API-Key': 'rest',
        },
        json: true,
        body: {},
      });

      expect(response.status).toBe(200);
      expect(response.data.result.message).toBe('Default status');
    });

    it('should maintain backward compatibility with single-parameter functions', async () => {
      Parse.Cloud.define('traditionalFunction', (req) => {
        return { message: 'Traditional style works!' };
      });

      const result = await Parse.Cloud.run('traditionalFunction', {});
      expect(result.message).toEqual('Traditional style works!');
    });

    it('should maintain backward compatibility with implicit return functions', async () => {
      Parse.Cloud.define('implicitReturnFunction', () => 'Implicit return works!');

      const result = await Parse.Cloud.run('implicitReturnFunction', {});
      expect(result).toEqual('Implicit return works!');
    });

    it('should support async express-style functions', async () => {
      Parse.Cloud.define('asyncExpressStyle', async (req, res) => {
        await new Promise(resolve => setTimeout(resolve, 10));
        res.success({ async: true });
      });

      const result = await Parse.Cloud.run('asyncExpressStyle', {});
      expect(result.async).toBe(true);
    });

    it('should access request parameters in express-style functions', async () => {
      Parse.Cloud.define('expressWithParams', (req, res) => {
        const { name } = req.params;
        res.success({ greeting: `Hello, ${name}!` });
      });

      const result = await Parse.Cloud.run('expressWithParams', { name: 'World' });
      expect(result.greeting).toEqual('Hello, World!');
    });

    it('should access user in express-style functions', async () => {
      const user = new Parse.User();
      user.set('username', 'testuser');
      user.set('password', 'testpass');
      await user.signUp();

      Parse.Cloud.define('expressWithUser', (req, res) => {
        if (req.user) {
          res.success({ username: req.user.get('username') });
        } else {
          res.status(401).error('Not authenticated');
        }
      });

      const result = await Parse.Cloud.run('expressWithUser', {});
      expect(result.username).toEqual('testuser');

      await Parse.User.logOut();
    });

    it('should support setting custom headers with res.header()', async () => {
      Parse.Cloud.define('customHeaderFunction', (req, res) => {
        res.header('X-Custom-Header', 'custom-value').success({ message: 'OK' });
      });

      const response = await request({
        method: 'POST',
        url: 'http://localhost:8378/1/functions/customHeaderFunction',
        headers: {
          'X-Parse-Application-Id': 'test',
          'X-Parse-REST-API-Key': 'rest',
        },
        json: true,
        body: {},
      });

      expect(response.status).toBe(200);
      expect(response.headers['x-custom-header']).toBe('custom-value');
      expect(response.data.result.message).toBe('OK');
    });

    it('should support setting multiple custom headers', async () => {
      Parse.Cloud.define('multipleHeadersFunction', (req, res) => {
        res.header('X-Header-One', 'value1')
          .header('X-Header-Two', 'value2')
          .success({ message: 'Multiple headers' });
      });

      const response = await request({
        method: 'POST',
        url: 'http://localhost:8378/1/functions/multipleHeadersFunction',
        headers: {
          'X-Parse-Application-Id': 'test',
          'X-Parse-REST-API-Key': 'rest',
        },
        json: true,
        body: {},
      });

      expect(response.status).toBe(200);
      expect(response.headers['x-header-one']).toBe('value1');
      expect(response.headers['x-header-two']).toBe('value2');
      expect(response.data.result.message).toBe('Multiple headers');
    });

    it('should support combining status code and custom headers', async () => {
      Parse.Cloud.define('statusAndHeaderFunction', (req, res) => {
        res.status(201)
          .header('X-Resource-Id', '12345')
          .success({ created: true });
      });

      const response = await request({
        method: 'POST',
        url: 'http://localhost:8378/1/functions/statusAndHeaderFunction',
        headers: {
          'X-Parse-Application-Id': 'test',
          'X-Parse-REST-API-Key': 'rest',
        },
        json: true,
        body: {},
      });

      expect(response.status).toBe(201);
      expect(response.headers['x-resource-id']).toBe('12345');
      expect(response.data.result.created).toBe(true);
    });
  });
});
