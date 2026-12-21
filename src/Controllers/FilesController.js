// FilesController.js
import { randomHexString } from '../cryptoUtils';
import AdaptableController from './AdaptableController';
import { validateFilename, FilesAdapter } from '../Adapters/Files/FilesAdapter';
const Parse = require('parse/node').Parse;
const Utils = require('../Utils');

const legacyFilesRegex = new RegExp(
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}-.*'
);

export class FilesController extends AdaptableController {
  getFileData(config, filename) {
    return this.adapter.getFileData(filename);
  }

  async createFile(config, filename, data, contentType, options) {
    const extname = Utils.getFileExtension(filename);
    const hasExtension = extname.length > 0;
    const mime = (await import('mime')).default
    if (!hasExtension && contentType && mime.getExtension(contentType)) {
      // Avoid producing a doubled dot when the filename already ends in one
      const separator = filename.endsWith('.') ? '' : '.';
      filename = filename + separator + mime.getExtension(contentType);
    } else if (hasExtension) {
      contentType = mime.getType(filename) || contentType;
    }

    if (!this.options.preserveFileName) {
      filename = randomHexString(32) + '_' + filename;
    }

    // Prepend directory if provided
    if (options && options.directory) {
      filename = options.directory + '/' + filename;
      delete options.directory;
    }

    // Fallback: buffer stream for adapters that don't support streaming
    if (typeof data?.pipe === 'function' && !this.adapter.supportsStreaming) {
      data = await new Promise((resolve, reject) => {
        const chunks = [];
        data.on('data', chunk => chunks.push(chunk));
        data.on('end', () => resolve(Buffer.concat(chunks)));
        data.on('error', reject);
      });
    }

    const location = await this.adapter.getFileLocation(config, filename);
    await this.adapter.createFile(filename, data, contentType, options);
    return {
      url: location,
      name: filename,
    }
  }

  deleteFile(config, filename) {
    return this.adapter.deleteFile(filename);
  }

  getMetadata(filename) {
    if (typeof this.adapter.getMetadata === 'function') {
      return this.adapter.getMetadata(filename);
    }
    return Promise.resolve({});
  }

  /**
   * Find file references in REST-format object, including nested objects and
   * arrays, and adds the url key with the current mount point and app id.
   * Object may be a single object or list of REST-format objects.
   */
  async expandFilesInObject(config, object) {
    // Collect the file references synchronously, so that values which are not
    // files don't cost a promise each; only the expansion itself is async.
    const files = new Set();
    const collect = value => {
      if (Array.isArray(value)) {
        for (const item of value) {
          collect(item);
        }
        return;
      }
      if (!value || typeof value !== 'object') {
        return;
      }
      if (value['__type'] === 'File') {
        files.add(value);
        return;
      }
      for (const key in value) {
        collect(value[key]);
      }
    };
    collect(object);
    if (files.size === 0) {
      return;
    }
    await Promise.all(Array.from(files, file => this.expandFile(config, file)));
  }

  async expandFile(config, fileObject) {
    const filename = fileObject['name'];
    if (fileObject['url'] || typeof filename !== 'string') {
      return;
    }
    // all filenames starting with "tfss-" should be from files.parsetfss.com
    // all filenames starting with a "-" seperated UUID should be from files.parse.com
    // all other filenames have been migrated or created from Parse Server
    if (config.fileKey === undefined) {
      fileObject['url'] = await this.adapter.getFileLocation(config, filename);
    } else {
      if (filename.indexOf('tfss-') === 0) {
        fileObject['url'] =
          'http://files.parsetfss.com/' + config.fileKey + '/' + encodeURIComponent(filename);
      } else if (legacyFilesRegex.test(filename)) {
        fileObject['url'] =
          'http://files.parse.com/' + config.fileKey + '/' + encodeURIComponent(filename);
      } else {
        fileObject['url'] = await this.adapter.getFileLocation(config, filename);
      }
    }
  }

  expectedAdapterType() {
    return FilesAdapter;
  }

  handleFileStream(config, filename, req, res, contentType) {
    return this.adapter.handleFileStream(filename, req, res, contentType);
  }

  validateFilename(filename) {
    if (typeof this.adapter.validateFilename === 'function') {
      const error = this.adapter.validateFilename(filename);
      if (typeof error !== 'string') {
        return error;
      }
      return new Parse.Error(Parse.Error.INVALID_FILE_NAME, error);
    }
    return validateFilename(filename);
  }
}

export default FilesController;
