const LoggerController = require('../lib/Controllers/LoggerController').LoggerController;
const WinstonLoggerAdapter = require('../lib/Adapters/Logger/WinstonLoggerAdapter')
  .WinstonLoggerAdapter;
const GridFSBucketAdapter = require('../lib/Adapters/Files/GridFSBucketAdapter')
  .GridFSBucketAdapter;
const Config = require('../lib/Config');
const FilesController = require('../lib/Controllers/FilesController').default;
const databaseURI = 'mongodb://localhost:27017/parse';

const mockAdapter = {
  createFile: () => {
    return Promise.reject(new Error('it failed with xyz'));
  },
  deleteFile: () => {},
  getFileData: () => {},
  getFileLocation: () => 'xyz',
  validateFilename: () => {
    return null;
  },
};

// Small additional tests to improve overall coverage
describe('FilesController', () => {
  it('should properly expand objects with sync getFileLocation', async () => {
    const config = Config.get(Parse.applicationId);
    const gridFSAdapter = new GridFSBucketAdapter('mongodb://localhost:27017/parse');
    gridFSAdapter.getFileLocation = (config, filename) => {
      return config.mount + '/files/' + config.applicationId + '/' + encodeURIComponent(filename);
    }
    const filesController = new FilesController(gridFSAdapter);
    const result = await filesController.expandFilesInObject(config, function () { });

    expect(result).toBeUndefined();

    const fullFile = {
      type: '__type',
      url: 'http://an.url',
    };

    const anObject = {
      aFile: fullFile,
    };
    await filesController.expandFilesInObject(config, anObject);
    expect(anObject.aFile.url).toEqual('http://an.url');
  });

  it('should properly expand objects with async getFileLocation', async () => {
    const config = Config.get(Parse.applicationId);
    const gridFSAdapter = new GridFSBucketAdapter('mongodb://localhost:27017/parse');
    gridFSAdapter.getFileLocation = async (config, filename) => {
      await Promise.resolve();
      return config.mount + '/files/' + config.applicationId + '/' + encodeURIComponent(filename);
    }
    const filesController = new FilesController(gridFSAdapter);
    const result = await filesController.expandFilesInObject(config, function () { });

    expect(result).toBeUndefined();

    const fullFile = {
      type: '__type',
      url: 'http://an.url',
    };

    const anObject = {
      aFile: fullFile,
    };
    await filesController.expandFilesInObject(config, anObject);
    expect(anObject.aFile.url).toEqual('http://an.url');
  });

  it('should call getFileLocation when config.fileKey is undefined', async () => {
    const config = {};
    const gridFSAdapter = new GridFSBucketAdapter('mongodb://localhost:27017/parse');

    const fullFile = {
      name: 'mock-name',
      __type: 'File',
    };
    gridFSAdapter.getFileLocation = jasmine.createSpy('getFileLocation').and.returnValue(Promise.resolve('mock-url'));
    const filesController = new FilesController(gridFSAdapter);

    const anObject = { aFile: fullFile };
    await filesController.expandFilesInObject(config, anObject);
    expect(gridFSAdapter.getFileLocation).toHaveBeenCalledWith(config, fullFile.name);
    expect(anObject.aFile.url).toEqual('mock-url');
  });

  it('should call getFileLocation when config.fileKey is defined', async () => {
    const config = { fileKey: 'mock-key' };
    const gridFSAdapter = new GridFSBucketAdapter('mongodb://localhost:27017/parse');

    const fullFile = {
      name: 'mock-name',
      __type: 'File',
    };
    gridFSAdapter.getFileLocation = jasmine.createSpy('getFileLocation').and.returnValue(Promise.resolve('mock-url'));
    const filesController = new FilesController(gridFSAdapter);

    const anObject = { aFile: fullFile };
    await filesController.expandFilesInObject(config, anObject);
    expect(gridFSAdapter.getFileLocation).toHaveBeenCalledWith(config, fullFile.name);
    expect(anObject.aFile.url).toEqual('mock-url');
  });

  describe('expandFilesInObject', () => {
    const createFilesController = getFileLocation => {
      const gridFSAdapter = new GridFSBucketAdapter('mongodb://localhost:27017/parse');
      gridFSAdapter.getFileLocation = jasmine
        .createSpy('getFileLocation')
        .and.callFake(getFileLocation);
      return { adapter: gridFSAdapter, filesController: new FilesController(gridFSAdapter) };
    };
    const file = name => ({ __type: 'File', name });

    it('expands files in arrays, nested objects and nested arrays', async () => {
      const { adapter, filesController } = createFilesController(
        async (config, filename) => `http://files.example/${filename}`
      );
      const results = [
        {
          objectId: 'a',
          title: 'first',
          count: 1,
          tags: ['x', 'y'],
          cover: file('cover-a.png'),
          attachments: [file('one.pdf'), { nested: file('two.pdf') }],
          meta: { deep: { deeper: [[file('three.txt')]] } },
        },
        {
          objectId: 'b',
          createdAt: '2026-01-01T00:00:00.000Z',
          location: { __type: 'GeoPoint', latitude: 1, longitude: 2 },
          owner: { __type: 'Pointer', className: '_User', objectId: 'u' },
          cover: file('cover-b.png'),
        },
      ];
      await filesController.expandFilesInObject({}, results);

      expect(results[0].cover.url).toBe('http://files.example/cover-a.png');
      expect(results[0].attachments[0].url).toBe('http://files.example/one.pdf');
      expect(results[0].attachments[1].nested.url).toBe('http://files.example/two.pdf');
      expect(results[0].meta.deep.deeper[0][0].url).toBe('http://files.example/three.txt');
      expect(results[1].cover.url).toBe('http://files.example/cover-b.png');
      expect(adapter.getFileLocation).toHaveBeenCalledTimes(5);
      expect(results[0].tags).toEqual(['x', 'y']);
      expect(results[1].location).toEqual({ __type: 'GeoPoint', latitude: 1, longitude: 2 });
      expect(results[1].owner).toEqual({ __type: 'Pointer', className: '_User', objectId: 'u' });
    });

    it('does not call the files adapter when there are no files', async () => {
      const { adapter, filesController } = createFilesController(() => 'unused');
      const values = [
        undefined,
        null,
        0,
        'text',
        true,
        () => {},
        [],
        {},
        [{ a: 1, b: 'b', c: [1, 2, { d: null }], e: { __type: 'Pointer', className: 'C', objectId: 'x' } }],
      ];
      for (const value of values) {
        await expectAsync(filesController.expandFilesInObject({}, value)).toBeResolvedTo(undefined);
      }
      expect(adapter.getFileLocation).not.toHaveBeenCalled();
    });

    it('keeps an existing url and skips a file without a valid name', async () => {
      const { adapter, filesController } = createFilesController(() => 'new-url');
      const object = {
        withUrl: { __type: 'File', name: 'a.txt', url: 'http://existing/a.txt' },
        withoutName: { __type: 'File' },
        nameNotString: { __type: 'File', name: { nested: file('inner.txt') } },
      };
      await filesController.expandFilesInObject({}, [object]);

      expect(object.withUrl.url).toBe('http://existing/a.txt');
      expect(object.withoutName.url).toBeUndefined();
      expect(object.nameNotString.url).toBeUndefined();
      // The content of a file object is not searched for other files.
      expect(object.nameNotString.name.nested.url).toBeUndefined();
      expect(adapter.getFileLocation).not.toHaveBeenCalled();
    });

    it('expands legacy files of nested objects with config.fileKey', async () => {
      const { adapter, filesController } = createFilesController(() => 'adapter-url');
      const legacyName = '8b5ad2ee-1d0a-4a43-9f2b-2f3e0b8e4c1a-legacy.png';
      const object = {
        list: [{ hosted: file('tfss-hosted.png') }, { legacy: file(legacyName) }],
        current: file('current.png'),
      };
      await filesController.expandFilesInObject({ fileKey: 'key' }, object);

      expect(object.list[0].hosted.url).toBe('http://files.parsetfss.com/key/tfss-hosted.png');
      expect(object.list[1].legacy.url).toBe(`http://files.parse.com/key/${legacyName}`);
      expect(object.current.url).toBe('adapter-url');
      expect(adapter.getFileLocation).toHaveBeenCalledOnceWith({ fileKey: 'key' }, 'current.png');
    });

    it('expands a file object referenced more than once only once', async () => {
      const { adapter, filesController } = createFilesController(async () => 'url');
      const shared = file('shared.png');
      const results = [{ a: shared, b: [shared] }, { c: shared }];
      await filesController.expandFilesInObject({}, results);

      expect(shared.url).toBe('url');
      expect(adapter.getFileLocation).toHaveBeenCalledTimes(1);
    });

    it('requests the locations of all files before awaiting them', async () => {
      const pending = [];
      const { filesController } = createFilesController(
        (config, filename) =>
          new Promise(resolve => pending.push(() => resolve(`http://files.example/${filename}`)))
      );
      const object = { a: file('a.png'), b: { c: file('c.png') } };
      const expansion = filesController.expandFilesInObject({}, object);
      await Promise.resolve();

      expect(pending.length).toBe(2);
      pending.forEach(resolve => resolve());
      await expansion;
      expect(object.a.url).toBe('http://files.example/a.png');
      expect(object.b.c.url).toBe('http://files.example/c.png');
    });

    it('rejects when the files adapter fails to return a location', async () => {
      const { filesController } = createFilesController(async () => {
        throw new Error('location failed');
      });
      await expectAsync(
        filesController.expandFilesInObject({}, [{ nested: { a: file('a.png') } }])
      ).toBeRejectedWithError('location failed');
    });
  });

  it_only_db('mongo')('should pass databaseOptions to GridFSBucketAdapter', async () => {
    await reconfigureServer({
      databaseURI: 'mongodb://localhost:27017/parse',
      filesAdapter: null,
      databaseAdapter: null,
      databaseOptions: {
        retryWrites: true,
      },
    });
    const config = Config.get(Parse.applicationId);
    expect(config.database.adapter._mongoOptions.retryWrites).toBeTrue();
    expect(config.filesController.adapter._mongoOptions.retryWrites).toBeTrue();
    expect(config.filesController.adapter._mongoOptions.enableSchemaHooks).toBeUndefined();
    expect(config.filesController.adapter._mongoOptions.schemaCacheTtl).toBeUndefined();
  });

  it('should create a server log on failure', done => {
    const logController = new LoggerController(new WinstonLoggerAdapter());

    reconfigureServer({ filesAdapter: mockAdapter })
      .then(() => new Parse.File('yolo.txt', [1, 2, 3], 'text/plain').save())
      .then(
        () => done.fail('should not succeed'),
        () => setImmediate(() => Promise.resolve('done'))
      )
      .then(() => new Promise(resolve => setTimeout(resolve, 200)))
      .then(() => logController.getLogs({ from: Date.now() - 1000, size: 1000 }))
      .then(logs => {
        // we get two logs here: 1. the source of the failure to save the file
        // and 2 the message that will be sent back to the client.

        const log1 = logs.find(x => x.message === 'Error creating a file:  it failed with xyz');
        expect(log1.level).toBe('error');

        const log2 = logs.find(x => x.message === 'it failed with xyz');
        expect(log2.level).toBe('error');
        expect(log2.code).toBe(130);

        done();
      });
  });

  it('should create a parse error when a string is returned', done => {
    const mock2 = mockAdapter;
    mock2.validateFilename = () => {
      return 'Bad file! No biscuit!';
    };
    const filesController = new FilesController(mockAdapter);
    const error = filesController.validateFilename();
    expect(typeof error).toBe('object');
    expect(error.message.indexOf('biscuit')).toBe(13);
    expect(error.code).toBe(Parse.Error.INVALID_FILE_NAME);
    mockAdapter.validateFilename = () => {
      return null;
    };
    done();
  });

  it('should add a unique hash to the file name when the preserveFileName option is false', async () => {
    const config = Config.get(Parse.applicationId);
    const gridFSAdapter = new GridFSBucketAdapter('mongodb://localhost:27017/parse');
    spyOn(gridFSAdapter, 'createFile');
    gridFSAdapter.createFile.and.returnValue(Promise.resolve());
    const fileName = 'randomFileName.pdf';
    const regexEscapedFileName = fileName.replace(/\./g, '\\$&');
    const filesController = new FilesController(gridFSAdapter, null, {
      preserveFileName: false,
    });

    await filesController.createFile(config, fileName);

    expect(gridFSAdapter.createFile).toHaveBeenCalledTimes(1);
    expect(gridFSAdapter.createFile.calls.mostRecent().args[0]).toMatch(
      `^.{32}_${regexEscapedFileName}$`
    );
  });

  it('should not add a unique hash to the file name when the preserveFileName option is true', async () => {
    const config = Config.get(Parse.applicationId);
    const gridFSAdapter = new GridFSBucketAdapter('mongodb://localhost:27017/parse');
    spyOn(gridFSAdapter, 'createFile');
    gridFSAdapter.createFile.and.returnValue(Promise.resolve());
    const fileName = 'randomFileName.pdf';
    const filesController = new FilesController(gridFSAdapter, null, {
      preserveFileName: true,
    });

    await filesController.createFile(config, fileName);

    expect(gridFSAdapter.createFile).toHaveBeenCalledTimes(1);
    expect(gridFSAdapter.createFile.calls.mostRecent().args[0]).toEqual(fileName);
  });

  it('should handle adapter without getMetadata', async () => {
    const gridFSAdapter = new GridFSBucketAdapter(databaseURI);
    gridFSAdapter.getMetadata = null;
    const filesController = new FilesController(gridFSAdapter);

    const result = await filesController.getMetadata();
    expect(result).toEqual({});
  });

  it('should reject slashes in file names', done => {
    const gridFSAdapter = new GridFSBucketAdapter('mongodb://localhost:27017/parse');
    const fileName = 'foo/randomFileName.pdf';
    expect(gridFSAdapter.validateFilename(fileName)).not.toBe(null);
    done();
  });

  it('should also reject slashes in file names', done => {
    const gridFSAdapter = new GridFSBucketAdapter('mongodb://localhost:27017/parse');
    const fileName = 'foo/randomFileName.pdf';
    expect(gridFSAdapter.validateFilename(fileName)).not.toBe(null);
    done();
  });
});
