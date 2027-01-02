'use strict';

const Config = require('../lib/Config');
const { CheckState } = require('../lib/Security/Check');
const CheckGroupServerConfig = require('../lib/Security/CheckGroups/CheckGroupServerConfig');
const CheckGroupDatabase = require('../lib/Security/CheckGroups/CheckGroupDatabase');

describe('Security Check Groups', () => {
  let config;

  beforeEach(async () => {
    config = {
      appId: 'test',
      appName: 'ExampleAppName',
      publicServerURL: 'http://localhost:8378/1',
      security: {
        enableCheck: true,
        enableCheckLog: false,
      },
    };
    await reconfigureServer(config);
  });

  describe('CheckGroupServerConfig', () => {
    it('is subclassed correctly', async () => {
      const group = new CheckGroupServerConfig();
      expect(group.name()).toBeDefined();
      expect(group.checks().length).toBeGreaterThan(0);
    });

    it('checks succeed correctly', async () => {
      config.masterKey = 'aMoreSecur3Passwor7!';
      config.security.enableCheckLog = false;
      config.allowClientClassCreation = false;
      config.allowClientRoleCreation = false;
      config.enableInsecureAuthAdapters = false;
      config.graphQLPublicIntrospection = false;
      config.mountPlayground = false;
      config.readOnlyMasterKey = 'someReadOnlyMasterKey';
      config.readOnlyMasterKeyIps = ['127.0.0.1', '::1'];
      config.requestComplexity = {
        includeDepth: 5,
        includeCount: 50,
        subqueryDepth: 5,
        queryDepth: 10,
        graphQLDepth: 50,
        graphQLFields: 200,
        batchRequestLimit: 50,
        dataDepth: 20,
        dataArrayLength: 1000,
        dataObjectKeys: 1000,
        dataEntries: 10000,
      };
      await reconfigureServer(config);

      const group = new CheckGroupServerConfig();
      await group.run();
      expect(group.checks()[0].checkState()).toBe(CheckState.success);
      expect(group.checks()[1].checkState()).toBe(CheckState.success);
      expect(group.checks()[2].checkState()).toBe(CheckState.success);
      expect(group.checks()[4].checkState()).toBe(CheckState.success);
      expect(group.checks()[5].checkState()).toBe(CheckState.success);
      expect(group.checks()[6].checkState()).toBe(CheckState.success);
      expect(group.checks()[8].checkState()).toBe(CheckState.success);
      expect(group.checks()[9].checkState()).toBe(CheckState.success);
      expect(group.checks()[10].checkState()).toBe(CheckState.success);
      expect(group.checks()[11].checkState()).toBe(CheckState.success);
      expect(group.checks()[13].checkState()).toBe(CheckState.success);
    });

    for (const option of ['dataDepth', 'dataArrayLength', 'dataObjectKeys', 'dataEntries']) {
      it(`fails the request complexity check when ${option} is disabled`, async () => {
        config.requestComplexity = {
          includeDepth: 5,
          includeCount: 50,
          subqueryDepth: 5,
          queryDepth: 10,
          graphQLDepth: 50,
          graphQLFields: 200,
          batchRequestLimit: 50,
          dataDepth: 20,
          dataArrayLength: 1000,
          dataObjectKeys: 1000,
          dataEntries: 10000,
          [option]: -1,
        };
        await reconfigureServer(config);

        const group = new CheckGroupServerConfig();
        await group.run();
        const check = group.checks().find(c => c.title === 'Request complexity limits enabled');
        expect(check.checkState()).toBe(CheckState.fail);
      });
    }

    for (const graphQLUsed of [
      { description: 'GraphQL is not used', config: {} },
      { description: 'GraphQL is mounted', config: { mountGraphQL: true } },
      {
        description: 'a ParseGraphQLServer was created',
        config: { graphQLServerCreated: true },
      },
    ]) {
      it(`checks the GraphQL request complexity limits only if ${graphQLUsed.description}`, async () => {
        config.requestComplexity = {
          includeDepth: 5,
          includeCount: 50,
          subqueryDepth: 5,
          queryDepth: 10,
          graphQLDepth: -1,
          graphQLFields: -1,
          batchRequestLimit: 50,
          dataDepth: 20,
          dataArrayLength: 1000,
          dataObjectKeys: 1000,
          dataEntries: 10000,
        };
        await reconfigureServer(config);
        // Set after reconfiguring, as `graphQLServerCreated` is not a Parse
        // Server option but is marked on the config when a
        // ParseGraphQLServer is created.
        Object.assign(Config.get(config.appId), graphQLUsed.config);

        const group = new CheckGroupServerConfig();
        await group.run();
        const check = group.checks().find(c => c.title === 'Request complexity limits enabled');
        expect(check.checkState()).toBe(
          graphQLUsed.description === 'GraphQL is not used'
            ? CheckState.success
            : CheckState.fail
        );
      });
    }

    it('checks fail correctly', async () => {
      config.masterKey = 'insecure';
      config.security.enableCheckLog = true;
      config.allowClientClassCreation = true;
      config.allowClientRoleCreation = true;
      config.enableInsecureAuthAdapters = true;
      config.graphQLPublicIntrospection = true;
      config.mountPlayground = true;
      config.readOnlyMasterKey = 'someReadOnlyMasterKey';
      config.readOnlyMasterKeyIps = ['0.0.0.0/0'];
      config.requestComplexity = {
        includeDepth: -1,
        includeCount: -1,
        subqueryDepth: -1,
        queryDepth: -1,
        graphQLDepth: -1,
        graphQLFields: -1,
      };
      config.passwordPolicy = {
        resetPasswordSuccessOnInvalidEmail: false,
      };
      config.emailVerifySuccessOnInvalidEmail = false;
      await reconfigureServer(config);

      const group = new CheckGroupServerConfig();
      await group.run();
      expect(group.checks()[0].checkState()).toBe(CheckState.fail);
      expect(group.checks()[1].checkState()).toBe(CheckState.fail);
      expect(group.checks()[2].checkState()).toBe(CheckState.fail);
      expect(group.checks()[4].checkState()).toBe(CheckState.fail);
      expect(group.checks()[5].checkState()).toBe(CheckState.fail);
      expect(group.checks()[6].checkState()).toBe(CheckState.fail);
      expect(group.checks()[8].checkState()).toBe(CheckState.fail);
      expect(group.checks()[9].checkState()).toBe(CheckState.fail);
      expect(group.checks()[10].checkState()).toBe(CheckState.fail);
      expect(group.checks()[11].checkState()).toBe(CheckState.fail);
      expect(group.checks()[13].checkState()).toBe(CheckState.fail);
    });

    it_only_db('mongo')('checks succeed correctly (MongoDB specific)', async () => {
      config.databaseAdapter = undefined;
      config.databaseOptions = { allowPublicExplain: false };
      await reconfigureServer(config);

      const group = new CheckGroupServerConfig();
      await group.run();
      expect(group.checks()[7].checkState()).toBe(CheckState.success);
    });

    it_only_db('mongo')('checks fail correctly (MongoDB specific)', async () => {
      config.databaseAdapter = undefined;
      config.databaseOptions = { allowPublicExplain: true };
      await reconfigureServer(config);

      const group = new CheckGroupServerConfig();
      await group.run();
      expect(group.checks()[7].checkState()).toBe(CheckState.fail);
    });
  });

  describe('CheckGroupDatabase', () => {
    it('is subclassed correctly', async () => {
      const group = new CheckGroupDatabase();
      expect(group.name()).toBeDefined();
      expect(group.checks().length).toBeGreaterThan(0);
    });

    it('checks succeed correctly', async () => {
      const config = Config.get(Parse.applicationId);
      const uri = config.database.adapter._uri;
      config.database.adapter._uri = 'protocol://user:aMoreSecur3Passwor7!@example.com';
      const group = new CheckGroupDatabase();
      await group.run();
      expect(group.checks()[0].checkState()).toBe(CheckState.success);
      config.database.adapter._uri = uri;
    });

    it('checks fail correctly', async () => {
      const config = Config.get(Parse.applicationId);
      const uri = config.database.adapter._uri;
      config.database.adapter._uri = 'protocol://user:insecure@example.com';
      const group = new CheckGroupDatabase();
      await group.run();
      expect(group.checks()[0].checkState()).toBe(CheckState.fail);
      config.database.adapter._uri = uri;
    });
  });
});
