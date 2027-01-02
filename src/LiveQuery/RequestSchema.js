const general = {
  title: 'General request schema',
  type: 'object',
  properties: {
    op: {
      type: 'string',
      enum: ['connect', 'subscribe', 'unsubscribe', 'update', 'query'],
    },
  },
  required: ['op'],
};

const connect = {
  title: 'Connect operation schema',
  type: 'object',
  properties: {
    op: 'connect',
    applicationId: {
      type: 'string',
    },
    javascriptKey: {
      type: 'string',
    },
    masterKey: {
      type: 'string',
    },
    clientKey: {
      type: 'string',
    },
    windowsKey: {
      type: 'string',
    },
    restAPIKey: {
      type: 'string',
    },
    sessionToken: {
      type: 'string',
    },
    installationId: {
      type: 'string',
    },
  },
  required: ['op', 'applicationId'],
  additionalProperties: false,
};

const subscribe = {
  title: 'Subscribe operation schema',
  type: 'object',
  properties: {
    op: 'subscribe',
    requestId: {
      type: 'number',
    },
    query: {
      title: 'Query field schema',
      type: 'object',
      properties: {
        className: {
          type: 'string',
        },
        where: {
          type: 'object',
        },
        keys: {
          type: 'array',
          items: {
            type: 'string',
          },
          minItems: 1,
          maxItems: 1000000,
        },
        watch: {
          type: 'array',
          items: {
            type: 'string',
          },
          minItems: 1,
          maxItems: 1000000,
        },
      },
      required: ['where', 'className'],
      additionalProperties: false,
    },
    sessionToken: {
      type: 'string',
    },
  },
  required: ['op', 'requestId', 'query'],
  additionalProperties: false,
};

const update = {
  title: 'Update operation schema',
  type: 'object',
  properties: {
    op: 'update',
    requestId: {
      type: 'number',
    },
    query: {
      title: 'Query field schema',
      type: 'object',
      properties: {
        className: {
          type: 'string',
        },
        where: {
          type: 'object',
        },
        keys: {
          type: 'array',
          items: {
            type: 'string',
          },
          minItems: 1,
          maxItems: 1000000,
        },
        watch: {
          type: 'array',
          items: {
            type: 'string',
          },
          minItems: 1,
          maxItems: 1000000,
        },
      },
      required: ['where', 'className'],
      additionalProperties: false,
    },
    sessionToken: {
      type: 'string',
    },
  },
  required: ['op', 'requestId', 'query'],
  additionalProperties: false,
};

const unsubscribe = {
  title: 'Unsubscribe operation schema',
  type: 'object',
  properties: {
    op: 'unsubscribe',
    requestId: {
      type: 'number',
    },
  },
  required: ['op', 'requestId'],
  additionalProperties: false,
};

const query = {
  title: 'Query operation schema',
  type: 'object',
  properties: {
    op: 'query',
    requestId: {
      type: 'number',
    },
  },
  required: ['op', 'requestId'],
  additionalProperties: false,
};

const RequestSchema = {
  general: general,
  connect: connect,
  subscribe: subscribe,
  update: update,
  unsubscribe: unsubscribe,
  query: query,
};

/**
 * Returns the validation error of a `keys` or `watch` list of a query that contains an
 * item more than once, or `undefined`. The schemas do not use the keyword `uniqueItems`
 * for this, as it compares every pair of items, which blocks the event loop for a long
 * list. A map of the first index of each item finds the same pair of indices in one pass:
 * the first item that occurs again, and its next occurrence. `maxItems` keeps the map
 * below its size limit.
 */
export function uniqueItemsError(query) {
  for (const field of ['keys', 'watch']) {
    const list = query?.[field];
    if (!Array.isArray(list)) {
      continue;
    }
    const firstIndex = new Map();
    let pair;
    list.forEach((item, index) => {
      const first = firstIndex.get(item);
      if (first === undefined) {
        firstIndex.set(item, index);
      } else if (!pair || first < pair[0]) {
        pair = [first, index];
      }
    });
    if (pair) {
      return `Array items are not unique (indices ${pair[0]} and ${pair[1]})`;
    }
  }
}

export default RequestSchema;
