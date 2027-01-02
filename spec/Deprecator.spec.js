'use strict';

const Deprecator = require('../lib/Deprecator/Deprecator');

describe('Deprecator', () => {
  let deprecations = [];

  beforeEach(async () => {
    deprecations = [{ optionKey: 'exampleKey', changeNewDefault: 'exampleNewDefault' }];
  });

  it('deprecations are an array', async () => {
    expect(Deprecator._getDeprecations()).toBeInstanceOf(Array);
  });

  it('logs deprecation for new default', async () => {
    deprecations = [{ optionKey: 'exampleKey', changeNewDefault: 'exampleNewDefault' }];

    spyOn(Deprecator, '_getDeprecations').and.callFake(() => deprecations);
    const logger = require('../lib/logger').logger;
    const logSpy = spyOn(logger, 'warn').and.callFake(() => {});

    await reconfigureServer();
    expect(logSpy.calls.all()[0].args[0]).toEqual(
      `DeprecationWarning: The Parse Server option '${deprecations[0].optionKey}' default will change to '${deprecations[0].changeNewDefault}' in a future version.`
    );
  });

  it('does not log deprecation for new default if option is set manually', async () => {
    deprecations = [{ optionKey: 'exampleKey', changeNewDefault: 'exampleNewDefault' }];

    spyOn(Deprecator, '_getDeprecations').and.callFake(() => deprecations);
    const logSpy = spyOn(Deprecator, '_logOption').and.callFake(() => {});
    await reconfigureServer({ [deprecations[0].optionKey]: 'manuallySet' });
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('logs runtime deprecation', async () => {
    const logger = require('../lib/logger').logger;
    const logSpy = spyOn(logger, 'warn').and.callFake(() => {});
    const options = { usage: 'Doing this', solution: 'Do that instead.' };

    Deprecator.logRuntimeDeprecation(options);
    expect(logSpy.calls.all()[0].args[0]).toEqual(
      `DeprecationWarning: ${options.usage} is deprecated and will be removed in a future version. ${options.solution}`
    );
  });

  it('logs deprecation for nested option key with dot notation', async () => {
    deprecations = [{ optionKey: 'databaseOptions.testOption', changeNewDefault: 'false' }];

    spyOn(Deprecator, '_getDeprecations').and.callFake(() => deprecations);
    const logger = require('../lib/logger').logger;
    const logSpy = spyOn(logger, 'warn').and.callFake(() => {});

    await reconfigureServer();
    expect(logSpy.calls.all()[0].args[0]).toEqual(
      `DeprecationWarning: The Parse Server option '${deprecations[0].optionKey}' default will change to '${deprecations[0].changeNewDefault}' in a future version.`
    );
  });

  it('does not log deprecation for nested option key if option is set manually', async () => {
    deprecations = [{ optionKey: 'databaseOptions.testOption', changeNewDefault: 'false' }];

    spyOn(Deprecator, '_getDeprecations').and.callFake(() => deprecations);
    const logSpy = spyOn(Deprecator, '_logOption').and.callFake(() => {});
    const Config = require('../lib/Config');
    const config = Config.get('test');
    // Directly test scanParseServerOptions with nested option set
    Deprecator.scanParseServerOptions({ databaseOptions: { testOption: true } });
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('logs deprecation for allowedFileUrlDomains when not set', async () => {
    const logSpy = spyOn(Deprecator, '_logOption').and.callFake(() => {});

    // Pass a fresh fileUpload object without allowedFileUrlDomains to avoid
    // inheriting the mutated default from a previous reconfigureServer() call.
    await reconfigureServer({
      fileUpload: {
        enableForPublic: true,
        enableForAnonymousUser: true,
        enableForAuthenticatedUser: true,
      },
    });
    expect(logSpy).toHaveBeenCalledWith(
      jasmine.objectContaining({
        optionKey: 'fileUpload.allowedFileUrlDomains',
        changeNewDefault: '[]',
      })
    );
  });

  it('does not log deprecation for allowedFileUrlDomains when explicitly set', async () => {
    const logSpy = spyOn(Deprecator, '_logOption').and.callFake(() => {});

    await reconfigureServer({
      fileUpload: { allowedFileUrlDomains: ['*'] },
    });
    expect(logSpy).not.toHaveBeenCalledWith(
      jasmine.objectContaining({
        optionKey: 'fileUpload.allowedFileUrlDomains',
      })
    );
  });

  it('logs deprecation for removed key when option is set', async () => {
    deprecations = [{ optionKey: 'exampleKey', changeNewKey: '', solution: 'Use something else.' }];

    spyOn(Deprecator, '_getDeprecations').and.callFake(() => deprecations);
    const logger = require('../lib/logger').logger;
    const logSpy = spyOn(logger, 'warn').and.callFake(() => {});

    await reconfigureServer({ exampleKey: true });
    expect(logSpy).toHaveBeenCalledWith(
      `DeprecationWarning: The Parse Server option '${deprecations[0].optionKey}' is deprecated and will be removed in a future version. ${deprecations[0].solution}`
    );
  });

  it('does not log deprecation for removed key when option is not set', async () => {
    deprecations = [{ optionKey: 'exampleKey', changeNewKey: '', solution: 'Use something else.' }];

    spyOn(Deprecator, '_getDeprecations').and.callFake(() => deprecations);
    const logSpy = spyOn(Deprecator, '_logOption').and.callFake(() => {});

    await reconfigureServer();
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('logs deprecation for mountPlayground when set', async () => {
    const logSpy = spyOn(Deprecator, '_logOption').and.callFake(() => {});

    await reconfigureServer({ mountPlayground: true, mountGraphQL: true });
    expect(logSpy).toHaveBeenCalledWith(
      jasmine.objectContaining({
        optionKey: 'mountPlayground',
        changeNewKey: '',
      })
    );
  });

  it('does not log deprecation for mountPlayground when not set', async () => {
    const logSpy = spyOn(Deprecator, '_logOption').and.callFake(() => {});

    await reconfigureServer();
    expect(logSpy).not.toHaveBeenCalledWith(
      jasmine.objectContaining({
        optionKey: 'mountPlayground',
      })
    );
  });

  it('logs deprecation for requestComplexity limits when not set', async () => {
    const logSpy = spyOn(Deprecator, '_logOption').and.callFake(() => {});

    await reconfigureServer();
    const keys = [
      'requestComplexity.includeDepth',
      'requestComplexity.includeCount',
      'requestComplexity.subqueryDepth',
      'requestComplexity.queryDepth',
      'requestComplexity.graphQLDepth',
      'requestComplexity.graphQLFields',
    ];
    for (const key of keys) {
      expect(logSpy).toHaveBeenCalledWith(
        jasmine.objectContaining({
          optionKey: key,
        })
      );
    }
  });

  it('logs deprecation for enableProductPurchaseLegacyApi when set', async () => {
    const logSpy = spyOn(Deprecator, '_logOption').and.callFake(() => {});

    await reconfigureServer({ enableProductPurchaseLegacyApi: true });
    expect(logSpy).toHaveBeenCalledWith(
      jasmine.objectContaining({
        optionKey: 'enableProductPurchaseLegacyApi',
        changeNewKey: '',
      })
    );
  });

  it('does not log deprecation for enableProductPurchaseLegacyApi when not set', async () => {
    const logSpy = spyOn(Deprecator, '_logOption').and.callFake(() => {});

    await reconfigureServer();
    expect(logSpy).not.toHaveBeenCalledWith(
      jasmine.objectContaining({
        optionKey: 'enableProductPurchaseLegacyApi',
      })
    );
  });

  it('does not log deprecation for enableProductPurchaseLegacyApi when set to false', async () => {
    const logSpy = spyOn(Deprecator, '_logOption').and.callFake(() => {});

    await reconfigureServer({ enableProductPurchaseLegacyApi: false });
    expect(logSpy).not.toHaveBeenCalledWith(
      jasmine.objectContaining({
        optionKey: 'enableProductPurchaseLegacyApi',
      })
    );
  });

  it('does not log deprecation for requestComplexity limits when explicitly set', async () => {
    const logSpy = spyOn(Deprecator, '_logOption').and.callFake(() => {});

    await reconfigureServer({
      requestComplexity: {
        includeDepth: 10,
        includeCount: 100,
        subqueryDepth: 10,
        queryDepth: 10,
        graphQLDepth: 20,
        graphQLFields: 200,
      },
    });
    const keys = [
      'requestComplexity.includeDepth',
      'requestComplexity.includeCount',
      'requestComplexity.subqueryDepth',
      'requestComplexity.queryDepth',
      'requestComplexity.graphQLDepth',
      'requestComplexity.graphQLFields',
    ];
    for (const key of keys) {
      expect(logSpy).not.toHaveBeenCalledWith(
        jasmine.objectContaining({
          optionKey: key,
        })
      );
    }
  });

  it('registers a deprecation entry for installation.duplicateDeviceTokenActionEnforceAuth', () => {
    const Deprecations = require('../lib/Deprecator/Deprecations');
    const entry = Deprecations.find(
      d => d.optionKey === 'installation.duplicateDeviceTokenActionEnforceAuth'
    );
    expect(entry).toBeDefined();
    expect(entry.changeNewDefault).toBe('true');
    expect(entry.solution).toContain('duplicateDeviceTokenActionEnforceAuth');
  });

  it('logs deprecation for installation.duplicateDeviceTokenActionEnforceAuth when not set', async () => {
    const logSpy = spyOn(Deprecator, '_logOption').and.callFake(() => {});

    await reconfigureServer();
    expect(logSpy).toHaveBeenCalledWith(
      jasmine.objectContaining({
        optionKey: 'installation.duplicateDeviceTokenActionEnforceAuth',
        changeNewDefault: 'true',
      })
    );
  });

  it('does not log deprecation for installation.duplicateDeviceTokenActionEnforceAuth when explicitly set', async () => {
    const logSpy = spyOn(Deprecator, '_logOption').and.callFake(() => {});

    await reconfigureServer({
      installation: { duplicateDeviceTokenActionEnforceAuth: false },
    });
    expect(logSpy).not.toHaveBeenCalledWith(
      jasmine.objectContaining({
        optionKey: 'installation.duplicateDeviceTokenActionEnforceAuth',
      })
    );
  });

  it('registers a deprecation entry for enableLiveQueryClassLevelPermissionRoles', () => {
    const Deprecations = require('../lib/Deprecator/Deprecations');
    const entry = Deprecations.find(
      d => d.optionKey === 'enableLiveQueryClassLevelPermissionRoles'
    );
    expect(entry).toBeDefined();
    expect(entry.changeNewDefault).toBe('true');
    expect(entry.solution).toContain('enableLiveQueryClassLevelPermissionRoles');
  });

  it('logs deprecation for enableLiveQueryClassLevelPermissionRoles when not set', async () => {
    const logSpy = spyOn(Deprecator, '_logOption').and.callFake(() => {});

    await reconfigureServer();
    expect(logSpy).toHaveBeenCalledWith(
      jasmine.objectContaining({
        optionKey: 'enableLiveQueryClassLevelPermissionRoles',
        changeNewDefault: 'true',
      })
    );
  });

  it('does not log deprecation for enableLiveQueryClassLevelPermissionRoles when explicitly set', async () => {
    const logSpy = spyOn(Deprecator, '_logOption').and.callFake(() => {});

    await reconfigureServer({ enableLiveQueryClassLevelPermissionRoles: false });
    expect(logSpy).not.toHaveBeenCalledWith(
      jasmine.objectContaining({
        optionKey: 'enableLiveQueryClassLevelPermissionRoles',
      })
    );
  });

  it('registers a deprecation entry for allowClientRoleCreation', () => {
    const Deprecations = require('../lib/Deprecator/Deprecations');
    const entry = Deprecations.find(d => d.optionKey === 'allowClientRoleCreation');
    expect(entry).toBeDefined();
    expect(entry.changeNewDefault).toBe('false');
    expect(entry.solution).toContain('allowClientRoleCreation');
  });

  it('logs deprecation for allowClientRoleCreation when not set', async () => {
    const logSpy = spyOn(Deprecator, '_logOption').and.callFake(() => {});

    await reconfigureServer();
    expect(logSpy).toHaveBeenCalledWith(
      jasmine.objectContaining({
        optionKey: 'allowClientRoleCreation',
        changeNewDefault: 'false',
      })
    );
  });

  it('does not log deprecation for allowClientRoleCreation when explicitly set', async () => {
    const logSpy = spyOn(Deprecator, '_logOption').and.callFake(() => {});

    await reconfigureServer({ allowClientRoleCreation: true });
    expect(logSpy).not.toHaveBeenCalledWith(
      jasmine.objectContaining({
        optionKey: 'allowClientRoleCreation',
      })
    );
  });

  const queryFeatureKeys = [
    'requestComplexity.allowInclude',
    'requestComplexity.allowSubqueries',
    'requestComplexity.allowRelatedTo',
  ];

  it('registers deprecation entries for the requestComplexity options for includes, subqueries and relation queries', () => {
    const Deprecations = require('../lib/Deprecator/Deprecations');
    for (const key of queryFeatureKeys) {
      const entry = Deprecations.find(d => d.optionKey === key);
      expect(entry).withContext(key).toBeDefined();
      expect(entry.changeNewDefault).withContext(key).toBe('false');
      expect(entry.solution).withContext(key).toContain(key);
    }
  });

  it('logs deprecation for the requestComplexity options for includes, subqueries and relation queries when not set', async () => {
    const logSpy = spyOn(Deprecator, '_logOption').and.callFake(() => {});

    await reconfigureServer();
    for (const key of queryFeatureKeys) {
      expect(logSpy)
        .withContext(key)
        .toHaveBeenCalledWith(
          jasmine.objectContaining({
            optionKey: key,
            changeNewDefault: 'false',
          })
        );
    }
  });

  it('does not log deprecation for the requestComplexity options for includes, subqueries and relation queries when explicitly set', async () => {
    const logSpy = spyOn(Deprecator, '_logOption').and.callFake(() => {});

    await reconfigureServer({
      requestComplexity: { allowInclude: true, allowSubqueries: true, allowRelatedTo: true },
    });
    for (const key of queryFeatureKeys) {
      expect(logSpy)
        .withContext(key)
        .not.toHaveBeenCalledWith(
          jasmine.objectContaining({
            optionKey: key,
          })
        );
    }
  });

  const dataLimitDefaults = {
    'requestComplexity.dataDepth': '100',
    'requestComplexity.dataArrayLength': '10000',
    'requestComplexity.dataObjectKeys': '10000',
    'requestComplexity.dataEntries': '100000',
  };

  it('registers deprecation entries for the requestComplexity options for the data of a write', () => {
    const Deprecations = require('../lib/Deprecator/Deprecations');
    for (const [key, changeNewDefault] of Object.entries(dataLimitDefaults)) {
      const entry = Deprecations.find(d => d.optionKey === key);
      expect(entry).withContext(key).toBeDefined();
      expect(entry.changeNewDefault).withContext(key).toBe(changeNewDefault);
      expect(entry.solution).withContext(key).toContain(key);
    }
  });

  it('logs deprecation for the requestComplexity options for the data of a write when not set', async () => {
    const logSpy = spyOn(Deprecator, '_logOption').and.callFake(() => {});

    await reconfigureServer();
    for (const [key, changeNewDefault] of Object.entries(dataLimitDefaults)) {
      expect(logSpy)
        .withContext(key)
        .toHaveBeenCalledWith(jasmine.objectContaining({ optionKey: key, changeNewDefault }));
    }
  });

  it('does not log deprecation for the requestComplexity options for the data of a write when explicitly set', async () => {
    const logSpy = spyOn(Deprecator, '_logOption').and.callFake(() => {});

    await reconfigureServer({
      requestComplexity: { dataDepth: -1, dataArrayLength: -1, dataObjectKeys: -1, dataEntries: -1 },
    });
    for (const key of Object.keys(dataLimitDefaults)) {
      expect(logSpy)
        .withContext(key)
        .not.toHaveBeenCalledWith(jasmine.objectContaining({ optionKey: key }));
    }
  });

  const graphQLComplexityKeys = [
    'requestComplexity.graphQLDepth',
    'requestComplexity.graphQLFields',
  ];

  it('does not log deprecation for the GraphQL requestComplexity options if GraphQL is not mounted', () => {
    const logSpy = spyOn(Deprecator, '_logOption').and.callFake(() => {});

    Deprecator.scanParseServerOptions({});
    for (const key of graphQLComplexityKeys) {
      expect(logSpy)
        .withContext(key)
        .not.toHaveBeenCalledWith(jasmine.objectContaining({ optionKey: key }));
    }
    // Other deprecations are still logged.
    expect(logSpy).toHaveBeenCalledWith(
      jasmine.objectContaining({ optionKey: 'requestComplexity.includeDepth' })
    );
  });

  it('logs deprecation for the GraphQL requestComplexity options if GraphQL is mounted', () => {
    const logSpy = spyOn(Deprecator, '_logOption').and.callFake(() => {});

    Deprecator.scanParseServerOptions({ mountGraphQL: true });
    for (const key of graphQLComplexityKeys) {
      expect(logSpy)
        .withContext(key)
        .toHaveBeenCalledWith(jasmine.objectContaining({ optionKey: key }));
    }
  });

  it('does not log deprecation for the GraphQL requestComplexity options if they are set and GraphQL is mounted', () => {
    const logSpy = spyOn(Deprecator, '_logOption').and.callFake(() => {});

    Deprecator.scanParseServerOptions({
      mountGraphQL: true,
      requestComplexity: { graphQLDepth: -1, graphQLFields: -1 },
    });
    for (const key of graphQLComplexityKeys) {
      expect(logSpy)
        .withContext(key)
        .not.toHaveBeenCalledWith(jasmine.objectContaining({ optionKey: key }));
    }
  });

  it('logs deprecation for the GraphQL requestComplexity options in the deferred GraphQL scan', () => {
    const logSpy = spyOn(Deprecator, '_logOption').and.callFake(() => {});

    Deprecator.scanGraphQLDeprecations({ requestComplexity: {} });
    for (const key of graphQLComplexityKeys) {
      expect(logSpy)
        .withContext(key)
        .toHaveBeenCalledWith(jasmine.objectContaining({ optionKey: key }));
    }
    // Only the GraphQL deprecations are scanned.
    expect(logSpy).not.toHaveBeenCalledWith(
      jasmine.objectContaining({ optionKey: 'requestComplexity.includeDepth' })
    );
  });

  it('does not log deprecation for the GraphQL requestComplexity options in the deferred GraphQL scan if they are set', () => {
    const logSpy = spyOn(Deprecator, '_logOption').and.callFake(() => {});

    Deprecator.scanGraphQLDeprecations({
      requestComplexity: { graphQLDepth: -1, graphQLFields: 200 },
    });
    for (const key of graphQLComplexityKeys) {
      expect(logSpy)
        .withContext(key)
        .not.toHaveBeenCalledWith(jasmine.objectContaining({ optionKey: key }));
    }
  });
});
