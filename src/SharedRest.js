const classesWithMasterOnlyAccess = [
  '_JobStatus',
  '_PushStatus',
  '_Hooks',
  '_GlobalConfig',
  '_GraphQLConfig',
  '_JobSchedule',
  '_Audience',
  '_Idempotency',
];
const { createSanitizedError } = require('./Error');
const SchemaController = require('./Controllers/SchemaController');

// Rejects operations on internal and system classes that the auth of the request does not allow
function enforceRoleSecurity(method, className, auth, config) {
  if (className === '_Installation' && !auth.isMaster && !auth.isMaintenance) {
    if (method === 'delete' || method === 'find') {
      throw createSanitizedError(
        Parse.Error.OPERATION_FORBIDDEN,
        `Clients aren't allowed to perform the ${method} operation on the installation collection.`,
        config
      );
    }
  }

  // Roles can only be created with the master key or maintenance key unless clients may create roles
  if (
    className === '_Role' &&
    method === 'create' &&
    config.allowClientRoleCreation === false &&
    !auth.isMaster &&
    !auth.isMaintenance
  ) {
    throw createSanitizedError(
      Parse.Error.OPERATION_FORBIDDEN,
      `Clients aren't allowed to perform the ${method} operation on the ${className} collection.`,
      config
    );
  }

  //all volatileClasses are masterKey only
  if (
    classesWithMasterOnlyAccess.indexOf(className) >= 0 &&
    !auth.isMaster &&
    !auth.isMaintenance
  ) {
    throw createSanitizedError(
      Parse.Error.OPERATION_FORBIDDEN,
      `Clients aren't allowed to perform the ${method} operation on the ${className} collection.`,
      config
    );
  }

  // _Join tables are internal and must only be modified through relation operations
  if (className.startsWith('_Join:') && !auth.isMaster && !auth.isMaintenance) {
    throw createSanitizedError(
      Parse.Error.OPERATION_FORBIDDEN,
      `Clients aren't allowed to perform the ${method} operation on the ${className} collection.`,
      config
    );
  }

  // Internal collections such as _SCHEMA are not classes
  if (!SchemaController.classNameIsValid(className) && !auth.isMaster && !auth.isMaintenance) {
    throw createSanitizedError(
      Parse.Error.OPERATION_FORBIDDEN,
      `Clients aren't allowed to perform the ${method} operation on the ${className} collection.`,
      config
    );
  }

  // readOnly masterKey is not allowed
  if (auth.isReadOnly && (method === 'delete' || method === 'create' || method === 'update')) {
    throw createSanitizedError(
      Parse.Error.OPERATION_FORBIDDEN,
      `read-only masterKey isn't allowed to perform the ${method} operation.`,
      config
    );
  }
}

module.exports = {
  enforceRoleSecurity,
};
