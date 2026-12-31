'use strict';

// Tests for https://github.com/parse-community/parse-server/issues/10770
const fs = require('fs');
const os = require('os');
const path = require('path');
const WinstonLoggerAdapter = require('../lib/Adapters/Logger/WinstonLoggerAdapter')
  .WinstonLoggerAdapter;
const LoggerController = require('../lib/Controllers/LoggerController').LoggerController;

describe('logging extra string arguments', () => {
  const parts = ['transform.js', 'Found a reserved key.', 'MyClass', '_myKey'];
  let logsFolder;
  let adapter;

  beforeEach(async () => {
    logsFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'parse-logs-'));
    await reconfigureServer({ silent: false, logsFolder });
    adapter = new WinstonLoggerAdapter();
  });

  // Logs the four parts and returns everything printed to the console
  const logAndCaptureConsole = () => {
    const write = spyOn(process.stdout, 'write');
    new LoggerController(adapter).warn(...parts);
    const output = write.calls.allArgs().map(args => String(args[0])).join('');
    write.and.callThrough();
    return output;
  };

  it('prints every argument to the console', () => {
    const output = logAndCaptureConsole();
    for (const part of parts) {
      expect(output).toContain(part);
    }
  });

  it('writes every argument to the log file', async () => {
    const from = new Date(Date.now() - 1000);
    logAndCaptureConsole();
    await new Promise(resolve => setTimeout(resolve, 500));

    const results = await adapter.query({ from, size: 10, level: 'info', order: 'desc' });
    const entry = results.find(log => log.message.includes('transform.js'));

    expect(entry).toBeDefined();
    for (const part of parts) {
      expect(entry && entry.message).toContain(part);
    }
  });

  it('still fills a %s placeholder', () => {
    const write = spyOn(process.stdout, 'write');

    // 1. Log a warning that has a placeholder
    new LoggerController(adapter).warn('hello %s', 'world');

    // 2. Collect everything printed
    const output = write.calls.allArgs().map(args => String(args[0])).join('');
    write.and.callThrough();

    // 3. The placeholder must be filled
    expect(output).toContain('hello world');
  });
});
