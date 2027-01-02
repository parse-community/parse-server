// An object that encapsulates everything we need to run a 'find'
// operation, encoded in the REST API format.

var SchemaController = require('./Controllers/SchemaController');
const DatabaseController = require('./Controllers/DatabaseController');
var Parse = require('parse/node').Parse;
var logger = require('./logger').default;
const triggers = require('./triggers');
const { continueWhile } = require('parse/lib/node/promiseUtils');
const AlwaysSelectedKeys = ['objectId', 'createdAt', 'updatedAt', 'ACL'];
const { enforceRoleSecurity } = require('./SharedRest');
const { createSanitizedError } = require('./Error');
const Utils = require('./Utils');

// Returns the conditions of a query as an object, so that a `beforeFind` trigger and every later
// step work on an object. Conditions that are not set count as an empty object. An empty array,
// which some clients send for a query without conditions, is copied into an object; the copy keeps
// conditions that were set on the array as named properties. Any other value is rejected.
function normalizeWhere(restWhere) {
  if (restWhere === undefined || restWhere === null) {
    return {};
  }
  if (Array.isArray(restWhere) && restWhere.length === 0) {
    return { ...restWhere };
  }
  if (typeof restWhere !== 'object' || Array.isArray(restWhere)) {
    throw new Parse.Error(Parse.Error.INVALID_QUERY, 'Bad where format - use an object.');
  }
  return restWhere;
}

// restOptions can include:
//   skip
//   limit
//   order
//   count
//   include
//   keys
//   excludeKeys
//   redirectClassNameForKey
//   readPreference
//   includeReadPreference
//   subqueryReadPreference
/**
 * Use to perform a query on a class. It will run security checks and triggers.
 * @param options
 * @param options.method {RestQuery.Method} The type of query to perform
 * @param options.config {ParseServerConfiguration} The server configuration
 * @param options.auth {Auth} The auth object for the request
 * @param options.className {string} The name of the class to query
 * @param options.restWhere {object} The where object for the query
 * @param options.restOptions {object} The options object for the query
 * @param options.runAfterFind {boolean} Whether to run the afterFind trigger
 * @param options.runBeforeFind {boolean} Whether to run the beforeFind trigger
 * @param options.context {object} The context object for the query
 * @param options.subqueryDepth {number} The subquery nesting depth of the query
 * @param options.redirectClassName {string} The class that `redirectClassNameForKey` resolves to, if it is already resolved
 * @returns {Promise<_UnsafeRestQuery>} A promise that is resolved with the _UnsafeRestQuery object
 */
async function RestQuery({
  method,
  config,
  auth,
  className,
  restWhere = {},
  restOptions = {},
  runAfterFind = true,
  runBeforeFind = true,
  context,
  subqueryDepth = 0,
  redirectClassName,
}) {
  if (![RestQuery.Method.find, RestQuery.Method.get].includes(method)) {
    throw new Parse.Error(Parse.Error.INVALID_QUERY, 'bad query type');
  }
  const isGet = method === RestQuery.Method.get;
  enforceRoleSecurity(method, className, auth, config);
  restWhere = normalizeWhere(restWhere);
  let result = { restWhere, restOptions, redirectClassName };
  if (runBeforeFind) {
    result = await triggers.maybeRunQueryTrigger(
      triggers.Types.beforeFind,
      className,
      restWhere,
      restOptions,
      config,
      auth,
      context,
      isGet
    );
    // Run beforeFind trigger of the relation target class the query is redirected to
    const options = result.restOptions || restOptions;
    if (options.redirectClassNameForKey) {
      result = await runRedirectQueryTrigger({
        config,
        auth,
        className,
        restWhere: result.restWhere || restWhere,
        restOptions: options,
        context,
        isGet,
      });
    }
  }

  const query = new _UnsafeRestQuery(
    config,
    auth,
    className,
    result.restWhere || restWhere,
    result.restOptions || restOptions,
    runAfterFind,
    context,
    isGet,
    subqueryDepth
  );
  if (result.redirectClassName) {
    query.redirectClassName = result.redirectClassName;
  }
  return query;
}

/**
 * Runs the beforeFind trigger of the target class of a relation for a query with
 * `redirectClassNameForKey`, which queries that class instead of the queried class.
 * @param options
 * @param options.config {ParseServerConfiguration} The server configuration
 * @param options.auth {Auth} The auth object for the request
 * @param options.className {string} The name of the queried class
 * @param options.restWhere {object} The where object for the query
 * @param options.restOptions {object} The options object for the query
 * @param options.context {object} The context object for the query
 * @param options.isGet {boolean} Whether the query is a get query
 * @returns {Promise<object>} The `restWhere`, `restOptions` and `objects` of the trigger, and the `redirectClassName` to redirect the query to
 */
async function runRedirectQueryTrigger({
  config,
  auth,
  className,
  restWhere,
  restOptions,
  context,
  isGet,
}) {
  const redirectClassName = await config.database.redirectClassNameForKey(
    className,
    restOptions.redirectClassNameForKey
  );
  if (redirectClassName === className) {
    return { restWhere, restOptions, redirectClassName };
  }
  enforceRoleSecurity('find', redirectClassName, auth, config);
  const result = await triggers.maybeRunQueryTrigger(
    triggers.Types.beforeFind,
    redirectClassName,
    restWhere,
    restOptions,
    config,
    auth,
    context,
    isGet
  );
  return {
    restWhere: result.restWhere || restWhere,
    restOptions: result.restOptions || restOptions,
    objects: result.objects,
    redirectClassName,
  };
}

RestQuery.Method = Object.freeze({
  get: 'get',
  find: 'find',
});

/**
 * _UnsafeRestQuery is meant for specific internal usage only. When you need to skip security checks or some triggers.
 * Don't use it if you don't know what you are doing.
 * @param config
 * @param auth
 * @param className
 * @param restWhere
 * @param restOptions
 * @param runAfterFind
 * @param context
 * @param isGet
 * @param subqueryDepth
 */
function _UnsafeRestQuery(
  config,
  auth,
  className,
  restWhere = {},
  restOptions = {},
  runAfterFind = true,
  context,
  isGet,
  subqueryDepth = 0
) {
  this.config = config;
  this.auth = auth;
  this.className = className;
  this.restWhere = restWhere;
  this.restOptions = restOptions;
  this.runAfterFind = runAfterFind;
  this.response = null;
  this.findOptions = {};
  this.context = context || {};
  this.isGet = isGet;
  this.subqueryDepth = subqueryDepth;
  if (!this.auth.isMaster) {
    if (this.className == '_Session') {
      if (!this.auth.user) {
        throw createSanitizedError(Parse.Error.INVALID_SESSION_TOKEN, 'Invalid session token', config);
      }
      this.restWhere = {
        $and: [
          this.restWhere,
          {
            user: {
              __type: 'Pointer',
              className: '_User',
              objectId: this.auth.user.id,
            },
          },
        ],
      };
    }
  }

  // Reject prohibited keywords in field paths
  for (const option of ['keys', 'excludeKeys', 'include']) {
    if (typeof restOptions[option] !== 'string') {
      continue;
    }
    // Field names have no value, so only key entries of the denylist match
    const fields = Object.fromEntries(
      restOptions[option].split(/[,.]/).map(name => [name, undefined])
    );
    try {
      Utils.checkProhibitedKeywords(config, fields);
    } catch (error) {
      throw new Parse.Error(Parse.Error.INVALID_KEY_NAME, `${error}`);
    }
  }

  this.doCount = false;
  this.includeAll = false;

  // The format for this.include is not the same as the format for the
  // include option - it's the paths we should include, in order,
  // stored as arrays, taking into account that we need to include foo
  // before including foo.bar. Also it should dedupe.
  // For example, passing an arg of include=foo.bar,foo.baz could lead to
  // this.include = [['foo'], ['foo', 'baz'], ['foo', 'bar']]
  this.include = [];
  let keysForInclude = '';

  // If we have keys, we probably want to force some includes (n-1 level)
  // See issue: https://github.com/parse-community/parse-server/issues/3185
  if (Object.prototype.hasOwnProperty.call(restOptions, 'keys')) {
    keysForInclude = restOptions.keys;
  }

  // If we have keys, we probably want to force some includes (n-1 level)
  // in order to exclude specific keys.
  if (Object.prototype.hasOwnProperty.call(restOptions, 'excludeKeys')) {
    keysForInclude += ',' + restOptions.excludeKeys;
  }

  if (keysForInclude.length > 0) {
    keysForInclude = keysForInclude
      .split(',')
      .filter(key => {
        // At least 2 components
        return key.split('.').length > 1;
      })
      .map(key => {
        // Slice the last component (a.b.c -> a.b)
        // Otherwise we'll include one level too much.
        return key.slice(0, key.lastIndexOf('.'));
      })
      .join(',');

    // Concat the possibly present include string with the one from the keys
    // Dedup / sorting is handle in 'include' case.
    if (keysForInclude.length > 0) {
      if (!restOptions.include || restOptions.include.length == 0) {
        restOptions.include = keysForInclude;
      } else {
        restOptions.include += ',' + keysForInclude;
      }
    }
  }

  for (var option in restOptions) {
    switch (option) {
      case 'keys': {
        const keys = restOptions.keys
          .split(',')
          .filter(key => key.length > 0)
          .concat(AlwaysSelectedKeys);
        this.keys = Array.from(new Set(keys));
        break;
      }
      case 'excludeKeys': {
        const exclude = restOptions.excludeKeys
          .split(',')
          .filter(k => AlwaysSelectedKeys.indexOf(k) < 0);
        this.excludeKeys = Array.from(new Set(exclude));
        break;
      }
      case 'count':
        this.doCount = true;
        break;
      case 'includeAll':
        this.includeAll = true;
        break;
      case 'explain':
      case 'hint':
      case 'distinct':
      case 'pipeline':
      case 'skip':
      case 'limit':
      case 'readPreference':
      case 'comment':
      case 'rawValues':
      case 'rawFieldNames':
        this.findOptions[option] = restOptions[option];
        break;
      case 'order':
        var fields = restOptions.order.split(',');
        this.findOptions.sort = fields.reduce((sortMap, field) => {
          field = field.trim();
          if (field === '$score' || field === '-$score') {
            sortMap.score = { $meta: 'textScore' };
          } else if (field[0] == '-') {
            sortMap[field.slice(1)] = -1;
          } else {
            sortMap[field] = 1;
          }
          return sortMap;
        }, {});
        break;
      case 'include': {
        const paths = restOptions.include.split(',');
        if (paths.includes('*')) {
          this.includeAll = true;
          break;
        }
        this.validateIncludePaths(paths);
        // Load the existing includes (from keys)
        const pathSet = paths.reduce((memo, path) => {
          // Split each paths on . (a.b.c -> [a,b,c])
          // reduce to create all paths
          // ([a,b,c] -> {a: true, 'a.b': true, 'a.b.c': true})
          return path.split('.').reduce((memo, path, index, parts) => {
            memo[parts.slice(0, index + 1).join('.')] = true;
            return memo;
          }, memo);
        }, {});

        this.include = Object.keys(pathSet)
          .map(s => {
            return s.split('.');
          })
          .sort((a, b) => {
            return a.length - b.length; // Sort by number of components
          });
        break;
      }
      case 'redirectClassNameForKey':
        this.redirectKey = restOptions.redirectClassNameForKey;
        this.redirectClassName = null;
        break;
      case 'includeReadPreference':
      case 'subqueryReadPreference':
        break;
      default:
        throw new Parse.Error(Parse.Error.INVALID_JSON, 'bad option: ' + option);
    }
  }
}

// A convenient method to perform all the steps of processing a query
// in order.
// Returns a promise for the response - an object with optional keys
// 'results' and 'count'.
// TODO: consolidate the replaceX functions
_UnsafeRestQuery.prototype.execute = function (executeOptions) {
  return Promise.resolve()
    .then(() => {
      return this.validateQueryDepth();
    })
    .then(() => {
      return this.buildRestWhere();
    })
    .then(() => {
      return this.denyProtectedFields();
    })
    .then(() => {
      return this.handleIncludeAll();
    })
    .then(() => {
      return this.validateIncludeComplexity();
    })
    .then(() => {
      return this.handleExcludeKeys();
    })
    .then(() => {
      return this.runFind(executeOptions);
    })
    .then(() => {
      return this.runCount();
    })
    .then(() => {
      return this.handleInclude();
    })
    .then(() => {
      return this.runAfterFindTrigger();
    })
    .then(() => {
      return this.handleAuthAdapters();
    })
    .then(() => {
      return this.response;
    });
};

_UnsafeRestQuery.prototype.each = function (callback) {
  const { config, auth, className, restWhere, restOptions } = this;
  // if the limit is set, use it
  restOptions.limit = restOptions.limit || 100;
  restOptions.order = 'objectId';
  let finished = false;

  return continueWhile(
    () => {
      return !finished;
    },
    async () => {
      // Safe here to use _UnsafeRestQuery because the security was already
      // checked during "await RestQuery()"
      const query = new _UnsafeRestQuery(
        config,
        auth,
        className,
        restWhere,
        restOptions,
        this.runAfterFind,
        this.context
      );
      const { results } = await query.execute();
      results.forEach(callback);
      finished = results.length < restOptions.limit;
      if (!finished) {
        restWhere.objectId = Object.assign({}, restWhere.objectId, {
          $gt: results[results.length - 1].objectId,
        });
      }
    }
  );
};

_UnsafeRestQuery.prototype.validateQueryDepth = function () {
  if (this.auth.isMaster || this.auth.isMaintenance) {
    return;
  }
  const rc = this.config.requestComplexity;
  if (!rc || rc.queryDepth === -1) {
    return;
  }
  const maxDepth = rc.queryDepth;
  const checkDepth = (node, depth) => {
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
    // Descend into every value so that logical operators ($or/$and/$nor) nested
    // under field-level operators (e.g. $elemMatch, $not) or plain field names are
    // still counted. Only logical operators increase the depth, which preserves the
    // documented meaning of `queryDepth`.
    for (const key of Object.keys(node)) {
      const isLogical = key === '$or' || key === '$and' || key === '$nor';
      checkDepth(node[key], isLogical ? depth + 1 : depth);
    }
  };
  checkDepth(this.restWhere, 0);
};

// Validates the format of the where clause before it is processed
_UnsafeRestQuery.prototype.validateQueryFormat = function () {
  DatabaseController.validateQueryFormat(this.restWhere);
};

_UnsafeRestQuery.prototype.buildRestWhere = function () {
  return Promise.resolve()
    .then(() => {
      return this.validateQueryFormat();
    })
    .then(() => {
      return this.getUserAndRoleACL();
    })
    .then(() => {
      return this.redirectClassNameForKey();
    })
    .then(() => {
      return this.validateClientClassCreation();
    })
    .then(() => {
      return this.checkSubqueryDepth();
    })
    .then(() => {
      return this.replaceSelect();
    })
    .then(() => {
      return this.replaceDontSelect();
    })
    .then(() => {
      return this.replaceInQuery();
    })
    .then(() => {
      return this.replaceNotInQuery();
    })
    .then(() => {
      return this.replaceEquality();
    });
};

// Uses the Auth object to get the list of roles, adds the user id
_UnsafeRestQuery.prototype.getUserAndRoleACL = function () {
  if (this.auth.isMaster) {
    return Promise.resolve();
  }

  this.findOptions.acl = ['*'];

  if (this.auth.user) {
    return this.auth.getUserRoles().then(roles => {
      this.findOptions.acl = this.findOptions.acl.concat(roles, [this.auth.user.id]);
      return;
    });
  } else {
    return Promise.resolve();
  }
};

// Changes the className if redirectClassNameForKey is set.
// Returns a promise.
_UnsafeRestQuery.prototype.redirectClassNameForKey = function () {
  if (!this.redirectKey) {
    return Promise.resolve();
  }

  // We need to change the class name based on the schema, unless the class is
  // already resolved because its beforeFind trigger ran
  return Promise.resolve(this.redirectClassName)
    .then(
      redirectClassName =>
        redirectClassName ||
        this.config.database.redirectClassNameForKey(this.className, this.redirectKey)
    )
    .then(newClassName => {
      this.className = newClassName;
      this.redirectClassName = newClassName;

      // Re-apply security checks for the redirected class name, since the
      // checks in the constructor and in rest.find ran against the original
      // class name before the redirect.
      if (!this.auth.isMaster) {
        enforceRoleSecurity('find', this.className, this.auth, this.config);

        if (this.className === '_Session') {
          if (!this.auth.user) {
            throw createSanitizedError(
              Parse.Error.INVALID_SESSION_TOKEN,
              'Invalid session token',
              this.config
            );
          }
          this.restWhere = {
            $and: [
              this.restWhere,
              {
                user: {
                  __type: 'Pointer',
                  className: '_User',
                  objectId: this.auth.user.id,
                },
              },
            ],
          };
        }
      }
    });
};

// Validates this operation against the allowClientClassCreation config.
_UnsafeRestQuery.prototype.validateClientClassCreation = function () {
  if (
    this.config.allowClientClassCreation === false &&
    !this.auth.isMaster &&
    SchemaController.systemClasses.indexOf(this.className) === -1
  ) {
    return this.config.database
      .loadSchema()
      .then(schemaController => schemaController.hasClass(this.className))
      .then(hasClass => {
        if (hasClass !== true) {
          throw createSanitizedError(
            Parse.Error.OPERATION_FORBIDDEN,
            'This user is not allowed to access ' + 'non-existent class: ' + this.className,
            this.config
          );
        }
      });
  } else {
    return Promise.resolve();
  }
};

// The operators of a key that end as its `$in` list: the list itself and the subquery operators
// that are replaced by a list
const listOperators = ['$in', '$inQuery', '$select'];

// Gives every subquery operator that shares its key with another list operator an `$and`
// condition of its own. A subquery operator is replaced by a list in place. Next to another list
// of the key the two would become one list, and an object would only have to match one of them.
// As separate conditions, an object has to match each of them. The conditions of subqueries are
// included, because this query replaces the subquery operators in them.
_UnsafeRestQuery.prototype.separateListConditions = function () {
  const searched = new Set();
  const stack = [this.restWhere];
  while (stack.length > 0) {
    const where = stack.pop();
    // Conditions that contain themselves or that are used several times are searched once
    if (!isObject(where) || Array.isArray(where) || searched.has(where)) {
      continue;
    }
    searched.add(where);
    const conditions = [];
    for (const key of Object.keys(where)) {
      const constraint = where[key];
      if (key === '$or' || key === '$and' || key === '$nor') {
        if (Array.isArray(constraint)) {
          for (const member of constraint) {
            stack.push(member);
          }
        }
        continue;
      }
      if (!isObject(constraint) || Array.isArray(constraint)) {
        continue;
      }
      for (const subquery of [
        constraint.$inQuery,
        constraint.$notInQuery,
        constraint.$select?.query,
        constraint.$dontSelect?.query,
      ]) {
        if (subquery) {
          stack.push(subquery.where);
        }
      }
      // The first list operator stays, the others move
      const operators = listOperators.filter(operator => constraint[operator] !== undefined);
      if (operators.length < 2) {
        continue;
      }
      // The constraint may be part of other conditions as well, so a copy of it is changed
      const remaining = Object.create(
        Object.getPrototypeOf(constraint),
        Object.getOwnPropertyDescriptors(constraint)
      );
      for (const operator of operators.slice(1)) {
        conditions.push({ [key]: { [operator]: constraint[operator] } });
        delete remaining[operator];
      }
      where[key] = remaining;
    }
    if (conditions.length === 0) {
      continue;
    }
    if (where.$and !== undefined && (!Array.isArray(where.$and) || where.$and.length === 0)) {
      throw DatabaseController.logicalOperatorError('$and', where.$and);
    }
    where.$and = (where.$and || []).concat(conditions);
  }
};

// Makes sure that a subquery operator which is about to be replaced by a list has no list next to
// it. If it has one, the list conditions of the query are separated, see `separateListConditions`.
// This is done only then, because it searches all conditions of the query. Returns whether the
// conditions were changed, in which case the search for the operator has to start again. A list
// that is next to the operator after that means that the operator is at a place where the
// conditions of a key are not valid, for example in the value of another operator.
_UnsafeRestQuery.prototype.separateListOperator = function (constraint, operator) {
  if (constraint['$in'] === undefined) {
    return false;
  }
  if (this.listConditionsSeparated) {
    throw new Parse.Error(Parse.Error.INVALID_QUERY, `improper usage of ${operator}`);
  }
  this.separateListConditions();
  this.listConditionsSeparated = true;
  return true;
};

function transformInQuery(inQueryObject, className, results) {
  var values = [];
  for (var result of results) {
    values.push({
      __type: 'Pointer',
      className: className,
      objectId: result.objectId,
    });
  }
  delete inQueryObject['$inQuery'];
  inQueryObject['$in'] = values;
}

_UnsafeRestQuery.prototype.checkSubqueryDepth = function () {
  if (this.auth.isMaster || this.auth.isMaintenance) {
    return;
  }
  const rc = this.config.requestComplexity;
  if (!rc || rc.subqueryDepth === -1) {
    return;
  }
  if (this.subqueryDepth > rc.subqueryDepth) {
    const message = `Subquery nesting depth exceeds maximum allowed depth of ${rc.subqueryDepth}`;
    logger.warn(message);
    throw new Parse.Error(Parse.Error.INVALID_QUERY, message);
  }
};

// Rejects a subquery operator of a request without the master key or maintenance key
// if subqueries are not allowed
_UnsafeRestQuery.prototype.validateSubqueryOperator = function (operator) {
  if (
    this.config.requestComplexity?.allowSubqueries === false &&
    !this.auth.isMaster &&
    !this.auth.isMaintenance
  ) {
    throw new Parse.Error(Parse.Error.INVALID_QUERY, `${operator} operator is not allowed`);
  }
};

// Replaces a $inQuery clause by running the subquery, if there is an
// $inQuery clause.
// The $inQuery clause turns into an $in with values that are just
// pointers to the objects returned in the subquery.
_UnsafeRestQuery.prototype.replaceInQuery = async function (
  search = findObjectsWithKey(this.restWhere, '$inQuery')
) {
  var inQueryObject = search.next().value;
  if (!inQueryObject) {
    return;
  }
  this.validateSubqueryOperator('$inQuery');

  // The inQuery value must have precisely two keys - where and className
  var inQueryValue = inQueryObject['$inQuery'];
  if (!inQueryValue.where || !inQueryValue.className) {
    throw new Parse.Error(Parse.Error.INVALID_QUERY, 'improper usage of $inQuery');
  }
  if (this.separateListOperator(inQueryObject, '$inQuery')) {
    return this.replaceInQuery();
  }

  const additionalOptions = {
    redirectClassNameForKey: inQueryValue.redirectClassNameForKey,
  };

  if (this.restOptions.subqueryReadPreference) {
    additionalOptions.readPreference = this.restOptions.subqueryReadPreference;
    additionalOptions.subqueryReadPreference = this.restOptions.subqueryReadPreference;
  } else if (this.restOptions.readPreference) {
    additionalOptions.readPreference = this.restOptions.readPreference;
  }

  if (!this.auth.isMaster && !this.auth.isMaintenance) {
    const rc = this.config.requestComplexity;
    if (rc && rc.subqueryLimit > 0) {
      additionalOptions.limit = rc.subqueryLimit;
    }
  }

  const subquery = await RestQuery({
    method: RestQuery.Method.find,
    config: this.config,
    auth: this.auth,
    className: inQueryValue.className,
    restWhere: inQueryValue.where,
    restOptions: additionalOptions,
    context: { ...this.context },
    subqueryDepth: this.subqueryDepth + 1,
  });
  return subquery.execute().then(response => {
    transformInQuery(inQueryObject, subquery.className, response.results);
    // Continue the search to repeat
    return this.replaceInQuery(search);
  });
};

function transformNotInQuery(notInQueryObject, className, results) {
  var values = [];
  for (var result of results) {
    values.push({
      __type: 'Pointer',
      className: className,
      objectId: result.objectId,
    });
  }
  delete notInQueryObject['$notInQuery'];
  if (Array.isArray(notInQueryObject['$nin'])) {
    notInQueryObject['$nin'] = notInQueryObject['$nin'].concat(values);
  } else {
    notInQueryObject['$nin'] = values;
  }
}

// Replaces a $notInQuery clause by running the subquery, if there is an
// $notInQuery clause.
// The $notInQuery clause turns into a $nin with values that are just
// pointers to the objects returned in the subquery.
_UnsafeRestQuery.prototype.replaceNotInQuery = async function (
  search = findObjectsWithKey(this.restWhere, '$notInQuery')
) {
  var notInQueryObject = search.next().value;
  if (!notInQueryObject) {
    return;
  }
  this.validateSubqueryOperator('$notInQuery');

  // The notInQuery value must have precisely two keys - where and className
  var notInQueryValue = notInQueryObject['$notInQuery'];
  if (!notInQueryValue.where || !notInQueryValue.className) {
    throw new Parse.Error(Parse.Error.INVALID_QUERY, 'improper usage of $notInQuery');
  }

  const additionalOptions = {
    redirectClassNameForKey: notInQueryValue.redirectClassNameForKey,
  };

  if (this.restOptions.subqueryReadPreference) {
    additionalOptions.readPreference = this.restOptions.subqueryReadPreference;
    additionalOptions.subqueryReadPreference = this.restOptions.subqueryReadPreference;
  } else if (this.restOptions.readPreference) {
    additionalOptions.readPreference = this.restOptions.readPreference;
  }

  if (!this.auth.isMaster && !this.auth.isMaintenance) {
    const rc = this.config.requestComplexity;
    if (rc && rc.subqueryLimit > 0) {
      additionalOptions.limit = rc.subqueryLimit;
    }
  }

  const subquery = await RestQuery({
    method: RestQuery.Method.find,
    config: this.config,
    auth: this.auth,
    className: notInQueryValue.className,
    restWhere: notInQueryValue.where,
    restOptions: additionalOptions,
    context: { ...this.context },
    subqueryDepth: this.subqueryDepth + 1,
  });

  return subquery.execute().then(response => {
    transformNotInQuery(notInQueryObject, subquery.className, response.results);
    // Continue the search to repeat
    return this.replaceNotInQuery(search);
  });
};

// Used to get the deepest object from json using dot notation.
const getDeepestObjectFromKey = (json, key, idx, src) => {
  if (key in json) {
    return json[key];
  }
  src.splice(1); // Exit Early
};

const transformSelect = (selectObject, key, objects) => {
  var values = [];
  for (var result of objects) {
    values.push(key.split('.').reduce(getDeepestObjectFromKey, result));
  }
  delete selectObject['$select'];
  selectObject['$in'] = values;
};

// Replaces a $select clause by running the subquery, if there is a
// $select clause.
// The $select clause turns into an $in with values selected out of
// the subquery.
// Returns a possible-promise.
_UnsafeRestQuery.prototype.replaceSelect = async function (
  search = findObjectsWithKey(this.restWhere, '$select')
) {
  var selectObject = search.next().value;
  if (!selectObject) {
    return;
  }
  this.validateSubqueryOperator('$select');

  // The select value must have precisely two keys - query and key
  var selectValue = selectObject['$select'];
  // iOS SDK don't send where if not set, let it pass
  if (
    !selectValue.query ||
    !selectValue.key ||
    typeof selectValue.query !== 'object' ||
    !selectValue.query.className ||
    Object.keys(selectValue).length !== 2
  ) {
    throw new Parse.Error(Parse.Error.INVALID_QUERY, 'improper usage of $select');
  }
  if (this.separateListOperator(selectObject, '$select')) {
    return this.replaceSelect();
  }

  const additionalOptions = {
    redirectClassNameForKey: selectValue.query.redirectClassNameForKey,
  };

  if (this.restOptions.subqueryReadPreference) {
    additionalOptions.readPreference = this.restOptions.subqueryReadPreference;
    additionalOptions.subqueryReadPreference = this.restOptions.subqueryReadPreference;
  } else if (this.restOptions.readPreference) {
    additionalOptions.readPreference = this.restOptions.readPreference;
  }

  if (!this.auth.isMaster && !this.auth.isMaintenance) {
    const rc = this.config.requestComplexity;
    if (rc && rc.subqueryLimit > 0) {
      additionalOptions.limit = rc.subqueryLimit;
    }
  }

  const subquery = await RestQuery({
    method: RestQuery.Method.find,
    config: this.config,
    auth: this.auth,
    className: selectValue.query.className,
    restWhere: selectValue.query.where,
    restOptions: additionalOptions,
    context: { ...this.context },
    subqueryDepth: this.subqueryDepth + 1,
  });

  return subquery.execute().then(response => {
    transformSelect(selectObject, selectValue.key, response.results);
    // Keep replacing $select clauses
    return this.replaceSelect(search);
  });
};

const transformDontSelect = (dontSelectObject, key, objects) => {
  var values = [];
  for (var result of objects) {
    values.push(key.split('.').reduce(getDeepestObjectFromKey, result));
  }
  delete dontSelectObject['$dontSelect'];
  if (Array.isArray(dontSelectObject['$nin'])) {
    dontSelectObject['$nin'] = dontSelectObject['$nin'].concat(values);
  } else {
    dontSelectObject['$nin'] = values;
  }
};

// Replaces a $dontSelect clause by running the subquery, if there is a
// $dontSelect clause.
// The $dontSelect clause turns into an $nin with values selected out of
// the subquery.
// Returns a possible-promise.
_UnsafeRestQuery.prototype.replaceDontSelect = async function (
  search = findObjectsWithKey(this.restWhere, '$dontSelect')
) {
  var dontSelectObject = search.next().value;
  if (!dontSelectObject) {
    return;
  }
  this.validateSubqueryOperator('$dontSelect');

  // The dontSelect value must have precisely two keys - query and key
  var dontSelectValue = dontSelectObject['$dontSelect'];
  if (
    !dontSelectValue.query ||
    !dontSelectValue.key ||
    typeof dontSelectValue.query !== 'object' ||
    !dontSelectValue.query.className ||
    Object.keys(dontSelectValue).length !== 2
  ) {
    throw new Parse.Error(Parse.Error.INVALID_QUERY, 'improper usage of $dontSelect');
  }
  const additionalOptions = {
    redirectClassNameForKey: dontSelectValue.query.redirectClassNameForKey,
  };

  if (this.restOptions.subqueryReadPreference) {
    additionalOptions.readPreference = this.restOptions.subqueryReadPreference;
    additionalOptions.subqueryReadPreference = this.restOptions.subqueryReadPreference;
  } else if (this.restOptions.readPreference) {
    additionalOptions.readPreference = this.restOptions.readPreference;
  }

  if (!this.auth.isMaster && !this.auth.isMaintenance) {
    const rc = this.config.requestComplexity;
    if (rc && rc.subqueryLimit > 0) {
      additionalOptions.limit = rc.subqueryLimit;
    }
  }

  const subquery = await RestQuery({
    method: RestQuery.Method.find,
    config: this.config,
    auth: this.auth,
    className: dontSelectValue.query.className,
    restWhere: dontSelectValue.query.where,
    restOptions: additionalOptions,
    context: { ...this.context },
    subqueryDepth: this.subqueryDepth + 1,
  });

  return subquery.execute().then(response => {
    transformDontSelect(dontSelectObject, dontSelectValue.key, response.results);
    // Keep replacing $dontSelect clauses
    return this.replaceDontSelect(search);
  });
};

_UnsafeRestQuery.prototype.cleanResultAuthData = function (result) {
  delete result.password;
  if (result.authData) {
    Object.keys(result.authData).forEach(provider => {
      if (result.authData[provider] === null) {
        delete result.authData[provider];
      }
    });

    if (Object.keys(result.authData).length == 0) {
      delete result.authData;
    }
  }
};

const replaceEqualityConstraint = constraint => {
  if (typeof constraint !== 'object') {
    return constraint;
  }
  const equalToObject = {};
  let hasDirectConstraint = false;
  let hasOperatorConstraint = false;
  for (const key in constraint) {
    if (key.indexOf('$') !== 0) {
      hasDirectConstraint = true;
      equalToObject[key] = constraint[key];
    } else {
      hasOperatorConstraint = true;
    }
  }
  if (hasDirectConstraint && hasOperatorConstraint) {
    constraint['$eq'] = equalToObject;
    Object.keys(equalToObject).forEach(key => {
      delete constraint[key];
    });
  }
  return constraint;
};

_UnsafeRestQuery.prototype.replaceEquality = function () {
  if (typeof this.restWhere !== 'object') {
    return;
  }
  for (const key in this.restWhere) {
    this.restWhere[key] = replaceEqualityConstraint(this.restWhere[key]);
  }
};

// Returns a promise for whether it was successful.
// Populates this.response with an object that only has 'results'.
_UnsafeRestQuery.prototype.runFind = async function (options = {}) {
  if (this.findOptions.limit === 0) {
    this.response = { results: [] };
    return Promise.resolve();
  }
  const findOptions = Object.assign({}, this.findOptions);
  if (this.keys) {
    findOptions.keys = this.keys.map(key => {
      return key.split('.')[0];
    });
    // When selecting `authData` on `_User`, also add the internal auth data fields
    // (e.g. `_auth_data_facebook`) for each configured auth provider. In MongoDB,
    // `authData` is stored as individual `_auth_data_<provider>` fields, so the
    // projection for `authData` alone won't match them. Adding both ensures it
    // works across all database adapters: Mongo uses `_auth_data_*` fields,
    // Postgres uses the `authData` column directly.
    //
    // Note: When selecting `authData`, only auth data of currently configured
    // providers is returned. Auth data entries of providers that are no longer
    // configured won't be included. To return all auth data regardless of the
    // provider configuration, do not use `authData` as a selected key.
    if (this.className === '_User' && findOptions.keys.includes('authData')) {
      const providers = this.config.authDataManager.getProviders();
      for (const provider of providers) {
        const key = `_auth_data_${provider}`;
        if (!findOptions.keys.includes(key)) {
          findOptions.keys.push(key);
        }
      }
    }
  }
  if (options.op) {
    findOptions.op = options.op;
  }
  const results = await this.config.database.find(this.className, this.restWhere, findOptions, this.auth);
  if (this.className === '_User' && !findOptions.explain) {
    for (var result of results) {
      this.cleanResultAuthData(result);
    }
  }

  await this.config.filesController.expandFilesInObject(this.config, results);

  if (this.redirectClassName) {
    for (var r of results) {
      r.className = this.redirectClassName;
    }
  }
  this.response = { results: results };
};

// Returns a promise for whether it was successful.
// Populates this.response.count with the count
_UnsafeRestQuery.prototype.runCount = function () {
  if (!this.doCount) {
    return;
  }
  this.findOptions.count = true;
  delete this.findOptions.skip;
  delete this.findOptions.limit;
  return this.config.database.find(this.className, this.restWhere, this.findOptions, this.auth).then(c => {
    this.response.count = c;
  });
};

_UnsafeRestQuery.prototype.denyProtectedFields = async function () {
  if (this.auth.isMaster || this.auth.isMaintenance) {
    return;
  }
  const schemaController = await this.config.database.loadSchema();
  const protectedFields =
    this.config.database.addProtectedFields(
      schemaController,
      this.className,
      this.restWhere,
      this.findOptions.acl,
      this.auth,
      this.findOptions
    ) || [];
  // Stored values of a user that a client cannot read
  const deniedFields =
    this.className === '_User' ? [...protectedFields, 'sessionToken', 'authData'] : protectedFields;
  const checkWhere = (where) => {
    if (typeof where !== 'object' || where === null) {
      return;
    }
    for (const whereKey of Object.keys(where)) {
      const rootField = whereKey.split('.')[0];
      if (deniedFields.includes(whereKey) || deniedFields.includes(rootField)) {
        throw createSanitizedError(
          Parse.Error.OPERATION_FORBIDDEN,
          `This user is not allowed to query ${whereKey} on class ${this.className}`,
          this.config
        );
      }
    }
    for (const op of ['$or', '$and', '$nor']) {
      if (where[op] !== undefined && !Array.isArray(where[op])) {
        throw DatabaseController.logicalOperatorError(op, where[op]);
      }
      if (Array.isArray(where[op])) {
        where[op].forEach(subQuery => checkWhere(subQuery));
      }
    }
  };
  checkWhere(this.restWhere);

  // Check sort keys against protected fields
  if (this.findOptions.sort) {
    for (const sortKey of Object.keys(this.findOptions.sort)) {
      const rootField = sortKey.split('.')[0];
      if (deniedFields.includes(sortKey) || deniedFields.includes(rootField)) {
        throw createSanitizedError(
          Parse.Error.OPERATION_FORBIDDEN,
          `This user is not allowed to sort by ${sortKey} on class ${this.className}`,
          this.config
        );
      }
    }
  }
};

// Augments this.response with all pointers on an object
_UnsafeRestQuery.prototype.handleIncludeAll = function () {
  if (!this.includeAll) {
    return;
  }
  return this.config.database
    .loadSchema()
    .then(schemaController => schemaController.getOneSchema(this.className))
    .catch(error => {
      // If the schema doesn't exist, pretend it exists with no fields, as a
      // query on such a class returns an empty result list.
      if (error === undefined) {
        return { fields: {} };
      }
      throw error;
    })
    .then(schema => {
      const includeFields = [];
      const keyFields = [];
      for (const field in schema.fields) {
        if (
          (schema.fields[field].type && schema.fields[field].type === 'Pointer') ||
          (schema.fields[field].type && schema.fields[field].type === 'Array')
        ) {
          includeFields.push([field]);
          keyFields.push(field);
        }
      }
      // Add fields to include, keys, remove dups
      this.include = [...new Set([...this.include, ...includeFields])];
      // if this.keys not set, then all keys are already included
      if (this.keys) {
        this.keys = [...new Set([...this.keys, ...keyFields])];
      }
    });
};

// Checks the include limits for the paths of the `include` option before they
// are expanded into all their prefixes, as the cost of the expansion grows with
// the square of the number of segments of a path.
_UnsafeRestQuery.prototype.validateIncludePaths = function (paths) {
  if (this.auth.isMaster || this.auth.isMaintenance) {
    return;
  }
  const rc = this.config.requestComplexity;
  if (!rc || (rc.includeDepth === -1 && rc.includeCount === -1)) {
    return;
  }
  if (rc.includeDepth !== -1) {
    const maxDepth = paths.reduce((max, path) => Math.max(max, path.split('.').length), 0);
    if (maxDepth > rc.includeDepth) {
      const message = `Include depth of ${maxDepth} exceeds maximum allowed depth of ${rc.includeDepth}`;
      logger.warn(message);
      throw new Parse.Error(Parse.Error.INVALID_QUERY, message);
    }
  }
  if (rc.includeCount !== -1) {
    // Count the distinct paths and their prefixes, which is the number of
    // paths after the expansion, in a tree of the path segments; stop as soon
    // as the count exceeds the limit
    const root = new Map();
    let count = 0;
    for (const path of paths) {
      let node = root;
      for (const segment of path.split('.')) {
        let child = node.get(segment);
        if (!child) {
          count++;
          if (count > rc.includeCount) {
            const message = `Number of include fields (${count}) exceeds maximum allowed (${rc.includeCount})`;
            logger.warn(message);
            throw new Parse.Error(Parse.Error.INVALID_QUERY, message);
          }
          child = new Map();
          node.set(segment, child);
        }
        node = child;
      }
    }
  }
};

_UnsafeRestQuery.prototype.validateIncludeComplexity = function () {
  if (this.auth.isMaster || this.auth.isMaintenance) {
    return;
  }
  const rc = this.config.requestComplexity;
  if (!rc) {
    return;
  }
  if (rc.includeDepth !== -1 && this.include && this.include.length > 0) {
    const maxDepth = Math.max(...this.include.map(path => path.length));
    if (maxDepth > rc.includeDepth) {
      const message = `Include depth of ${maxDepth} exceeds maximum allowed depth of ${rc.includeDepth}`;
      logger.warn(message);
      throw new Parse.Error(Parse.Error.INVALID_QUERY, message);
    }
  }
  if (rc.includeCount !== -1 && this.include && this.include.length > rc.includeCount) {
    const message = `Number of include fields (${this.include.length}) exceeds maximum allowed (${rc.includeCount})`;
    logger.warn(message);
    throw new Parse.Error(Parse.Error.INVALID_QUERY, message);
  }
};

// Updates property `this.keys` to contain all keys but the ones unselected.
_UnsafeRestQuery.prototype.handleExcludeKeys = function () {
  if (!this.excludeKeys) {
    return;
  }
  // Set lookup keeps the time linear in the number of keys
  const excludeKeys = new Set(this.excludeKeys);
  if (this.keys) {
    this.keys = this.keys.filter(k => !excludeKeys.has(k));
    return;
  }
  return this.config.database
    .loadSchema()
    .then(schemaController => schemaController.getOneSchema(this.className))
    .catch(error => {
      // If the schema doesn't exist, pretend it exists with no fields, as a
      // query on such a class returns an empty result list.
      if (error === undefined) {
        return { fields: {} };
      }
      throw error;
    })
    .then(schema => {
      const fields = Object.keys(schema.fields);
      this.keys = fields.filter(k => !excludeKeys.has(k));
    });
};

// Augments this.response with data at the paths provided in this.include.
_UnsafeRestQuery.prototype.handleInclude = async function () {
  if (this.include.length == 0) {
    return;
  }

  const indexedResults = this.response.results.reduce((indexed, result, i) => {
    indexed[result.objectId] = i;
    return indexed;
  }, {});

  // Build the execution tree
  const executionTree = {}
  this.include.forEach(path => {
    let current = executionTree;
    path.forEach((node) => {
      if (!current[node]) {
        current[node] = {
          path,
          children: {}
        };
      }
      current = current[node].children
    });
  });

  const recursiveExecutionTree = async (treeNode) => {
    const { path, children } = treeNode;
    const pathResponse = includePath(
      this.config,
      this.auth,
      this.response,
      path,
      this.context,
      this.restOptions,
      this.subqueryDepth
    );
    if (pathResponse.then) {
      const newResponse = await pathResponse
      newResponse.results.forEach(newObject => {
        // We hydrate the root of each result with sub results
        this.response.results[indexedResults[newObject.objectId]][path[0]] = newObject[path[0]];
      })
    }
    return Promise.all(Object.values(children).map(recursiveExecutionTree));
  }

  await Promise.all(Object.values(executionTree).map(recursiveExecutionTree));
  this.include = []
};

//Returns a promise of a processed set of results
_UnsafeRestQuery.prototype.runAfterFindTrigger = function () {
  if (!this.response) {
    return;
  }
  if (!this.runAfterFind) {
    return;
  }
  // Avoid doing any setup for triggers if there is no 'afterFind' trigger for this class.
  const hasAfterFindHook = triggers.triggerExists(
    this.className,
    triggers.Types.afterFind,
    this.config.applicationId
  );
  if (!hasAfterFindHook) {
    return Promise.resolve();
  }
  // Skip Aggregate, Distinct and Explain Queries
  if (this.findOptions.pipeline || this.findOptions.distinct || this.findOptions.explain) {
    return Promise.resolve();
  }

  const json = Object.assign({}, this.restOptions);
  json.where = this.restWhere;
  const parseQuery = new Parse.Query(this.className);
  parseQuery.withJSON(json);
  // Run afterFind trigger and set the new results
  return triggers
    .maybeRunAfterFindTrigger(
      triggers.Types.afterFind,
      this.auth,
      this.className,
      this.response.results,
      this.config,
      parseQuery,
      this.context,
      this.isGet
    )
    .then(results => {
      // Ensure we properly set the className back
      if (this.redirectClassName) {
        this.response.results = results.map(object => {
          if (object instanceof Parse.Object) {
            object = object.toJSON();
          }
          object.className = this.redirectClassName;
          return object;
        });
      } else {
        this.response.results = results;
      }
    });
};

_UnsafeRestQuery.prototype.handleAuthAdapters = async function () {
  if (this.className !== '_User' || this.findOptions.explain) {
    return;
  }
  await Promise.all(
    this.response.results.map(result =>
      this.config.authDataManager.runAfterFind(
        { config: this.config, auth: this.auth },
        result.authData
      )
    )
  );
};

// Adds included values to the response.
// Path is a list of field names.
// Returns a promise for an augmented response.
function includePath(config, auth, response, path, context, restOptions = {}, subqueryDepth = 0) {
  var pointers = findPointers(response.results, path);
  if (pointers.length == 0) {
    return response;
  }
  // Reject including the objects for a request without the master key or maintenance key
  // if includes are not allowed
  if (config.requestComplexity?.allowInclude === false && !auth.isMaster && !auth.isMaintenance) {
    throw new Parse.Error(
      Parse.Error.INVALID_QUERY,
      'Including the objects of pointer fields is not allowed'
    );
  }
  const pointersHash = {};
  for (var pointer of pointers) {
    if (!pointer) {
      continue;
    }
    const className = pointer.className;
    // only include the good pointers
    if (className) {
      pointersHash[className] = pointersHash[className] || new Set();
      pointersHash[className].add(pointer.objectId);
    }
  }
  const includeRestOptions = {};
  if (restOptions.keys) {
    const keys = new Set(restOptions.keys.split(','));
    const keySet = Array.from(keys).reduce((set, key) => {
      const keyPath = key.split('.');
      let i = 0;
      for (i; i < path.length; i++) {
        if (path[i] != keyPath[i]) {
          return set;
        }
      }
      if (i < keyPath.length) {
        set.add(keyPath[i]);
      }
      return set;
    }, new Set());
    if (keySet.size > 0) {
      includeRestOptions.keys = Array.from(keySet).join(',');
    }
  }

  if (restOptions.excludeKeys) {
    const excludeKeys = new Set(restOptions.excludeKeys.split(','));
    const excludeKeySet = Array.from(excludeKeys).reduce((set, key) => {
      const keyPath = key.split('.');
      let i = 0;
      for (i; i < path.length; i++) {
        if (path[i] != keyPath[i]) {
          return set;
        }
      }
      if (i == keyPath.length - 1) {
        set.add(keyPath[i]);
      }
      return set;
    }, new Set());
    if (excludeKeySet.size > 0) {
      includeRestOptions.excludeKeys = Array.from(excludeKeySet).join(',');
    }
  }

  if (restOptions.includeReadPreference) {
    includeRestOptions.readPreference = restOptions.includeReadPreference;
    includeRestOptions.includeReadPreference = restOptions.includeReadPreference;
  } else if (restOptions.readPreference) {
    includeRestOptions.readPreference = restOptions.readPreference;
  }
  const queryPromises = Object.keys(pointersHash).map(async className => {
    const objectIds = Array.from(pointersHash[className]);
    let where;
    if (objectIds.length === 1) {
      where = { objectId: objectIds[0] };
    } else {
      where = { objectId: { $in: objectIds } };
    }
    const query = await RestQuery({
      method: objectIds.length === 1 ? RestQuery.Method.get : RestQuery.Method.find,
      config,
      auth,
      className,
      restWhere: where,
      restOptions: includeRestOptions,
      context: context,
      subqueryDepth,
    });
    return query.execute({ op: 'get' }).then(results => {
      results.className = className;
      return Promise.resolve(results);
    });
  });

  // Get the objects for all these object ids
  return Promise.all(queryPromises).then(responses => {
    var replace = responses.reduce((replace, includeResponse) => {
      for (var obj of includeResponse.results) {
        obj.__type = 'Object';
        obj.className = includeResponse.className;

        if (obj.className == '_User' && !auth.isMaster) {
          delete obj.sessionToken;
          delete obj.authData;
        }
        replace[obj.objectId] = obj;
      }
      return replace;
    }, {});
    var resp = {
      results: replacePointers(response.results, path, replace),
    };
    if (response.count) {
      resp.count = response.count;
    }
    return resp;
  });
}

// Object may be a list of REST-format object to find pointers in, or
// it may be a single object.
// If the path yields things that aren't pointers, this throws an error.
// Path is a list of fields to search into.
// Returns a list of pointers in REST format.
function findPointers(object, path) {
  if (Array.isArray(object)) {
    return object.map(x => findPointers(x, path)).flat();
  }

  if (typeof object !== 'object' || !object) {
    return [];
  }

  if (path.length == 0) {
    if (object === null || object.__type == 'Pointer') {
      return [object];
    }
    return [];
  }

  var subobject = object[path[0]];
  if (!subobject) {
    return [];
  }
  return findPointers(subobject, path.slice(1));
}

// Object may be a list of REST-format objects to replace pointers
// in, or it may be a single object.
// Path is a list of fields to search into.
// replace is a map from object id -> object.
// Returns something analogous to object, but with the appropriate
// pointers inflated.
function replacePointers(object, path, replace) {
  if (Array.isArray(object)) {
    return object
      .map(obj => replacePointers(obj, path, replace))
      .filter(obj => typeof obj !== 'undefined');
  }

  if (typeof object !== 'object' || !object) {
    return object;
  }

  if (path.length === 0) {
    if (object && object.__type === 'Pointer') {
      return replace[object.objectId];
    }
    return object;
  }

  var subobject = object[path[0]];
  if (!subobject) {
    return object;
  }
  var newsub = replacePointers(subobject, path.slice(1), replace);
  var answer = {};
  for (var key in object) {
    if (key == path[0]) {
      answer[key] = newsub;
    } else {
      answer[key] = object[key];
    }
  }
  return answer;
}

// Maximum nesting depth of the query conditions that are searched
const maxSearchDepth = 10000;
// Ends the subobjects of an object on the search stack
const endOfSubobjects = Symbol('endOfSubobjects');
const isObject = value => typeof value === 'object' && value !== null;

// Iterates over the subobjects that have the given key, depth first.
// A yielded object is searched after the caller has replaced the key.
function* findObjectsWithKey(root, key) {
  const stack = [root].filter(isObject);
  let depth = 0;
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === endOfSubobjects) {
      depth--;
      continue;
    }
    const start = stack.length;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        const item = node[i];
        if (isObject(item)) {
          stack.push(item);
        }
      }
    } else {
      if (node[key]) {
        yield node;
      }
      for (const subkey in node) {
        const value = node[subkey];
        if (isObject(value)) {
          stack.push(value);
        }
      }
    }
    if (stack.length === start) {
      continue;
    }
    // Conditions that contain themselves end here
    if (++depth > maxSearchDepth) {
      throw new Parse.Error(Parse.Error.INVALID_QUERY, 'Query conditions are nested too deeply.');
    }
    // The stack returns the last subobject first
    stack.push(endOfSubobjects);
    for (let i = start, j = stack.length - 1; i < j; i++, j--) {
      const last = stack[j];
      stack[j] = stack[i];
      stack[i] = last;
    }
  }
}

module.exports = RestQuery;
module.exports.normalizeWhere = normalizeWhere;
module.exports.runRedirectQueryTrigger = runRedirectQueryTrigger;
// For tests
module.exports._UnsafeRestQuery = _UnsafeRestQuery;
