import { ParsePubSub } from './ParsePubSub';
import Parse from 'parse/node';
import logger from '../logger';

// Time in milliseconds to wait on shutdown for the messages in flight before the connection is destroyed
const SHUTDOWN_TIMEOUT = 1000;

class ParseCloudCodePublisher {
  parsePublisher: Object;
  pendingMessages: Set<Promise<void>>;

  // config object of the publisher, right now it only contains the redisURL,
  // but we may extend it later.
  constructor(config: any = {}) {
    this.parsePublisher = ParsePubSub.createPublisher(config);
    this.pendingMessages = new Set();
  }

  async connect() {
    if (typeof this.parsePublisher.connect === 'function') {
      if (this.parsePublisher.isOpen) {
        return;
      }
      return Promise.resolve(this.parsePublisher.connect());
    }
  }

  async shutdown() {
    const publisher = this.parsePublisher;
    // The in-memory publisher has no connection to close
    if (typeof publisher.close !== 'function' || !publisher.isOpen) {
      return;
    }
    let timer;
    try {
      // Let the messages in flight complete, but only for a limited time and only if the
      // publisher is connected; a publisher that is reconnecting cannot send them
      if (this.pendingMessages.size > 0 && publisher.isReady !== false) {
        await Promise.race([
          Promise.all([...this.pendingMessages]),
          new Promise(resolve => {
            timer = setTimeout(resolve, SHUTDOWN_TIMEOUT);
          }),
        ]);
      }
      // close() waits for the replies to the messages in flight and never settles if they do
      // not arrive, and the connection cannot be destroyed anymore once close() has been
      // called; so with messages still in flight the connection is destroyed, which rejects them
      if (this.pendingMessages.size > 0 && typeof publisher.destroy === 'function') {
        publisher.destroy();
      } else {
        await publisher.close();
      }
    } catch (error) {
      logger.error('LiveQuery publisher error on shutdown', { error });
    } finally {
      clearTimeout(timer);
    }
  }

  onCloudCodeAfterSave(request: any): void {
    this._onCloudCodeMessage(Parse.applicationId + 'afterSave', request);
  }

  onCloudCodeAfterDelete(request: any): void {
    this._onCloudCodeMessage(Parse.applicationId + 'afterDelete', request);
  }

  onClearCachedRoles(user: Parse.Object) {
    this._publish(Parse.applicationId + 'clearCache', JSON.stringify({ userId: user.id }));
  }

  // A Redis publisher rejects once it is closed, e.g. for an afterSave that completes during
  // shutdown; the error is logged instead of becoming an unhandled rejection
  _publish(channel: string, message: string): void {
    const pending = Promise.resolve(this.parsePublisher.publish(channel, message))
      .catch(error => {
        logger.error('LiveQuery publisher error', { error });
      })
      .finally(() => {
        this.pendingMessages.delete(pending);
      });
    this.pendingMessages.add(pending);
  }

  // Request is the request object from cloud code functions. request.object is a ParseObject.
  _onCloudCodeMessage(type: string, request: any): void {
    logger.verbose(
      'Raw request from cloud code current : %j | original : %j',
      request.object,
      request.original
    );
    // We need the full JSON which includes className
    const message = {
      currentParseObject: request.object._toFullJSON(),
    };
    if (request.original) {
      message.originalParseObject = request.original._toFullJSON();
    }
    if (request.classLevelPermissions) {
      message.classLevelPermissions = request.classLevelPermissions;
    }
    this._publish(type, JSON.stringify(message));
  }
}

export { ParseCloudCodePublisher };
