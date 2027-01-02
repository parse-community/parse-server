'use strict';
/* Tests for ParseServer.js */
const express = require('express');
const ParseServer = require('../lib/ParseServer').default;
const path = require('path');
const { spawn } = require('child_process');

describe('Server Url Checks', () => {
  let server;
  beforeEach(done => {
    if (!server) {
      const app = express();
      app.get('/health', function (req, res) {
        res.json({
          status: 'ok',
        });
      });
      server = app.listen(13376, undefined, done);
    } else {
      done();
    }
  });

  afterAll(done => {
    Parse.serverURL = 'http://localhost:8378/1';
    server.close(done);
  });

  it('validate good server url', async () => {
    Parse.serverURL = 'http://localhost:13376';
    const response = await ParseServer.verifyServerUrl();
    expect(response).toBeTrue();
  });

  it('mark bad server url', async () => {
    spyOn(console, 'warn').and.callFake(() => {});
    Parse.serverURL = 'notavalidurl';
    const response = await ParseServer.verifyServerUrl();
    expect(response).not.toBeTrue();
    expect(console.warn).toHaveBeenCalledWith(
      `\nWARNING, Unable to connect to 'notavalidurl' as the URL is invalid. Cloud code and push notifications may be unavailable!\n`
    );
  });

  it('does not have unhandled promise rejection in the case of load error', done => {
    const parseServerProcess = spawn(path.resolve(__dirname, './support/FailingServer.js'));
    let stdout;
    let stderr;
    parseServerProcess.stdout.on('data', data => {
      stdout = data.toString();
    });
    parseServerProcess.stderr.on('data', data => {
      stderr = data.toString();
    });
    parseServerProcess.on('close', async code => {
      expect(code).toEqual(1);
      expect(stdout).not.toContain('UnhandledPromiseRejectionWarning');
      expect(stderr).toContain('Database error');
      await reconfigureServer();
      done();
    });
  });
});

describe('handleShutdown', () => {
  it('shuts down adapters when mounted on an existing Express app without startApp', async () => {
    const serverCloseComplete = jasmine.createSpy('serverCloseComplete');
    const parseServer = await new ParseServer({
      ...defaultConfiguration,
      appId: 'shutdown-mounted-app-test',
      masterKey: 'test',
      serverURL: 'http://localhost:13377/parse',
      serverCloseComplete,
    }).start();

    const expressApp = express();
    expressApp.use('/parse', parseServer.app);
    const httpServer = await new Promise(resolve => {
      const listening = expressApp.listen(0, () => resolve(listening));
    });

    const databaseAdapter = parseServer.config.databaseController.adapter;
    const filesAdapter = parseServer.config.filesController.adapter;
    const cacheAdapter = parseServer.config.cacheController.adapter;
    const dbShutdownSpy = jasmine.createSpy('databaseHandleShutdown').and.resolveTo();
    const filesShutdownSpy = jasmine.createSpy('filesHandleShutdown').and.resolveTo();
    const cacheShutdownSpy = jasmine.createSpy('cacheHandleShutdown').and.resolveTo();
    const originalDbShutdown = databaseAdapter.handleShutdown;
    const originalFilesShutdown = filesAdapter.handleShutdown;
    const originalCacheShutdown = cacheAdapter.handleShutdown;
    databaseAdapter.handleShutdown = dbShutdownSpy;
    filesAdapter.handleShutdown = filesShutdownSpy;
    cacheAdapter.handleShutdown = cacheShutdownSpy;
    const liveQueryPublisher = parseServer.config.liveQueryController.liveQueryPublisher;
    const publisherCloseSpy = jasmine.createSpy('liveQueryPublisherClose').and.resolveTo();
    const originalPublisherClose = liveQueryPublisher.parsePublisher.close;
    const originalPublisherIsOpen = liveQueryPublisher.parsePublisher.isOpen;
    liveQueryPublisher.parsePublisher.close = publisherCloseSpy;
    liveQueryPublisher.parsePublisher.isOpen = true;

    const { EventEmitter } = require('events');
    const otherServer = new ParseServer({
      ...defaultConfiguration,
      appId: 'shutdown-sibling-app-test',
      masterKey: 'test',
      serverURL: 'http://localhost:13378/parse',
    });
    const otherHttpServer = new EventEmitter();
    otherServer.connections.track(otherHttpServer);
    const otherSocket = Object.assign(new EventEmitter(), {
      destroy: jasmine.createSpy('otherSocketDestroy'),
    });
    otherHttpServer.emit('connection', otherSocket);

    try {
      expect(parseServer.server).toBeUndefined();
      await expectAsync(parseServer.handleShutdown()).toBeResolved();
      expect(dbShutdownSpy).toHaveBeenCalledTimes(1);
      expect(filesShutdownSpy).toHaveBeenCalledTimes(1);
      expect(cacheShutdownSpy).toHaveBeenCalledTimes(1);
      expect(publisherCloseSpy).toHaveBeenCalledTimes(1);
      expect(serverCloseComplete).toHaveBeenCalledTimes(1);
      expect(otherSocket.destroy).not.toHaveBeenCalled();
    } finally {
      databaseAdapter.handleShutdown = originalDbShutdown;
      filesAdapter.handleShutdown = originalFilesShutdown;
      cacheAdapter.handleShutdown = originalCacheShutdown;
      liveQueryPublisher.parsePublisher.close = originalPublisherClose;
      liveQueryPublisher.parsePublisher.isOpen = originalPublisherIsOpen;
      await new Promise(resolve => httpServer.close(resolve));
      await reconfigureServer();
    }
  });
});
