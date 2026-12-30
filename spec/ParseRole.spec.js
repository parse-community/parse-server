'use strict';

// Clients can create and modify roles as the class-level permissions of the _Role class and the
// ACL of each role allow; the option `allowClientRoleCreation` can restrict role creation to the
// master key and maintenance key.
const RestQuery = require('../lib/RestQuery');
const Auth = require('../lib/Auth').Auth;
const Config = require('../lib/Config');
const request = require('../lib/request');

function testLoadRoles(config, done) {
  const rolesNames = ['FooRole', 'BarRole', 'BazRole'];
  const roleIds = {};
  createTestUser()
    .then(user => {
      // Put the user on the 1st role
      return createRole(rolesNames[0], null, user)
        .then(aRole => {
          roleIds[aRole.get('name')] = aRole.id;
          // set the 1st role as a sibling of the second
          // user will should have 2 role now
          return createRole(rolesNames[1], aRole, null);
        })
        .then(anotherRole => {
          roleIds[anotherRole.get('name')] = anotherRole.id;
          // set this role as a sibling of the last
          // the user should now have 3 roles
          return createRole(rolesNames[2], anotherRole, null);
        })
        .then(lastRole => {
          roleIds[lastRole.get('name')] = lastRole.id;
          const auth = new Auth({ config, isMaster: true, user: user });
          return auth._loadRoles();
        });
    })
    .then(
      roles => {
        expect(roles.length).toEqual(3);
        rolesNames.forEach(name => {
          expect(roles.indexOf('role:' + name)).not.toBe(-1);
        });
        done();
      },
      function () {
        fail('should succeed');
        done();
      }
    );
}

const createRole = function (name, sibling, user) {
  const role = new Parse.Role(name, new Parse.ACL());
  if (user) {
    const users = role.relation('users');
    users.add(user);
  }
  if (sibling) {
    role.relation('roles').add(sibling);
  }
  return role.save({}, { useMasterKey: true });
};

describe('Parse Role testing', () => {
  it('Do a bunch of basic role testing', done => {
    let user;
    let role;

    createTestUser()
      .then(x => {
        user = x;
        const acl = new Parse.ACL();
        acl.setPublicReadAccess(true);
        acl.setPublicWriteAccess(false);
        role = new Parse.Object('_Role');
        role.set('name', 'Foos');
        role.setACL(acl);
        const users = role.relation('users');
        users.add(user);
        return role.save({}, { useMasterKey: true });
      })
      .then(() => {
        const query = new Parse.Query('_Role');
        return query.find({ useMasterKey: true });
      })
      .then(x => {
        expect(x.length).toEqual(1);
        const relation = x[0].relation('users').query();
        return relation.first({ useMasterKey: true });
      })
      .then(x => {
        expect(x.id).toEqual(user.id);
        // Here we've got a valid role and a user assigned.
        // Lets create an object only the role can read/write and test
        // the different scenarios.
        const obj = new Parse.Object('TestObject');
        const acl = new Parse.ACL();
        acl.setPublicReadAccess(false);
        acl.setPublicWriteAccess(false);
        acl.setRoleReadAccess('Foos', true);
        acl.setRoleWriteAccess('Foos', true);
        obj.setACL(acl);
        return obj.save();
      })
      .then(() => {
        const query = new Parse.Query('TestObject');
        return query.find({ sessionToken: user.getSessionToken() });
      })
      .then(x => {
        expect(x.length).toEqual(1);
        const objAgain = x[0];
        objAgain.set('foo', 'bar');
        // This should succeed:
        return objAgain.save({}, { sessionToken: user.getSessionToken() });
      })
      .then(x => {
        x.set('foo', 'baz');
        // This should fail:
        return x.save({}, { sessionToken: '' });
      })
      .then(
        () => {
          fail('Should not have been able to save.');
        },
        e => {
          expect(e.code).toEqual(Parse.Error.OBJECT_NOT_FOUND);
          done();
        }
      );
  });

  it_id('b03abe32-e8e4-4666-9b81-9c804aa53400')(it)('should not recursively load the same role multiple times', done => {
    const rootRole = 'RootRole';
    const roleNames = ['FooRole', 'BarRole', 'BazRole'];
    const allRoles = [rootRole].concat(roleNames);

    const roleObjs = {};
    const createAllRoles = function (user) {
      const promises = allRoles.map(function (roleName) {
        return createRole(roleName, null, user).then(function (roleObj) {
          roleObjs[roleName] = roleObj;
          return roleObj;
        });
      });
      return Promise.all(promises);
    };

    const restExecute = spyOn(RestQuery._UnsafeRestQuery.prototype, 'execute').and.callThrough();

    let user, auth, getAllRolesSpy;
    createTestUser()
      .then(newUser => {
        user = newUser;
        return createAllRoles(user);
      })
      .then(roles => {
        const rootRoleObj = roleObjs[rootRole];
        roles.forEach(function (role, i) {
          // Add all roles to the RootRole
          if (role.id !== rootRoleObj.id) {
            role.relation('roles').add(rootRoleObj);
          }
          // Add all "roleNames" roles to the previous role
          if (i > 0) {
            role.relation('roles').add(roles[i - 1]);
          }
        });

        return Parse.Object.saveAll(roles, { useMasterKey: true });
      })
      .then(() => {
        auth = new Auth({
          config: Config.get('test'),
          isMaster: true,
          user: user,
        });
        getAllRolesSpy = spyOn(auth, '_getAllRolesNamesForRoleIds').and.callThrough();

        return auth._loadRoles();
      })
      .then(roles => {
        expect(roles.length).toEqual(4);

        allRoles.forEach(function (name) {
          expect(roles.indexOf('role:' + name)).not.toBe(-1);
        });

        // 1 Query for the initial setup
        // 1 query for the parent roles
        expect(restExecute.calls.count()).toEqual(2);

        // 1 call for the 1st layer of roles
        // 1 call for the 2nd layer
        expect(getAllRolesSpy.calls.count()).toEqual(2);
        done();
      })
      .catch(() => {
        fail('should succeed');
        done();
      });
  });

  it('stops role resolution at a cycle through a role with object ID __proto__', async () => {
    const auth = new Auth({ config: Config.get('test'), isMaster: true });
    let lookups = 0;
    spyOn(auth, 'getRolesByIds').and.callFake(async () => {
      lookups++;
      if (lookups > 10) {
        throw new Error('Role resolution did not stop at the cycle.');
      }
      return [{ objectId: '__proto__', name: 'CyclicRole' }];
    });
    await expectAsync(
      auth._getAllRolesNamesForRoleIds(['__proto__'], ['CyclicRole'])
    ).toBeResolvedTo(['CyclicRole']);
    expect(lookups).toBe(1);
  });

  it('resolves the roles of a member of a self-cyclic role with object ID __proto__', async () => {
    await reconfigureServer({ allowCustomObjectId: true });
    const user = await createTestUser();
    await request({
      method: 'POST',
      url: 'http://localhost:8378/1/classes/_Role',
      headers: {
        'X-Parse-Application-Id': 'test',
        'X-Parse-Master-Key': 'test',
        'Content-Type': 'application/json',
      },
      body: {
        objectId: '__proto__',
        name: 'CyclicRole',
        ACL: {},
        users: {
          __op: 'AddRelation',
          objects: [{ __type: 'Pointer', className: '_User', objectId: user.id }],
        },
        roles: {
          __op: 'AddRelation',
          objects: [{ __type: 'Pointer', className: '_Role', objectId: '__proto__' }],
        },
      },
    });
    const getRolesForUser = spyOn(Auth.prototype, 'getRolesForUser').and.callThrough();
    const getRolesByIds = Auth.prototype.getRolesByIds;
    let lookups = 0;
    spyOn(Auth.prototype, 'getRolesByIds').and.callFake(async function (...args) {
      lookups++;
      if (lookups > 10) {
        throw new Error('Role resolution did not stop at the cycle.');
      }
      return getRolesByIds.apply(this, args);
    });
    await expectAsync(
      new Parse.Query('TestObject').find({ sessionToken: user.getSessionToken() })
    ).toBeResolved();
    expect(getRolesForUser).toHaveBeenCalled();
    expect(lookups).toBeLessThanOrEqual(1);
  });

  it('should recursively load roles', done => {
    testLoadRoles(Config.get('test'), done);
  });

  it('should recursively load roles without config', done => {
    testLoadRoles(undefined, done);
  });

  it('_Role object should not save without name.', done => {
    const role = new Parse.Role();
    role.save(null, { useMasterKey: true }).then(
      () => {
        fail('_Role object should not save without name.');
      },
      error => {
        expect(error.code).toEqual(111);
        role.set('name', 'testRole');
        role.save(null, { useMasterKey: true }).then(
          () => {
            fail('_Role object should not save without ACL.');
          },
          error2 => {
            expect(error2.code).toEqual(111);
            done();
          }
        );
      }
    );
  });

  it('Different _Role objects cannot have the same name.', async done => {
    await reconfigureServer();
    const roleName = 'MyRole';
    let aUser;
    createTestUser()
      .then(user => {
        aUser = user;
        return createRole(roleName, null, aUser);
      })
      .then(firstRole => {
        expect(firstRole.getName()).toEqual(roleName);
        return createRole(roleName, null, aUser);
      })
      .then(
        () => {
          fail('_Role cannot have the same name as another role');
          done();
        },
        error => {
          expect(error.code).toEqual(137);
          done();
        }
      );
  });

  it('Should properly resolve roles', done => {
    const admin = new Parse.Role('Admin', new Parse.ACL());
    const moderator = new Parse.Role('Moderator', new Parse.ACL());
    const superModerator = new Parse.Role('SuperModerator', new Parse.ACL());
    const contentManager = new Parse.Role('ContentManager', new Parse.ACL());
    const superContentManager = new Parse.Role('SuperContentManager', new Parse.ACL());
    Parse.Object.saveAll([admin, moderator, contentManager, superModerator, superContentManager], {
      useMasterKey: true,
    })
      .then(() => {
        contentManager.getRoles().add([moderator, superContentManager]);
        moderator.getRoles().add([admin, superModerator]);
        superContentManager.getRoles().add(superModerator);
        return Parse.Object.saveAll(
          [admin, moderator, contentManager, superModerator, superContentManager],
          { useMasterKey: true }
        );
      })
      .then(() => {
        const auth = new Auth({ config: Config.get('test'), isMaster: true });
        // For each role, fetch their sibling, what they inherit
        // return with result and roleId for later comparison
        const promises = [admin, moderator, contentManager, superModerator].map(role => {
          return auth._getAllRolesNamesForRoleIds([role.id]).then(result => {
            return Promise.resolve({
              id: role.id,
              name: role.get('name'),
              roleNames: result,
            });
          });
        });

        return Promise.all(promises);
      })
      .then(results => {
        results.forEach(result => {
          const id = result.id;
          const roleNames = result.roleNames;
          if (id == admin.id) {
            expect(roleNames.length).toBe(2);
            expect(roleNames.indexOf('Moderator')).not.toBe(-1);
            expect(roleNames.indexOf('ContentManager')).not.toBe(-1);
          } else if (id == moderator.id) {
            expect(roleNames.length).toBe(1);
            expect(roleNames.indexOf('ContentManager')).toBe(0);
          } else if (id == contentManager.id) {
            expect(roleNames.length).toBe(0);
          } else if (id == superModerator.id) {
            expect(roleNames.length).toBe(3);
            expect(roleNames.indexOf('Moderator')).not.toBe(-1);
            expect(roleNames.indexOf('ContentManager')).not.toBe(-1);
            expect(roleNames.indexOf('SuperContentManager')).not.toBe(-1);
          }
        });
        done();
      })
      .catch(() => {
        done();
      });
  });

  it('can create role and query empty users', done => {
    const roleACL = new Parse.ACL();
    roleACL.setPublicReadAccess(true);
    const role = new Parse.Role('subscribers', roleACL);
    role.save({}, { useMasterKey: true }).then(
      () => {
        const query = role.relation('users').query();
        query.find({ useMasterKey: true }).then(
          () => {
            done();
          },
          () => {
            fail('should not have errors');
            done();
          }
        );
      },
      () => {
        fail('should not have errored');
      }
    );
  });

  // Based on various scenarios described in issues #827 and #683,
  it('should properly handle role permissions on objects', done => {
    let user, user2, user3;
    let role, role2, role3;
    let obj, obj2;

    const prACL = new Parse.ACL();
    prACL.setPublicReadAccess(true);
    let adminACL, superACL, customerACL;

    createTestUser()
      .then(x => {
        user = x;
        user2 = new Parse.User();
        return user2.save({ username: 'user2', password: 'omgbbq' });
      })
      .then(() => {
        user3 = new Parse.User();
        return user3.save({ username: 'user3', password: 'omgbbq' });
      })
      .then(() => {
        role = new Parse.Role('Admin', prACL);
        role.getUsers().add(user);
        return role.save({}, { useMasterKey: true });
      })
      .then(() => {
        adminACL = new Parse.ACL();
        adminACL.setRoleReadAccess('Admin', true);
        adminACL.setRoleWriteAccess('Admin', true);

        role2 = new Parse.Role('Super', prACL);
        role2.getUsers().add(user2);
        return role2.save({}, { useMasterKey: true });
      })
      .then(() => {
        superACL = new Parse.ACL();
        superACL.setRoleReadAccess('Super', true);
        superACL.setRoleWriteAccess('Super', true);

        role.getRoles().add(role2);
        return role.save({}, { useMasterKey: true });
      })
      .then(() => {
        role3 = new Parse.Role('Customer', prACL);
        role3.getUsers().add(user3);
        role3.getRoles().add(role);
        return role3.save({}, { useMasterKey: true });
      })
      .then(() => {
        customerACL = new Parse.ACL();
        customerACL.setRoleReadAccess('Customer', true);
        customerACL.setRoleWriteAccess('Customer', true);

        const query = new Parse.Query('_Role');
        return query.find({ useMasterKey: true });
      })
      .then(x => {
        expect(x.length).toEqual(3);

        obj = new Parse.Object('TestObjectRoles');
        obj.set('ACL', customerACL);
        return obj.save(null, { useMasterKey: true });
      })
      .then(() => {
        // Above, the Admin role was added to the Customer role.
        // An object secured by the Customer ACL should be able to be edited by the Admin user.
        obj.set('changedByAdmin', true);
        return obj.save(null, { sessionToken: user.getSessionToken() });
      })
      .then(
        () => {
          obj2 = new Parse.Object('TestObjectRoles');
          obj2.set('ACL', adminACL);
          return obj2.save(null, { useMasterKey: true });
        },
        () => {
          fail('Admin user should have been able to save.');
          done();
        }
      )
      .then(() => {
        // An object secured by the Admin ACL should not be able to be edited by a Customer role user.
        obj2.set('changedByCustomer', true);
        return obj2.save(null, { sessionToken: user3.getSessionToken() });
      })
      .then(
        () => {
          fail('Customer user should not have been able to save.');
          done();
        },
        e => {
          if (e) {
            expect(e.code).toEqual(Parse.Error.OBJECT_NOT_FOUND);
          } else {
            fail('should return an error');
          }
          done();
        }
      );
  });

  it('should add multiple users to a role and remove users', done => {
    let user, user2, user3;
    let role;
    let obj;

    const prACL = new Parse.ACL();
    prACL.setPublicReadAccess(true);
    prACL.setPublicWriteAccess(true);

    createTestUser()
      .then(x => {
        user = x;
        user2 = new Parse.User();
        return user2.save({ username: 'user2', password: 'omgbbq' });
      })
      .then(() => {
        user3 = new Parse.User();
        return user3.save({ username: 'user3', password: 'omgbbq' });
      })
      .then(() => {
        role = new Parse.Role('sharedRole', prACL);
        const users = role.relation('users');
        users.add(user);
        users.add(user2);
        users.add(user3);
        return role.save({}, { useMasterKey: true });
      })
      .then(() => {
        // query for saved role and get 3 users
        const query = new Parse.Query('_Role');
        query.equalTo('name', 'sharedRole');
        return query.find({ useMasterKey: true });
      })
      .then(role => {
        expect(role.length).toEqual(1);
        const users = role[0].relation('users').query();
        return users.find({ useMasterKey: true });
      })
      .then(users => {
        expect(users.length).toEqual(3);
        obj = new Parse.Object('TestObjectRoles');
        obj.set('ACL', prACL);
        return obj.save(null, { useMasterKey: true });
      })
      .then(() => {
        // Above, the Admin role was added to the Customer role.
        // An object secured by the Customer ACL should be able to be edited by the Admin user.
        obj.set('changedByUsers', true);
        return obj.save(null, { sessionToken: user.getSessionToken() });
      })
      .then(() => {
        // query for saved role and get 3 users
        const query = new Parse.Query('_Role');
        query.equalTo('name', 'sharedRole');
        return query.find({ useMasterKey: true });
      })
      .then(role => {
        expect(role.length).toEqual(1);
        const users = role[0].relation('users');
        users.remove(user);
        users.remove(user3);
        return role[0].save({}, { useMasterKey: true });
      })
      .then(role => {
        const users = role.relation('users').query();
        return users.find({ useMasterKey: true });
      })
      .then(users => {
        expect(users.length).toEqual(1);
        expect(users[0].get('username')).toEqual('user2');
        done();
      });
  });

  it('should be secure (#3835)', done => {
    const acl = new Parse.ACL();
    acl.getPublicReadAccess(true);
    const role = new Parse.Role('admin', acl);
    role
      .save()
      .then(() => {
        const user = new Parse.User();
        return user.signUp({ username: 'hello', password: 'world' });
      })
      .then(user => {
        role.getUsers().add(user);
        return role.save();
      })
      .then(done.fail, () => {
        const query = role.getUsers().query();
        return query.find({ useMasterKey: true });
      })
      .then(results => {
        expect(results.length).toBe(0);
        done();
      })
      .catch(done.fail);
  });

  it('should match when matching in users relation', done => {
    const user = new Parse.User();
    user.save({ username: 'admin', password: 'admin' }).then(user => {
      const aCL = new Parse.ACL();
      aCL.setPublicReadAccess(true);
      aCL.setPublicWriteAccess(true);
      const role = new Parse.Role('admin', aCL);
      const users = role.relation('users');
      users.add(user);
      role.save({}, { useMasterKey: true }).then(() => {
        const query = new Parse.Query(Parse.Role);
        query.equalTo('name', 'admin');
        query.equalTo('users', user);
        query.find().then(function (roles) {
          expect(roles.length).toEqual(1);
          done();
        });
      });
    });
  });

  it('should not match any entry when not matching in users relation', done => {
    const user = new Parse.User();
    user.save({ username: 'admin', password: 'admin' }).then(user => {
      const aCL = new Parse.ACL();
      aCL.setPublicReadAccess(true);
      aCL.setPublicWriteAccess(true);
      const role = new Parse.Role('admin', aCL);
      const users = role.relation('users');
      users.add(user);
      role.save({}, { useMasterKey: true }).then(() => {
        const otherUser = new Parse.User();
        otherUser.save({ username: 'otherUser', password: 'otherUser' }).then(otherUser => {
          const query = new Parse.Query(Parse.Role);
          query.equalTo('name', 'admin');
          query.equalTo('users', otherUser);
          query.find().then(function (roles) {
            expect(roles.length).toEqual(0);
            done();
          });
        });
      });
    });
  });

  it('should not match any entry when searching for null in users relation', done => {
    const user = new Parse.User();
    user.save({ username: 'admin', password: 'admin' }).then(user => {
      const aCL = new Parse.ACL();
      aCL.setPublicReadAccess(true);
      aCL.setPublicWriteAccess(true);
      const role = new Parse.Role('admin', aCL);
      const users = role.relation('users');
      users.add(user);
      role.save({}, { useMasterKey: true }).then(() => {
        const query = new Parse.Query(Parse.Role);
        query.equalTo('name', 'admin');
        query.equalTo('users', null);
        query.find().then(function (roles) {
          expect(roles.length).toEqual(0);
          done();
        });
      });
    });
  });

  it('should trigger afterSave hook when using Parse.Role', async () => {
    const afterSavePromise = new Promise(resolve => {
      Parse.Cloud.afterSave(Parse.Role, req => {
        expect(req.object).toBeDefined();
        expect(req.object.get('name')).toBe('AnotherTestRole');
        resolve();
      });
    });

    const acl = new Parse.ACL();
    acl.setPublicReadAccess(true);
    const role = new Parse.Role('AnotherTestRole', acl);

    const savedRole = await role.save({}, { useMasterKey: true });
    expect(savedRole.id).toBeDefined();

    await afterSavePromise;
  });

  it('should trigger beforeSave hook and allow modifying role in beforeSave', async () => {
    Parse.Cloud.beforeSave(Parse.Role, req => {
      // Add a custom field in beforeSave
      req.object.set('customField', 'addedInBeforeSave');
    });

    const acl = new Parse.ACL();
    acl.setPublicReadAccess(true);
    const role = new Parse.Role('ModifiedRole', acl);

    const savedRole = await role.save({}, { useMasterKey: true });
    expect(savedRole.id).toBeDefined();
    expect(savedRole.get('customField')).toBe('addedInBeforeSave');
  });

  it('should trigger beforeSave hook using Parse.Role', async () => {
    let beforeSaveCalled = false;

    Parse.Cloud.beforeSave(Parse.Role, req => {
      beforeSaveCalled = true;
      expect(req.object).toBeDefined();
      expect(req.object.get('name')).toBe('BeforeSaveWithClassRef');
    });

    const acl = new Parse.ACL();
    acl.setPublicReadAccess(true);
    const role = new Parse.Role('BeforeSaveWithClassRef', acl);

    const savedRole = await role.save({}, { useMasterKey: true });
    expect(savedRole.id).toBeDefined();
    expect(beforeSaveCalled).toBe(true);
  });

  it('should allow modifying role name in beforeSave hook', async () => {
    Parse.Cloud.beforeSave(Parse.Role, req => {
      // Modify the role name in beforeSave
      if (req.object.get('name') === 'OriginalName') {
        req.object.set('name', 'ModifiedName');
      }
    });

    const acl = new Parse.ACL();
    acl.setPublicReadAccess(true);
    const role = new Parse.Role('OriginalName', acl);

    const savedRole = await role.save({}, { useMasterKey: true });
    expect(savedRole.id).toBeDefined();
    expect(savedRole.get('name')).toBe('ModifiedName');

    // Verify the name was actually saved to the database
    const query = new Parse.Query(Parse.Role);
    const fetchedRole = await query.get(savedRole.id, { useMasterKey: true });
    expect(fetchedRole.get('name')).toBe('ModifiedName');
  });

  describe('role name referenced by an ACL or CLP with restricted _Role class-level permissions', () => {
    // A `role:<name>` key in an ACL or CLP can name a role that was deleted or not created yet;
    // the `_Role` class-level permissions decide who may create or rename a role to that name.
    const headers = {
      'Content-Type': 'application/json',
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
    };
    const masterHeaders = { ...headers, 'X-Parse-Master-Key': 'test' };
    const restrictedRoleClp = {
      find: { '*': true },
      get: { '*': true },
      count: { '*': true },
      create: {},
      update: {},
      delete: {},
      addField: {},
      protectedFields: { '*': [] },
    };
    let user;
    let sessionHeaders;

    const send = async (method, path, requestHeaders, body) => {
      try {
        const response = await request({
          method,
          url: `${Parse.serverURL}${path}`,
          headers: requestHeaders,
          body,
          json: true,
        });
        return { status: response.status, data: response.data };
      } catch (error) {
        return { status: error.status, data: error.data };
      }
    };
    const setClassLevelPermissions = (className, classLevelPermissions) =>
      request({
        method: 'PUT',
        url: `${Parse.serverURL}/schemas/${className}`,
        headers: masterHeaders,
        body: { classLevelPermissions },
        json: true,
      });
    // Creates the role with the master key, then reserves role writes to the master key.
    const createRole = async name => {
      const role = new Parse.Role(name, new Parse.ACL());
      await role.save(null, { useMasterKey: true });
      await setClassLevelPermissions('_Role', restrictedRoleClp);
      return role;
    };
    const createObjectWithRoleAcl = async roleName => {
      const acl = new Parse.ACL();
      acl.setRoleReadAccess(roleName, true);
      acl.setRoleWriteAccess(roleName, true);
      const object = new Parse.Object('Secret');
      object.set('value', 'stored');
      object.setACL(acl);
      await object.save(null, { useMasterKey: true });
      return object;
    };
    const roleBody = name => ({
      name,
      ACL: { [user.id]: { read: true, write: true } },
      users: {
        __op: 'AddRelation',
        objects: [{ __type: 'Pointer', className: '_User', objectId: user.id }],
      },
    });
    const expectObjectHidden = async objectId => {
      const get = await send('GET', `/classes/Secret/${objectId}`, sessionHeaders);
      expect(get.status).toBe(404);
      expect(get.data.code).toBe(Parse.Error.OBJECT_NOT_FOUND);
      const update = await send('PUT', `/classes/Secret/${objectId}`, sessionHeaders, {
        value: 'changed',
      });
      expect(update.status).toBe(404);
      expect(update.data.code).toBe(Parse.Error.OBJECT_NOT_FOUND);
      const stored = await new Parse.Query('Secret').get(objectId, { useMasterKey: true });
      expect(stored.get('value')).toBe('stored');
    };

    beforeEach(async () => {
      user = await Parse.User.signUp('member', 'password');
      sessionHeaders = { ...headers, 'X-Parse-Session-Token': user.getSessionToken() };
    });

    it('rejects creating a role with the name of a deleted role referenced by an object ACL', async () => {
      const role = await createRole('Priv');
      const object = await createObjectWithRoleAcl('Priv');
      await role.destroy({ useMasterKey: true });

      const create = await send('POST', '/roles', sessionHeaders, roleBody('Priv'));
      expect(create.status).toBe(400);
      expect(create.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      const roles = await new Parse.Query(Parse.Role).find({ useMasterKey: true });
      expect(roles.length).toBe(0);
      await expectObjectHidden(object.id);
    });

    it('rejects creating a role with the name of a deleted role referenced by a class CLP', async () => {
      const role = await createRole('Priv');
      const object = new Parse.Object('Vault');
      object.set('secret', 'stored');
      await object.save(null, { useMasterKey: true });
      await setClassLevelPermissions('Vault', {
        find: { 'role:Priv': true },
        get: { 'role:Priv': true },
        create: { '*': true },
        update: { 'role:Priv': true },
        delete: { 'role:Priv': true },
      });
      await role.destroy({ useMasterKey: true });

      const before = await send('GET', '/classes/Vault', sessionHeaders);
      expect(before.status).toBe(400);
      expect(before.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      const create = await send('POST', '/roles', sessionHeaders, roleBody('Priv'));
      expect(create.status).toBe(400);
      expect(create.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      const after = await send('GET', '/classes/Vault', sessionHeaders);
      expect(after.status).toBe(400);
      expect(after.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      const update = await send('PUT', `/classes/Vault/${object.id}`, sessionHeaders, {
        secret: 'changed',
      });
      expect(update.status).toBe(400);
      expect(update.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      const stored = await new Parse.Query('Vault').get(object.id, { useMasterKey: true });
      expect(stored.get('secret')).toBe('stored');
    });

    it('rejects creating a role with a name that a class CLP references before the role exists', async () => {
      // The _Role class exists from server start, so its class-level permissions can be set
      // before any role exists.
      await reconfigureServer({ allowClientRoleCreation: true });
      await setClassLevelPermissions('_Role', restrictedRoleClp);
      const object = new Parse.Object('Vault');
      object.set('secret', 'stored');
      await object.save(null, { useMasterKey: true });
      await setClassLevelPermissions('Vault', {
        find: { 'role:Priv': true },
        get: { 'role:Priv': true },
        create: {},
        update: {},
        delete: {},
        addField: {},
      });

      const before = await send('GET', '/classes/Vault', sessionHeaders);
      expect(before.status).toBe(400);
      expect(before.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      const create = await send('POST', '/roles', sessionHeaders, roleBody('Priv'));
      expect(create.status).toBe(400);
      expect(create.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      const after = await send('GET', '/classes/Vault', sessionHeaders);
      expect(after.status).toBe(400);
      expect(after.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      const roles = await new Parse.Query(Parse.Role).find({ useMasterKey: true });
      expect(roles.length).toBe(0);
    });

    it('rejects creating a role with the name of a deleted role referenced by the _User CLP', async () => {
      const role = await createRole('Priv');
      await setClassLevelPermissions('_User', {
        find: { 'role:Priv': true },
        get: { 'role:Priv': true },
        create: { '*': true },
        update: { '*': true },
        delete: { '*': true },
        addField: { '*': true },
      });
      await role.destroy({ useMasterKey: true });

      const before = await send('GET', '/users', sessionHeaders);
      expect(before.status).toBe(400);
      expect(before.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      const create = await send('POST', '/roles', sessionHeaders, roleBody('Priv'));
      expect(create.status).toBe(400);
      expect(create.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      const after = await send('GET', '/users', sessionHeaders);
      expect(after.status).toBe(400);
      expect(after.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
    });

    it('rejects renaming a role to the name of a deleted role', async () => {
      const role = await createRole('Priv');
      const object = await createObjectWithRoleAcl('Priv');
      await role.destroy({ useMasterKey: true });
      // A role the user is a member of and may write per the role ACL.
      const owned = new Parse.Role('Owned', new Parse.ACL(user));
      owned.getUsers().add(user);
      await owned.save(null, { useMasterKey: true });

      const rename = await send('PUT', `/roles/${owned.id}`, sessionHeaders, { name: 'Priv' });
      expect(rename.status).toBe(400);
      expect(rename.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      const stored = await new Parse.Query(Parse.Role).get(owned.id, { useMasterKey: true });
      expect(stored.get('name')).toBe('Owned');
      await expectObjectHidden(object.id);
    });

    it('allows the master key to create a role with the name of a deleted role', async () => {
      const role = await createRole('Priv');
      await role.destroy({ useMasterKey: true });

      const create = await send('POST', '/roles', masterHeaders, { name: 'Priv', ACL: {} });
      expect(create.status).toBe(201);
      expect(create.data.objectId).toBeDefined();
      expect(create.data.objectId).not.toBe(role.id);
    });
  });

  describe('allowClientRoleCreation', () => {
    // The class `RoleDoc` grants read access to the role `FinanceTeam`, which the app has not
    // created; permissions are granted to a role by its name.
    const headers = {
      'Content-Type': 'application/json',
      'X-Parse-Application-Id': 'test',
      'X-Parse-REST-API-Key': 'rest',
    };
    const masterHeaders = { ...headers, 'X-Parse-Master-Key': 'test' };
    const maintenanceHeaders = { ...headers, 'X-Parse-Maintenance-Key': 'testing' };
    let user;
    let sessionHeaders;

    const send = async (method, path, requestHeaders, body) => {
      try {
        const response = await request({
          method,
          url: `${Parse.serverURL}${path}`,
          headers: requestHeaders,
          body,
          json: true,
        });
        return { status: response.status, data: response.data };
      } catch (error) {
        return { status: error.status, data: error.data };
      }
    };
    const setClassLevelPermissions = (className, classLevelPermissions) =>
      request({
        method: 'PUT',
        url: `${Parse.serverURL}/schemas/${className}`,
        headers: masterHeaders,
        body: { classLevelPermissions },
        json: true,
      });
    const signUp = async () => {
      user = await Parse.User.signUp('member', 'password');
      sessionHeaders = { ...headers, 'X-Parse-Session-Token': user.getSessionToken() };
    };
    const createRoleDoc = async () => {
      const object = new Parse.Object('RoleDoc');
      object.set('note', 'stored');
      await object.save(null, { useMasterKey: true });
      await setClassLevelPermissions('RoleDoc', {
        find: { 'role:FinanceTeam': true },
        get: { 'role:FinanceTeam': true },
        create: {},
        update: {},
        delete: {},
        addField: {},
      });
    };
    const roleBody = name => ({
      name,
      ACL: { '*': { read: true } },
      users: {
        __op: 'AddRelation',
        objects: [{ __type: 'Pointer', className: '_User', objectId: user.id }],
      },
    });
    const expectForbidden = response => {
      expect(response.status).toBe(400);
      expect(response.data.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
    };
    const getRoleNames = async () => {
      const roles = await new Parse.Query(Parse.Role).find({ useMasterKey: true });
      return roles.map(role => role.get('name')).sort();
    };

    it('rejects creating a role without the master key when set to false', async () => {
      await reconfigureServer({ allowClientRoleCreation: false });
      await signUp();
      await createRoleDoc();

      expectForbidden(await send('GET', '/classes/RoleDoc', sessionHeaders));
      expectForbidden(await send('POST', '/roles', sessionHeaders, roleBody('FinanceTeam')));
      expectForbidden(await send('POST', '/classes/_Role', sessionHeaders, roleBody('FinanceTeam')));
      expectForbidden(await send('POST', '/roles', headers, { name: 'FinanceTeam', ACL: {} }));
      expectForbidden(await send('GET', '/classes/RoleDoc', sessionHeaders));
      expect(await getRoleNames()).toEqual([]);

      // A role created with the master key grants the class-level permission to its members.
      const role = new Parse.Role('FinanceTeam', new Parse.ACL());
      role.getUsers().add(user);
      await role.save(null, { useMasterKey: true });
      const find = await send('GET', '/classes/RoleDoc', sessionHeaders);
      expect(find.status).toBe(200);
      expect(find.data.results.map(result => result.note)).toEqual(['stored']);
    });

    it('rejects creating a role without the master key in a batch request when set to false', async () => {
      await reconfigureServer({ allowClientRoleCreation: false });
      await signUp();

      const batch = await send('POST', '/batch', sessionHeaders, {
        requests: [{ method: 'POST', path: '/1/roles', body: roleBody('FinanceTeam') }],
      });
      expect(batch.status).toBe(200);
      expect(batch.data[0].error.code).toBe(Parse.Error.OPERATION_FORBIDDEN);
      expect(await getRoleNames()).toEqual([]);
    });

    it('rejects creating a role in Cloud Code without the master key when set to false', async () => {
      await reconfigureServer({ allowClientRoleCreation: false });
      Parse.Cloud.define('createRole', async req => {
        const role = new Parse.Role('FinanceTeam', new Parse.ACL());
        role.getUsers().add(req.user);
        await role.save(null, { sessionToken: req.user.getSessionToken() });
      });
      Parse.Cloud.define('createRoleWithMasterKey', async req => {
        const role = new Parse.Role('FinanceTeam', new Parse.ACL());
        role.getUsers().add(req.user);
        await role.save(null, { useMasterKey: true });
      });
      await signUp();

      await expectAsync(Parse.Cloud.run('createRole')).toBeRejectedWith(
        jasmine.objectContaining({ code: Parse.Error.OPERATION_FORBIDDEN })
      );
      expect(await getRoleNames()).toEqual([]);
      await Parse.Cloud.run('createRoleWithMasterKey');
      expect(await getRoleNames()).toEqual(['FinanceTeam']);
    });

    it('allows creating a role with the master key or maintenance key when set to false', async () => {
      await reconfigureServer({ allowClientRoleCreation: false });

      const master = await send('POST', '/roles', masterHeaders, { name: 'FinanceTeam', ACL: {} });
      expect(master.status).toBe(201);
      const maintenance = await send('POST', '/roles', maintenanceHeaders, {
        name: 'Moderators',
        ACL: {},
      });
      expect(maintenance.status).toBe(201);
      expect(await getRoleNames()).toEqual(['FinanceTeam', 'Moderators']);
    });

    it('allows a user with access to a role to read, update and delete it when set to false', async () => {
      await reconfigureServer({ allowClientRoleCreation: false });
      await signUp();
      const role = new Parse.Role('Moderators', new Parse.ACL(user));
      await role.save(null, { useMasterKey: true });

      const find = await send('GET', '/roles', sessionHeaders);
      expect(find.status).toBe(200);
      expect(find.data.results.map(result => result.objectId)).toEqual([role.id]);
      const get = await send('GET', `/roles/${role.id}`, sessionHeaders);
      expect(get.status).toBe(200);
      expect(get.data.name).toBe('Moderators');
      const update = await send('PUT', `/roles/${role.id}`, sessionHeaders, {
        users: {
          __op: 'AddRelation',
          objects: [{ __type: 'Pointer', className: '_User', objectId: user.id }],
        },
      });
      expect(update.status).toBe(200);
      const members = await role.getUsers().query().find({ useMasterKey: true });
      expect(members.map(member => member.id)).toEqual([user.id]);
      const del = await send('DELETE', `/roles/${role.id}`, sessionHeaders);
      expect(del.status).toBe(200);
      expect(await getRoleNames()).toEqual([]);
    });

    it('allows creating a role without the master key by default', async () => {
      await signUp();

      const create = await send('POST', '/roles', sessionHeaders, roleBody('FinanceTeam'));
      expect(create.status).toBe(201);
      expect(await getRoleNames()).toEqual(['FinanceTeam']);
    });

    it('rejects a value that is not a boolean', async () => {
      await expectAsync(reconfigureServer({ allowClientRoleCreation: 'false' })).toBeRejectedWith(
        'Parse Server option allowClientRoleCreation must be a boolean.'
      );
    });
  });
});
