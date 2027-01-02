import { ParsePubSub } from './ParsePubSub';
import Parse from 'parse/node';
import logger from '../logger';

class ParseCloudCodePublisher {
  parsePublisher: Object;

  // config object of the publisher, right now it only contains the redisURL,
  // but we may extend it later.
  constructor(config: any = {}) {
    this.parsePublisher = ParsePubSub.createPublisher(config);
  }

  async connect() {
    if (typeof this.parsePublisher.connect === 'function') {
      if (this.parsePublisher.isOpen) {
        return;
      }
      return Promise.resolve(this.parsePublisher.connect());
    }
  }

  async handleShutdown() {
    try {
      // A Redis client that is not ready may still have queued commands;
      // destroy() clears the queue and closes the socket immediately,
      // whereas close() would wait for the queue to drain.
      if (this.parsePublisher.isReady === false && typeof this.parsePublisher.destroy === 'function') {
        this.parsePublisher.destroy();
        return;
      }
      if (typeof this.parsePublisher.close !== 'function' || this.parsePublisher.isOpen === false) {
        return;
      }
      await this.parsePublisher.close();
    } catch (err) {
      logger.error('LiveQuery publisher error on shutdown', { error: err });
    }
  }

  _publish(type: string, message: string): void {
    Promise.resolve(this.parsePublisher.publish(type, message)).catch(err => {
      logger.error('LiveQuery publisher error on publish', { error: err });
    });
  }

  onCloudCodeAfterSave(request: any): void {
    this._onCloudCodeMessage(Parse.applicationId + 'afterSave', request);
  }

  onCloudCodeAfterDelete(request: any): void {
    this._onCloudCodeMessage(Parse.applicationId + 'afterDelete', request);
  }

  onClearCachedRoles(user: Parse.Object) {
    this._publish(
      Parse.applicationId + 'clearCache',
      JSON.stringify({ userId: user.id })
    );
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
