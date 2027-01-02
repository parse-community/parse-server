/**
 * The deprecations.
 *
 * Add deprecations to the array using the following keys:
 * - `optionKey` {String}: The option key incl. its path, e.g. `security.enableCheck`.
 * - `envKey` {String}: The environment key, e.g. `PARSE_SERVER_SECURITY`.
 * - `changeNewKey` {String}: Set the new key name if the current key will be replaced,
 * or set to an empty string if the current key will be removed without replacement.
 * - `changeNewDefault` {String}: Set the new default value if the key's default value
 * will change in a future version.
 * - `requiresGraphQL` {Boolean}: Set to `true` if the option only has an effect
 * when the GraphQL API is used. Such deprecations are only logged if GraphQL
 * is mounted with the `mountGraphQL` option or a `ParseGraphQLServer` is
 * created for the Parse Server.
 * - `resolvedValue` {any}: The option value that suppresses the deprecation warning,
 * indicating the user has already adopted the future behavior. Only applicable when
 * `changeNewKey` is an empty string (option will be removed without replacement).
 * For example, `false` for an option that will be removed, if setting it to `false`
 * disables the deprecated feature.
 * - `solution`: The instruction to resolve this deprecation warning. Optional. This
 * instruction must not include the deprecation warning which is auto-generated.
 * It should only contain additional instruction regarding the deprecation if
 * necessary.
 *
 * If there are no deprecations, this must return an empty array.
 */
module.exports = [
  {
    optionKey: 'fileUpload.allowedFileUrlDomains',
    changeNewDefault: '[]',
    solution: "Set 'fileUpload.allowedFileUrlDomains' to the domains you want to allow, or to '[]' to block all file URLs.",
  },
  {
    optionKey: 'pages.encodePageParamHeaders',
    changeNewDefault: 'true',
    solution: "Set 'pages.encodePageParamHeaders' to 'true' to URI-encode non-ASCII characters in page parameter headers.",
  },
  {
    optionKey: 'readOnlyMasterKeyIps',
    changeNewDefault: '["127.0.0.1", "::1"]',
    solution: "Set 'readOnlyMasterKeyIps' to the IP addresses that should be allowed to use the read-only master key, or to '[\"127.0.0.1\", \"::1\"]' to restrict access to localhost.",
  },
  {
    optionKey: 'mountPlayground',
    changeNewKey: '',
    solution: "Use Parse Dashboard as GraphQL IDE or configure a third-party GraphQL client such as Apollo Sandbox, GraphiQL, or Insomnia with custom request headers.",
  },
  {
    optionKey: 'playgroundPath',
    changeNewKey: '',
    solution: "Use Parse Dashboard as GraphQL IDE or configure a third-party GraphQL client such as Apollo Sandbox, GraphiQL, or Insomnia with custom request headers.",
  },
  {
    optionKey: 'requestComplexity.includeDepth',
    changeNewDefault: '10',
    solution: "Set 'requestComplexity.includeDepth' to a positive integer appropriate for your app to limit include pointer chain depth, or to '-1' to disable.",
  },
  {
    optionKey: 'requestComplexity.includeCount',
    changeNewDefault: '100',
    solution: "Set 'requestComplexity.includeCount' to a positive integer appropriate for your app to limit the number of include paths per query, or to '-1' to disable.",
  },
  {
    optionKey: 'requestComplexity.subqueryDepth',
    changeNewDefault: '10',
    solution: "Set 'requestComplexity.subqueryDepth' to a positive integer appropriate for your app to limit subquery nesting depth, or to '-1' to disable.",
  },
  {
    optionKey: 'requestComplexity.queryDepth',
    changeNewDefault: '10',
    solution: "Set 'requestComplexity.queryDepth' to a positive integer appropriate for your app to limit query condition nesting depth, or to '-1' to disable.",
  },
  {
    optionKey: 'requestComplexity.graphQLDepth',
    requiresGraphQL: true,
    changeNewDefault: '20',
    solution: "Set 'requestComplexity.graphQLDepth' to a positive integer appropriate for your app to limit GraphQL field selection depth, or to '-1' to disable.",
  },
  {
    optionKey: 'requestComplexity.graphQLFields',
    requiresGraphQL: true,
    changeNewDefault: '200',
    solution: "Set 'requestComplexity.graphQLFields' to a positive integer appropriate for your app to limit the number of GraphQL field selections, or to '-1' to disable.",
  },
  {
    optionKey: 'requestComplexity.batchRequestLimit',
    changeNewDefault: '100',
    solution: "Set 'requestComplexity.batchRequestLimit' to a positive integer appropriate for your app to limit the number of sub-requests per batch request, or to '-1' to disable.",
  },
  {
    optionKey: 'requestComplexity.allowTextSearch',
    changeNewDefault: 'false',
    solution: "Set 'requestComplexity.allowTextSearch' to 'false' to reject the '$text' query operator for requests without the master key, or to 'true' to keep allowing it.",
  },
  {
    optionKey: 'requestComplexity.allowInclude',
    changeNewDefault: 'false',
    solution: "Set 'requestComplexity.allowInclude' to 'false' to reject including the objects that pointer fields point to for requests without the master key or maintenance key, also for queries in Cloud Code without the master key, or to 'true' to keep allowing it.",
  },
  {
    optionKey: 'requestComplexity.allowSubqueries',
    changeNewDefault: 'false',
    solution: "Set 'requestComplexity.allowSubqueries' to 'false' to reject the '$inQuery', '$notInQuery', '$select' and '$dontSelect' query operators for requests without the master key or maintenance key, also for queries in Cloud Code without the master key, or to 'true' to keep allowing them.",
  },
  {
    optionKey: 'requestComplexity.allowRelatedTo',
    changeNewDefault: 'false',
    solution: "Set 'requestComplexity.allowRelatedTo' to 'false' to reject the '$relatedTo' query operator, which the Parse SDKs use for every query that is created from a relation, for requests without the master key or maintenance key, also for queries in Cloud Code without the master key, or to 'true' to keep allowing it.",
  },
  {
    optionKey: 'requestComplexity.dataDepth',
    changeNewDefault: '100',
    solution: "Set 'requestComplexity.dataDepth' to a positive integer appropriate for your app to limit the nesting depth of the data of a create or update request, or to '-1' to disable.",
  },
  {
    optionKey: 'requestComplexity.dataArrayLength',
    changeNewDefault: '10000',
    solution: "Set 'requestComplexity.dataArrayLength' to a positive integer appropriate for your app to limit the number of elements of an array in the data of a create or update request, or to '-1' to disable.",
  },
  {
    optionKey: 'requestComplexity.dataObjectKeys',
    changeNewDefault: '10000',
    solution: "Set 'requestComplexity.dataObjectKeys' to a positive integer appropriate for your app to limit the number of keys of an object in the data of a create or update request, or to '-1' to disable.",
  },
  {
    optionKey: 'requestComplexity.dataEntries',
    changeNewDefault: '100000',
    solution: "Set 'requestComplexity.dataEntries' to a positive integer appropriate for your app to limit the number of keys and array elements in the data of a create or update request, or to '-1' to disable.",
  },
  {
    optionKey: 'enableProductPurchaseLegacyApi',
    changeNewKey: '',
    resolvedValue: false,
    solution: "The product purchase API is an unmaintained legacy feature that may not function as expected and will be removed in a future major version. We strongly advise against using it. Set 'enableProductPurchaseLegacyApi' to 'false' to disable it, or remove the option to accept the future removal.",
  },
  {
    optionKey: 'allowExpiredAuthDataToken',
    changeNewKey: '',
    resolvedValue: false,
    solution: "Auth providers are always validated on login regardless of this setting. Set 'allowExpiredAuthDataToken' to 'false' or remove the option to accept the future removal.",
  },
  {
    optionKey: 'protectedFieldsOwnerExempt',
    changeNewDefault: 'false',
    solution: "Set 'protectedFieldsOwnerExempt' to 'false' to apply protectedFields consistently to the user's own _User object (same as all other classes), or to 'true' to keep the current behavior where a user can see all their own fields.",
  },
  {
    optionKey: 'protectedFieldsTriggerExempt',
    changeNewDefault: 'true',
    solution: "Set 'protectedFieldsTriggerExempt' to 'true' to make Cloud Code triggers (e.g. beforeSave, afterSave) receive the full object including protected fields, or to 'false' to keep the current behavior where protected fields are stripped from trigger objects.",
  },
  {
    optionKey: 'protectedFieldsSaveResponseExempt',
    changeNewDefault: 'false',
    solution: "Set 'protectedFieldsSaveResponseExempt' to 'false' to strip protected fields from write operation responses (create, update), consistent with how they are stripped from query results. Set to 'true' to keep the current behavior where protected fields are included in write responses.",
  },
  {
    optionKey: 'installation.duplicateDeviceTokenActionEnforceAuth',
    changeNewDefault: 'true',
    solution: "Set 'installation.duplicateDeviceTokenActionEnforceAuth' to 'true' to enforce the caller's auth context (and the resulting ACL and CLP) when Parse Server deduplicates _Installation records sharing the same deviceToken. Set to 'false' to keep the current behavior of bypassing permissions on the dedup operation.",
  },
  {
    optionKey: 'allowAggregationForReadOnlyMasterKey',
    changeNewDefault: 'false',
    solution: "Set 'allowAggregationForReadOnlyMasterKey' to 'false' to prevent the read-only master key from running aggregation pipelines, which can include write-capable stages (e.g. '$out', '$merge'). Set to 'true' to keep the current behavior where the read-only master key can run aggregation pipelines.",
  },
  {
    optionKey: 'enableLiveQueryClassLevelPermissionRoles',
    changeNewDefault: 'true',
    solution: "Set 'enableLiveQueryClassLevelPermissionRoles' to 'true' to include the subscriber's roles when LiveQuery evaluates Class Level Permissions, so that a CLP granting 'find' or 'get' to 'role:<RoleName>' applies to LiveQuery subscriptions the same way it applies to the equivalent REST query. Set to 'false' to keep the current behavior where such a subscription is rejected even for members of that role.",
  },
  {
    optionKey: 'allowClientRoleCreation',
    changeNewDefault: 'false',
    solution: "Set 'allowClientRoleCreation' to 'false' to allow creating roles only with the master key or maintenance key. Set to 'true' to keep the current behavior where the class-level permissions of the _Role class decide whether a client can create a role; in that case, restrict the 'create' class-level permission of the _Role class.",
  },
];
