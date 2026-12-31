var toString = Object.prototype.toString;
var hasOwnProperty = Object.prototype.hasOwnProperty;

/**
 * Determines whether two objects represent the same primitive, special Parse
 * type, or full Parse Object.
 * `keyCounts` keeps the key counts of the objects of `b` when many values are
 * compared with the same `b`.
 */
function equalObjects(a, b, keyCounts) {
  if (typeof a !== typeof b) {
    return false;
  }
  if (typeof a !== 'object' || a === null || b === null) {
    return a === b;
  }
  if (a === b) {
    return true;
  }
  if (toString.call(a) === '[object Date]') {
    if (toString.call(b) === '[object Date]') {
      return +a === +b;
    }
    return false;
  }
  if (Array.isArray(a)) {
    if (Array.isArray(b)) {
      if (a.length !== b.length) {
        return false;
      }
      for (var i = 0; i < a.length; i++) {
        if (!equalObjects(a[i], b[i], keyCounts)) {
          return false;
        }
      }
      return true;
    }
    return false;
  }
  if (Object.keys(a).length !== countKeys(b, keyCounts)) {
    return false;
  }
  for (var key in a) {
    // Own values only, not getters of a decoded SDK object
    if (!equalObjects(a[key], hasOwnProperty.call(b, key) ? b[key] : undefined, keyCounts)) {
      return false;
    }
  }
  return true;
}

// Number of keys of an object, counted once per `keyCounts`
function countKeys(object, keyCounts) {
  if (!keyCounts) {
    return Object.keys(object).length;
  }
  let count = keyCounts.get(object);
  if (count === undefined) {
    count = Object.keys(object).length;
    keyCounts.set(object, count);
  }
  return count;
}

module.exports = equalObjects;
