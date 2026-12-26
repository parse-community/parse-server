import tv4 from 'tv4';
import Parse from 'parse/node';
import { Subscription } from './Subscription';
import { Client } from './Client';
import { ParseWebSocketServer } from './ParseWebSocketServer';
// @ts-ignore
import logger from '../logger';
import RequestSchema, { uniqueItemsError } from './RequestSchema';
import { matchesQuery, queryHash } from './QueryTools';
import { ParsePubSub } from './ParsePubSub';
import SchemaController from '../Controllers/SchemaController';
import _ from 'lodash';
import { randomUUID } from 'crypto';
import {
  runLiveQueryEventHandlers,
  getTrigger,
  runTrigger,
  resolveError,
  toJSONwithObjects,
} from '../triggers';
import { getAuthForSessionToken, Auth } from '../Auth';
import { getCacheController, getDatabaseController } from '../Controllers';
import Config from '../Config';
import { LRUCache as LRU } from 'lru-cache';
import UserRouter from '../Routers/UsersRouter';
import DatabaseController from '../Controllers/DatabaseController';
import { enforceRoleSecurity } from '../SharedRest';
import RestQuery from '../RestQuery';
import { isDeepStrictEqual } from 'util';
// Keeps the SDK from building an operation out of the data of an object
import '../FieldOperations';


class ParseLiveQueryServer {
  server: any;
  config: any;
  clients: Map<string, any>;
  // className -> (queryHash -> subscription)
  subscriptions: Map<string, any>;
  parseWebSocketServer: any;
  keyPairs: any;
  // The subscriber we use to get object update from publisher
  subscriber: any;
  authCache: any;
  cacheController: any;
  // userId -> last auth data read of the user
  authDataQueue: Map<string, Promise<any>>;

  constructor(server: any, config: any = {}, parseServerConfig: any = {}) {
    this.server = server;
    this.clients = new Map();
    this.subscriptions = new Map();
    this.authDataQueue = new Map();
    this.config = config;

    config.appId = config.appId || Parse.applicationId;
    config.masterKey = config.masterKey || Parse.masterKey;

    // Store keys, convert obj to map
    const keyPairs = config.keyPairs || {};
    this.keyPairs = new Map();
    for (const key of Object.keys(keyPairs)) {
      this.keyPairs.set(key, keyPairs[key]);
    }
    logger.verbose('Support key pairs', this.keyPairs);

    // Initialize Parse
    Parse.Object.disableSingleInstance();
    const serverURL = config.serverURL || Parse.serverURL;
    Parse.serverURL = serverURL;
    Parse.initialize(config.appId, Parse.javaScriptKey, config.masterKey);

    // The cache controller is a proper cache controller
    // with access to User and Roles
    this.cacheController = getCacheController(parseServerConfig);

    config.cacheTimeout = config.cacheTimeout || 5 * 1000; // 5s

    // This auth cache stores the promises for each auth resolution.
    // The main benefit is to be able to reuse the same user / session token resolution.
    this.authCache = new LRU({
      max: 500, // 500 concurrent
      ttl: config.cacheTimeout,
    });
    // Initialize websocket server
    this.parseWebSocketServer = new ParseWebSocketServer(
      server,
      parseWebsocket => this._onConnect(parseWebsocket),
      config
    );
    this.subscriber = ParsePubSub.createSubscriber(config);
    if (!this.subscriber.connect) {
      this.connect();
    }
  }

  async connect() {
    if (this.subscriber.isOpen) {
      return;
    }
    if (typeof this.subscriber.connect === 'function') {
      await Promise.resolve(this.subscriber.connect());
    } else {
      this.subscriber.isOpen = true;
    }
    this._createSubscribers();
  }

  async shutdown() {
    if (this.subscriber.isOpen) {
      await Promise.all([
        ...[...this.clients.values()].map(client => client.parseWebSocket.ws.close()),
        this.parseWebSocketServer.close?.(),
        ...Array.from(this.subscriber.subscriptions?.keys() || []).map(key =>
          this.subscriber.unsubscribe(key)
        ),
        this.subscriber.close?.(),
      ]);
    }
    if (typeof this.subscriber.close === 'function') {
      try {
        await this.subscriber.close();
      } catch (err) {
        logger.error('PubSubAdapter error on shutdown', { error: err });
      }
    } else {
      this.subscriber.isOpen = false;
    }
  }

  _createSubscribers() {
    const messageRecieved = (channel, messageStr) => {
      logger.verbose('Subscribe message %j', messageStr);
      let message;
      try {
        message = JSON.parse(messageStr);
      } catch (e) {
        logger.error('unable to parse message', messageStr, e);
        return;
      }
      if (channel === Parse.applicationId + 'clearCache') {
        this._clearCachedRoles(message.userId);
        return;
      }
      this._inflateParseObject(message);
      if (channel === Parse.applicationId + 'afterSave') {
        this._onAfterSave(message);
      } else if (channel === Parse.applicationId + 'afterDelete') {
        this._onAfterDelete(message);
      } else {
        logger.error('Get message %s from unknown channel %j', message, channel);
      }
    };
    this.subscriber.on('message', (channel, messageStr) => messageRecieved(channel, messageStr));
    for (const field of ['afterSave', 'afterDelete', 'clearCache']) {
      const channel = `${Parse.applicationId}${field}`;
      this.subscriber.subscribe(channel, messageStr => messageRecieved(channel, messageStr));
    }
  }

  // Message is the JSON object from publisher. Message.currentParseObject is the ParseObject JSON after changes.
  // Message.originalParseObject is the original ParseObject JSON.
  _inflateParseObject(message: any): void {
    // Inflate merged object
    const currentParseObject = message.currentParseObject;
    UserRouter.removeHiddenProperties(currentParseObject);
    let className = currentParseObject.className;
    let parseObject = new Parse.Object(className);
    parseObject._finishFetch(currentParseObject);
    message.currentParseObject = parseObject;
    // Inflate original object
    const originalParseObject = message.originalParseObject;
    if (originalParseObject) {
      UserRouter.removeHiddenProperties(originalParseObject);
      className = originalParseObject.className;
      parseObject = new Parse.Object(className);
      parseObject._finishFetch(originalParseObject);
      message.originalParseObject = parseObject;
    }
  }

  // Message is the JSON object from publisher after inflated. Message.currentParseObject is the ParseObject after changes.
  // Message.originalParseObject is the original ParseObject.
  async _onAfterDelete(message: any): Promise<void> {
    logger.verbose(Parse.applicationId + 'afterDelete is triggered');

    let deletedParseObject = message.currentParseObject.toJSON();
    const classLevelPermissions = message.classLevelPermissions;
    const className = deletedParseObject.className;
    logger.verbose('ClassName: %j | ObjectId: %s', className, deletedParseObject.id);
    logger.verbose('Current client number : %d', this.clients.size);

    const classSubscriptions = this.subscriptions.get(className);
    if (typeof classSubscriptions === 'undefined') {
      logger.debug('Can not find subscriptions under this class ' + className);
      return;
    }

    // One auth data read per user and event
    const authDataReads = new Map();
    for (const subscription of classSubscriptions.values()) {
      let isSubscriptionMatched;
      try {
        isSubscriptionMatched = this._matchesSubscription(deletedParseObject, subscription);
      } catch (e) {
        logger.error(`Failed matching subscription for class ${className}: ${e.message}`);
        continue;
      }
      if (!isSubscriptionMatched) {
        continue;
      }
      for (const [clientId, requestIds] of _.entries(subscription.clientRequestIds)) {
        const client = this.clients.get(clientId);
        if (typeof client === 'undefined') {
          continue;
        }
        requestIds.forEach(async requestId => {
          // The subscription that the event is checked with; the event is dropped if the client
          // replaces or removes it in the meantime
          const subscriptionInfo = client.getSubscriptionInfo(requestId);
          const replaced = () => client.getSubscriptionInfo(requestId) !== subscriptionInfo;
          // Deep-clone shared object so each concurrent callback works on its own copy
          let localDeletedParseObject = JSON.parse(JSON.stringify(deletedParseObject));
          const acl = message.currentParseObject.getACL();
          // Check CLP
          const op = this._getCLPOperation(subscription.query);
          let res: any = {};
          try {
            const matchesCLP = await this._matchesCLP(
              classLevelPermissions,
              message.currentParseObject,
              client,
              requestId,
              op
            );
            if (matchesCLP === false) {
              return null;
            }
            const isMatched = await this._matchesACL(acl, client, requestId);
            if (!isMatched) {
              return null;
            }
            if (replaced()) {
              return;
            }
            res = {
              event: 'delete',
              sessionToken: subscriptionInfo?.sessionToken || client.sessionToken,
              object: localDeletedParseObject,
              clients: this.clients.size,
              subscriptions: this.subscriptions.size,
              useMasterKey: client.hasMasterKey,
              installationId: client.installationId,
              sendEvent: true,
            };
            const trigger = getTrigger(className, 'afterEvent', Parse.applicationId);
            if (trigger) {
              const { auth } = await this.getAuthForSessionToken(res.sessionToken);
              if (auth && auth.user) {
                res.user = auth.user;
              }
              if (res.object) {
                res.object = Parse.Object.fromJSON(res.object);
              }
              await runTrigger(trigger, `afterEvent.${className}`, res, auth);
            }
            if (!res.sendEvent) {
              return;
            }
            if (res.object && typeof res.object.toJSON === 'function') {
              localDeletedParseObject = toJSONwithObjects(res.object, res.object.className || className);
            }
            res.object = localDeletedParseObject;
            await this._filterSensitiveData(
              classLevelPermissions,
              res,
              client,
              requestId,
              op,
              subscription.query,
              authDataReads
            );
            if (replaced()) {
              return;
            }
            client.pushDelete(requestId, res.object);
          } catch (e) {
            const error = resolveError(e);
            if (!replaced()) {
              Client.pushError(client.parseWebSocket, error.code, error.message, false, requestId);
            }
            logger.error(
              `Failed running afterLiveQueryEvent on class ${className} for event ${res.event} with session ${res.sessionToken} with:\n Error: ` +
                JSON.stringify(error)
            );
          }
        });
      }
    }
  }

  // Message is the JSON object from publisher after inflated. Message.currentParseObject is the ParseObject after changes.
  // Message.originalParseObject is the original ParseObject.
  async _onAfterSave(message: any): Promise<void> {
    logger.verbose(Parse.applicationId + 'afterSave is triggered');

    let originalParseObject = null;
    if (message.originalParseObject) {
      originalParseObject = message.originalParseObject.toJSON();
    }
    const classLevelPermissions = message.classLevelPermissions;
    let currentParseObject = message.currentParseObject.toJSON();
    const className = currentParseObject.className;
    logger.verbose('ClassName: %s | ObjectId: %s', className, currentParseObject.id);
    logger.verbose('Current client number : %d', this.clients.size);

    const classSubscriptions = this.subscriptions.get(className);
    if (typeof classSubscriptions === 'undefined') {
      logger.debug('Can not find subscriptions under this class ' + className);
      return;
    }
    // One auth data read per user and event
    const authDataReads = new Map();
    // A value that is nested too deeply to compare counts as changed
    const changed = (field: string) => {
      try {
        return !isDeepStrictEqual(currentParseObject[field], originalParseObject[field]);
      } catch {
        return true;
      }
    };
    // Whether the save changed a field that a pointer permission for reading names
    const pointerPermissionChanged =
      !!originalParseObject &&
      [
        classLevelPermissions?.readUserFields,
        classLevelPermissions?.find?.pointerFields,
        classLevelPermissions?.get?.pointerFields,
      ]
        .flatMap(fields => (Array.isArray(fields) ? fields : []))
        .some(changed);
    for (const subscription of classSubscriptions.values()) {
      let isOriginalSubscriptionMatched;
      let isCurrentSubscriptionMatched;
      try {
        isOriginalSubscriptionMatched = this._matchesSubscription(
          originalParseObject,
          subscription
        );
        isCurrentSubscriptionMatched = this._matchesSubscription(
          currentParseObject,
          subscription
        );
      } catch (e) {
        logger.error(`Failed matching subscription for class ${className}: ${e.message}`);
        continue;
      }
      for (const [clientId, requestIds] of _.entries(subscription.clientRequestIds)) {
        const client = this.clients.get(clientId);
        if (typeof client === 'undefined') {
          continue;
        }
        requestIds.forEach(async requestId => {
          // The subscription that the event is checked with; the event is dropped if the client
          // replaces or removes it in the meantime
          const subscriptionInfo = client.getSubscriptionInfo(requestId);
          const replaced = () => client.getSubscriptionInfo(requestId) !== subscriptionInfo;
          // Deep-clone shared objects so each concurrent callback works on its own copy.
          // Without cloning, _filterSensitiveData's in-place field deletion and afterEvent
          // trigger modifications corrupt the shared state across concurrent subscribers.
          let localCurrentParseObject = JSON.parse(JSON.stringify(currentParseObject));
          let localOriginalParseObject = originalParseObject
            ? JSON.parse(JSON.stringify(originalParseObject))
            : null;
          // Set orignal ParseObject ACL checking promise, if the object does not match
          // subscription, we do not need to check ACL
          let originalACLCheckingPromise;
          if (!isOriginalSubscriptionMatched) {
            originalACLCheckingPromise = Promise.resolve(false);
          } else {
            let originalACL;
            if (message.originalParseObject) {
              originalACL = message.originalParseObject.getACL();
            }
            originalACLCheckingPromise = this._matchesACL(originalACL, client, requestId);
          }
          // Set current ParseObject ACL checking promise, if the object does not match
          // subscription, we do not need to check ACL
          let currentACLCheckingPromise;
          let res: any = {};
          if (!isCurrentSubscriptionMatched) {
            currentACLCheckingPromise = Promise.resolve(false);
          } else {
            const currentACL = message.currentParseObject.getACL();
            currentACLCheckingPromise = this._matchesACL(currentACL, client, requestId);
          }
          try {
            const op = this._getCLPOperation(subscription.query);
            const matchesCLP = await this._matchesCLP(
              classLevelPermissions,
              message.currentParseObject,
              client,
              requestId,
              op,
              pointerPermissionChanged ? message.originalParseObject : undefined
            );
            if (matchesCLP === false) {
              return;
            }
            const [isOriginalACLMatched, isCurrentMatched] = await Promise.all([
              originalACLCheckingPromise,
              currentACLCheckingPromise,
            ]);
            // A pointer permission can deny the original object and grant the current one
            const originalMatchesCLP = matchesCLP?.original !== false;
            const isOriginalMatched = isOriginalACLMatched && originalMatchesCLP;
            logger.verbose(
              'Original %j | Current %j | Match: %s, %s, %s, %s | Query: %s',
              localOriginalParseObject,
              localCurrentParseObject,
              isOriginalSubscriptionMatched,
              isCurrentSubscriptionMatched,
              isOriginalMatched,
              isCurrentMatched,
              subscription.hash
            );
            // Decide event type
            let type;
            if (isOriginalMatched && isCurrentMatched) {
              type = 'update';
            } else if (isOriginalMatched && !isCurrentMatched) {
              type = 'leave';
            } else if (!isOriginalMatched && isCurrentMatched) {
              if (localOriginalParseObject) {
                type = 'enter';
              } else {
                type = 'create';
              }
            } else {
              return null;
            }
            const watchFieldsChanged = this._checkWatchFields(client, requestId, message);
            if (!watchFieldsChanged && (type === 'update' || type === 'create')) {
              return;
            }
            // A `leave` or `enter` transition can be caused either by the object's
            // query match changing (the subscriber keeps read access) or by the
            // subscriber's read access being revoked or granted in the same save,
            // through the ACL or a pointer permission.
            // In the access-change case the subscriber is not authorized to read the
            // object state that triggered the transition, so that state must not be
            // sent over the channel. (CLP read denial of the current object is handled
            // earlier by `_matchesCLP`, which skips the event entirely.)
            if (type === 'leave') {
              // The post-update object is readable on a query-mismatch leave but not
              // on an ACL-loss leave. Only send the post-update body when the
              // subscriber can still read the current object; otherwise fall back to
              // the last authorized (original) state, which still carries the objectId.
              const currentReadable = isCurrentSubscriptionMatched
                ? false
                : await this._matchesACL(message.currentParseObject.getACL(), client, requestId);
              if (!currentReadable) {
                localCurrentParseObject = JSON.parse(JSON.stringify(localOriginalParseObject));
              }
            } else if (type === 'enter') {
              // The pre-update object was readable on a query-match-gain enter but not
              // on an access-grant enter. Only send the pre-update body as `original`
              // when the subscriber could read the original object.
              const originalReadable = isOriginalSubscriptionMatched
                ? false
                : originalMatchesCLP &&
                  (await this._matchesACL(message.originalParseObject.getACL(), client, requestId));
              if (!originalReadable) {
                localOriginalParseObject = null;
              }
            }
            if (replaced()) {
              return;
            }
            res = {
              event: type,
              sessionToken: subscriptionInfo?.sessionToken || client.sessionToken,
              object: localCurrentParseObject,
              original: localOriginalParseObject,
              clients: this.clients.size,
              subscriptions: this.subscriptions.size,
              useMasterKey: client.hasMasterKey,
              installationId: client.installationId,
              sendEvent: true,
            };
            const trigger = getTrigger(className, 'afterEvent', Parse.applicationId);
            if (trigger) {
              if (res.object) {
                res.object = Parse.Object.fromJSON(res.object);
              }
              if (res.original) {
                res.original = Parse.Object.fromJSON(res.original);
              }
              const { auth } = await this.getAuthForSessionToken(res.sessionToken);
              if (auth && auth.user) {
                res.user = auth.user;
              }
              await runTrigger(trigger, `afterEvent.${className}`, res, auth);
            }
            if (!res.sendEvent) {
              return;
            }
            if (res.object && typeof res.object.toJSON === 'function') {
              localCurrentParseObject = toJSONwithObjects(res.object, res.object.className || className);
            }
            if (res.original && typeof res.original.toJSON === 'function') {
              localOriginalParseObject = toJSONwithObjects(
                res.original,
                res.original.className || className
              );
            }
            res.object = localCurrentParseObject;
            res.original = localOriginalParseObject;
            await this._filterSensitiveData(
              classLevelPermissions,
              res,
              client,
              requestId,
              op,
              subscription.query,
              authDataReads
            );
            if (replaced()) {
              return;
            }
            const functionName = 'push' + res.event.charAt(0).toUpperCase() + res.event.slice(1);
            if (client[functionName]) {
              client[functionName](requestId, res.object, res.original ?? null);
            }
          } catch (e) {
            const error = resolveError(e);
            if (!replaced()) {
              Client.pushError(client.parseWebSocket, error.code, error.message, false, requestId);
            }
            logger.error(
              `Failed running afterLiveQueryEvent on class ${className} for event ${res.event} with session ${res.sessionToken} with:\n Error: ` +
                JSON.stringify(error)
            );
          }
        });
      }
    }
  }

  _onConnect(parseWebsocket: any): void {
    parseWebsocket.on('message', request => {
      if (typeof request === 'string') {
        try {
          request = JSON.parse(request);
        } catch (e) {
          logger.error('unable to parse request', request, e);
          return;
        }
      }
      logger.verbose('Request: %j', request);

      // Check whether this request is a valid request, return error directly if not
      const validationError =
        !tv4.validate(request, RequestSchema['general']) ||
        !tv4.validate(request, RequestSchema[request.op])
          ? tv4.error.message
          : uniqueItemsError(request.query);
      if (validationError) {
        Client.pushError(parseWebsocket, 1, validationError);
        logger.error('Connect message error %s', validationError);
        return;
      }

      switch (request.op) {
        case 'connect':
          this._handleConnect(parseWebsocket, request);
          break;
        case 'subscribe':
          this._handleSubscribe(parseWebsocket, request);
          break;
        case 'update':
          this._handleUpdateSubscription(parseWebsocket, request);
          break;
        case 'unsubscribe':
          this._handleUnsubscribe(parseWebsocket, request);
          break;
        case 'query':
          this._handleQuery(parseWebsocket, request);
          break;
        default:
          Client.pushError(parseWebsocket, 3, 'Get unknown operation');
          logger.error('Get unknown operation', request.op);
      }
    });

    parseWebsocket.on('disconnect', () => {
      logger.info(`Client disconnect: ${parseWebsocket.clientId}`);
      const clientId = parseWebsocket.clientId;
      if (!this.clients.has(clientId)) {
        runLiveQueryEventHandlers({
          event: 'ws_disconnect_error',
          clients: this.clients.size,
          subscriptions: this.subscriptions.size,
          error: `Unable to find client ${clientId}`,
        });
        logger.error(`Can not find client ${clientId} on disconnect`);
        return;
      }

      // Delete client
      const client = this.clients.get(clientId);
      this.clients.delete(clientId);

      // Delete client from subscriptions
      for (const [requestId, subscriptionInfo] of _.entries(client.subscriptionInfos)) {
        const subscription = subscriptionInfo.subscription;
        subscription.deleteClientSubscription(clientId, requestId);

        // If there is no client which is subscribing this subscription, remove it from subscriptions
        const classSubscriptions = this.subscriptions.get(subscription.className);
        if (classSubscriptions) {
          if (!subscription.hasSubscribingClient()) {
            classSubscriptions.delete(subscription.hash);
          }
          // If there is no subscriptions under this class, remove it from subscriptions
          if (classSubscriptions.size === 0) {
            this.subscriptions.delete(subscription.className);
          }
        }
      }

      logger.verbose('Current clients %d', this.clients.size);
      logger.verbose('Current subscriptions %d', this.subscriptions.size);
      runLiveQueryEventHandlers({
        event: 'ws_disconnect',
        clients: this.clients.size,
        subscriptions: this.subscriptions.size,
        useMasterKey: client.hasMasterKey,
        installationId: client.installationId,
        sessionToken: client.sessionToken,
      });
    });

    runLiveQueryEventHandlers({
      event: 'ws_connect',
      clients: this.clients.size,
      subscriptions: this.subscriptions.size,
    });
  }

  _validateQueryConstraints(where: any): void {
    if (typeof where !== 'object' || where === null) {
      return;
    }
    for (const op of ['$or', '$and', '$nor']) {
      if (where[op] !== undefined && !Array.isArray(where[op])) {
        throw new Parse.Error(Parse.Error.INVALID_QUERY, `${op} must be an array`);
      }
      if (Array.isArray(where[op])) {
        where[op].forEach((subQuery: any) => {
          this._validateQueryConstraints(subQuery);
        });
      }
    }
    for (const key of Object.keys(where)) {
      const constraint = where[key];
      if (typeof constraint === 'object' && constraint !== null) {
        // Subqueries of logical operators are checked above
        if (!['$or', '$and', '$nor'].includes(key) && containsOperation(constraint)) {
          throw new Parse.Error(
            Parse.Error.INVALID_QUERY,
            'Invalid query condition: __op is not allowed'
          );
        }
        if (constraint.$regex !== undefined) {
          const regex = constraint.$regex;
          const isRegExpLike =
            regex !== null &&
            typeof regex === 'object' &&
            typeof regex.source === 'string' &&
            typeof regex.flags === 'string';
          if (typeof regex !== 'string' && !isRegExpLike) {
            throw new Parse.Error(
              Parse.Error.INVALID_QUERY,
              'Invalid regular expression: $regex must be a string or RegExp'
            );
          }
          const pattern = isRegExpLike ? regex.source : regex;
          const flags = isRegExpLike ? regex.flags : constraint.$options || '';
          try {
            new RegExp(pattern, flags);
          } catch (e) {
            throw new Parse.Error(
              Parse.Error.INVALID_QUERY,
              `Invalid regular expression: ${e.message}`
            );
          }
        }
      }
    }
  }

  _matchesSubscription(parseObject: any, subscription: any): boolean {
    // Object is undefined or null, not match
    if (!parseObject) {
      return false;
    }
    return matchesQuery(structuredClone(parseObject), subscription.query);
  }

  async _clearCachedRoles(userId: string) {
    try {
      const validTokens = await new Parse.Query(Parse.Session)
        .equalTo('user', Parse.User.createWithoutData(userId))
        .find({ useMasterKey: true });
      await Promise.all(
        validTokens.map(async token => {
          const sessionToken = token.get('sessionToken');
          const authPromise = this.authCache.get(sessionToken);
          if (!authPromise) {
            return;
          }
          const [auth1, auth2] = await Promise.all([
            authPromise,
            getAuthForSessionToken({ cacheController: this.cacheController, sessionToken }),
          ]);
          auth1.auth?.clearRoleCache(sessionToken);
          auth2.auth?.clearRoleCache(sessionToken);
          this.authCache.delete(sessionToken);
        })
      );
    } catch (e) {
      logger.verbose(`Could not clear role cache. ${e}`);
    }
  }

  getAuthForSessionToken(sessionToken?: string): Promise<{ auth?: Auth, userId?: string }> {
    if (!sessionToken) {
      return Promise.resolve({});
    }
    const fromCache = this.authCache.get(sessionToken);
    if (fromCache) {
      return fromCache;
    }
    const authPromise = getAuthForSessionToken({
      cacheController: this.cacheController,
      sessionToken: sessionToken,
    })
      .then(auth => {
        return { auth, userId: auth && auth.user && auth.user.id };
      })
      .catch(error => {
        // There was an error with the session token
        const result: any = {};
        if (error && error.code === Parse.Error.INVALID_SESSION_TOKEN) {
          result.error = error;
          this.authCache.set(sessionToken, Promise.resolve(result), {
            ttl: this.config.cacheTimeout,
          });
        } else {
          this.authCache.delete(sessionToken);
        }
        return result;
      });
    this.authCache.set(sessionToken, authPromise);
    return authPromise;
  }

  // Resolves with false if the pointer permissions deny the object, and with
  // `{ original: false }` if they grant it but deny the original object
  async _matchesCLP(
    classLevelPermissions?: any,
    object?: any,
    client?: any,
    requestId?: number,
    op?: string,
    original?: any
  ): Promise<any> {
    const subscriptionInfo = client.getSubscriptionInfo(requestId);
    const aclGroup = ['*'];
    let userId;
    if (typeof subscriptionInfo !== 'undefined') {
      // Fall back to the connect-frame token, the same way `_matchesACL`,
      // `getAuthFromClient` and `_filterSensitiveData` already do. The subscribe
      // frame's session token is optional, so resolving only it would evaluate the
      // CLP against an anonymous identity while the ACL check authorized the read
      // against the connected user.
      const result = await this.getAuthForSessionToken(
        subscriptionInfo.sessionToken || client.sessionToken
      );
      userId = result.userId;
      if (userId) {
        aclGroup.push(userId);
        // Read per call rather than caching on the instance: the whole app config
        // can be replaced at runtime through the `Parse.Server` setter.
        const appConfig = Config.get(this.config.appId);
        aclGroup.push(
          ...(await this._rolesForCLPOperation(
            classLevelPermissions,
            result.auth,
            op,
            appConfig
          ))
        );
      }
    }
    await SchemaController.validatePermission(
      classLevelPermissions,
      object.className,
      aclGroup,
      op
    );
    // Enforce pointer permissions that validatePermission defers.
    // Returns false to silently skip the event (like ACL), rather than
    // throwing which would push errors to the client and log noise.
    const matchesPointerPermissions = (parseObject: any) =>
      client.hasMasterKey ||
      SchemaController.testPointerPermissions(classLevelPermissions, aclGroup, op, userId, field =>
        typeof parseObject.get === 'function' ? parseObject.get(field) : parseObject[field]
      );
    if (!matchesPointerPermissions(object)) {
      return false;
    }
    if (original && !matchesPointerPermissions(original)) {
      return { original: false };
    }
  }

  // `addProtectedFields` reads role-scoped `protectedFields` groups from
  // `Auth.userRoles`, which stays empty unless the roles are explicitly loaded.
  // Without this, every `role:` group is silently skipped and LiveQuery would
  // disclose fields that the REST path strips for the same caller. The roles are
  // only fetched when the class actually declares a `role:` group, so classes
  // without one keep subscribing and receiving events without a role lookup.
  async _loadRolesForProtectedFields(classLevelPermissions?: any, clientAuth?: any) {
    if (typeof clientAuth?.getUserRoles !== 'function') {
      return;
    }
    const protectedFields = classLevelPermissions?.protectedFields;
    if (!protectedFields || Array.isArray(protectedFields)) {
      return;
    }
    if (!Object.keys(protectedFields).some(key => key.startsWith('role:'))) {
      return;
    }
    await clientAuth.getUserRoles();
  }

  // `SchemaController.testPermissions` matches CLP entries against the caller's
  // ACL group, so a `role:` grant only applies when the caller's roles are in that
  // group. The REST path builds the same group in `RestQuery.getUserAndRoleACL`;
  // without this LiveQuery denies `find`/`get` to legitimate role members that the
  // equivalent REST query serves.
  //
  // Honouring the grant widens what LiveQuery delivers, so it is opt-in until the
  // next major via `enableLiveQueryClassLevelPermissionRoles` (see DEPPS25). The
  // option lives on `ParseServerOptions`, which is NOT what `this.config` holds --
  // that is `liveQueryServerOptions` -- so it has to be read through `Config.get`.
  // The optional chaining is required: `Config.get` returns `undefined` for a
  // standalone LiveQuery server, whose `AppCache` is empty.
  //
  // The roles are only resolved when the operation's CLP actually declares a
  // `role:` entry, so classes that grant by `*` or by user id keep matching events
  // without a role lookup.
  async _rolesForCLPOperation(
    classLevelPermissions?: any,
    clientAuth?: any,
    op?: string,
    appConfig?: any
  ): Promise<string[]> {
    if (!appConfig?.enableLiveQueryClassLevelPermissionRoles) {
      return [];
    }
    if (typeof clientAuth?.getUserRoles !== 'function') {
      return [];
    }
    const opPermissions = classLevelPermissions?.[op];
    if (!opPermissions || typeof opPermissions !== 'object') {
      return [];
    }
    if (!Object.keys(opPermissions).some(key => key.startsWith('role:'))) {
      return [];
    }
    return await clientAuth.getUserRoles();
  }

  async _filterSensitiveData(
    classLevelPermissions?: any,
    res?: any,
    client?: any,
    requestId?: number,
    op?: string,
    query?: any,
    authDataReads: Map<string, Promise<any>> = new Map()
  ) {
    const subscriptionInfo = client.getSubscriptionInfo(requestId);
    const aclGroup = ['*'];
    let clientAuth;
    if (typeof subscriptionInfo !== 'undefined') {
      // Fall back to the connect-frame token, the same way `_matchesACL` and
      // `getAuthFromClient` already do. The subscribe frame's session token is
      // optional, so resolving only it would redact against an anonymous identity
      // while the ACL check authorized the read against the connected user. That
      // mismatch skips every identity-derived `protectedFields` group
      // (`role:`, `authenticated` and `<objectId>`).
      const { userId, auth } = await this.getAuthForSessionToken(
        subscriptionInfo.sessionToken || client.sessionToken
      );
      if (userId) {
        aclGroup.push(userId);
      }
      clientAuth = auth;
    }
    if (!client.hasMasterKey) {
      await this._loadRolesForProtectedFields(classLevelPermissions, clientAuth);
    }
    // `DatabaseController.filterSensitiveData` reads the class permissions through
    // `schema.getClassLevelPermissions(className)` and falls back to `{}` when the
    // argument does not expose that method. The LiveQuery server only ever holds
    // the serialized CLP from the published message and has no `SchemaController`
    // for the class, so passing the raw CLP silently skipped the entire
    // `userField:` block: those groups intersect against the other groups, so
    // skipping them left fields protected that the REST path returns. Wrap the CLP
    // so the helper can reach it. (`addProtectedFields` above needs no wrapper --
    // it already falls back to treating its argument as the permissions object.)
    const schema = { getClassLevelPermissions: () => classLevelPermissions };
    // Parse Server options, not LiveQuery options
    const appConfig = client.hasMasterKey ? undefined : Config.get(this.config.appId);
    const filter = obj => {
      if (!obj) {
        return;
      }
      let protectedFields = classLevelPermissions?.protectedFields || [];
      if (client.hasMasterKey) {
        protectedFields = [];
      } else if (!Array.isArray(protectedFields)) {
        // Standalone server has no app config
        const database = appConfig?.database || getDatabaseController(this.config);
        protectedFields = database.addProtectedFields(
          classLevelPermissions,
          res.object.className,
          query,
          aclGroup,
          clientAuth
        );
      }
      return DatabaseController.filterSensitiveData(
        client.hasMasterKey,
        false,
        aclGroup,
        clientAuth,
        op,
        schema,
        res.object.className,
        protectedFields,
        obj,
        appConfig?.protectedFieldsOwnerExempt
      );
    };
    res.object = filter(res.object);
    res.original = filter(res.original);
    if (!client.hasMasterKey && res.object?.className === '_User') {
      await this._filterAuthData(res, clientAuth?.user, op, appConfig, authDataReads);
    }
  }

  // Replaces the auth data of a user event with the auth data the user itself can read
  async _filterAuthData(
    res: any,
    user: any,
    op: string,
    appConfig: any,
    authDataReads: Map<string, Promise<any>>
  ) {
    const isOwn = user?.id && res.object.objectId === user.id;
    const hasAuthData = !!res.object.authData;
    delete res.object.authData;
    if (res.original) {
      delete res.original.authData;
    }
    if (!isOwn) {
      return;
    }
    // Standalone server has no app config
    if (!hasAuthData || !appConfig) {
      // After a pending read of the user, so that events keep their order
      await this.authDataQueue.get(user.id);
      return;
    }
    if (!authDataReads.has(user.id)) {
      authDataReads.set(user.id, this._queueAuthDataRead(appConfig, user, op));
    }
    const authData = await authDataReads.get(user.id);
    if (authData) {
      res.object.authData = authData;
    }
  }

  // Reads the auth data after the previous read of the user, so that events keep their order
  _queueAuthDataRead(appConfig: any, user: any, op: string): Promise<any> {
    const read = (this.authDataQueue.get(user.id) || Promise.resolve())
      .then(() => this._readAuthData(appConfig, user, op))
      .catch(e => {
        logger.error(`Failed reading auth data of user ${user.id}: ${e?.message}`);
      });
    this.authDataQueue.set(user.id, read);
    read.then(() => {
      if (this.authDataQueue.get(user.id) === read) {
        this.authDataQueue.delete(user.id);
      }
    });
    return read;
  }

  // Reads the auth data of a user as the user itself, without find triggers
  async _readAuthData(appConfig: any, user: any, op: string) {
    const query = await RestQuery({
      method: RestQuery.Method.get,
      config: appConfig,
      auth: new Auth({ config: appConfig, user }),
      className: '_User',
      restWhere: { objectId: user.id },
      // The event follows a write
      restOptions: { readPreference: 'PRIMARY' },
      runBeforeFind: false,
      runAfterFind: false,
    });
    const { results } = await query.execute({ op });
    return results[0]?.authData;
  }

  _getCLPOperation(query: any) {
    return typeof query === 'object' &&
      Object.keys(query).length == 1 &&
      typeof query.objectId === 'string'
      ? 'get'
      : 'find';
  }

  async _verifyACL(acl: any, token: string) {
    if (!token) {
      return false;
    }

    const { auth, userId } = await this.getAuthForSessionToken(token);

    // Getting the session token failed
    // This means that no additional auth is available
    // At this point, just bail out as no additional visibility can be inferred.
    if (!auth || !userId) {
      return false;
    }
    const isSubscriptionSessionTokenMatched = acl.getReadAccess(userId);
    if (isSubscriptionSessionTokenMatched) {
      return true;
    }

    // Check if the user has any roles that match the ACL
    return Promise.resolve()
      .then(async () => {
        // Resolve false right away if the acl doesn't have any roles
        const acl_has_roles = Object.keys(acl.permissionsById).some(key => key.startsWith('role:'));
        if (!acl_has_roles) {
          return false;
        }
        const roleNames = await auth.getUserRoles();
        // Finally, see if any of the user's roles allow them read access
        for (const role of roleNames) {
          // We use getReadAccess as `role` is in the form `role:roleName`
          if (acl.getReadAccess(role)) {
            return true;
          }
        }
        return false;
      })
      .catch(() => {
        return false;
      });
  }

  async getAuthFromClient(client: any, requestId: number, sessionToken?: string) {
    const getSessionFromClient = () => {
      const subscriptionInfo = client.getSubscriptionInfo(requestId);
      if (typeof subscriptionInfo === 'undefined') {
        return client.sessionToken;
      }
      return subscriptionInfo.sessionToken || client.sessionToken;
    };
    if (!sessionToken) {
      sessionToken = getSessionFromClient();
    }
    if (!sessionToken) {
      return;
    }
    const { auth } = await this.getAuthForSessionToken(sessionToken);
    return auth;
  }

  _checkWatchFields(client: any, requestId: any, message: any) {
    const subscriptionInfo = client.getSubscriptionInfo(requestId);
    const watch = subscriptionInfo?.watch;
    if (!watch) {
      return true;
    }
    // Read the attributes once, as the SDK copies all attributes of an object for every `get`
    const current = message.currentParseObject.attributes;
    const original = message.originalParseObject?.attributes;
    return watch.some(field => !isDeepStrictEqual(current[field], original?.[field]));
  }

  async _matchesACL(acl: any, client: any, requestId: number): Promise<boolean> {
    // Return true directly if ACL isn't present, ACL is public read, or client has master key
    if (!acl || acl.getPublicReadAccess() || client.hasMasterKey) {
      return true;
    }
    const subscriptionInfo = client.getSubscriptionInfo(requestId);
    if (typeof subscriptionInfo === 'undefined') {
      return false;
    }
    // One user per subscription, the same as for class-level permissions and protected fields
    return this._verifyACL(acl, subscriptionInfo.sessionToken || client.sessionToken);
  }

  async _handleConnect(parseWebsocket: any, request: any): Promise<any> {
    if (!this._validateKeys(request, this.keyPairs)) {
      Client.pushError(parseWebsocket, 4, 'Key in request is not valid');
      logger.error('Key in request is not valid');
      return;
    }
    const hasMasterKey = this._hasMasterKey(request, this.keyPairs);
    const clientId = randomUUID();
    const client = new Client(
      clientId,
      parseWebsocket,
      hasMasterKey,
      request.sessionToken,
      request.installationId
    );
    try {
      const req = {
        client,
        event: 'connect',
        clients: this.clients.size,
        subscriptions: this.subscriptions.size,
        sessionToken: request.sessionToken,
        useMasterKey: client.hasMasterKey,
        installationId: request.installationId,
        user: undefined,
      };
      const trigger = getTrigger('@Connect', 'beforeConnect', Parse.applicationId);
      if (trigger) {
        const auth = await this.getAuthFromClient(client, request.requestId, req.sessionToken);
        if (auth && auth.user) {
          req.user = auth.user;
        }
        await runTrigger(trigger, `beforeConnect.@Connect`, req, auth);
      }
      parseWebsocket.clientId = clientId;
      this.clients.set(parseWebsocket.clientId, client);
      logger.info(`Create new client: ${parseWebsocket.clientId}`);
      client.pushConnect();
      runLiveQueryEventHandlers(req);
    } catch (e) {
      const error = resolveError(e);
      Client.pushError(parseWebsocket, error.code, error.message, false);
      logger.error(
        `Failed running beforeConnect for session ${request.sessionToken} with:\n Error: ` +
          JSON.stringify(error)
      );
    }
  }

  _hasMasterKey(request: any, validKeyPairs: any): boolean {
    if (!validKeyPairs || validKeyPairs.size == 0 || !validKeyPairs.has('masterKey')) {
      return false;
    }
    if (!request || !Object.prototype.hasOwnProperty.call(request, 'masterKey')) {
      return false;
    }
    return request.masterKey === validKeyPairs.get('masterKey');
  }

  _validateKeys(request: any, validKeyPairs: any): boolean {
    if (!validKeyPairs || validKeyPairs.size == 0) {
      return true;
    }
    let isValid = false;
    for (const [key, secret] of validKeyPairs) {
      if (!request[key] || request[key] !== secret) {
        continue;
      }
      isValid = true;
      break;
    }
    return isValid;
  }

  async _handleSubscribe(parseWebsocket: any, request: any): Promise<any> {
    // If we can not find this client, return error to client
    if (!Object.prototype.hasOwnProperty.call(parseWebsocket, 'clientId')) {
      Client.pushError(
        parseWebsocket,
        2,
        'Can not find this client, make sure you connect to server before subscribing'
      );
      logger.error('Can not find this client, make sure you connect to server before subscribing');
      return;
    }
    // The validated client; a later connect frame changes the socket's client ID
    const clientId = parseWebsocket.clientId;
    const client = this.clients.get(clientId);
    const className = request.query.className;
    let authCalled = false;
    let clientAuth;
    try {
      // The session of the subscription's events, not of a subscription it replaces
      const sessionToken = request.sessionToken || client.sessionToken;
      const appConfig = Config.get(this.config.appId);
      // Enforce the class access rules of a REST find
      enforceRoleSecurity('find', className, { isMaster: client.hasMasterKey }, appConfig);
      const trigger = getTrigger(className, 'beforeSubscribe', Parse.applicationId);
      if (trigger) {
        const { auth } = await this.getAuthForSessionToken(sessionToken);
        authCalled = true;
        clientAuth = auth;
        if (auth && auth.user) {
          request.user = auth.user;
        }

        const parseQuery = new Parse.Query(className);
        parseQuery.withJSON(request.query);
        request.query = parseQuery;
        await runTrigger(trigger, `beforeSubscribe.${className}`, request, auth);

        const query = request.query.toJSON();
        request.query = query;
      }

      if (className === '_Session') {
        if (!authCalled) {
          const { auth } = await this.getAuthForSessionToken(sessionToken);
          clientAuth = auth;
          if (auth && auth.user) {
            request.user = auth.user;
          }
        }
        if (request.user) {
          request.query.where.user = request.user.toPointer();
        } else if (!request.master) {
          Client.pushError(
            parseWebsocket,
            Parse.Error.INVALID_SESSION_TOKEN,
            'Invalid session token',
            false,
            request.requestId
          );
          return;
        }
      }
      // Validate query condition depth
      if (!client.hasMasterKey) {
        const rc = appConfig.requestComplexity;
        if (rc && rc.queryDepth !== -1) {
          const maxDepth = rc.queryDepth;
          const checkDepth = (node: any, depth: number) => {
            if (depth > maxDepth) {
              throw new Parse.Error(
                Parse.Error.INVALID_QUERY,
                `Query condition nesting depth exceeds maximum allowed depth of ${maxDepth}`
              );
            }
            if (node === null || typeof node !== 'object') {
              return;
            }
            if (Array.isArray(node)) {
              for (const item of node) {
                checkDepth(item, depth);
              }
              return;
            }
            // Descend into every value so that logical operators ($or/$and/$nor)
            // nested under field-level operators (e.g. $elemMatch, $not) or plain
            // field names are still counted. Only logical operators increase the
            // depth, which preserves the documented meaning of `queryDepth`.
            for (const key of Object.keys(node)) {
              const isLogical = key === '$or' || key === '$and' || key === '$nor';
              if (isLogical && !Array.isArray(node[key])) {
                throw new Parse.Error(Parse.Error.INVALID_QUERY, `${key} must be an array`);
              }
              checkDepth(node[key], isLogical ? depth + 1 : depth);
            }
          };
          checkDepth(request.query.where, 0);
        }
      }

      // Validate allowRegex
      if (!client.hasMasterKey) {
        const rc = appConfig.requestComplexity;
        if (rc && rc.allowRegex === false) {
          // True if a $regex key appears anywhere in the value, at any depth
          const containsRegex = (value: any): boolean => {
            if (Array.isArray(value)) {
              return value.some(containsRegex);
            }
            if (typeof value !== 'object' || value === null) {
              return false;
            }
            return (
              value.$regex !== undefined ||
              Object.keys(value).some(key => containsRegex(value[key]))
            );
          };
          if (containsRegex(request.query.where)) {
            throw new Parse.Error(Parse.Error.INVALID_QUERY, '$regex operator is not allowed');
          }
        }
      }

      // Check CLP for subscribe operation
      const schemaController = await appConfig.database.loadSchema();
      const classLevelPermissions = schemaController.getClassLevelPermissions(className);
      const op = this._getCLPOperation(request.query);
      const aclGroup = ['*'];
      if (!authCalled) {
        const { auth } = await this.getAuthForSessionToken(sessionToken);
        authCalled = true;
        clientAuth = auth;
        if (auth && auth.user) {
          request.user = auth.user;
          aclGroup.push(auth.user.id);
        }
      } else if (request.user) {
        aclGroup.push(request.user.id);
      }
      if (request.user) {
        aclGroup.push(
          ...(await this._rolesForCLPOperation(
            classLevelPermissions,
            clientAuth,
            op,
            appConfig
          ))
        );
      }
      await SchemaController.validatePermission(
        classLevelPermissions,
        className,
        aclGroup,
        op
      );

      // Check protected fields in WHERE clause and WATCH parameter
      if (!client.hasMasterKey) {
        await this._loadRolesForProtectedFields(classLevelPermissions, clientAuth);
        // `clientAuth` is undefined only when no session token was supplied on
        // either frame, in which case a `beforeSubscribe` trigger is the only way
        // `request.user` can be set. There is no session to resolve roles from for
        // such a trigger-assigned user, so `role:` groups cannot be applied to it.
        const auth = request.user ? clientAuth || { user: request.user, userRoles: [] } : {};
        const protectedFields =
          appConfig.database.addProtectedFields(
            classLevelPermissions,
            className,
            request.query.where,
            aclGroup,
            auth
          ) || [];
        // Stored values of a user that a client cannot read
        const deniedFields =
          className === '_User'
            ? [...protectedFields, 'sessionToken', 'authData']
            : protectedFields;
        if (deniedFields.length > 0 && request.query.where) {
          const checkWhere = (where: any) => {
            if (typeof where !== 'object' || where === null) {
              return;
            }
            for (const whereKey of Object.keys(where)) {
              const rootField = whereKey.split('.')[0];
              if (deniedFields.includes(whereKey) || deniedFields.includes(rootField)) {
                throw new Parse.Error(
                  Parse.Error.OPERATION_FORBIDDEN,
                  'Permission denied'
                );
              }
            }
            for (const op of ['$or', '$and', '$nor']) {
              if (where[op] !== undefined && !Array.isArray(where[op])) {
                throw new Parse.Error(Parse.Error.INVALID_QUERY, `${op} must be an array`);
              }
              if (Array.isArray(where[op])) {
                where[op].forEach((subQuery: any) => checkWhere(subQuery));
              }
            }
          };
          checkWhere(request.query.where);
        }
        if (deniedFields.length > 0 && Array.isArray(request.query.watch)) {
          for (const watchField of request.query.watch) {
            const rootField = watchField.split('.')[0];
            if (deniedFields.includes(watchField) || deniedFields.includes(rootField)) {
              throw new Parse.Error(
                Parse.Error.OPERATION_FORBIDDEN,
                'Permission denied'
              );
            }
          }
        }
      }

      // Validate the constraints of the subscription query
      this._validateQueryConstraints(request.query.where);

      // If this client already has a subscription registered under this
      // requestId, replace it by tearing down the previous subscription before
      // creating the new one. The client-side metadata map is keyed only by
      // requestId, so a duplicate `subscribe` frame would otherwise overwrite it
      // while the previous Subscription stays in the server-wide map, leaking it
      // for the lifetime of the process (disconnect cleanup only walks the
      // surviving client metadata and never reaches the orphaned subscription).
      const previousSubscriptionInfo = client.getSubscriptionInfo(request.requestId);
      if (previousSubscriptionInfo) {
        const previousSubscription = previousSubscriptionInfo.subscription;
        previousSubscription.deleteClientSubscription(clientId, request.requestId);
        const previousClassSubscriptions = this.subscriptions.get(previousSubscription.className);
        if (previousClassSubscriptions) {
          if (!previousSubscription.hasSubscribingClient()) {
            previousClassSubscriptions.delete(previousSubscription.hash);
          }
          if (previousClassSubscriptions.size === 0) {
            this.subscriptions.delete(previousSubscription.className);
          }
        }
      }

      // Get subscription from subscriptions, create one if necessary
      const subscriptionHash = queryHash(request.query);
      // Add className to subscriptions if necessary

      if (!this.subscriptions.has(className)) {
        this.subscriptions.set(className, new Map());
      }
      const classSubscriptions = this.subscriptions.get(className);
      let subscription;
      if (classSubscriptions.has(subscriptionHash)) {
        subscription = classSubscriptions.get(subscriptionHash);
      } else {
        subscription = new Subscription(className, request.query.where, subscriptionHash);
        classSubscriptions.set(subscriptionHash, subscription);
      }

      // Add subscriptionInfo to client
      const subscriptionInfo: any = {
        subscription: subscription,
      };
      // Add selected fields, sessionToken and installationId for this subscription if necessary
      if (request.query.keys) {
        subscriptionInfo.keys = Array.isArray(request.query.keys)
          ? request.query.keys
          : request.query.keys.split(',');
      }
      if (request.query.watch) {
        subscriptionInfo.watch = request.query.watch;
      }
      if (request.sessionToken) {
        subscriptionInfo.sessionToken = request.sessionToken;
      }
      client.addSubscriptionInfo(request.requestId, subscriptionInfo);

      // Add clientId to subscription
      subscription.addClientSubscription(clientId, request.requestId);

      client.pushSubscribe(request.requestId);

      logger.verbose(`Create client ${clientId} new subscription: ${request.requestId}`);
      logger.verbose('Current client number: %d', this.clients.size);
      runLiveQueryEventHandlers({
        client,
        event: 'subscribe',
        clients: this.clients.size,
        subscriptions: this.subscriptions.size,
        sessionToken: request.sessionToken,
        useMasterKey: client.hasMasterKey,
        installationId: client.installationId,
      });
    } catch (e) {
      const error = resolveError(e);
      Client.pushError(parseWebsocket, error.code, error.message, false, request.requestId);
      logger.error(
        `Failed running beforeSubscribe on ${className} for session ${request.sessionToken} with:\n Error: ` +
          JSON.stringify(error)
      );
    }
  }

  _handleUpdateSubscription(parseWebsocket: any, request: any): any {
    this._handleUnsubscribe(parseWebsocket, request, false);
    this._handleSubscribe(parseWebsocket, request);
  }

  _handleUnsubscribe(parseWebsocket: any, request: any, notifyClient: boolean = true): any {
    // If we can not find this client, return error to client
    if (!Object.prototype.hasOwnProperty.call(parseWebsocket, 'clientId')) {
      Client.pushError(
        parseWebsocket,
        2,
        'Can not find this client, make sure you connect to server before unsubscribing'
      );
      logger.error(
        'Can not find this client, make sure you connect to server before unsubscribing'
      );
      return;
    }
    const requestId = request.requestId;
    const client = this.clients.get(parseWebsocket.clientId);
    if (typeof client === 'undefined') {
      Client.pushError(
        parseWebsocket,
        2,
        'Cannot find client with clientId ' +
          parseWebsocket.clientId +
          '. Make sure you connect to live query server before unsubscribing.'
      );
      logger.error('Can not find this client ' + parseWebsocket.clientId);
      return;
    }

    const subscriptionInfo = client.getSubscriptionInfo(requestId);
    if (typeof subscriptionInfo === 'undefined') {
      Client.pushError(
        parseWebsocket,
        2,
        'Cannot find subscription with clientId ' +
          parseWebsocket.clientId +
          ' subscriptionId ' +
          requestId +
          '. Make sure you subscribe to live query server before unsubscribing.'
      );
      logger.error(
        'Can not find subscription with clientId ' +
          parseWebsocket.clientId +
          ' subscriptionId ' +
          requestId
      );
      return;
    }

    // Remove subscription from client
    client.deleteSubscriptionInfo(requestId);
    // Remove client from subscription
    const subscription = subscriptionInfo.subscription;
    const className = subscription.className;
    subscription.deleteClientSubscription(parseWebsocket.clientId, requestId);
    // If there is no client which is subscribing this subscription, remove it from subscriptions
    const classSubscriptions = this.subscriptions.get(className);
    if (classSubscriptions) {
      if (!subscription.hasSubscribingClient()) {
        classSubscriptions.delete(subscription.hash);
      }
      // If there is no subscriptions under this class, remove it from subscriptions
      if (classSubscriptions.size === 0) {
        this.subscriptions.delete(className);
      }
    }
    runLiveQueryEventHandlers({
      client,
      event: 'unsubscribe',
      clients: this.clients.size,
      subscriptions: this.subscriptions.size,
      sessionToken: subscriptionInfo.sessionToken,
      useMasterKey: client.hasMasterKey,
      installationId: client.installationId,
    });

    if (!notifyClient) {
      return;
    }

    client.pushUnsubscribe(request.requestId);

    logger.verbose(
      `Delete client: ${parseWebsocket.clientId} | subscription: ${request.requestId}`
    );
  }

  async _handleQuery(parseWebsocket: any, request: any): Promise<any> {
    if (!Object.prototype.hasOwnProperty.call(parseWebsocket, 'clientId')) {
      Client.pushError(parseWebsocket, 2, 'Can not find this client, make sure you connect to server before querying');
      logger.error('Can not find this client, make sure you connect to server before querying');
      return;
    }

    const client = this.clients.get(parseWebsocket.clientId);
    if (!client) {
      Client.pushError(parseWebsocket, 2, 'Cannot find client with clientId ' + parseWebsocket.clientId);
      logger.error('Can not find client ' + parseWebsocket.clientId);
      return;
    }

    const requestId = request.requestId;
    const subscriptionInfo = client.getSubscriptionInfo(requestId);
    if (!subscriptionInfo) {
      Client.pushError(parseWebsocket, 2, 'Cannot find subscription with requestId ' + requestId);
      logger.error('Can not find subscription with requestId ' + requestId);
      return;
    }

    const { subscription } = subscriptionInfo;
    if (!subscription) {
      Client.pushError(parseWebsocket, 2, 'Subscription not found for requestId ' + requestId);
      logger.error('Subscription not found for requestId ' + requestId);
      return;
    }

    const { className, query } = subscription;

    try {
      const sessionToken = subscriptionInfo.sessionToken || client.sessionToken;
      const parseQuery = new Parse.Query(className);
      parseQuery.withJSON({
        where: query || {},
      });

      if (subscriptionInfo.keys && Array.isArray(subscriptionInfo.keys) && subscriptionInfo.keys.length > 0) {
        parseQuery.select(...subscriptionInfo.keys);
      }

      const findOptions: any = {};
      if (sessionToken) {
        findOptions.sessionToken = sessionToken;
      } else if (client.hasMasterKey) {
        findOptions.useMasterKey = true;
      }

      const results = await parseQuery.find(findOptions);
      const jsonResults = results.map(obj => obj.toJSON());
      client.pushResult(requestId, jsonResults);

      logger.verbose(`Executed query for client ${parseWebsocket.clientId} subscription ${requestId}`);

      runLiveQueryEventHandlers({
        client,
        event: 'query',
        clients: this.clients.size,
        subscriptions: this.subscriptions.size,
        sessionToken,
        useMasterKey: client.hasMasterKey,
        installationId: client.installationId,
      });
    } catch (e) {
      logger.error(`Exception in _handleQuery:`, e);
      const error = resolveError(e);
      Client.pushError(parseWebsocket, error.code, error.message, false, request.requestId);
      logger.error(`Failed running query on ${className}: ${JSON.stringify(error)}`);
    }
  }
}

// True if a value or a value nested in it has an `__op` key
function containsOperation(value: any): boolean {
  if (Array.isArray(value)) {
    return value.some(containsOperation);
  }
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  return value.__op !== undefined || Object.keys(value).some(key => containsOperation(value[key]));
}

export { ParseLiveQueryServer };
