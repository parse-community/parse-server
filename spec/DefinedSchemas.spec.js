const { DefinedSchemas } = require('../lib/SchemaMigrations/DefinedSchemas');
const Config = require('../lib/Config');
const SchemaController = require('../lib/Controllers/SchemaController').default;

const cleanUpIndexes = schema => {
  if (schema.indexes) {
    delete schema.indexes._id_;
    if (!Object.keys(schema.indexes).length) {
      delete schema.indexes;
    }
  }
};

describe('DefinedSchemas', () => {
  let config;
  afterEach(async () => {
    config = Config.get('test');
    if (config) {
      await config.database.adapter.deleteAllClasses();
    }
  });

  describe('Fields', () => {
    it('should keep default fields if not provided', async () => {
      const server = await reconfigureServer();
      // Will perform create
      await new DefinedSchemas({ definitions: [{ className: 'Test' }] }, server.config).execute();
      let schema = await new Parse.Schema('Test').get();
      const expectedFields = {
        objectId: { type: 'String' },
        createdAt: { type: 'Date' },
        updatedAt: { type: 'Date' },
        ACL: { type: 'ACL' },
      };
      expect(schema.fields).toEqual(expectedFields);

      await server.config.schemaCache.clear();
      // Will perform update
      await new DefinedSchemas({ definitions: [{ className: 'Test' }] }, server.config).execute();
      schema = await new Parse.Schema('Test').get();
      expect(schema.fields).toEqual(expectedFields);
    });
    it('should protect default fields', async () => {
      const server = await reconfigureServer();

      const schemas = {
        definitions: [
          {
            className: '_User',
            fields: {
              email: 'Object',
            },
          },
          {
            className: '_Role',
            fields: {
              users: 'Object',
            },
          },
          {
            className: '_Installation',
            fields: {
              installationId: 'Object',
            },
          },
          {
            className: 'Test',
            fields: {
              createdAt: { type: 'Object' },
              objectId: { type: 'Number' },
              updatedAt: { type: 'String' },
              ACL: { type: 'String' },
            },
          },
        ],
      };

      const expectedFields = {
        objectId: { type: 'String' },
        createdAt: { type: 'Date' },
        updatedAt: { type: 'Date' },
        ACL: { type: 'ACL' },
      };

      const expectedUserFields = {
        objectId: { type: 'String' },
        createdAt: { type: 'Date' },
        updatedAt: { type: 'Date' },
        ACL: { type: 'ACL' },
        username: { type: 'String' },
        password: { type: 'String' },
        email: { type: 'String' },
        emailVerified: { type: 'Boolean' },
        authData: { type: 'Object' },
      };

      const expectedRoleFields = {
        objectId: { type: 'String' },
        createdAt: { type: 'Date' },
        updatedAt: { type: 'Date' },
        ACL: { type: 'ACL' },
        name: { type: 'String' },
        users: { type: 'Relation', targetClass: '_User' },
        roles: { type: 'Relation', targetClass: '_Role' },
      };

      const expectedInstallationFields = {
        objectId: { type: 'String' },
        createdAt: { type: 'Date' },
        updatedAt: { type: 'Date' },
        ACL: { type: 'ACL' },
        installationId: { type: 'String' },
        deviceToken: { type: 'String' },
        channels: { type: 'Array' },
        deviceType: { type: 'String' },
        pushType: { type: 'String' },
        GCMSenderId: { type: 'String' },
        timeZone: { type: 'String' },
        localeIdentifier: { type: 'String' },
        badge: { type: 'Number' },
        appVersion: { type: 'String' },
        appName: { type: 'String' },
        appIdentifier: { type: 'String' },
        parseVersion: { type: 'String' },
      };

      // Perform create
      await new DefinedSchemas(schemas, server.config).execute();
      let schema = await new Parse.Schema('Test').get();
      expect(schema.fields).toEqual(expectedFields);

      let userSchema = await new Parse.Schema('_User').get();
      expect(userSchema.fields).toEqual(expectedUserFields);

      let roleSchema = await new Parse.Schema('_Role').get();
      expect(roleSchema.fields).toEqual(expectedRoleFields);

      let installationSchema = await new Parse.Schema('_Installation').get();
      expect(installationSchema.fields).toEqual(expectedInstallationFields);

      await server.config.schemaCache.clear();
      // Perform update
      await new DefinedSchemas(schemas, server.config).execute();
      schema = await new Parse.Schema('Test').get();
      expect(schema.fields).toEqual(expectedFields);

      userSchema = await new Parse.Schema('_User').get();
      expect(userSchema.fields).toEqual(expectedUserFields);

      roleSchema = await new Parse.Schema('_Role').get();
      expect(roleSchema.fields).toEqual(expectedRoleFields);

      installationSchema = await new Parse.Schema('_Installation').get();
      expect(installationSchema.fields).toEqual(expectedInstallationFields);
    });
    it('should create new fields', async () => {
      const server = await reconfigureServer();
      const fields = {
        objectId: { type: 'String' },
        createdAt: { type: 'Date' },
        updatedAt: { type: 'Date' },
        ACL: { type: 'ACL' },
        aString: { type: 'String' },
        aStringWithDefault: { type: 'String', defaultValue: 'Test' },
        aStringWithRequired: { type: 'String', required: true },
        aStringWithRequiredAndDefault: { type: 'String', required: true, defaultValue: 'Test' },
        aBoolean: { type: 'Boolean' },
        aFile: { type: 'File' },
        aNumber: { type: 'Number' },
        aRelation: { type: 'Relation', targetClass: '_User' },
        aPointer: { type: 'Pointer', targetClass: '_Role' },
        aDate: { type: 'Date' },
        aGeoPoint: { type: 'GeoPoint' },
        aPolygon: { type: 'Polygon' },
        aArray: { type: 'Array' },
        aObject: { type: 'Object' },
      };
      const schemas = {
        definitions: [
          {
            className: 'Test',
            fields,
          },
        ],
      };

      // Create
      await new DefinedSchemas(schemas, server.config).execute();
      let schema = await new Parse.Schema('Test').get();
      expect(schema.fields).toEqual(fields);

      fields.anotherObject = { type: 'Object' };
      // Update
      await new DefinedSchemas(schemas, server.config).execute();
      schema = await new Parse.Schema('Test').get();
      expect(schema.fields).toEqual(fields);
    });
    it('should not delete removed fields when "deleteExtraFields" is false', async () => {
      const server = await reconfigureServer();

      await new DefinedSchemas(
        { definitions: [{ className: 'Test', fields: { aField: { type: 'String' } } }] },
        server.config
      ).execute();

      let schema = await new Parse.Schema('Test').get();
      expect(schema.fields.aField).toBeDefined();

      await new DefinedSchemas({ definitions: [{ className: 'Test' }] }, server.config).execute();

      schema = await new Parse.Schema('Test').get();
      expect(schema.fields).toEqual({
        objectId: { type: 'String' },
        createdAt: { type: 'Date' },
        updatedAt: { type: 'Date' },
        aField: { type: 'String' },
        ACL: { type: 'ACL' },
      });
    });
    it('should delete removed fields when "deleteExtraFields" is true', async () => {
      const server = await reconfigureServer();

      await new DefinedSchemas(
        {
          definitions: [{ className: 'Test', fields: { aField: { type: 'String' } } }],
        },
        server.config
      ).execute();

      let schema = await new Parse.Schema('Test').get();
      expect(schema.fields.aField).toBeDefined();

      await new DefinedSchemas(
        { deleteExtraFields: true, definitions: [{ className: 'Test' }] },
        server.config
      ).execute();

      schema = await new Parse.Schema('Test').get();
      expect(schema.fields).toEqual({
        objectId: { type: 'String' },
        createdAt: { type: 'Date' },
        updatedAt: { type: 'Date' },
        ACL: { type: 'ACL' },
      });
    });
    it('should re create fields with changed type when "recreateModifiedFields" is true', async () => {
      const server = await reconfigureServer();

      await new DefinedSchemas(
        { definitions: [{ className: 'Test', fields: { aField: { type: 'String' } } }] },
        server.config
      ).execute();

      let schema = await new Parse.Schema('Test').get();
      expect(schema.fields.aField).toEqual({ type: 'String' });

      const object = new Parse.Object('Test');
      await object.save({ aField: 'Hello' }, { useMasterKey: true });

      await new DefinedSchemas(
        {
          recreateModifiedFields: true,
          definitions: [{ className: 'Test', fields: { aField: { type: 'Number' } } }],
        },
        server.config
      ).execute();

      schema = await new Parse.Schema('Test').get();
      expect(schema.fields.aField).toEqual({ type: 'Number' });

      await object.fetch({ useMasterKey: true });
      expect(object.get('aField')).toBeUndefined();
    });
    it('should not re create fields with changed type when "recreateModifiedFields" is not true', async () => {
      const server = await reconfigureServer();

      await new DefinedSchemas(
        { definitions: [{ className: 'Test', fields: { aField: { type: 'String' } } }] },
        server.config
      ).execute();

      let schema = await new Parse.Schema('Test').get();
      expect(schema.fields.aField).toEqual({ type: 'String' });

      const object = new Parse.Object('Test');
      await object.save({ aField: 'Hello' }, { useMasterKey: true });

      await new DefinedSchemas(
        { definitions: [{ className: 'Test', fields: { aField: { type: 'Number' } } }] },
        server.config
      ).execute();

      schema = await new Parse.Schema('Test').get();
      expect(schema.fields.aField).toEqual({ type: 'String' });

      await object.fetch({ useMasterKey: true });
      expect(object.get('aField')).toBeDefined();
    });
    it('should just update classic fields with changed params', async () => {
      const server = await reconfigureServer();

      await new DefinedSchemas(
        { definitions: [{ className: 'Test', fields: { aField: { type: 'String' } } }] },
        server.config
      ).execute();

      let schema = await new Parse.Schema('Test').get();
      expect(schema.fields.aField).toEqual({ type: 'String' });

      const object = new Parse.Object('Test');
      await object.save({ aField: 'Hello' }, { useMasterKey: true });

      await new DefinedSchemas(
        {
          definitions: [
            { className: 'Test', fields: { aField: { type: 'String', required: true } } },
          ],
        },
        server.config
      ).execute();

      schema = await new Parse.Schema('Test').get();
      expect(schema.fields.aField).toEqual({ type: 'String', required: true });

      await object.fetch({ useMasterKey: true });
      expect(object.get('aField')).toEqual('Hello');
    });
  });

  describe('Indexes', () => {
    it('should create new indexes', async () => {
      const server = await reconfigureServer();

      const indexes = { complex: { createdAt: 1, updatedAt: 1 } };

      const schemas = {
        definitions: [{ className: 'Test', fields: { aField: { type: 'String' } }, indexes }],
      };
      await new DefinedSchemas(schemas, server.config).execute();

      let schema = await new Parse.Schema('Test').get();
      cleanUpIndexes(schema);
      expect(schema.indexes).toEqual(indexes);

      indexes.complex2 = { createdAt: 1, aField: 1 };
      await new DefinedSchemas(schemas, server.config).execute();
      schema = await new Parse.Schema('Test').get();
      cleanUpIndexes(schema);
      expect(schema.indexes).toEqual(indexes);
    });
    it('should re create changed indexes', async () => {
      const server = await reconfigureServer();

      let indexes = { complex: { createdAt: 1, updatedAt: 1 } };

      let schemas = { definitions: [{ className: 'Test', indexes }] };
      await new DefinedSchemas(schemas, server.config).execute();

      indexes = { complex: { createdAt: 1 } };
      schemas = { definitions: [{ className: 'Test', indexes }] };

      // Change indexes
      await new DefinedSchemas(schemas, server.config).execute();
      let schema = await new Parse.Schema('Test').get();
      cleanUpIndexes(schema);
      expect(schema.indexes).toEqual(indexes);

      // Update
      await new DefinedSchemas(schemas, server.config).execute();
      schema = await new Parse.Schema('Test').get();
      cleanUpIndexes(schema);
      expect(schema.indexes).toEqual(indexes);
    });

    it('should delete unknown indexes when keepUnknownIndexes is not set', async () => {
      const server = await reconfigureServer();

      let indexes = { complex: { createdAt: 1, updatedAt: 1 } };

      let schemas = { definitions: [{ className: 'Test', indexes }] };
      await new DefinedSchemas(schemas, server.config).execute();

      indexes = {};
      schemas = { definitions: [{ className: 'Test', indexes }] };
      // Change indexes
      await new DefinedSchemas(schemas, server.config).execute();
      let schema = await new Parse.Schema('Test').get();
      cleanUpIndexes(schema);
      expect(schema.indexes).toBeUndefined();

      // Update
      await new DefinedSchemas(schemas, server.config).execute();
      schema = await new Parse.Schema('Test').get();
      cleanUpIndexes(schema);
      expect(schema.indexes).toBeUndefined();
    });

    it('should delete unknown indexes when keepUnknownIndexes is set to false', async () => {
      const server = await reconfigureServer();

      let indexes = { complex: { createdAt: 1, updatedAt: 1 } };

      let schemas = { definitions: [{ className: 'Test', indexes }], keepUnknownIndexes: false };
      await new DefinedSchemas(schemas, server.config).execute();

      indexes = {};
      schemas = { definitions: [{ className: 'Test', indexes }], keepUnknownIndexes: false };
      // Change indexes
      await new DefinedSchemas(schemas, server.config).execute();
      let schema = await new Parse.Schema('Test').get();
      cleanUpIndexes(schema);
      expect(schema.indexes).toBeUndefined();

      // Update
      await new DefinedSchemas(schemas, server.config).execute();
      schema = await new Parse.Schema('Test').get();
      cleanUpIndexes(schema);
      expect(schema.indexes).toBeUndefined();
    });

    it('should not delete unknown indexes when keepUnknownIndexes is set to true', async () => {
      const server = await reconfigureServer();

      const indexes = { complex: { createdAt: 1, updatedAt: 1 } };

      let schemas = { definitions: [{ className: 'Test', indexes }], keepUnknownIndexes: true };
      await new DefinedSchemas(schemas, server.config).execute();

      schemas = { definitions: [{ className: 'Test', indexes: {} }], keepUnknownIndexes: true };

      // Change indexes
      await new DefinedSchemas(schemas, server.config).execute();
      let schema = await new Parse.Schema('Test').get();
      cleanUpIndexes(schema);
      expect(schema.indexes).toEqual({ complex: { createdAt: 1, updatedAt: 1 } });

      // Update
      await new DefinedSchemas(schemas, server.config).execute();
      schema = await new Parse.Schema('Test').get();
      cleanUpIndexes(schema);
      expect(schema.indexes).toEqual(indexes);
    });

    xit('should keep protected indexes', async () => {
      const server = await reconfigureServer();

      const expectedIndexes = {
        username_1: { username: 1 },
        case_insensitive_username: { username: 1 },
        email_1: { email: 1 },
        case_insensitive_email: { email: 1 },
      };
      const schemas = {
        definitions: [
          {
            className: '_User',
            indexes: {
              case_insensitive_username: { password: true },
              case_insensitive_email: { password: true },
            },
          },
          { className: 'Test' },
        ],
      };
      //  Create
      await new DefinedSchemas(schemas, server.config).execute();
      let userSchema = await new Parse.Schema('_User').get();
      let testSchema = await new Parse.Schema('Test').get();
      cleanUpIndexes(userSchema);
      cleanUpIndexes(testSchema);
      expect(testSchema.indexes).toBeUndefined();
      expect(userSchema.indexes).toEqual(expectedIndexes);

      //   Update
      await new DefinedSchemas(schemas, server.config).execute();
      userSchema = await new Parse.Schema('_User').get();
      testSchema = await new Parse.Schema('Test').get();
      cleanUpIndexes(userSchema);
      cleanUpIndexes(testSchema);
      expect(testSchema.indexes).toBeUndefined();
      expect(userSchema.indexes).toEqual(expectedIndexes);
    });

    it('should detect protected indexes for _User class', () => {
      const definedSchema = new DefinedSchemas({}, {});
      const protectedUserIndexes = [
        '_id_',
        'case_insensitive_username',
        'case_insensitive_email',
        'username_1',
        'email_1',
        '_email_verify_token',
        '_perishable_token',
        '_auth_data_admin_id',
      ];
      protectedUserIndexes.forEach(field => {
        expect(definedSchema.isProtectedIndex('_User', field)).toEqual(true);
      });
      expect(definedSchema.isProtectedIndex('_User', 'test')).toEqual(false);
      expect(definedSchema.isProtectedIndex('_User', 'auth_data_admin_id')).toEqual(false);
      expect(definedSchema.isProtectedIndex('_User', '_auth_data_admin')).toEqual(false);
      expect(definedSchema.isProtectedIndex('_User', '_auth_data_ad-min_id')).toEqual(false);
    });

    it('should detect protected indexes for _Role class', () => {
      const definedSchema = new DefinedSchemas({}, {});
      expect(definedSchema.isProtectedIndex('_Role', 'name_1')).toEqual(true);
      expect(definedSchema.isProtectedIndex('_Role', 'test')).toEqual(false);
    });

    it('should detect protected indexes for _Idempotency class', () => {
      const definedSchema = new DefinedSchemas({}, {});
      expect(definedSchema.isProtectedIndex('_Idempotency', 'reqId_1')).toEqual(true);
      expect(definedSchema.isProtectedIndex('_Idempotency', 'ttl')).toEqual(true);
      expect(definedSchema.isProtectedIndex('_Idempotency', 'test')).toEqual(false);
    });

    it('should not detect protected indexes on user defined class', () => {
      const definedSchema = new DefinedSchemas({}, {});
      const protectedIndexes = [
        'case_insensitive_username',
        'case_insensitive_email',
        'username_1',
        'email_1',
        '_email_verify_token',
        '_perishable_token',
        '_auth_data_admin_id',
        'reqId_1',
        'ttl',
        'name_1',
      ];
      protectedIndexes.forEach(field => {
        expect(definedSchema.isProtectedIndex('ExampleClass', field)).toEqual(false);
      });
      expect(definedSchema.isProtectedIndex('ExampleClass', '_id_')).toEqual(true);
    });

    it_only_db('mongo')('should not delete internal _User indexes absent from the local schema', async () => {
      const server = await reconfigureServer();
      const config = Config.get(server.config.appId);
      const adapter = config.database.adapter;
      await adapter.ensureAuthDataUniqueness('admin');
      await adapter.updateSchemaWithIndexes();

      const userSchema = new Parse.Schema('_User');
      userSchema.addIndex('custom_unprotected', { username: 1 });
      await userSchema.update();
      config.schemaCache.clear();

      const before = await new Parse.Schema('_User').get();
      expect(before.indexes._email_verify_token).toEqual({ _email_verify_token: 1 });
      expect(before.indexes._perishable_token).toEqual({ _perishable_token: 1 });
      expect(before.indexes._auth_data_admin_id).toEqual({ '_auth_data_admin.id': 1 });
      expect(before.indexes.custom_unprotected).toEqual({ username: 1 });

      await new DefinedSchemas(
        { definitions: [{ className: '_User', indexes: {} }] },
        server.config
      ).execute();

      const after = await new Parse.Schema('_User').get();
      expect(after.indexes._email_verify_token).toEqual({ _email_verify_token: 1 });
      expect(after.indexes._perishable_token).toEqual({ _perishable_token: 1 });
      expect(after.indexes._auth_data_admin_id).toEqual({ '_auth_data_admin.id': 1 });
      expect(after.indexes.custom_unprotected).toBeUndefined();
    });

    it_only_db('mongo')('should protect all indexes created on server start', async () => {
      // Only indexes created on server start
      await Config.get('test').database.deleteEverything();
      const server = await reconfigureServer();
      const adapter = Config.get(server.config.appId).database.adapter;

      // All classes with a collection
      const prefix = adapter._collectionPrefix;
      const collections = await adapter.database.listCollections().toArray();
      const classNames = collections
        .map(({ name }) => name)
        .filter(name => name.startsWith(prefix) && name !== `${prefix}_SCHEMA`)
        .map(name => name.slice(prefix.length));
      expect(classNames).toEqual(jasmine.arrayContaining(['_User', '_Role', '_Idempotency']));

      const definedSchemas = new DefinedSchemas({}, {});
      const unprotectedIndexes = [];
      for (const className of classNames) {
        const indexes = await adapter.getIndexes(className);
        indexes
          .filter(({ name }) => !definedSchemas.isProtectedIndex(className, name))
          .forEach(({ name }) => unprotectedIndexes.push(`${className}.${name}`));
      }
      expect(unprotectedIndexes).toEqual([]);
    });
  });

  describe('ClassLevelPermissions', () => {
    it('should use default CLP', async () => {
      const server = await reconfigureServer();
      const schemas = { definitions: [{ className: 'Test' }] };
      await new DefinedSchemas(schemas, server.config).execute();

      const expectedTestCLP = {
        find: {},
        count: {},
        get: {},
        create: {},
        update: {},
        delete: {},
        addField: {},
        protectedFields: {},
      };
      let testSchema = await new Parse.Schema('Test').get();
      expect(testSchema.classLevelPermissions).toEqual(expectedTestCLP);

      await new DefinedSchemas(schemas, server.config).execute();
      testSchema = await new Parse.Schema('Test').get();
      expect(testSchema.classLevelPermissions).toEqual(expectedTestCLP);
    });
    it('should save CLP', async () => {
      const server = await reconfigureServer();

      const expectedTestCLP = {
        find: {},
        count: { requiresAuthentication: true },
        get: { 'role:Admin': true },
        create: { 'role:ARole': true, requiresAuthentication: true },
        update: { requiresAuthentication: true },
        delete: { requiresAuthentication: true },
        addField: {},
        protectedFields: { '*': ['aField'], 'role:Admin': ['anotherField'] },
      };
      const schemas = {
        definitions: [
          {
            className: 'Test',
            fields: { aField: { type: 'String' }, anotherField: { type: 'Object' } },
            classLevelPermissions: expectedTestCLP,
          },
        ],
      };
      await new DefinedSchemas(schemas, server.config).execute();

      let testSchema = await new Parse.Schema('Test').get();
      expect(testSchema.classLevelPermissions).toEqual(expectedTestCLP);

      expectedTestCLP.update = {};
      expectedTestCLP.create = { requiresAuthentication: true };

      await new DefinedSchemas(schemas, server.config).execute();
      testSchema = await new Parse.Schema('Test').get();
      expect(testSchema.classLevelPermissions).toEqual(expectedTestCLP);
    });
    it('should force addField to empty', async () => {
      const server = await reconfigureServer();
      const schemas = {
        definitions: [{ className: 'Test', classLevelPermissions: { addField: { '*': true } } }],
      };
      await new DefinedSchemas(schemas, server.config).execute();

      const expectedTestCLP = {
        find: {},
        count: {},
        get: {},
        create: {},
        update: {},
        delete: {},
        addField: {},
        protectedFields: {},
      };

      let testSchema = await new Parse.Schema('Test').get();
      expect(testSchema.classLevelPermissions).toEqual(expectedTestCLP);

      await new DefinedSchemas(schemas, server.config).execute();
      testSchema = await new Parse.Schema('Test').get();
      expect(testSchema.classLevelPermissions).toEqual(expectedTestCLP);
    });
  });

  describe('Unchanged schemas', () => {
    const definition = () => ({
      className: 'Test',
      fields: {
        aString: { type: 'String' },
        aNumber: { type: 'Number', required: true, defaultValue: 1 },
        aPointer: { type: 'Pointer', targetClass: '_User' },
      },
      indexes: { aString_1: { aString: 1 } },
      classLevelPermissions: {
        find: { requiresAuthentication: true },
        get: { requiresAuthentication: true },
        protectedFields: { '*': ['aNumber'] },
      },
    });

    let updatedClasses;
    beforeEach(() => {
      updatedClasses = null;
      const updateClass = SchemaController.prototype.updateClass;
      spyOn(SchemaController.prototype, 'updateClass').and.callFake(function (className, ...args) {
        if (updatedClasses) {
          updatedClasses.push(className);
        }
        return updateClass.call(this, className, ...args);
      });
    });

    // Runs the migrations and resolves with the classes that have been updated
    const migrate = async (schemaOptions, server) => {
      updatedClasses = [];
      await new DefinedSchemas(schemaOptions, server.config).execute();
      const result = updatedClasses;
      updatedClasses = null;
      return result;
    };

    const optionCombinations = [
      {},
      { strict: true },
      { deleteExtraFields: true },
      { recreateModifiedFields: true },
      { deleteExtraFields: true, recreateModifiedFields: true, strict: true },
    ];

    optionCombinations.forEach(options => {
      it(`should not update an unchanged schema with options ${JSON.stringify(options)}`, async () => {
        const server = await reconfigureServer();
        const schemaOptions = { ...options, definitions: [definition()] };
        await new DefinedSchemas(schemaOptions, server.config).execute();
        const before = await new Parse.Schema('Test').get();

        expect(await migrate(schemaOptions, server)).toEqual([]);
        expect(await new Parse.Schema('Test').get()).toEqual(before);
      });
    });

    it('should not update an unchanged schema without class-level permissions', async () => {
      const server = await reconfigureServer();
      const schemaOptions = {
        deleteExtraFields: true,
        recreateModifiedFields: true,
        definitions: [{ className: 'Test', fields: { aString: { type: 'String' } } }],
      };
      await new DefinedSchemas(schemaOptions, server.config).execute();

      expect(await migrate(schemaOptions, server)).toEqual([]);
    });

    it('should not update unchanged classes that are not in the schema', async () => {
      const server = await reconfigureServer();
      await new Parse.Schema('Other').save();
      const schemaOptions = { definitions: [definition()] };

      expect(await migrate(schemaOptions, server)).toContain('Other');
      const other = await new Parse.Schema('Other').get();
      expect(other.classLevelPermissions.addField).toEqual({});

      expect(await migrate(schemaOptions, server)).toEqual([]);
    });

    it('should not update a class with unknown indexes kept by keepUnknownIndexes', async () => {
      const server = await reconfigureServer();
      await new DefinedSchemas({ definitions: [definition()] }, server.config).execute();
      const schemaOptions = {
        keepUnknownIndexes: true,
        definitions: [{ ...definition(), indexes: {} }],
      };

      expect(await migrate(schemaOptions, server)).toEqual([]);
      const schema = await new Parse.Schema('Test').get();
      expect(schema.indexes.aString_1).toEqual({ aString: 1 });
    });

    it('should update changed class-level permissions', async () => {
      const server = await reconfigureServer();
      await new DefinedSchemas({ definitions: [definition()] }, server.config).execute();
      const changed = definition();
      changed.classLevelPermissions.count = { requiresAuthentication: true };

      expect(await migrate({ definitions: [changed] }, server)).toEqual(['Test']);
      const schema = await new Parse.Schema('Test').get();
      expect(schema.classLevelPermissions.count).toEqual({ requiresAuthentication: true });
    });

    it('should update class-level permissions with a removed operation', async () => {
      const server = await reconfigureServer();
      await new DefinedSchemas({ definitions: [definition()] }, server.config).execute();
      const changed = definition();
      delete changed.classLevelPermissions.find;

      expect(await migrate({ definitions: [changed] }, server)).toEqual(['Test']);
      const schema = await new Parse.Schema('Test').get();
      expect(schema.classLevelPermissions.find).toEqual({});
    });

    it('should compare class-level permissions as returned by the storage adapters', () => {
      const definedSchemas = new DefinedSchemas({}, {});
      const stored = {
        find: { requiresAuthentication: true },
        count: {},
        get: {},
        create: {},
        update: {},
        delete: {},
        addField: {},
        protectedFields: { '*': ['aField'] },
        readUserFields: ['owner'],
      };
      expect(
        definedSchemas.clpAreEquals(
          {
            readUserFields: ['owner'],
            protectedFields: { '*': ['aField'] },
            addField: {},
            find: { requiresAuthentication: true },
          },
          stored
        )
      ).toBeTrue();
      expect(
        definedSchemas.clpAreEquals(
          {
            find: { requiresAuthentication: true },
            addField: {},
            protectedFields: { '*': ['aField'] },
            readUserFields: [],
          },
          stored
        )
      ).toBeFalse();
      expect(
        definedSchemas.clpAreEquals(
          { find: {}, addField: {}, protectedFields: { '*': ['aField'] }, readUserFields: ['owner'] },
          stored
        )
      ).toBeFalse();
      expect(
        definedSchemas.clpAreEquals(
          {
            find: { requiresAuthentication: true },
            addField: {},
            protectedFields: { '*': ['aField'] },
            readUserFields: ['owner'],
            writeUserFields: ['owner'],
          },
          stored
        )
      ).toBeFalse();
      expect(definedSchemas.clpAreEquals({ addField: {} }, undefined)).toBeFalse();
    });

    it('should update class-level permissions changed outside of the schema', async () => {
      const server = await reconfigureServer();
      const schemaOptions = { definitions: [definition()] };
      await new DefinedSchemas(schemaOptions, server.config).execute();
      const adapter = Config.get(server.config.appId).database.adapter;
      await adapter.setClassLevelPermissions('Test', {
        ...definition().classLevelPermissions,
        addField: { '*': true },
      });
      Config.get(server.config.appId).schemaCache.clear();

      expect(await migrate(schemaOptions, server)).toEqual(['Test']);
      const schema = await new Parse.Schema('Test').get();
      expect(schema.classLevelPermissions.addField).toEqual({});
    });

    it('should update an added field', async () => {
      const server = await reconfigureServer();
      await new DefinedSchemas({ definitions: [definition()] }, server.config).execute();
      const changed = definition();
      changed.fields.anotherString = { type: 'String' };

      expect(await migrate({ definitions: [changed] }, server)).toEqual(['Test']);
      const schema = await new Parse.Schema('Test').get();
      expect(schema.fields.anotherString).toEqual({ type: 'String' });
    });

    it('should update a field with changed params', async () => {
      const server = await reconfigureServer();
      await new DefinedSchemas({ definitions: [definition()] }, server.config).execute();
      const changed = definition();
      changed.fields.aString = { type: 'String', required: true };

      expect(await migrate({ definitions: [changed] }, server)).toEqual(['Test']);
      const schema = await new Parse.Schema('Test').get();
      expect(schema.fields.aString).toEqual({ type: 'String', required: true });
    });

    it('should update a removed field when "deleteExtraFields" is true', async () => {
      const server = await reconfigureServer();
      await new DefinedSchemas({ definitions: [definition()] }, server.config).execute();
      const changed = definition();
      delete changed.fields.aPointer;

      const updatedClasses = await migrate(
        { deleteExtraFields: true, recreateModifiedFields: true, definitions: [changed] },
        server
      );
      // The class-level permissions are applied again after the deletion
      expect(updatedClasses).toEqual(['Test', 'Test']);
      const schema = await new Parse.Schema('Test').get();
      expect(schema.fields.aPointer).toBeUndefined();
    });

    it('should update a field with changed type when "recreateModifiedFields" is true', async () => {
      const server = await reconfigureServer();
      await new DefinedSchemas({ definitions: [definition()] }, server.config).execute();
      const changed = definition();
      changed.fields.aString = { type: 'Number' };

      const updatedClasses = await migrate(
        { deleteExtraFields: true, recreateModifiedFields: true, definitions: [changed] },
        server
      );
      expect(updatedClasses).toEqual(['Test', 'Test']);
      const schema = await new Parse.Schema('Test').get();
      expect(schema.fields.aString).toEqual({ type: 'Number' });
    });

    it('should update an added, removed or changed index', async () => {
      const server = await reconfigureServer();
      await new DefinedSchemas({ definitions: [definition()] }, server.config).execute();

      const added = definition();
      added.indexes.aNumber_1 = { aNumber: 1 };
      expect(await migrate({ definitions: [added] }, server)).toEqual(['Test']);
      let schema = await new Parse.Schema('Test').get();
      cleanUpIndexes(schema);
      expect(schema.indexes).toEqual(added.indexes);

      const changed = definition();
      changed.indexes.aString_1 = { aString: -1 };
      // The changed index is deleted, then created again
      expect(await migrate({ definitions: [changed] }, server)).toEqual(['Test', 'Test']);
      schema = await new Parse.Schema('Test').get();
      cleanUpIndexes(schema);
      expect(schema.indexes).toEqual(changed.indexes);

      const removed = { ...definition(), indexes: {} };
      expect(await migrate({ definitions: [removed] }, server)).toEqual(['Test']);
      schema = await new Parse.Schema('Test').get();
      cleanUpIndexes(schema);
      expect(schema.indexes).toBeUndefined();
    });
  });

  it('should not delete classes automatically', async () => {
    await reconfigureServer({
      schema: { definitions: [{ className: '_User' }, { className: 'Test' }] },
    });

    await reconfigureServer({ schema: { definitions: [{ className: '_User' }] } });

    const schema = await new Parse.Schema('Test').get();
    expect(schema.className).toEqual('Test');
  });

  it('should disable class PUT/POST endpoint when lockSchemas provided to avoid dual source of truth', async () => {
    await reconfigureServer({
      schema: {
        lockSchemas: true,
        definitions: [{ className: '_User' }, { className: 'Test' }],
      },
    });

    const schema = await new Parse.Schema('Test').get();
    expect(schema.className).toEqual('Test');

    const schemas = await Parse.Schema.all();
    // Role could be flaky since all system classes are not ensured
    // at start up by the DefinedSchema system
    expect(schemas.filter(({ className }) => className !== '_Role').length).toEqual(3);

    await expectAsync(new Parse.Schema('TheNewTest').save()).toBeRejectedWithError(
      'Cannot perform this operation when schemas options is used.'
    );

    await expectAsync(new Parse.Schema('_User').update()).toBeRejectedWithError(
      'Cannot perform this operation when schemas options is used.'
    );
  });
  it('should only enable delete class endpoint since', async () => {
    await reconfigureServer({
      schema: { definitions: [{ className: '_User' }, { className: 'Test' }] },
    });
    await reconfigureServer({ schema: { definitions: [{ className: '_User' }] } });

    let schemas = await Parse.Schema.all();
    expect(schemas.length).toEqual(4);

    await new Parse.Schema('_User').delete();
    schemas = await Parse.Schema.all();
    expect(schemas.length).toEqual(3);
  });
  it('should run beforeMigration before execution of DefinedSchemas', async () => {
    const config = {
      schema: {
        definitions: [{ className: '_User' }, { className: 'Test' }],
        beforeMigration: async () => {},
      },
    };
    const spy = spyOn(config.schema, 'beforeMigration');
    await reconfigureServer(config);
    expect(spy).toHaveBeenCalledTimes(1);
  });
  it('should run afterMigration after execution of DefinedSchemas', async () => {
    const config = {
      schema: {
        definitions: [{ className: '_User' }, { className: 'Test' }],
        afterMigration: async () => {},
      },
    };
    const spy = spyOn(config.schema, 'afterMigration');
    await reconfigureServer(config);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('should use logger in case of error', async () => {
    const server = await reconfigureServer({ schema: { definitions: [{ className: '_User' }] } });
    const error = new Error('A test error');
    const logger = require('../lib/logger').logger;
    spyOn(DefinedSchemas.prototype, 'wait').and.resolveTo();
    spyOn(logger, 'error').and.callThrough();
    spyOn(DefinedSchemas.prototype, 'createDeleteSession').and.callFake(() => {
      throw error;
    });

    await new DefinedSchemas(
      { definitions: [{ className: 'Test', fields: { aField: { type: 'String' } } }] },
      server.config
    ).execute();

    expect(logger.error).toHaveBeenCalledWith(`Failed to run migrations: ${error.toString()}`);
  });

  it_id('a18bf4f2-25c8-4de3-b986-19cb1ab163b8')(it)('should perform migration in parallel without failing', async () => {
    const server = await reconfigureServer();
    const logger = require('../lib/logger').logger;
    spyOn(logger, 'error').and.callThrough();
    const migrationOptions = {
      definitions: [
        {
          className: 'Test',
          fields: { aField: { type: 'String' } },
          indexes: { aField: { aField: 1 } },
          classLevelPermissions: {
            create: { requiresAuthentication: true },
          },
        },
      ],
    };

    // Simulate parallel deployment
    await Promise.all([
      new DefinedSchemas(migrationOptions, server.config).execute(),
      new DefinedSchemas(migrationOptions, server.config).execute(),
      new DefinedSchemas(migrationOptions, server.config).execute(),
      new DefinedSchemas(migrationOptions, server.config).execute(),
      new DefinedSchemas(migrationOptions, server.config).execute(),
    ]);

    const testSchema = (await Parse.Schema.all()).find(
      ({ className }) => className === migrationOptions.definitions[0].className
    );

    expect(testSchema.indexes.aField).toEqual({ aField: 1 });
    expect(testSchema.fields.aField).toEqual({ type: 'String' });
    expect(testSchema.classLevelPermissions.create).toEqual({ requiresAuthentication: true });
    expect(logger.error).toHaveBeenCalledTimes(0);
  });

  it('should not affect cacheAdapter', async () => {
    const server = await reconfigureServer();
    const logger = require('../lib/logger').logger;
    spyOn(logger, 'error').and.callThrough();
    const migrationOptions = {
      definitions: [
        {
          className: 'Test',
          fields: { aField: { type: 'String' } },
          indexes: { aField: { aField: 1 } },
          classLevelPermissions: {
            create: { requiresAuthentication: true },
          },
        },
      ],
    };

    const cacheAdapter = {
      get: () => Promise.resolve(null),
      put: () => {},
      del: () => {},
      clear: () => {},
      connect: jasmine.createSpy('clear'),
    };
    server.config.cacheAdapter = cacheAdapter;
    await new DefinedSchemas(migrationOptions, server.config).execute();
    expect(cacheAdapter.connect).not.toHaveBeenCalled();
  });
});
