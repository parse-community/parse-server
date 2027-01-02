'use strict';

const Config = require('../lib/Config');
const auth = require('../lib/Auth');
const rest = require('../lib/rest');
const request = require('../lib/request');

describe('request complexity', () => {
  function buildNestedInQuery(depth, className = '_User') {
    let where = {};
    for (let i = 0; i < depth; i++) {
      where = { username: { $inQuery: { className, where } } };
    }
    return where;
  }

  function buildNestedNotInQuery(depth, className = '_User') {
    let where = {};
    for (let i = 0; i < depth; i++) {
      where = { username: { $notInQuery: { className, where } } };
    }
    return where;
  }

  function buildNestedSelect(depth, className = '_User') {
    let where = {};
    for (let i = 0; i < depth; i++) {
      where = { username: { $select: { query: { className, where }, key: 'username' } } };
    }
    return where;
  }

  function buildNestedDontSelect(depth, className = '_User') {
    let where = {};
    for (let i = 0; i < depth; i++) {
      where = { username: { $dontSelect: { query: { className, where }, key: 'username' } } };
    }
    return where;
  }

  function buildNestedOrQuery(depth) {
    let where = { username: 'test' };
    for (let i = 0; i < depth; i++) {
      where = { $or: [where, { username: 'test' }] };
    }
    return where;
  }

  function buildNestedAndQuery(depth) {
    let where = { username: 'test' };
    for (let i = 0; i < depth; i++) {
      where = { $and: [where, { username: 'test' }] };
    }
    return where;
  }

  function buildNestedNorQuery(depth) {
    let where = { username: 'test' };
    for (let i = 0; i < depth; i++) {
      where = { $nor: [where, { username: 'test' }] };
    }
    return where;
  }

  describe('config validation', () => {
    it('should accept valid requestComplexity config', async () => {
      await expectAsync(
        reconfigureServer({
          requestComplexity: {
            includeDepth: 10,
            includeCount: 100,
            subqueryDepth: 5,
            queryDepth: 10,
            graphQLDepth: 15,
            graphQLFields: 300,
          },
        })
      ).toBeResolved();
    });

    it('should accept -1 to disable a specific limit', async () => {
      await expectAsync(
        reconfigureServer({
          requestComplexity: {
            includeDepth: -1,
            includeCount: -1,
            subqueryDepth: -1,
            queryDepth: -1,
            graphQLDepth: -1,
            graphQLFields: -1,
          },
        })
      ).toBeResolved();
    });

    it('should reject value of 0', async () => {
      await expectAsync(
        reconfigureServer({
          requestComplexity: { includeDepth: 0 },
        })
      ).toBeRejectedWith(
        new Error('requestComplexity.includeDepth must be a positive integer or -1 to disable.')
      );
    });

    it('should reject non-integer values', async () => {
      await expectAsync(
        reconfigureServer({
          requestComplexity: { includeDepth: 3.5 },
        })
      ).toBeRejectedWith(
        new Error('requestComplexity.includeDepth must be a positive integer or -1 to disable.')
      );
    });

    it('should reject non-boolean value for allowRegex', async () => {
      await expectAsync(
        reconfigureServer({
          requestComplexity: { allowRegex: 'yes' },
        })
      ).toBeRejectedWith(
        new Error('requestComplexity.allowRegex must be a boolean.')
      );
    });

    it('should reject non-boolean value for allowTextSearch', async () => {
      await expectAsync(
        reconfigureServer({
          requestComplexity: { allowTextSearch: 'yes' },
        })
      ).toBeRejectedWith(new Error('requestComplexity.allowTextSearch must be a boolean.'));
    });

    it('should reject non-boolean value for allowInclude', async () => {
      await expectAsync(
        reconfigureServer({
          requestComplexity: { allowInclude: 'yes' },
        })
      ).toBeRejectedWith(new Error('requestComplexity.allowInclude must be a boolean.'));
    });

    it('should reject non-boolean value for allowSubqueries', async () => {
      await expectAsync(
        reconfigureServer({
          requestComplexity: { allowSubqueries: 'yes' },
        })
      ).toBeRejectedWith(new Error('requestComplexity.allowSubqueries must be a boolean.'));
    });

    it('should reject non-boolean value for allowRelatedTo', async () => {
      await expectAsync(
        reconfigureServer({
          requestComplexity: { allowRelatedTo: 'yes' },
        })
      ).toBeRejectedWith(new Error('requestComplexity.allowRelatedTo must be a boolean.'));
    });

    it('should reject unknown properties', async () => {
      await expectAsync(
        reconfigureServer({
          requestComplexity: { unknownProp: 5 },
        })
      ).toBeRejectedWith(
        new Error("requestComplexity contains unknown property 'unknownProp'.")
      );
    });

    it('should reject non-object values', async () => {
      await expectAsync(
        reconfigureServer({
          requestComplexity: 'invalid',
        })
      ).toBeRejectedWith(new Error('requestComplexity must be an object.'));
    });

    it('should apply defaults for missing properties', async () => {
      await reconfigureServer({
        requestComplexity: { includeDepth: 3 },
      });
      const config = Config.get('test');
      expect(config.requestComplexity.includeDepth).toBe(3);
      expect(config.requestComplexity.includeCount).toBe(-1);
      expect(config.requestComplexity.subqueryDepth).toBe(-1);
      expect(config.requestComplexity.queryDepth).toBe(-1);
      expect(config.requestComplexity.graphQLDepth).toBe(-1);
      expect(config.requestComplexity.graphQLFields).toBe(-1);
    });

    it('should apply full defaults when not configured', async () => {
      await reconfigureServer({});
      const config = Config.get('test');
      expect(config.requestComplexity).toEqual({
        allowInclude: true,
        allowRegex: true,
        allowRelatedTo: true,
        allowSubqueries: true,
        allowTextSearch: true,
        batchRequestLimit: -1,
        dataArrayLength: -1,
        dataDepth: -1,
        dataEntries: -1,
        dataObjectKeys: -1,
        includeDepth: -1,
        includeCount: -1,
        multipartFiles: -1,
        subqueryDepth: -1,
        subqueryLimit: -1,
        queryDepth: -1,
        graphQLDepth: -1,
        graphQLFields: -1,
      });
    });

    it('should accept multipartFiles as a positive integer or -1', async () => {
      for (const multipartFiles of [1, 10, -1]) {
        await reconfigureServer({ requestComplexity: { multipartFiles } });
        expect(Config.get('test').requestComplexity.multipartFiles).toBe(multipartFiles);
      }
    });

    it('should reject multipartFiles that is neither a positive integer nor -1', async () => {
      for (const multipartFiles of [0, -2, 1.5, '3']) {
        await expectAsync(
          reconfigureServer({ requestComplexity: { multipartFiles } })
        ).toBeRejectedWith(
          new Error('requestComplexity.multipartFiles must be a positive integer or -1 to disable.')
        );
      }
    });
  });

  describe('subquery depth', () => {
    let config;

    beforeEach(async () => {
      await reconfigureServer({
        requestComplexity: { subqueryDepth: 3 },
      });
      config = Config.get('test');
    });

    it('should allow $inQuery within depth limit', async () => {
      const where = buildNestedInQuery(3);
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeResolved();
    });

    it('should reject $inQuery exceeding depth limit', async () => {
      const where = buildNestedInQuery(4);
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeRejectedWith(
        jasmine.objectContaining({
          message: jasmine.stringMatching(/Subquery nesting depth exceeds maximum allowed depth of 3/),
        })
      );
    });

    it('should reject $notInQuery exceeding depth limit', async () => {
      const where = buildNestedNotInQuery(4);
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeRejectedWith(
        jasmine.objectContaining({
          message: jasmine.stringMatching(/Subquery nesting depth exceeds maximum allowed depth of 3/),
        })
      );
    });

    it('should reject $select exceeding depth limit', async () => {
      const where = buildNestedSelect(4);
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeRejectedWith(
        jasmine.objectContaining({
          message: jasmine.stringMatching(/Subquery nesting depth exceeds maximum allowed depth of 3/),
        })
      );
    });

    it('should reject $dontSelect exceeding depth limit', async () => {
      const where = buildNestedDontSelect(4);
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeRejectedWith(
        jasmine.objectContaining({
          message: jasmine.stringMatching(/Subquery nesting depth exceeds maximum allowed depth of 3/),
        })
      );
    });

    it('should allow subqueries with master key even when exceeding limit', async () => {
      const where = buildNestedInQuery(4);
      await expectAsync(
        rest.find(config, auth.master(config), '_User', where)
      ).toBeResolved();
    });

    it('should allow subqueries with maintenance key even when exceeding limit', async () => {
      const where = buildNestedInQuery(4);
      await expectAsync(
        rest.find(config, auth.maintenance(config), '_User', where)
      ).toBeResolved();
    });

    it('should allow unlimited subqueries when subqueryDepth is -1', async () => {
      await reconfigureServer({
        requestComplexity: { subqueryDepth: -1 },
      });
      config = Config.get('test');
      const where = buildNestedInQuery(15);
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeResolved();
    });

    it('should allow multiple sibling $inQuery at same depth within limit', async () => {
      await reconfigureServer({
        requestComplexity: { subqueryDepth: 1 },
      });
      config = Config.get('test');
      // Multiple sibling $inQuery operators in $or, each at depth 1 — within the limit
      const where = {
        $or: [
          { username: { $inQuery: { className: '_User', where: { username: 'a' } } } },
          { username: { $inQuery: { className: '_User', where: { username: 'b' } } } },
          { username: { $inQuery: { className: '_User', where: { username: 'c' } } } },
        ],
      };
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeResolved();
    });

    it('should reject sibling $inQuery when nested beyond depth limit', async () => {
      await reconfigureServer({
        requestComplexity: { subqueryDepth: 1 },
      });
      config = Config.get('test');
      // Each sibling contains a nested $inQuery at depth 2 — exceeds limit
      const where = {
        $or: [
          {
            username: {
              $inQuery: {
                className: '_User',
                where: { username: { $inQuery: { className: '_User', where: {} } } },
              },
            },
          },
          {
            username: {
              $inQuery: {
                className: '_User',
                where: { username: { $inQuery: { className: '_User', where: {} } } },
              },
            },
          },
        ],
      };
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeRejectedWith(
        jasmine.objectContaining({
          message: jasmine.stringMatching(/Subquery nesting depth exceeds maximum allowed depth of 1/),
        })
      );
    });

    it('should allow multiple sibling $notInQuery at same depth within limit', async () => {
      await reconfigureServer({
        requestComplexity: { subqueryDepth: 1 },
      });
      config = Config.get('test');
      const where = {
        $or: [
          { username: { $notInQuery: { className: '_User', where: { username: 'a' } } } },
          { username: { $notInQuery: { className: '_User', where: { username: 'b' } } } },
          { username: { $notInQuery: { className: '_User', where: { username: 'c' } } } },
        ],
      };
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeResolved();
    });

    it('should allow mixed sibling $inQuery and $notInQuery at same depth within limit', async () => {
      await reconfigureServer({
        requestComplexity: { subqueryDepth: 1 },
      });
      config = Config.get('test');
      const where = {
        $or: [
          { username: { $inQuery: { className: '_User', where: { username: 'a' } } } },
          { username: { $notInQuery: { className: '_User', where: { username: 'b' } } } },
          { username: { $inQuery: { className: '_User', where: { username: 'c' } } } },
        ],
      };
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeResolved();
    });

    describe('request context', () => {
      const headers = {
        'X-Parse-Application-Id': 'test',
        'X-Parse-REST-API-Key': 'rest',
        'Content-Type': 'application/json',
      };
      const find = (where, context, className = '_User') =>
        request({
          method: 'POST',
          url: `http://localhost:8378/1/classes/${className}`,
          headers: context
            ? { ...headers, 'X-Parse-Cloud-Context': JSON.stringify(context) }
            : headers,
          body: JSON.stringify({ _method: 'GET', where }),
        });
      const depthError = (limit = 3) =>
        jasmine.objectContaining({
          status: 400,
          data: {
            code: Parse.Error.INVALID_QUERY,
            error: `Subquery nesting depth exceeds maximum allowed depth of ${limit}`,
          },
        });
      const builders = {
        $inQuery: buildNestedInQuery,
        $notInQuery: buildNestedNotInQuery,
        $select: buildNestedSelect,
        $dontSelect: buildNestedDontSelect,
      };

      for (const [operator, build] of Object.entries(builders)) {
        it(`should reject ${operator} exceeding depth limit when context header sets negative depth`, async () => {
          await expectAsync(find(build(4), { _subqueryDepth: -100 })).toBeRejectedWith(
            depthError()
          );
        });
      }

      for (const value of ['x', {}, -1]) {
        it(`should reject $inQuery exceeding depth limit when context header sets depth to ${JSON.stringify(value)}`, async () => {
          await expectAsync(
            find(buildNestedInQuery(4), { _subqueryDepth: value })
          ).toBeRejectedWith(depthError());
        });
      }

      it('should reject $inQuery exceeding depth limit when body context sets negative depth', async () => {
        let context;
        Parse.Cloud.beforeFind('_User', req => {
          context = { ...req.context };
        });
        await expectAsync(
          request({
            method: 'POST',
            url: 'http://localhost:8378/1/classes/_User',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              _method: 'GET',
              _ApplicationId: 'test',
              _JavaScriptKey: 'test',
              _context: { _subqueryDepth: -100 },
              where: buildNestedInQuery(4),
            }),
          })
        ).toBeRejectedWith(depthError());
        expect(context).toEqual({ _subqueryDepth: -100 });
      });

      it('should reject $inQuery exceeding depth limit when context of rest.find sets negative depth', async () => {
        const context = { _subqueryDepth: -100 };
        await expectAsync(
          rest.find(config, auth.nobody(config), '_User', buildNestedInQuery(4), {}, context)
        ).toBeRejectedWith(
          jasmine.objectContaining({
            code: Parse.Error.INVALID_QUERY,
            message: 'Subquery nesting depth exceeds maximum allowed depth of 3',
          })
        );
      });

      it('should allow $inQuery within depth limit when context header sets depth above limit', async () => {
        await expectAsync(find(buildNestedInQuery(3), { _subqueryDepth: 100 })).toBeResolvedTo(
          jasmine.objectContaining({ status: 200 })
        );
      });

      it('should pass request context unchanged to beforeFind trigger of subquery', async () => {
        const contexts = [];
        Parse.Cloud.beforeFind('SubqueryDepthItem', req => {
          contexts.push({ ...req.context });
        });
        const where = { item: { $inQuery: { className: 'SubqueryDepthItem', where: {} } } };
        await expectAsync(find(where, { key: 'value' }, 'SubqueryDepthItem')).toBeResolvedTo(
          jasmine.objectContaining({ status: 200 })
        );
        expect(contexts).toEqual([{ key: 'value' }, { key: 'value' }]);
      });

      for (const [operator, build] of Object.entries(builders)) {
        it(`should not pass context changes of ${operator} beforeFind trigger to sibling subquery`, async () => {
          const contexts = [];
          Parse.Cloud.beforeFind('SubqueryDepthInner', req => {
            contexts.push({ ...req.context });
            req.context.changed = true;
          });
          const where = { $or: [build(1, 'SubqueryDepthInner'), build(1, 'SubqueryDepthInner')] };
          await expectAsync(find(where, { key: 'value' }, 'SubqueryDepthOuter')).toBeResolvedTo(
            jasmine.objectContaining({ status: 200 })
          );
          expect(contexts).toEqual([{ key: 'value' }, { key: 'value' }]);
        });
      }

      it('should count subquery of included class from depth of including subquery', async () => {
        await reconfigureServer({
          requestComplexity: { subqueryDepth: 1 },
        });
        const target = await new Parse.Object('SubqueryDepthTarget').save();
        await new Parse.Object('SubqueryDepthInner', { target }).save();
        Parse.Cloud.beforeFind('SubqueryDepthInner', req => {
          req.query.include('target');
        });
        Parse.Cloud.beforeFind('SubqueryDepthTarget', req => {
          req.query.matchesQuery('item', new Parse.Query('SubqueryDepthOther'));
        });
        const where = { item: { $inQuery: { className: 'SubqueryDepthInner', where: {} } } };
        await expectAsync(find(where, undefined, 'SubqueryDepthOuter')).toBeRejectedWith(
          depthError(1)
        );
      });

      it('should not count nesting of outer query for query that trigger runs with request context', async () => {
        await reconfigureServer({
          requestComplexity: { subqueryDepth: 1 },
        });
        let triggerResults;
        Parse.Cloud.beforeFind('SubqueryDepthInner', async req => {
          const query = new Parse.Query('SubqueryDepthOther');
          query.matchesQuery('item', new Parse.Query('SubqueryDepthOther'));
          triggerResults = await query.find({ context: req.context });
        });
        const where = { item: { $inQuery: { className: 'SubqueryDepthInner', where: {} } } };
        await expectAsync(find(where, undefined, 'SubqueryDepthOuter')).toBeResolvedTo(
          jasmine.objectContaining({ status: 200 })
        );
        expect(triggerResults).toEqual([]);
      });
    });
  });

  describe('query depth', () => {
    let config;

    beforeEach(async () => {
      await reconfigureServer({
        requestComplexity: { queryDepth: 3 },
      });
      config = Config.get('test');
    });

    it('should allow $or within depth limit', async () => {
      const where = buildNestedOrQuery(3);
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeResolved();
    });

    it('should reject $or exceeding depth limit', async () => {
      const where = buildNestedOrQuery(4);
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeRejectedWith(
        jasmine.objectContaining({
          message: jasmine.stringMatching(/Query condition nesting depth exceeds maximum allowed depth of 3/),
        })
      );
    });

    it('should reject $and exceeding depth limit', async () => {
      const where = buildNestedAndQuery(4);
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeRejectedWith(
        jasmine.objectContaining({
          message: jasmine.stringMatching(/Query condition nesting depth exceeds maximum allowed depth of 3/),
        })
      );
    });

    it('should reject $nor exceeding depth limit', async () => {
      const where = buildNestedNorQuery(4);
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeRejectedWith(
        jasmine.objectContaining({
          message: jasmine.stringMatching(/Query condition nesting depth exceeds maximum allowed depth of 3/),
        })
      );
    });

    it('should reject mixed nested operators exceeding depth limit', async () => {
      // $or > $and > $nor > $or = depth 4
      const where = {
        $or: [
          {
            $and: [
              {
                $nor: [
                  { $or: [{ username: 'a' }, { username: 'b' }] },
                ],
              },
            ],
          },
        ],
      };
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeRejectedWith(
        jasmine.objectContaining({
          message: jasmine.stringMatching(/Query condition nesting depth exceeds maximum allowed depth of 3/),
        })
      );
    });

    it('should allow with master key even when exceeding limit', async () => {
      const where = buildNestedOrQuery(4);
      await expectAsync(
        rest.find(config, auth.master(config), '_User', where)
      ).toBeResolved();
    });

    it('should allow with maintenance key even when exceeding limit', async () => {
      const where = buildNestedOrQuery(4);
      await expectAsync(
        rest.find(config, auth.maintenance(config), '_User', where)
      ).toBeResolved();
    });

    it('should allow unlimited when queryDepth is -1', async () => {
      await reconfigureServer({
        requestComplexity: { queryDepth: -1 },
      });
      config = Config.get('test');
      const where = buildNestedOrQuery(15);
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeResolved();
    });
  });

  describe('query depth bypass via field-wrapped operators', () => {
    let config;

    function buildDeepOr(depth) {
      let where = { username: 'test' };
      for (let i = 0; i < depth; i++) {
        where = { $or: [where] };
      }
      return where;
    }

    beforeEach(async () => {
      await reconfigureServer({
        requestComplexity: { queryDepth: 3 },
      });
      config = Config.get('test');
    });

    it('should reject a deeply nested $or wrapped in $elemMatch exceeding depth limit', async () => {
      const where = { username: { $elemMatch: buildDeepOr(4) } };
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeRejectedWith(
        jasmine.objectContaining({
          message: jasmine.stringMatching(/Query condition nesting depth exceeds maximum allowed depth of 3/),
        })
      );
    });

    it('should reject a deeply nested $or wrapped in $not exceeding depth limit', async () => {
      const where = { username: { $not: buildDeepOr(4) } };
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeRejectedWith(
        jasmine.objectContaining({
          message: jasmine.stringMatching(/Query condition nesting depth exceeds maximum allowed depth of 3/),
        })
      );
    });

    it('should reject a deeply nested $or wrapped under a plain field name exceeding depth limit', async () => {
      const where = { metadata: buildDeepOr(4) };
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeRejectedWith(
        jasmine.objectContaining({
          message: jasmine.stringMatching(/Query condition nesting depth exceeds maximum allowed depth of 3/),
        })
      );
    });

    it('should allow field-wrapped logical operators within depth limit', async () => {
      const where = {
        username: {
          $inQuery: {
            className: '_User',
            where: { $or: [{ username: 'a' }, { username: 'b' }] },
          },
        },
      };
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeResolved();
    });

    it('should not count field-level operators that do not nest logical operators toward depth', async () => {
      const where = { username: { $in: ['a', 'b'] } };
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeResolved();
    });

    it('should not exponentially process field-wrapped deeply nested operators when queryDepth is disabled', async () => {
      // With queryDepth disabled, the depth guard does not run; the walk over the
      // nested $or arrays must still be linear (not O(2^n)) so a single small request
      // cannot hang the event loop.
      await reconfigureServer({
        requestComplexity: { queryDepth: -1 },
      });
      config = Config.get('test');
      const where = { username: { $elemMatch: buildDeepOr(26) } };
      const start = Date.now();
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeRejected();
      expect(Date.now() - start).toBeLessThan(5000);
    }, 60000);

    for (const queryDepth of [1, -1]) {
      it(`should reject deeply nested field-level operators without affecting subsequent requests (queryDepth: ${queryDepth})`, async () => {
        await reconfigureServer({
          requestComplexity: { queryDepth },
        });
        const find = whereJson =>
          request({
            method: 'POST',
            url: `${Parse.serverURL}/classes/_User`,
            headers: {
              'X-Parse-Application-Id': Parse.applicationId,
              'X-Parse-REST-API-Key': 'rest',
              'Content-Type': 'application/json',
            },
            body: `{"_method":"GET","where":${whereJson}}`,
          });
        // Raw JSON, as JSON.stringify may exceed the client's call stack
        const depth = 2500;
        const where =
          '{"field":{"$elemMatch":'.repeat(depth) + '{"username":"test"}' + '}}'.repeat(depth);
        await expectAsync(find(where)).toBeRejectedWith(
          jasmine.objectContaining({ status: jasmine.any(Number) })
        );
        const response = await find('{}');
        expect(response.status).toBe(200);
      });
    }
  });

  describe('include limits', () => {
    let config;

    beforeEach(async () => {
      await reconfigureServer({
        requestComplexity: { includeDepth: 3, includeCount: 5 },
      });
      config = Config.get('test');
    });

    it('should allow include within depth limit', async () => {
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', {}, { include: 'a.b.c' })
      ).toBeResolved();
    });

    it('should reject include exceeding depth limit', async () => {
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', {}, { include: 'a.b.c.d' })
      ).toBeRejectedWith(
        jasmine.objectContaining({
          message: jasmine.stringMatching(/Include depth of 4 exceeds maximum allowed depth of 3/),
        })
      );
    });

    it('should allow include count within limit', async () => {
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', {}, { include: 'a,b,c,d,e' })
      ).toBeResolved();
    });

    it('should reject include count exceeding limit', async () => {
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', {}, { include: 'a,b,c,d,e,f' })
      ).toBeRejectedWith(
        jasmine.objectContaining({
          message: jasmine.stringMatching(/Number of include fields \(\d+\) exceeds maximum allowed \(5\)/),
        })
      );
    });

    it('should allow includeAll when within count limit', async () => {
      const schema = new Parse.Schema('IncludeTestClass');
      schema.addPointer('ptr1', '_User');
      schema.addPointer('ptr2', '_User');
      schema.addPointer('ptr3', '_User');
      await schema.save();

      const obj = new Parse.Object('IncludeTestClass');
      await obj.save();

      await expectAsync(
        rest.find(config, auth.nobody(config), 'IncludeTestClass', {}, { includeAll: true })
      ).toBeResolved();
    });

    it('should reject includeAll when exceeding count limit', async () => {
      await reconfigureServer({
        requestComplexity: { includeDepth: 3, includeCount: 2 },
      });
      config = Config.get('test');

      const schema = new Parse.Schema('IncludeTestClass2');
      schema.addPointer('ptr1', '_User');
      schema.addPointer('ptr2', '_User');
      schema.addPointer('ptr3', '_User');
      await schema.save();

      const obj = new Parse.Object('IncludeTestClass2');
      await obj.save();

      await expectAsync(
        rest.find(config, auth.nobody(config), 'IncludeTestClass2', {}, { includeAll: true })
      ).toBeRejectedWith(
        jasmine.objectContaining({
          message: jasmine.stringMatching(/Number of include fields .* exceeds maximum allowed/),
        })
      );
    });

    it('should count shared prefixes of include paths once', async () => {
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', {}, { include: 'a.b.c,a.b.d,a.e' })
      ).toBeResolved();
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', {}, { include: 'a.b.c,a.b.d,a.e,f' })
      ).toBeRejectedWith(
        jasmine.objectContaining({
          code: Parse.Error.INVALID_QUERY,
          message: 'Number of include fields (6) exceeds maximum allowed (5)',
        })
      );
    });

    describe('long include path', () => {
      const segments = 16000;
      const path = Array(segments).fill('a').join('.');
      // A new object per request, as the query changes the options it gets
      const optionsFor = {
        include: () => ({ include: path }),
        keys: () => ({ keys: `${path}.a` }),
        excludeKeys: () => ({ excludeKeys: `${path}.a` }),
      };

      for (const option of Object.keys(optionsFor)) {
        it(`should reject a long path in ${option} exceeding depth limit before expanding it`, async () => {
          const start = Date.now();
          await expectAsync(
            rest.find(config, auth.nobody(config), '_User', {}, optionsFor[option]())
          ).toBeRejectedWith(
            jasmine.objectContaining({
              code: Parse.Error.INVALID_QUERY,
              message: `Include depth of ${segments} exceeds maximum allowed depth of 3`,
            })
          );
          expect(Date.now() - start).toBeLessThan(1000);
        }, 60000);

        it(`should reject a long path in ${option} exceeding count limit before expanding it`, async () => {
          await reconfigureServer({
            requestComplexity: { includeDepth: -1, includeCount: 5 },
          });
          config = Config.get('test');
          const start = Date.now();
          await expectAsync(
            rest.find(config, auth.nobody(config), '_User', {}, optionsFor[option]())
          ).toBeRejectedWith(
            jasmine.objectContaining({
              code: Parse.Error.INVALID_QUERY,
              message: 'Number of include fields (6) exceeds maximum allowed (5)',
            })
          );
          expect(Date.now() - start).toBeLessThan(1000);
        }, 60000);
      }

      it('should reject a long include path in a request body before expanding it', async () => {
        const start = Date.now();
        await expectAsync(
          request({
            method: 'POST',
            url: `${Parse.serverURL}/classes/_User`,
            headers: {
              'X-Parse-Application-Id': Parse.applicationId,
              'X-Parse-REST-API-Key': 'rest',
              'Content-Type': 'application/json',
            },
            body: { _method: 'GET', include: path },
          })
        ).toBeRejectedWith(
          jasmine.objectContaining({
            status: 400,
            data: {
              code: Parse.Error.INVALID_QUERY,
              error: `Include depth of ${segments} exceeds maximum allowed depth of 3`,
            },
          })
        );
        expect(Date.now() - start).toBeLessThan(1000);
      }, 60000);

      it('should reject a long include path of a get request before expanding it', async () => {
        const start = Date.now();
        await expectAsync(
          rest.get(config, auth.nobody(config), '_User', 'abc', { include: path })
        ).toBeRejectedWith(
          jasmine.objectContaining({
            code: Parse.Error.INVALID_QUERY,
            message: `Include depth of ${segments} exceeds maximum allowed depth of 3`,
          })
        );
        expect(Date.now() - start).toBeLessThan(1000);
      }, 60000);
    });

    it('should allow includes with master key even when exceeding limits', async () => {
      await expectAsync(
        rest.find(config, auth.master(config), '_User', {}, { include: 'a.b.c.d' })
      ).toBeResolved();
    });

    it('should allow includes with maintenance key even when exceeding limits', async () => {
      await expectAsync(
        rest.find(config, auth.maintenance(config), '_User', {}, { include: 'a.b.c.d,e,f' })
      ).toBeResolved();
    });

    it('should allow unlimited depth when includeDepth is -1', async () => {
      await reconfigureServer({
        requestComplexity: { includeDepth: -1 },
      });
      config = Config.get('test');
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', {}, { include: 'a.b.c.d.e.f.g' })
      ).toBeResolved();
    });

    it('should allow unlimited count when includeCount is -1', async () => {
      await reconfigureServer({
        requestComplexity: { includeCount: -1 },
      });
      config = Config.get('test');
      const includes = Array.from({ length: 100 }, (_, i) => `field${i}`).join(',');
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', {}, { include: includes })
      ).toBeResolved();
    });
  });

  describe('allowRegex', () => {
    let config;

    beforeEach(async () => {
      await reconfigureServer({
        requestComplexity: { allowRegex: false },
      });
      config = Config.get('test');
    });

    it('should reject $regex query when allowRegex is false (unauthenticated)', async () => {
      const where = { username: { $regex: 'test' } };
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeRejectedWith(
        jasmine.objectContaining({
          message: '$regex operator is not allowed',
        })
      );
    });

    it('should reject $regex query when allowRegex is false (authenticated user)', async () => {
      const user = new Parse.User();
      user.setUsername('testuser');
      user.setPassword('testpass');
      await user.signUp();
      const userAuth = new auth.Auth({
        config,
        isMaster: false,
        user,
      });
      const where = { username: { $regex: 'test' } };
      await expectAsync(
        rest.find(config, userAuth, '_User', where)
      ).toBeRejectedWith(
        jasmine.objectContaining({
          message: '$regex operator is not allowed',
        })
      );
    });

    it('should allow $regex query when allowRegex is false with master key', async () => {
      const where = { username: { $regex: 'test' } };
      await expectAsync(
        rest.find(config, auth.master(config), '_User', where)
      ).toBeResolved();
    });

    it('should allow $regex query when allowRegex is true (default)', async () => {
      await reconfigureServer({
        requestComplexity: { allowRegex: true },
      });
      config = Config.get('test');
      const where = { username: { $regex: 'test' } };
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeResolved();
    });

    it('should reject $regex inside $or when allowRegex is false', async () => {
      const where = {
        $or: [
          { username: { $regex: 'test' } },
          { username: 'exact' },
        ],
      };
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeRejectedWith(
        jasmine.objectContaining({
          message: '$regex operator is not allowed',
        })
      );
    });

    it('should reject $regex inside $and when allowRegex is false', async () => {
      const where = {
        $and: [
          { username: { $regex: 'test' } },
          { username: 'exact' },
        ],
      };
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeRejectedWith(
        jasmine.objectContaining({
          message: '$regex operator is not allowed',
        })
      );
    });

    it('should reject $regex inside $nor when allowRegex is false', async () => {
      const where = {
        $nor: [
          { username: { $regex: 'test' } },
        ],
      };
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeRejectedWith(
        jasmine.objectContaining({
          message: '$regex operator is not allowed',
        })
      );
    });

    it('should allow $regex by default when allowRegex is not configured', async () => {
      await reconfigureServer({});
      config = Config.get('test');
      const where = { username: { $regex: 'test' } };
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeResolved();
    });

    it('should reject empty-string $regex when allowRegex is false', async () => {
      const where = { username: { $regex: '' } };
      await expectAsync(
        rest.find(config, auth.nobody(config), '_User', where)
      ).toBeRejectedWith(
        jasmine.objectContaining({
          message: '$regex operator is not allowed',
        })
      );
    });

    it('should allow $regex with maintenance key when allowRegex is false', async () => {
      const where = { username: { $regex: 'test' } };
      await expectAsync(
        rest.find(config, auth.maintenance(config), '_User', where)
      ).toBeResolved();
    });

    describe('nested in field-level operators', () => {
      beforeEach(async () => {
        // Only one element per object matches the $all prefix pattern (Postgres counts matches)
        const matching = new Parse.Object('TestObject');
        matching.set('tags', ['aaa', 'xyz']);
        matching.set('data', { sub: 'aaa' });
        const other = new Parse.Object('TestObject');
        other.set('tags', ['xyz']);
        await Parse.Object.saveAll([matching, other]);
      });

      const expectRejected = where =>
        expectAsync(rest.find(config, auth.nobody(config), 'TestObject', where)).toBeRejectedWith(
          jasmine.objectContaining({
            code: Parse.Error.INVALID_QUERY,
            message: '$regex operator is not allowed',
          })
        );

      it('should reject $regex nested in $all when allowRegex is false', async () => {
        await expectRejected({ tags: { $all: [{ $regex: '^\\Qa\\E' }] } });
      });

      it('should reject $regex nested in $in when allowRegex is false', async () => {
        await expectRejected({ tags: { $in: [{ $regex: '^a' }] } });
      });

      it('should reject $regex nested in $nin when allowRegex is false', async () => {
        await expectRejected({ tags: { $nin: [{ $regex: '^a' }] } });
      });

      it('should reject $regex nested in $containedBy when allowRegex is false', async () => {
        await expectRejected({ tags: { $containedBy: [{ $regex: 'a' }] } });
      });

      it('should reject $regex nested in a nested array of $in when allowRegex is false', async () => {
        await expectRejected({ tags: { $in: [[{ $regex: '^a' }]] } });
      });

      it('should reject $regex as the value of a comparison operator when allowRegex is false', async () => {
        await expectRejected({ tags: { $eq: { $regex: '^a' } } });
      });

      it('should reject $regex nested in $in on a dotted key when allowRegex is false', async () => {
        await expectRejected({ 'data.sub': { $in: [{ $regex: '^a' }] } });
      });

      it('should reject $regex nested in $in inside $or when allowRegex is false', async () => {
        await expectRejected({ $or: [{ tags: { $in: [{ $regex: '^a' }] } }, { tags: 'none' }] });
      });

      it('should reject $regex nested in $in inside a $inQuery subquery when allowRegex is false', async () => {
        const child = new Parse.Object('TestObject', { tags: ['aaa'] });
        const parent = new Parse.Object('TestObject', { child });
        await parent.save();
        await expectRejected({
          child: {
            $inQuery: {
              className: 'TestObject',
              where: { tags: { $in: [{ $regex: '^a' }] } },
            },
          },
        });
      });

      it('should reject $regex nested below $elemMatch inside $all when allowRegex is false', async () => {
        await expectRejected({ tags: { $all: [{ $elemMatch: { $regex: '^a' } }] } });
      });

      it('should reject $regex nested below two $not operators on objectId when allowRegex is false', async () => {
        await expectRejected({ objectId: { $not: { $not: { $regex: '^a' } } } });
      });

      it('should reject $regex nested below $elemMatch on an ACL key when allowRegex is false', async () => {
        await expectRejected({ _wperm: { $elemMatch: { $not: { $regex: '^z' } } } });
      });

      it('should allow $regex nested in $all when allowRegex is false with master key', async () => {
        const where = { tags: { $all: [{ $regex: '^\\Qa\\E' }] } };
        const response = await rest.find(config, auth.master(config), 'TestObject', where);
        expect(response.results.length).toBe(1);
        expect(response.results[0].tags).toEqual(['aaa', 'xyz']);
      });

      it('should allow $regex nested in $all when allowRegex is true', async () => {
        await reconfigureServer({ requestComplexity: { allowRegex: true } });
        config = Config.get('test');
        const where = { tags: { $all: [{ $regex: '^\\Qa\\E' }] } };
        const response = await rest.find(config, auth.nobody(config), 'TestObject', where);
        expect(response.results.length).toBe(1);
        expect(response.results[0].tags).toEqual(['aaa', 'xyz']);
      });
    });

    describe('LiveQuery', () => {
      beforeEach(async () => {
        await reconfigureServer({
          requestComplexity: { allowRegex: false },
          liveQuery: { classNames: ['TestObject'] },
          startLiveQueryServer: true,
        });
        config = Config.get('test');
      });

      afterEach(async () => {
        const client = await Parse.CoreManager.getLiveQueryController().getDefaultLiveQueryClient();
        if (client) {
          await client.close();
        }
      });

      it('should reject LiveQuery subscription with $regex when allowRegex is false', async () => {
        const query = new Parse.Query('TestObject');
        query.matches('field', /test/);
        await expectAsync(query.subscribe()).toBeRejectedWith(
          jasmine.objectContaining({ code: Parse.Error.INVALID_QUERY })
        );
      });

      it('should reject LiveQuery subscription with $regex inside $or when allowRegex is false', async () => {
        const query = new Parse.Query('TestObject');
        query._where = {
          $or: [
            { field: { $regex: 'test' } },
            { field: 'exact' },
          ],
        };
        await expectAsync(query.subscribe()).toBeRejectedWith(
          jasmine.objectContaining({ code: Parse.Error.INVALID_QUERY })
        );
      });

      it('should reject LiveQuery subscription with $regex nested in $all when allowRegex is false', async () => {
        const query = new Parse.Query('TestObject');
        query.containsAllStartingWith('field', ['test']);
        await expectAsync(query.subscribe()).toBeRejectedWith(
          jasmine.objectContaining({ code: Parse.Error.INVALID_QUERY })
        );
      });

      it('should reject LiveQuery subscription with $regex nested in $in when allowRegex is false', async () => {
        const query = new Parse.Query('TestObject');
        query._where = { field: { $in: [{ $regex: 'test' }] } };
        await expectAsync(query.subscribe()).toBeRejectedWith(
          jasmine.objectContaining({ code: Parse.Error.INVALID_QUERY })
        );
      });

      it('should reject LiveQuery subscription with $regex nested below $elemMatch inside $all when allowRegex is false', async () => {
        const query = new Parse.Query('TestObject');
        query._where = { field: { $all: [{ $elemMatch: { $regex: 'test' } }] } };
        await expectAsync(query.subscribe()).toBeRejectedWith(
          jasmine.objectContaining({ code: Parse.Error.INVALID_QUERY })
        );
      });

      it('should allow LiveQuery subscription without $regex when allowRegex is false', async () => {
        const query = new Parse.Query('TestObject');
        query.equalTo('field', 'test');
        const subscription = await query.subscribe();
        expect(subscription).toBeDefined();
        subscription.unsubscribe();
      });
    });
  });

  describe('allowTextSearch', () => {
    const className = 'TextSearchItem';
    const text = { $text: { $search: { $term: 'coffee' } } };
    let config;

    const expectRejected = (where, authLevel, options = {}, context = '') =>
      expectAsync(rest.find(config, authLevel, className, where, options))
        .withContext(context)
        .toBeRejectedWith(
          jasmine.objectContaining({
            code: Parse.Error.INVALID_QUERY,
            message: '$text operator is not allowed',
          })
        );

    const findSubjects = async authLevel => {
      const response = await rest.find(config, authLevel, className, { subject: text });
      return response.results.map(result => result.subject);
    };

    beforeEach(async () => {
      await reconfigureServer({
        requestComplexity: { allowTextSearch: false },
      });
      config = Config.get('test');
      await new Parse.Object(className, { subject: 'coffee shop' }).save(null, {
        useMasterKey: true,
      });
    });

    afterEach(async () => {
      // Indexes remain after the data cleanup between specs
      if (process.env.PARSE_SERVER_TEST_DB !== 'postgres') {
        await databaseAdapter.dropAllIndexes(className);
      }
    });

    it('should reject $text query when allowTextSearch is false (unauthenticated)', async () => {
      await expectRejected({ subject: text }, auth.nobody(config));
    });

    it('should reject $text query when allowTextSearch is false (authenticated user)', async () => {
      const user = new Parse.User();
      user.setUsername('testuser');
      user.setPassword('testpass');
      await user.signUp();
      const userAuth = new auth.Auth({ config, isMaster: false, user });
      await expectRejected({ subject: text }, userAuth);
    });

    it('should reject $text inside $or, $and and $nor when allowTextSearch is false', async () => {
      for (const op of ['$or', '$and', '$nor']) {
        const where = { [op]: [{ subject: text }, { subject: 'exact' }] };
        await expectRejected(where, auth.nobody(config), {}, op);
      }
    });

    it('should reject a count with $text when allowTextSearch is false', async () => {
      await expectRejected({ subject: text }, auth.nobody(config), { count: 1, limit: 0 });
    });

    it('should reject $text in a $inQuery subquery when allowTextSearch is false', async () => {
      const child = new Parse.Object(className, { subject: 'coffee' });
      await new Parse.Object(className, { child }).save(null, { useMasterKey: true });
      const where = { child: { $inQuery: { className, where: { subject: text } } } };
      await expectRejected(where, auth.nobody(config));
    });

    it('should allow $text query when allowTextSearch is false with master key', async () => {
      expect(await findSubjects(auth.master(config))).toEqual(['coffee shop']);
    });

    it('should allow $text query when allowTextSearch is false with maintenance key', async () => {
      expect(await findSubjects(auth.maintenance(config))).toEqual(['coffee shop']);
    });

    it('should allow $text query when allowTextSearch is true', async () => {
      await reconfigureServer({
        requestComplexity: { allowTextSearch: true },
      });
      config = Config.get('test');
      expect(await findSubjects(auth.nobody(config))).toEqual(['coffee shop']);
    });

    it('should allow $text by default when allowTextSearch is not configured', async () => {
      await reconfigureServer({});
      config = Config.get('test');
      expect(await findSubjects(auth.nobody(config))).toEqual(['coffee shop']);
    });
  });

  describe('allowInclude', () => {
    const className = 'IncludeItem';
    const message = 'Including the objects of pointer fields is not allowed';
    let config;
    let item;

    const expectRejected = (authLevel, options, context = '') =>
      expectAsync(rest.find(config, authLevel, className, {}, options))
        .withContext(context)
        .toBeRejectedWith(jasmine.objectContaining({ code: Parse.Error.INVALID_QUERY, message }));

    const findTargetNames = async authLevel => {
      const response = await rest.find(config, authLevel, className, {}, { include: 'target' });
      return response.results.map(result => result.target.name);
    };

    beforeEach(async () => {
      await reconfigureServer({
        requestComplexity: { allowInclude: false },
      });
      config = Config.get('test');
      const target = new Parse.Object('IncludeTarget', { name: 'target' });
      item = new Parse.Object(className, { target, targets: [target], name: 'item' });
      await item.save(null, { useMasterKey: true });
    });

    it('should reject include when allowInclude is false (unauthenticated)', async () => {
      await expectRejected(auth.nobody(config), { include: 'target' });
    });

    it('should reject include of an array of pointers when allowInclude is false', async () => {
      await expectRejected(auth.nobody(config), { include: 'targets' });
    });

    it('should allow include of a field without pointers when allowInclude is false', async () => {
      // A GraphQL query includes every selected field, also fields that are not pointers
      const options = { include: 'name,missing' };
      const response = await rest.find(config, auth.nobody(config), className, {}, options);
      expect(response.results.map(result => result.name)).toEqual(['item']);
    });

    it('should reject include when allowInclude is false (authenticated user)', async () => {
      const user = new Parse.User();
      user.setUsername('testuser');
      user.setPassword('testpass');
      await user.signUp();
      const userAuth = new auth.Auth({ config, isMaster: false, user });
      await expectRejected(userAuth, { include: 'target' });
    });

    it('should reject including all pointer fields when allowInclude is false', async () => {
      await expectRejected(auth.nobody(config), { include: '*' }, 'include=*');
      await expectRejected(auth.nobody(config), { includeAll: true }, 'includeAll');
    });

    it('should reject dot notation in keys and excludeKeys when allowInclude is false', async () => {
      await expectRejected(auth.nobody(config), { keys: 'target.name' }, 'keys');
      await expectRejected(auth.nobody(config), { excludeKeys: 'target.name' }, 'excludeKeys');
    });

    it('should reject include in a get when allowInclude is false', async () => {
      await expectAsync(
        rest.get(config, auth.nobody(config), className, item.id, { include: 'target' })
      ).toBeRejectedWith(jasmine.objectContaining({ code: Parse.Error.INVALID_QUERY, message }));
    });

    it('should allow keys without dot notation when allowInclude is false', async () => {
      const options = { keys: 'target' };
      const response = await rest.find(config, auth.nobody(config), className, {}, options);
      expect(response.results.map(result => result.target.__type)).toEqual(['Pointer']);
    });

    it('should allow include when allowInclude is false with master key', async () => {
      expect(await findTargetNames(auth.master(config))).toEqual(['target']);
    });

    it('should allow include when allowInclude is false with maintenance key', async () => {
      expect(await findTargetNames(auth.maintenance(config))).toEqual(['target']);
    });

    it('should allow include when allowInclude is true', async () => {
      await reconfigureServer({
        requestComplexity: { allowInclude: true },
      });
      config = Config.get('test');
      expect(await findTargetNames(auth.nobody(config))).toEqual(['target']);
    });

    it('should allow include by default when allowInclude is not configured', async () => {
      await reconfigureServer({});
      config = Config.get('test');
      expect(await findTargetNames(auth.nobody(config))).toEqual(['target']);
    });
  });

  describe('allowSubqueries', () => {
    const className = 'SubqueryItem';
    const targetClassName = 'SubqueryTarget';
    let config;

    // Each subquery matches the item
    const subqueries = () => ({
      $inQuery: {
        target: { $inQuery: { className: targetClassName, where: { name: 'target' } } },
      },
      $notInQuery: {
        target: { $notInQuery: { className: targetClassName, where: { name: 'other' } } },
      },
      $select: {
        name: { $select: { query: { className: targetClassName, where: {} }, key: 'name' } },
      },
      $dontSelect: {
        name: {
          $dontSelect: {
            query: { className: targetClassName, where: { name: 'other' } },
            key: 'name',
          },
        },
      },
    });

    const expectRejected = (operator, where, authLevel, options = {}, context = operator) =>
      expectAsync(rest.find(config, authLevel, className, where, options))
        .withContext(context)
        .toBeRejectedWith(
          jasmine.objectContaining({
            code: Parse.Error.INVALID_QUERY,
            message: `${operator} operator is not allowed`,
          })
        );

    const expectAllowed = async authLevel => {
      for (const [operator, where] of Object.entries(subqueries())) {
        const response = await rest.find(config, authLevel, className, where);
        expect(response.results.map(result => result.name))
          .withContext(operator)
          .toEqual(['target']);
      }
    };

    beforeEach(async () => {
      await reconfigureServer({
        requestComplexity: { allowSubqueries: false },
      });
      config = Config.get('test');
      const target = new Parse.Object(targetClassName, { name: 'target' });
      await new Parse.Object(className, { name: 'target', target }).save(null, {
        useMasterKey: true,
      });
    });

    it('should reject each subquery operator when allowSubqueries is false (unauthenticated)', async () => {
      for (const [operator, where] of Object.entries(subqueries())) {
        await expectRejected(operator, where, auth.nobody(config));
      }
    });

    it('should reject each subquery operator when allowSubqueries is false (authenticated user)', async () => {
      const user = new Parse.User();
      user.setUsername('testuser');
      user.setPassword('testpass');
      await user.signUp();
      const userAuth = new auth.Auth({ config, isMaster: false, user });
      for (const [operator, where] of Object.entries(subqueries())) {
        await expectRejected(operator, where, userAuth);
      }
    });

    it('should reject a subquery inside $or, $and and $nor when allowSubqueries is false', async () => {
      for (const op of ['$or', '$and', '$nor']) {
        const where = { [op]: [subqueries().$inQuery, { name: 'exact' }] };
        await expectRejected('$inQuery', where, auth.nobody(config), {}, op);
      }
    });

    it('should reject a count with a subquery when allowSubqueries is false', async () => {
      await expectRejected('$select', subqueries().$select, auth.nobody(config), {
        count: 1,
        limit: 0,
      });
    });

    it('should allow subqueries when allowSubqueries is false with master key', async () => {
      await expectAllowed(auth.master(config));
    });

    it('should allow subqueries when allowSubqueries is false with maintenance key', async () => {
      await expectAllowed(auth.maintenance(config));
    });

    it('should allow subqueries when allowSubqueries is true', async () => {
      await reconfigureServer({
        requestComplexity: { allowSubqueries: true },
      });
      config = Config.get('test');
      await expectAllowed(auth.nobody(config));
    });

    it('should allow subqueries by default when allowSubqueries is not configured', async () => {
      await reconfigureServer({});
      config = Config.get('test');
      await expectAllowed(auth.nobody(config));
    });
  });

  describe('allowRelatedTo', () => {
    const className = 'RelatedItem';
    const ownerClassName = 'RelationOwner';
    let config;
    let item;
    let owner;

    const relatedTo = (objectId = owner.id) => ({
      $relatedTo: {
        object: { __type: 'Pointer', className: ownerClassName, objectId },
        key: 'items',
      },
    });

    const expectRejected = (where, authLevel, options = {}, queriedClassName = className) =>
      expectAsync(rest.find(config, authLevel, queriedClassName, where, options))
        .withContext(JSON.stringify(where))
        .toBeRejectedWith(
          jasmine.objectContaining({
            code: Parse.Error.INVALID_QUERY,
            message: '$relatedTo operator is not allowed',
          })
        );

    const findNames = async (authLevel, where = relatedTo(), queriedClassName = className) => {
      const response = await rest.find(config, authLevel, queriedClassName, where);
      return response.results.map(result => result.name);
    };

    beforeEach(async () => {
      await reconfigureServer({
        requestComplexity: { allowRelatedTo: false },
      });
      config = Config.get('test');
      item = new Parse.Object(className, { name: 'related' });
      const other = new Parse.Object(className, { name: 'other' });
      await Parse.Object.saveAll([item, other], { useMasterKey: true });
      owner = new Parse.Object(ownerClassName, { name: 'owner' });
      owner.relation('items').add(item);
      await owner.save(null, { useMasterKey: true });
    });

    it('should reject $relatedTo when allowRelatedTo is false (unauthenticated)', async () => {
      await expectRejected(relatedTo(), auth.nobody(config));
    });

    it('should reject $relatedTo when allowRelatedTo is false (authenticated user)', async () => {
      const user = new Parse.User();
      user.setUsername('testuser');
      user.setPassword('testpass');
      await user.signUp();
      const userAuth = new auth.Auth({ config, isMaster: false, user });
      await expectRejected(relatedTo(), userAuth);
    });

    it('should reject $relatedTo inside $or, $and and $nor when allowRelatedTo is false', async () => {
      for (const op of ['$or', '$and', '$nor']) {
        await expectRejected({ [op]: [{ name: 'exact' }, relatedTo()] }, auth.nobody(config));
        await expectRejected({ $and: [{ [op]: [relatedTo()] }] }, auth.nobody(config));
      }
    });

    it('should reject a count with $relatedTo when allowRelatedTo is false', async () => {
      await expectRejected(relatedTo(), auth.nobody(config), { count: 1, limit: 0 });
    });

    it('should reject $relatedTo in a subquery when allowRelatedTo is false', async () => {
      await new Parse.Object('RelatedItemHolder', { item }).save(null, { useMasterKey: true });
      const where = { item: { $inQuery: { className, where: relatedTo() } } };
      await expectRejected(where, auth.nobody(config), {}, 'RelatedItemHolder');
    });

    it('should reject $relatedTo in a query redirected to the target class when allowRelatedTo is false', async () => {
      const options = { redirectClassNameForKey: 'items' };
      await expectRejected(relatedTo(), auth.nobody(config), options, ownerClassName);
    });

    it('should reject $relatedTo that a beforeFind trigger adds when allowRelatedTo is false', async () => {
      Parse.Cloud.beforeFind(className, () => owner.relation('items').query());
      await expectRejected({}, auth.nobody(config));
      expect(await findNames(auth.master(config), {})).toEqual(['related']);
    });

    it('should reject $relatedTo for an object that does not exist when allowRelatedTo is false', async () => {
      await expectRejected(relatedTo('doesNotExist'), auth.nobody(config));
    });

    it('should allow a query without $relatedTo on a relation field when allowRelatedTo is false', async () => {
      const where = { items: item.toPointer() };
      expect(await findNames(auth.nobody(config), where, ownerClassName)).toEqual(['owner']);
    });

    it('should allow $relatedTo when allowRelatedTo is false with master key', async () => {
      expect(await findNames(auth.master(config))).toEqual(['related']);
    });

    it('should allow $relatedTo when allowRelatedTo is false with maintenance key', async () => {
      expect(await findNames(auth.maintenance(config))).toEqual(['related']);
    });

    it('should allow $relatedTo when allowRelatedTo is true', async () => {
      await reconfigureServer({
        requestComplexity: { allowRelatedTo: true },
      });
      config = Config.get('test');
      expect(await findNames(auth.nobody(config))).toEqual(['related']);
    });

    it('should allow $relatedTo by default when allowRelatedTo is not configured', async () => {
      await reconfigureServer({});
      config = Config.get('test');
      expect(await findNames(auth.nobody(config))).toEqual(['related']);
    });

    describe('GraphQL', () => {
      const graphQL = async (query, headers = {}) => {
        const response = await fetch('http://localhost:8378/graphql', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Parse-Application-Id': 'test',
            'X-Parse-Javascript-Key': 'test',
            ...headers,
          },
          body: JSON.stringify({ query }),
        });
        return response.json();
      };

      const expectNotAllowed = response =>
        expect(response.errors?.map(error => error.message)).toEqual([
          '$relatedTo operator is not allowed',
        ]);

      beforeEach(async () => {
        await reconfigureServer({
          mountGraphQL: true,
          requestComplexity: { allowRelatedTo: false },
        });
      });

      it('should reject a selection of a relation field when allowRelatedTo is false', async () => {
        const query = selection => `{ relationOwners { edges { node { name ${selection} } } } }`;
        expectNotAllowed(await graphQL(query('items { edges { node { name } } }')));
        expectNotAllowed(await graphQL(query('items { count }')));
        const response = await graphQL(query(''));
        expect(response.errors).toBeUndefined();
        expect(response.data.relationOwners.edges.map(edge => edge.node.name)).toEqual(['owner']);
      });

      it('should run a mutation before rejecting a relation field in its payload when allowRelatedTo is false', async () => {
        const mutate = (name, input) =>
          graphQL(
            `mutation { ${name}(input: ${input}) { relationOwner { items { edges { node { name } } } } } }`
          );
        const findOwnerNames = async () => {
          const query = new Parse.Query(ownerClassName).ascending('name');
          const owners = await query.find({ useMasterKey: true });
          return owners.map(object => object.get('name'));
        };
        expectNotAllowed(await mutate('createRelationOwner', '{ fields: { name: "created" } }'));
        expect(await findOwnerNames()).toEqual(['created', 'owner']);
        const updateInput = `{ id: "${owner.id}", fields: { name: "updated" } }`;
        expectNotAllowed(await mutate('updateRelationOwner', updateInput));
        expect(await findOwnerNames()).toEqual(['created', 'updated']);
        expectNotAllowed(await mutate('deleteRelationOwner', `{ id: "${owner.id}" }`));
        expect(await findOwnerNames()).toEqual(['created']);
      });

      it('should allow a selection of a relation field when allowRelatedTo is false with master key', async () => {
        const response = await graphQL(
          '{ relationOwners { edges { node { items { edges { node { name } } } } } } }',
          { 'X-Parse-Master-Key': 'test' }
        );
        expect(response.errors).toBeUndefined();
        const items = response.data.relationOwners.edges[0].node.items;
        expect(items.edges.map(edge => edge.node.name)).toEqual(['related']);
      });
    });
  });

  describe('subquery result limit', () => {
    let config;
    const totalObjects = 5;
    const resultLimit = 3;

    beforeEach(async () => {
      await reconfigureServer({
        requestComplexity: { subqueryLimit: resultLimit },
      });
      config = Config.get('test');
      // Create target objects
      const targets = [];
      for (let i = 0; i < totalObjects; i++) {
        const obj = new Parse.Object('Target');
        obj.set('value', `v${i}`);
        targets.push(obj);
      }
      await Parse.Object.saveAll(targets);
      // Create source objects, each pointing to a target
      const sources = [];
      for (let i = 0; i < totalObjects; i++) {
        const obj = new Parse.Object('Source');
        obj.set('ref', targets[i]);
        obj.set('value', targets[i].get('value'));
        sources.push(obj);
      }
      await Parse.Object.saveAll(sources);
    });

    it('should limit $inQuery subquery results', async () => {
      const where = {
        ref: {
          $inQuery: { className: 'Target', where: {} },
        },
      };
      const result = await rest.find(config, auth.nobody(config), 'Source', where);
      expect(result.results.length).toBe(resultLimit);
    });

    it('should limit $notInQuery subquery results', async () => {
      const where = {
        ref: {
          $notInQuery: { className: 'Target', where: {} },
        },
      };
      const result = await rest.find(config, auth.nobody(config), 'Source', where);
      // With limit, only `resultLimit` targets are excluded, so (totalObjects - resultLimit) sources remain
      expect(result.results.length).toBe(totalObjects - resultLimit);
    });

    it('should limit $select subquery results', async () => {
      const where = {
        value: {
          $select: { query: { className: 'Target', where: {} }, key: 'value' },
        },
      };
      const result = await rest.find(config, auth.nobody(config), 'Source', where);
      expect(result.results.length).toBe(resultLimit);
    });

    it('should limit $dontSelect subquery results', async () => {
      const where = {
        value: {
          $dontSelect: { query: { className: 'Target', where: {} }, key: 'value' },
        },
      };
      const result = await rest.find(config, auth.nobody(config), 'Source', where);
      expect(result.results.length).toBe(totalObjects - resultLimit);
    });

    it('should allow unlimited subquery results with master key', async () => {
      const where = {
        ref: {
          $inQuery: { className: 'Target', where: {} },
        },
      };
      const result = await rest.find(config, auth.master(config), 'Source', where);
      expect(result.results.length).toBe(totalObjects);
    });

    it('should allow unlimited subquery results with maintenance key', async () => {
      const where = {
        ref: {
          $inQuery: { className: 'Target', where: {} },
        },
      };
      const result = await rest.find(config, auth.maintenance(config), 'Source', where);
      expect(result.results.length).toBe(totalObjects);
    });

    it('should allow unlimited subquery results when subqueryLimit is -1', async () => {
      await reconfigureServer({
        requestComplexity: { subqueryLimit: -1 },
      });
      config = Config.get('test');
      const where = {
        ref: {
          $inQuery: { className: 'Target', where: {} },
        },
      };
      const result = await rest.find(config, auth.nobody(config), 'Source', where);
      expect(result.results.length).toBe(totalObjects);
    });

    it('should include subqueryLimit in config defaults', async () => {
      await reconfigureServer({});
      config = Config.get('test');
      expect(config.requestComplexity.subqueryLimit).toBe(-1);
    });

    it('should accept subqueryLimit in config validation', async () => {
      await expectAsync(
        reconfigureServer({
          requestComplexity: { subqueryLimit: 100 },
        })
      ).toBeResolved();
    });
  });

  describe('data limits', () => {
    let config;
    const configure = async requestComplexity => {
      await reconfigureServer({ requestComplexity });
      config = Config.get('test');
    };
    const create = async (data, as = auth.nobody(config)) => rest.create(config, as, 'Item', data);
    const tooLarge = message =>
      jasmine.objectContaining({ code: Parse.Error.OBJECT_TOO_LARGE, message });
    // A value inside the given number of arrays or objects
    const inArrays = levels => Array.from({ length: levels }).reduce(value => [value], 1);
    const inObjects = levels => Array.from({ length: levels }).reduce(value => ({ a: value }), 1);

    describe('dataDepth', () => {
      const message = 'Data nesting depth exceeds maximum allowed depth of 3';

      beforeEach(() => configure({ dataDepth: 3 }));

      it('should allow data that is nested as deep as the limit', async () => {
        await expectAsync(create({ list: inArrays(2) })).toBeResolved();
        await expectAsync(create({ map: inObjects(2) })).toBeResolved();
      });

      it('should reject data that is nested deeper than the limit', async () => {
        await expectAsync(create({ list: inArrays(3) })).toBeRejectedWith(tooLarge(message));
        await expectAsync(create({ map: inObjects(3) })).toBeRejectedWith(tooLarge(message));
      });

      it('should count the object and the array of an operation as levels', async () => {
        await expectAsync(create({ list: { __op: 'Add', objects: [1] } })).toBeResolved();
        await expectAsync(create({ list: { __op: 'Add', objects: [[1]] } })).toBeRejectedWith(
          tooLarge(message)
        );
      });
    });

    describe('dataArrayLength', () => {
      const message = 'Number of array elements (4) exceeds maximum allowed (3)';

      beforeEach(() => configure({ dataArrayLength: 3 }));

      it('should allow an array as long as the limit', async () => {
        await expectAsync(create({ list: [1, 2, 3] })).toBeResolved();
      });

      it('should reject an array longer than the limit', async () => {
        await expectAsync(create({ list: [1, 2, 3, 4] })).toBeRejectedWith(tooLarge(message));
        await expectAsync(create({ map: { a: [1, 2, 3, 4] } })).toBeRejectedWith(tooLarge(message));
      });

      for (const op of ['Add', 'AddUnique', 'Remove']) {
        it(`should reject the values of the operation ${op} beyond the limit`, async () => {
          await expectAsync(
            create({ list: { __op: op, objects: [1, 2, 3, 4] } })
          ).toBeRejectedWith(tooLarge(message));
        });
      }
    });

    describe('dataObjectKeys', () => {
      const message = 'Number of object keys (4) exceeds maximum allowed (3)';

      beforeEach(() => configure({ dataObjectKeys: 3 }));

      it('should allow an object with as many keys as the limit', async () => {
        await expectAsync(create({ a: 1, b: 2, map: { a: 1, b: 2, c: 3 } })).toBeResolved();
      });

      it('should reject an object with more keys than the limit', async () => {
        await expectAsync(create({ a: 1, b: 2, c: 3, d: 4 })).toBeRejectedWith(tooLarge(message));
        await expectAsync(create({ map: { a: 1, b: 2, c: 3, d: 4 } })).toBeRejectedWith(
          tooLarge(message)
        );
      });
    });

    describe('dataEntries', () => {
      const message = 'Number of keys and array elements exceeds maximum allowed (5)';

      beforeEach(() => configure({ dataEntries: 5 }));

      it('should allow data with as many keys and array elements as the limit', async () => {
        await expectAsync(create({ a: 1, list: [1, 2, 3] })).toBeResolved();
      });

      it('should reject data with more keys and array elements than the limit', async () => {
        await expectAsync(create({ a: 1, list: [1, 2, 3, 4] })).toBeRejectedWith(tooLarge(message));
      });

      it('should count the keys and array elements of all levels', async () => {
        await expectAsync(create({ map: inObjects(5) })).toBeRejectedWith(tooLarge(message));
        await expectAsync(create({ list: inArrays(5) })).toBeRejectedWith(tooLarge(message));
      });
    });

    describe('all limits', () => {
      const data = () => ({ a: 1, b: 2, list: [[1, 2], [3, 4]] });

      beforeEach(() =>
        configure({ dataDepth: 1, dataArrayLength: 1, dataObjectKeys: 1, dataEntries: 1 })
      );

      it('should reject an update of an object', async () => {
        const { response } = await create({}, auth.master(config));
        await expectAsync(
          rest.update(config, auth.nobody(config), 'Item', { objectId: response.objectId }, data())
        ).toBeRejectedWith(jasmine.objectContaining({ code: Parse.Error.OBJECT_TOO_LARGE }));
      });

      it('should not store an object whose data is rejected', async () => {
        await expectAsync(create(data())).toBeRejectedWith(
          jasmine.objectContaining({ code: Parse.Error.OBJECT_TOO_LARGE })
        );
        await expectAsync(new Parse.Query('Item').find({ useMasterKey: true })).toBeResolvedTo([]);
      });

      it('should allow any data with master key', async () => {
        await expectAsync(create(data(), auth.master(config))).toBeResolved();
      });

      it('should allow any data with maintenance key', async () => {
        await expectAsync(create(data(), auth.maintenance(config))).toBeResolved();
      });

      it('should allow any data when the limits are -1', async () => {
        await configure({ dataDepth: -1, dataArrayLength: -1, dataObjectKeys: -1, dataEntries: -1 });
        await expectAsync(create(data())).toBeResolved();
      });

      it('should allow any data when the limits are not set', async () => {
        await configure({});
        await expectAsync(create(data())).toBeResolved();
      });

      it('should end the check of data that contains itself at once', async () => {
        await configure({ dataObjectKeys: 1000 });
        const RestWrite = require('../lib/RestWrite');
        const object = {};
        object.self = object;
        const list = [];
        for (let i = 0; i < 1000; i++) {
          list.push(list);
        }
        // Arrays that all hold each other
        const lists = Array.from({ length: 12 }, () => []);
        for (const one of lists) {
          one.push(...lists.filter(other => other !== one));
        }
        const start = Date.now();
        for (const data of [object, { list }, { lists }]) {
          expect(() => new RestWrite(config, auth.nobody(config), 'Item', null, data)).not.toThrow();
        }
        expect(Date.now() - start).toBeLessThan(1000);
      });

      it('should reject data beside a value that is nested deeper than the check enters', async () => {
        await configure({ dataArrayLength: 3 });
        const deep = () => JSON.parse('['.repeat(100001) + ']'.repeat(100001));
        const message = 'Number of array elements (4) exceeds maximum allowed (3)';
        await expectAsync(create({ list: [1, 2, 3, 4], deep: deep() })).toBeRejectedWith(
          tooLarge(message)
        );
        await expectAsync(create({ deep: deep(), list: [1, 2, 3, 4] })).toBeRejectedWith(
          tooLarge(message)
        );
      });

      it('should reject the data before it is copied', async () => {
        await configure({ dataArrayLength: 3 });
        // A function cannot be copied, so that the copy would fail with another error
        await expectAsync(create({ list: [1, 2, 3, 4], fn: () => {} })).toBeRejectedWith(
          tooLarge('Number of array elements (4) exceeds maximum allowed (3)')
        );
      });
    });
  });
});
