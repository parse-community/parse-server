const ParseCloudCodePublisher = require('../lib/LiveQuery/ParseCloudCodePublisher')
  .ParseCloudCodePublisher;
const Parse = require('parse/node');
const net = require('net');
const { createClient } = require('redis');

describe('ParseCloudCodePublisher', function () {
  beforeEach(function (done) {
    // Mock ParsePubSub
    const mockParsePubSub = {
      createPublisher: jasmine.createSpy('publish').and.returnValue({
        publish: jasmine.createSpy('publish'),
        on: jasmine.createSpy('on'),
      }),
      createSubscriber: jasmine.createSpy('publish').and.returnValue({
        subscribe: jasmine.createSpy('subscribe'),
        on: jasmine.createSpy('on'),
      }),
    };
    jasmine.mockLibrary('../lib/LiveQuery/ParsePubSub', 'ParsePubSub', mockParsePubSub);
    done();
  });

  it('can initialize', function () {
    const config = {};
    new ParseCloudCodePublisher(config);

    const ParsePubSub = require('../lib/LiveQuery/ParsePubSub').ParsePubSub;
    expect(ParsePubSub.createPublisher).toHaveBeenCalledWith(config);
  });

  it('can handle cloud code afterSave request', function () {
    const publisher = new ParseCloudCodePublisher({});
    publisher._onCloudCodeMessage = jasmine.createSpy('onCloudCodeMessage');
    const request = {};
    publisher.onCloudCodeAfterSave(request);

    expect(publisher._onCloudCodeMessage).toHaveBeenCalledWith(
      Parse.applicationId + 'afterSave',
      request
    );
  });

  it('can handle cloud code afterDelete request', function () {
    const publisher = new ParseCloudCodePublisher({});
    publisher._onCloudCodeMessage = jasmine.createSpy('onCloudCodeMessage');
    const request = {};
    publisher.onCloudCodeAfterDelete(request);

    expect(publisher._onCloudCodeMessage).toHaveBeenCalledWith(
      Parse.applicationId + 'afterDelete',
      request
    );
  });

  it('can handle cloud code request', function () {
    const publisher = new ParseCloudCodePublisher({});
    const currentParseObject = new Parse.Object('Test');
    currentParseObject.set('key', 'value');
    const originalParseObject = new Parse.Object('Test');
    originalParseObject.set('key', 'originalValue');
    const request = {
      object: currentParseObject,
      original: originalParseObject,
    };
    publisher._onCloudCodeMessage('afterSave', request);

    const args = publisher.parsePublisher.publish.calls.mostRecent().args;
    expect(args[0]).toBe('afterSave');
    const message = JSON.parse(args[1]);
    expect(message.currentParseObject).toEqual(request.object._toFullJSON());
    expect(message.originalParseObject).toEqual(request.original._toFullJSON());
  });

  it('logs an error if publishing fails', async () => {
    const logger = require('../lib/logger').default;
    const loggerErrorSpy = spyOn(logger, 'error');
    const publisher = new ParseCloudCodePublisher({});
    const error = new Error('The client is closed');
    publisher.parsePublisher.publish.and.rejectWith(error);
    publisher._onCloudCodeMessage('afterSave', { object: new Parse.Object('Test') });
    await new Promise(resolve => setImmediate(resolve));

    expect(loggerErrorSpy).toHaveBeenCalledWith('LiveQuery publisher error', { error });
  });

  it('closes an open publisher that cannot be destroyed', async () => {
    const publisher = new ParseCloudCodePublisher({});
    publisher.parsePublisher.isOpen = true;
    publisher.parsePublisher.close = jasmine.createSpy('close').and.resolveTo();
    await publisher.shutdown();

    expect(publisher.parsePublisher.close).toHaveBeenCalledTimes(1);
  });

  it('waits for the messages in flight before destroying the publisher', async () => {
    const publisher = new ParseCloudCodePublisher({});
    let resolvePublish;
    publisher.parsePublisher.publish.and.returnValue(
      new Promise(resolve => (resolvePublish = resolve))
    );
    publisher.parsePublisher.isOpen = true;
    publisher.parsePublisher.isReady = true;
    publisher.parsePublisher.close = jasmine.createSpy('close').and.resolveTo();
    publisher.parsePublisher.destroy = jasmine.createSpy('destroy');
    publisher._onCloudCodeMessage('afterSave', { object: new Parse.Object('Test') });
    const shutdown = publisher.shutdown();
    await new Promise(resolve => setImmediate(resolve));
    expect(publisher.parsePublisher.destroy).not.toHaveBeenCalled();
    resolvePublish();
    await shutdown;

    expect(publisher.parsePublisher.destroy).toHaveBeenCalledTimes(1);
    expect(publisher.parsePublisher.close).not.toHaveBeenCalled();
  });

  it('destroys a publisher that is not ready with messages in flight', async () => {
    const publisher = new ParseCloudCodePublisher({});
    publisher.parsePublisher.publish.and.returnValue(new Promise(() => {}));
    publisher.parsePublisher.isOpen = true;
    publisher.parsePublisher.isReady = false;
    publisher.parsePublisher.close = jasmine.createSpy('close').and.resolveTo();
    publisher.parsePublisher.destroy = jasmine.createSpy('destroy');
    publisher._onCloudCodeMessage('afterSave', { object: new Parse.Object('Test') });
    await publisher.shutdown();

    expect(publisher.parsePublisher.destroy).toHaveBeenCalledTimes(1);
    expect(publisher.parsePublisher.close).not.toHaveBeenCalled();
  });

  describe('with a Redis server that does not respond', () => {
    let server;
    let sockets;
    let client;
    let connectionCount;
    let replyToHandshake;

    // Starts a server that completes the handshake of the Redis client and never replies to
    // another command, and connects a Redis client to it
    async function connectClient(options) {
      sockets = new Set();
      connectionCount = 0;
      replyToHandshake = true;
      server = net.createServer(socket => {
        connectionCount++;
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => {});
        // A command can arrive split over several chunks, so the commands are counted on all data
        // received on the connection
        let received = '';
        let replies = 0;
        socket.on('data', data => {
          received += data.toString();
          const handshakeCommands = (received.match(/SETINFO/g) || []).length;
          if (replyToHandshake) {
            socket.write('+OK\r\n'.repeat(handshakeCommands - replies));
            replies = handshakeCommands;
          }
        });
      });
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      client = createClient({ url: `redis://127.0.0.1:${server.address().port}`, ...options });
      client.on('error', () => {});
      await client.connect();
    }

    afterEach(async () => {
      if (client?.isOpen) {
        client.destroy();
      }
      sockets.forEach(socket => socket.destroy());
      await new Promise(resolve => server.close(resolve));
    });

    it('destroys the connection with a message in flight', async () => {
      const logger = require('../lib/logger').default;
      const loggerErrorSpy = spyOn(logger, 'error');
      await connectClient();
      const publisher = new ParseCloudCodePublisher({});
      publisher.parsePublisher = client;
      publisher._onCloudCodeMessage('afterSave', { object: new Parse.Object('Test') });
      expect(sockets.size).toBe(1);
      await publisher.shutdown();
      await new Promise(resolve => setTimeout(resolve, 100));

      expect(client.isOpen).toBeFalse();
      expect(sockets.size).toBe(0);
      expect(loggerErrorSpy).toHaveBeenCalledWith('LiveQuery publisher error', {
        error: jasmine.any(Error),
      });
    });

    it('destroys the connection with a ping in flight', async () => {
      await connectClient({ pingInterval: 10 });
      const publisher = new ParseCloudCodePublisher({});
      publisher.parsePublisher = client;
      // Wait for the client to send a ping
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(sockets.size).toBe(1);
      await publisher.shutdown();
      await new Promise(resolve => setTimeout(resolve, 100));

      expect(client.isOpen).toBeFalse();
      expect(sockets.size).toBe(0);
    });

    it('destroys the connection with a reconnect handshake in flight', async () => {
      await connectClient();
      const publisher = new ParseCloudCodePublisher({});
      publisher.parsePublisher = client;
      // Drop the connection and leave the handshake of the reconnection without a reply
      replyToHandshake = false;
      sockets.forEach(socket => socket.destroy());
      while (connectionCount < 2 || sockets.size !== 1) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(client.isOpen).toBeTrue();
      expect(client.isReady).toBeFalse();
      expect(publisher.pendingMessages.size).toBe(0);
      await publisher.shutdown();
      await new Promise(resolve => setTimeout(resolve, 100));

      expect(client.isOpen).toBeFalse();
      expect(sockets.size).toBe(0);
    });
  });

  it('does not close a publisher that is not open', async () => {
    const publisher = new ParseCloudCodePublisher({});
    publisher.parsePublisher.isOpen = false;
    publisher.parsePublisher.close = jasmine.createSpy('close').and.resolveTo();
    await publisher.shutdown();

    expect(publisher.parsePublisher.close).not.toHaveBeenCalled();
  });

  it('can shutdown a publisher without connection', async () => {
    const publisher = new ParseCloudCodePublisher({});

    await expectAsync(publisher.shutdown()).toBeResolved();
  });

  it('logs an error if the publisher fails to close', async () => {
    const logger = require('../lib/logger').default;
    const loggerErrorSpy = spyOn(logger, 'error');
    const publisher = new ParseCloudCodePublisher({});
    const error = new Error('close failed');
    publisher.parsePublisher.isOpen = true;
    publisher.parsePublisher.close = jasmine.createSpy('close').and.rejectWith(error);

    await expectAsync(publisher.shutdown()).toBeResolved();
    expect(loggerErrorSpy).toHaveBeenCalledWith('LiveQuery publisher error on shutdown', { error });
  });

  afterEach(function () {
    jasmine.restoreLibrary('../lib/LiveQuery/ParsePubSub', 'ParsePubSub');
  });
});
