import graphqlUploadExpress from 'graphql-upload/graphqlUploadExpress.js';
import { ApolloServer } from '@apollo/server';
import { expressMiddleware } from '@as-integrations/express5';
import { ApolloServerPluginCacheControlDisabled } from '@apollo/server/plugin/disabled';
import express from 'express';
import { GraphQLError, parse } from 'graphql';
import { allowCrossDomain, handleParseErrors, handleParseHeaders, handleParseSession } from '../middlewares';
import requiredParameter from '../requiredParameter';
import defaultLogger from '../logger';
import { ParseGraphQLSchema, RESERVED_GRAPHQL_TYPE_NAMES } from './ParseGraphQLSchema';
import { READ_PREFERENCE } from './loaders/defaultGraphQLTypes';
import ParseGraphQLController, { ParseGraphQLConfig } from '../Controllers/ParseGraphQLController';
import { createComplexityValidationPlugin } from './helpers/queryComplexity';
import Deprecator from '../Deprecator/Deprecator';


const hasTypeIntrospection = (query) => {
  try {
    const ast = parse(query);
    const checkSelections = (selections) => {
      for (const selection of selections) {
        if (selection.kind === 'Field' && selection.name.value === '__type') {
          if (selection.arguments && selection.arguments.length > 0) {
            return true;
          }
        }
        if (selection.selectionSet) {
          if (checkSelections(selection.selectionSet.selections)) {
            return true;
          }
        }
      }
      return false;
    };
    for (const definition of ast.definitions) {
      if (definition.selectionSet) {
        if (checkSelections(definition.selectionSet.selections)) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
};

const throwIntrospectionError = () => {
  throw new GraphQLError('Introspection is not allowed', {
    extensions: {
      http: {
        status: 403,
      },
    }
  });
};

const IntrospectionControlPlugin = (publicIntrospection) => ({


  requestDidStart: (requestContext) => ({

    didResolveOperation: async () => {
      // If public introspection is enabled, we allow all introspection queries
      if (publicIntrospection) {
        return;
      }

      const isMasterOrMaintenance = requestContext.contextValue.auth?.isMaster || requestContext.contextValue.auth?.isMaintenance
      if (isMasterOrMaintenance) {
        return;
      }

      // Apollo resolves the operation text into `requestContext.source` before this hook
      // runs and guarantees it is set here. It is NOT the same as `request.query`: on an
      // automatic persisted query cache hit the text comes from the persisted-query cache
      // and `request.query` is never populated, so reading `request.query` would leave
      // nothing to inspect and silently skip both guards below. Apollo enables automatic
      // persisted queries by default, so that path is reachable on every deployment. Fall
      // back to `request.query` only for robustness, and fail closed when neither is a
      // string so that an operation which cannot be inspected is never allowed through.
      const query = requestContext.source ?? requestContext.request.query;

      // Fast path: simple string check for __schema
      // This avoids parsing the query in most cases
      // An operation text that is not a string cannot be inspected at all, so it is denied
      // for the same reason: this guard must never let an operation through uninspected.
      if (typeof query !== 'string' || query.includes('__schema')) {
        return throwIntrospectionError();
      }

      // Smart check for __type: only parse if the string is present
      // This avoids false positives (e.g., "__type" in strings or comments)
      // while still being efficient for the common case
      if (query.includes('__type') && hasTypeIntrospection(query)) {
        return throwIntrospectionError();
      }
    },

  })

});

// graphql-js embeds "Did you mean ...?" hints sourced from the live schema in
// its error messages. They are produced in two distinct phases:
//   - validation rules (FieldsOnCorrectTypeRule, KnownArgumentNamesRule,
//     KnownTypeNamesRule, ...), and
//   - variable coercion (unknown enum values, unknown input-object fields),
//     which runs during execution, after validation.
// All of these are returned to the caller and disclose schema identifiers (Cloud
// Code function names, class and field names) that the introspection guard is
// meant to hide. Strip the hint suffix from every returned error — including the
// copy graphql-js duplicates into extensions.stacktrace in non-production — for
// callers that are not allowed to introspect.
// Same result as `message.replace(/ ?Did you mean(.+?)\?$/, '')`, in linear time.
const SCHEMA_SUGGESTION = 'Did you mean';
const LINE_TERMINATORS = ['\n', '\r', '\u2028', '\u2029'];
const stripSchemaSuggestion = message => {
  if (typeof message !== 'string' || !message.endsWith('?')) {
    return message;
  }
  // `.` does not match a line terminator, so the suggestion starts after the last one
  const lineStart = Math.max(...LINE_TERMINATORS.map(c => message.lastIndexOf(c))) + 1;
  const index = message.indexOf(SCHEMA_SUGGESTION, lineStart);
  if (index === -1 || index + SCHEMA_SUGGESTION.length >= message.length - 1) {
    return message;
  }
  return message.slice(0, message[index - 1] === ' ' ? index - 1 : index);
};

// graphql-js also emits a base input-coercion message that names a schema
// identifier WITHOUT a "Did you mean" clause, so the suggestion strip above
// cannot reach it: when a required custom input field is omitted, coerceInputValue
// returns 'Field "<name>" of required type "<type>" was not provided.', disclosing
// a field name the caller never supplied. Redact the quoted identifiers from this
// template while preserving the error shape, for callers that are not allowed to
// introspect. The sibling coercion messages ('... is not defined by type "<type>".',
// 'Expected type "<type>" to be an object.') are intentionally left intact: they
// only echo an input type name the caller already referenced in the operation, so
// they disclose nothing the caller did not already provide.
const stripSchemaCoercionIdentifiers = message =>
  typeof message === 'string'
    ? message.replace(
      /Field "[^"]*" of required type "[^"]*" was not provided\./g,
      'Field of required type was not provided.'
    )
    : message;

// Type names that reveal nothing about THIS application's schema, so redacting them would cost
// message quality for no security gain. `RESERVED_GRAPHQL_TYPE_NAMES` covers the names the schema
// builder refuses to let a class generate, but Parse registers built-in types outside that list
// too. Of those, only an ENUM can reach the enum templates below, and the GraphQL layer defines
// exactly three enums: `CloudCodeFunction` (reserved), the per-class `<Class>Order` (the
// disclosure these templates exist to redact) and `ReadPreference`. Include the last one so that
// an invalid `options.readPreference` value still names its enum, just as `CloudCodeFunction`
// does — it is identical on every deployment and reachable from every generated find query.
const NON_DISCLOSING_TYPE_NAMES = new Set([...RESERVED_GRAPHQL_TYPE_NAMES, READ_PREFERENCE.name]);

// The identifier tokens of the operation text; empty when the text is unavailable.
const getReferencedTokens = operationText =>
  typeof operationText === 'string'
    ? new Set(operationText.split(/[^_A-Za-z0-9]+/).filter(Boolean))
    : new Set();

// graphql-js also emits base coercion / validation messages that name a nested input
// TYPE without a "Did you mean" clause, so neither strip above reaches them. For a
// Pointer or Relation field the generated input type name embeds the pointer's TARGET
// class (`<Target>PointerInput`, `<Target>RelationWhereInput`, `Create<Target>FieldsInput`)
// — a class the caller never referenced and cannot derive from the field name they
// supplied — so these templates disclose a schema class name to a caller who has only the
// public application id. Redact the quoted type identifier from those templates UNLESS the
// caller referenced it in the operation text: a type name the caller wrote in the operation
// (e.g. `$where: UserWhereInput`) is not a disclosure, and preserving it keeps the message
// ('... is not defined by type "UserWhereInput".') useful. When the operation text is
// unavailable the identifier is redacted (fail closed).
const stripSchemaTypeIdentifiers = (message, referencedTokens) => {
  if (typeof message !== 'string') { return message; }
  // A generated type identifier is kept (it is not a disclosure) if the caller wrote it as a
  // whole token in the operation text, or if it is a non-disclosing name (above). Tokenize the
  // operation on non-identifier characters and compare exact tokens rather than building a
  // RegExp from the captured name: this avoids substring false-matches (e.g. preserving
  // "AuthorPointerInput" because the operation contains "SecretAuthorPointerInput") and any
  // regex injection/ReDoS from an unusual captured name. GraphQL list/non-null wrappers ("[",
  // "]", "!") are stripped from the captured name so e.g. "SecretAuthorPointerInput!" still
  // matches "$x: SecretAuthorPointerInput!". When the operation text is unavailable the type is
  // treated as not referenced (fail closed).
  // A non-disclosing type name (`CloudCodeFunction`, `ReadPreference`, `Viewer`, `PageInfo`, the
  // built-in scalars, ...) is identical on every Parse Server deployment and cannot collide with
  // a user class, since `ParseGraphQLSchema` rejects class names that would produce one. Echoing
  // one therefore discloses nothing about THIS application's schema, so it is preserved like a
  // caller-referenced name and the message stays useful.
  const shouldKeepTypeName = typeName => {
    const bareTypeName = typeName.replace(/[[\]!]/g, '');
    return NON_DISCLOSING_TYPE_NAMES.has(bareTypeName) || referencedTokens.has(bareTypeName);
  };
  return message
    // Input coercion / ValuesOfCorrectTypeRule (variables and inline literals).
    .replace(/Expected value of type "([^"]+)"/g, (match, typeName) =>
      shouldKeepTypeName(typeName) ? match : 'Expected value of the correct type'
    )
    .replace(/Expected type "([^"]+)" to be an object\./g, (match, typeName) =>
      shouldKeepTypeName(typeName) ? match : 'Expected an object.'
    )
    .replace(/Expected non-nullable type "([^"]+)" not to be null\./g, (match, typeName) =>
      shouldKeepTypeName(typeName) ? match : 'Expected a non-null value.'
    )
    .replace(/ is not defined by type "([^"]+)"\./g, (match, typeName) =>
      shouldKeepTypeName(typeName) ? match : ' is not defined.'
    )
    // VariablesInAllowedPositionRule: the position type is the pointer/relation target
    // input type; the caller only wrote their own variable's declared type.
    .replace(/ used in position expecting type "([^"]+)"\./g, (match, typeName) =>
      shouldKeepTypeName(typeName) ? match : ' used in position expecting a different type.'
    )
    // FieldsOnCorrectTypeRule: descending into a Pointer/Relation output field names its
    // target output object type.
    .replace(/Cannot query field ("[^"]*") on type "([^"]+)"\./g, (match, fieldName, typeName) =>
      shouldKeepTypeName(typeName) ? match : `Cannot query field ${fieldName}.`
    )
    // ScalarLeafsRule: selecting a Pointer/Relation output field with no sub-selection names
    // its target output object type.
    .replace(
      /Field ("[^"]*") of type "([^"]+)" must have a selection of subfields\./g,
      (match, fieldName, typeName) =>
        shouldKeepTypeName(typeName)
          ? match
          : `Field ${fieldName} must have a selection of subfields.`
    )
    // PossibleFragmentSpreadsRule: an inline/named fragment on an incompatible type inside a
    // Pointer/Relation output field names the target output object type (the parent type).
    // Redact each type token the caller did not reference; when both are referenced the
    // reconstruction is identical to the original message.
    .replace(
      /objects of type "([^"]+)" can never be of type "([^"]+)"\./g,
      (match, parentType, fragType) => {
        const parent = shouldKeepTypeName(parentType) ? `type "${parentType}"` : 'the parent type';
        const frag = shouldKeepTypeName(fragType) ? `type "${fragType}"` : 'the given type';
        return `objects of ${parent} can never be of ${frag}.`;
      }
    )
    // KnownArgumentNamesRule: the argument's parent OUTPUT type. Inside a Pointer/Relation
    // sub-selection that parent is the TARGET class, whose output type is named exactly the
    // class name (`parseClassTypes.js`), so it discloses a class the caller never wrote — they
    // only supplied the pointer field name. The type is embedded in a dotted "<Type>.<field>"
    // token; keep the field name (the caller wrote it) and redact only the type half. Note the
    // directive form ('... on directive "@name".') carries no type and is left alone.
    .replace(
      /Unknown argument ("[^"]*") on field "([^".]+)\.([^".]+)"\./g,
      (match, argName, typeName, fieldName) =>
        shouldKeepTypeName(typeName)
          ? match
          : `Unknown argument ${argName} on field "${fieldName}".`
    )
    // GraphQLEnumType.parseValue/parseLiteral: a Relation field's `order` argument is typed
    // `[<Target>Order!]` (`parseClassTypes.js`), so an invalid enum literal names the target
    // class. These messages come from the enum type itself rather than from a validation rule,
    // which is why the ValuesOfCorrectTypeRule templates above do not reach them. The offending
    // value is caller-supplied and is preserved; only the enum type name is redacted.
    .replace(/Value ("[^"]*") does not exist in "([^"]+)" enum\./g, (match, value, typeName) =>
      shouldKeepTypeName(typeName) ? match : `Value ${value} does not exist in the enum.`
    )
    // Sibling branches of the same enum type, reached when the literal is not an enum value at
    // all ('cannot represent non-enum value: ...', 'cannot represent non-string value: ...',
    // 'cannot represent value: ...'). Same disclosure, same redaction.
    .replace(/Enum "([^"]+)" cannot represent /g, (match, typeName) =>
      shouldKeepTypeName(typeName) ? match : 'Enum cannot represent '
    );
};

const stripSchemaIdentifiers = (message, referencedTokens) =>
  stripSchemaTypeIdentifiers(
    stripSchemaCoercionIdentifiers(stripSchemaSuggestion(message)),
    referencedTokens
  );

const SchemaSuggestionsControlPlugin = (publicIntrospection) => ({
  requestDidStart: async (requestContext) => ({
    willSendResponse: async () => {
      if (publicIntrospection) {
        return;
      }
      const isMasterOrMaintenance =
        requestContext.contextValue.auth?.isMaster ||
        requestContext.contextValue.auth?.isMaintenance;
      if (isMasterOrMaintenance) {
        return;
      }
      const body = requestContext.response?.body;
      const errors =
        body?.kind === 'single'
          ? body.singleResult.errors
          : body?.kind === 'incremental'
            ? body.initialResult.errors
            : undefined;
      if (!errors?.length) {
        return;
      }
      // Same as in `IntrospectionControlPlugin`: `requestContext.source` carries the
      // operation text for every request, including an automatic persisted query cache hit
      // where `request.query` is undefined. Reading `request.query` alone would make the
      // allowlist below empty on those requests and redact type names the caller wrote
      // themselves.
      const operationText = requestContext.source ?? requestContext.request?.query;
      const referencedTokens = getReferencedTokens(operationText);
      errors.forEach(error => {
        error.message = stripSchemaIdentifiers(error.message, referencedTokens);
        if (Array.isArray(error.extensions?.stacktrace)) {
          error.extensions.stacktrace = error.extensions.stacktrace.map(message =>
            stripSchemaIdentifiers(message, referencedTokens)
          );
        }
      });
    },
  }),
});

class ParseGraphQLServer {
  parseGraphQLController: ParseGraphQLController;

  constructor(parseServer, config) {
    this.parseServer = parseServer || requiredParameter('You must provide a parseServer instance!');
    if (!config || !config.graphQLPath) {
      requiredParameter('You must provide a config.graphQLPath!');
    }
    this.config = config;
    // Creating a ParseGraphQLServer means the GraphQL API is used, even if
    // it is not mounted with the `mountGraphQL` option. Mark this on the
    // config so that the security check for the request complexity limits
    // also checks the GraphQL limits, and log the deprecation warnings for
    // the GraphQL request complexity options that were deferred in the
    // ParseServer constructor.
    if (this.parseServer.config) {
      if (!this.parseServer.config.graphQLServerCreated) {
        this.parseServer.config.graphQLServerCreated = true;
        if (!this.parseServer.config.mountGraphQL) {
          Deprecator.scanGraphQLDeprecations({
            requestComplexity: this.parseServer._graphQLRequestComplexityOptions,
          });
        }
      }
    }
    this.parseGraphQLController = this.parseServer.config.parseGraphQLController;
    this.log =
      (this.parseServer.config && this.parseServer.config.loggerController) || defaultLogger;
    this.parseGraphQLSchema = new ParseGraphQLSchema({
      parseGraphQLController: this.parseGraphQLController,
      databaseController: this.parseServer.config.databaseController,
      log: this.log,
      graphQLCustomTypeDefs: this.config.graphQLCustomTypeDefs,
      appId: this.parseServer.config.appId,
    });
  }

  async _getGraphQLOptions() {
    try {
      return {
        schema: await this.parseGraphQLSchema.load(),
        context: async ({ req }) => {
          return {
            info: req.info,
            config: req.config,
            auth: req.auth,
          };
        },
      };
    } catch (e) {
      this.log.error(e.stack || (typeof e.toString === 'function' && e.toString()) || e);
      throw e;
    }
  }

  async _getServer() {
    const schemaRef = this.parseGraphQLSchema.graphQLSchema;
    const newSchemaRef = await this.parseGraphQLSchema.load();
    if (schemaRef === newSchemaRef && this._server) {
      return this._server;
    }
    // It means a parallel _getServer call is already in progress
    if (this._schemaRefMutex === newSchemaRef) {
      return this._server;
    }
    // Update the schema ref mutex to avoid parallel _getServer calls
    this._schemaRefMutex = newSchemaRef;
    const createServer = async () => {
      try {
        const { schema, context } = await this._getGraphQLOptions();
        // A value passed to this GraphQL server takes precedence; otherwise use the Parse Server
        // option, where the option is documented and where the security check reads it.
        const publicIntrospection =
          this.config.graphQLPublicIntrospection ??
          this.parseServer.config.graphQLPublicIntrospection;
        const apollo = new ApolloServer({
          csrfPrevention: {
            // See https://www.apollographql.com/docs/router/configuration/csrf/
            // needed since we use graphql upload
            requestHeaders: ['X-Parse-Application-Id'],
          },
          // We need always true introspection because apollo server have changing behavior based on the NODE_ENV variable
          // we delegate the introspection control to the IntrospectionControlPlugin
          introspection: true,
          plugins: [ApolloServerPluginCacheControlDisabled(), IntrospectionControlPlugin(publicIntrospection), SchemaSuggestionsControlPlugin(publicIntrospection), createComplexityValidationPlugin(() => this.parseServer.config.requestComplexity)],
          schema,
        });
        await apollo.start();
        return expressMiddleware(apollo, {
          context,
        });
      } catch (e) {
        // Reset all mutexes and forward the error
        this._server = null;
        this._schemaRefMutex = null;
        throw e;
      }
    }
    // Do not await so parallel request will wait the same promise ref
    this._server = createServer();
    return this._server;
  }

  _transformMaxUploadSizeToBytes(maxUploadSize) {
    const unitMap = {
      kb: 1,
      mb: 2,
      gb: 3,
    };

    return (
      Number(maxUploadSize.slice(0, -2)) *
      Math.pow(1024, unitMap[maxUploadSize.slice(-2).toLowerCase()])
    );
  }

  /**
   * @static
   * Allow developers to customize each request with inversion of control/dependency injection
   */
  applyRequestContextMiddleware(api, options) {
    if (options.requestContextMiddleware) {
      if (typeof options.requestContextMiddleware !== 'function') {
        throw new Error('requestContextMiddleware must be a function');
      }
      api.use(this.config.graphQLPath, options.requestContextMiddleware);
    }
  }

  applyGraphQL(app) {
    if (!app || !app.use) {
      requiredParameter('You must provide an Express.js app instance!');
    }
    app.use(this.config.graphQLPath, allowCrossDomain(this.parseServer.config.appId));
    app.use(this.config.graphQLPath, (req, _res, next) => {
      // Rate limit path for any URL variant of the endpoint
      req._graphQLPath = this.config.graphQLPath;
      next();
    });
    app.use(this.config.graphQLPath, handleParseHeaders);
    app.use(this.config.graphQLPath, handleParseSession);
    this.applyRequestContextMiddleware(app, this.parseServer.config);
    app.use(this.config.graphQLPath, handleParseErrors);
    app.use(
      this.config.graphQLPath,
      graphqlUploadExpress({
        maxFileSize: this._transformMaxUploadSizeToBytes(
          this.parseServer.config.maxUploadSize || '20mb'
        ),
      })
    );
    app.use(this.config.graphQLPath, express.json(), async (req, res, next) => {
      const server = await this._getServer();
      return server(req, res, next);
    });
  }

  applyPlayground(app) {
    if (!app || !app.get) {
      requiredParameter('You must provide an Express.js app instance!');
    }

    app.get(
      this.config.playgroundPath ||
      requiredParameter('You must provide a config.playgroundPath to applyPlayground!'),
      (_req, res) => {
        res.setHeader('Content-Type', 'text/html');
        res.write(
          `<div id="sandbox" style="position:absolute;top:0;right:0;bottom:0;left:0"></div>
          <script src="https://embeddable-sandbox.cdn.apollographql.com/_latest/embeddable-sandbox.umd.production.min.js"></script>
          <script>
           new window.EmbeddedSandbox({
             target: "#sandbox",
             endpointIsEditable: false,
             initialEndpoint: ${JSON.stringify(this.config.graphQLPath)},
             handleRequest: (endpointUrl, options) => {
              return fetch(endpointUrl, {
                ...options,
                headers: {
                    ...options.headers,
                    'X-Parse-Application-Id': ${JSON.stringify(this.parseServer.config.appId)},
                    'X-Parse-Master-Key': ${JSON.stringify(this.parseServer.config.masterKey)},
                },
              })
            },
           });
           // advanced options: https://www.apollographql.com/docs/studio/explorer/sandbox#embedding-sandbox
          </script>`
        );
        res.end();
      }
    );
  }

  setGraphQLConfig(graphQLConfig: ParseGraphQLConfig): Promise {
    return this.parseGraphQLController.updateGraphQLConfig(graphQLConfig);
  }
}

export { ParseGraphQLServer };
