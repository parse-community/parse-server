const t = require('@babel/types');
const { mapperFor } = require('../resources/buildConfigDefinitions');

describe('buildConfigDefinitions', () => {
  describe('mapperFor', () => {
    it('should return objectParser for ObjectTypeAnnotation', () => {
      const mockElement = {
        type: 'ObjectTypeAnnotation',
      };

      const result = mapperFor(mockElement, t);

      expect(t.isMemberExpression(result)).toBe(true);
      expect(result.object.name).toBe('parsers');
      expect(result.property.name).toBe('objectParser');
    });

    it('should return objectParser for AnyTypeAnnotation', () => {
      const mockElement = {
        type: 'AnyTypeAnnotation',
      };

      const result = mapperFor(mockElement, t);

      expect(t.isMemberExpression(result)).toBe(true);
      expect(result.object.name).toBe('parsers');
      expect(result.property.name).toBe('objectParser');
    });

    it('should return arrayParser for ArrayTypeAnnotation', () => {
      const mockElement = {
        type: 'ArrayTypeAnnotation',
      };

      const result = mapperFor(mockElement, t);

      expect(t.isMemberExpression(result)).toBe(true);
      expect(result.object.name).toBe('parsers');
      expect(result.property.name).toBe('arrayParser');
    });

    it('should return booleanParser for BooleanTypeAnnotation', () => {
      const mockElement = {
        type: 'BooleanTypeAnnotation',
      };

      const result = mapperFor(mockElement, t);

      expect(t.isMemberExpression(result)).toBe(true);
      expect(result.object.name).toBe('parsers');
      expect(result.property.name).toBe('booleanParser');
    });

    it('should return numberParser call expression for NumberTypeAnnotation', () => {
      const mockElement = {
        type: 'NumberTypeAnnotation',
        name: 'testNumber',
      };

      const result = mapperFor(mockElement, t);

      expect(t.isCallExpression(result)).toBe(true);
      expect(result.callee.property.name).toBe('numberParser');
      expect(result.arguments[0].value).toBe('testNumber');
    });

    it('should return moduleOrObjectParser for Adapter GenericTypeAnnotation', () => {
      const mockElement = {
        type: 'GenericTypeAnnotation',
        typeAnnotation: {
          id: {
            name: 'Adapter',
          },
        },
      };

      const result = mapperFor(mockElement, t);

      expect(t.isMemberExpression(result)).toBe(true);
      expect(result.object.name).toBe('parsers');
      expect(result.property.name).toBe('moduleOrObjectParser');
    });

    it('should return numberOrBoolParser call expression for NumberOrBoolean GenericTypeAnnotation', () => {
      const mockElement = {
        type: 'GenericTypeAnnotation',
        name: 'cluster',
        typeAnnotation: {
          id: {
            name: 'NumberOrBoolean',
          },
        },
      };

      const result = mapperFor(mockElement, t);

      expect(t.isCallExpression(result)).toBe(true);
      expect(result.callee.property.name).toBe('numberOrBoolParser');
      expect(result.arguments[0].value).toBe('cluster');
    });

    it('should return numberOrStringParser call expression for NumberOrString GenericTypeAnnotation', () => {
      const mockElement = {
        type: 'GenericTypeAnnotation',
        name: 'testString',
        typeAnnotation: {
          id: {
            name: 'NumberOrString',
          },
        },
      };

      const result = mapperFor(mockElement, t);

      expect(t.isCallExpression(result)).toBe(true);
      expect(result.callee.property.name).toBe('numberOrStringParser');
      expect(result.arguments[0].value).toBe('testString');
    });

    it('should return arrayParser for StringOrStringArray GenericTypeAnnotation', () => {
      const mockElement = {
        type: 'GenericTypeAnnotation',
        typeAnnotation: {
          id: {
            name: 'StringOrStringArray',
          },
        },
      };

      const result = mapperFor(mockElement, t);

      expect(t.isMemberExpression(result)).toBe(true);
      expect(result.object.name).toBe('parsers');
      expect(result.property.name).toBe('arrayParser');
    });

    it('should return booleanOrFunctionParser for UnionTypeAnnotation containing boolean (nullable)', () => {
      const mockElement = {
        type: 'UnionTypeAnnotation',
        typeAnnotation: {
          types: [
            { type: 'BooleanTypeAnnotation' },
            { type: 'FunctionTypeAnnotation' },
          ],
        },
      };

      const result = mapperFor(mockElement, t);

      expect(t.isMemberExpression(result)).toBe(true);
      expect(result.object.name).toBe('parsers');
      expect(result.property.name).toBe('booleanOrFunctionParser');
    });

    it('should return booleanOrFunctionParser for UnionTypeAnnotation containing boolean (non-nullable)', () => {
      const mockElement = {
        type: 'UnionTypeAnnotation',
        types: [
          { type: 'BooleanTypeAnnotation' },
          { type: 'FunctionTypeAnnotation' },
        ],
      };

      const result = mapperFor(mockElement, t);

      expect(t.isMemberExpression(result)).toBe(true);
      expect(result.object.name).toBe('parsers');
      expect(result.property.name).toBe('booleanOrFunctionParser');
    });

    it('should return undefined for UnionTypeAnnotation without boolean', () => {
      const mockElement = {
        type: 'UnionTypeAnnotation',
        typeAnnotation: {
          types: [
            { type: 'StringTypeAnnotation' },
            { type: 'NumberTypeAnnotation' },
          ],
        },
      };

      const result = mapperFor(mockElement, t);

      expect(result).toBeUndefined();
    });

    it('should return undefined for UnionTypeAnnotation with boolean but without function', () => {
      const mockElement = {
        type: 'UnionTypeAnnotation',
        typeAnnotation: {
          types: [
            { type: 'BooleanTypeAnnotation' },
            { type: 'VoidTypeAnnotation' },
          ],
        },
      };

      const result = mapperFor(mockElement, t);

      expect(result).toBeUndefined();
    });

    it('should return objectParser for unknown GenericTypeAnnotation', () => {
      const mockElement = {
        type: 'GenericTypeAnnotation',
        typeAnnotation: {
          id: {
            name: 'UnknownType',
          },
        },
      };

      const result = mapperFor(mockElement, t);

      expect(t.isMemberExpression(result)).toBe(true);
      expect(result.object.name).toBe('parsers');
      expect(result.property.name).toBe('objectParser');
    });
  });

  describe('generated definitions', () => {
    it('should use the declared default for an option of type any', () => {
      const { ParseServerOptions } = require('../src/Options/Definitions');
      expect(ParseServerOptions.trustProxy.default).toBe(false);
    });
  });
});
