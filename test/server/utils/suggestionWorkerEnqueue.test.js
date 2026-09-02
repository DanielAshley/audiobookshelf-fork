'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { enqueueSuggestionWorker } = require('../../../server/utils/suggestionWorkerEnqueue');
const Logger = require('../../../server/Logger');

describe('SuggestionWorkerEnqueue', () => {
  let sandbox;
  let testDir;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    testDir = path.join(os.tmpdir(), 'audiobookshelf-suggestion-test-' + Date.now());
  });

  afterEach(() => {
    sandbox.restore();
    // Clean up test directory
    if (fs.existsSync(testDir)) {
      const files = fs.readdirSync(testDir);
      for (const file of files) {
        fs.unlinkSync(path.join(testDir, file));
      }
      fs.rmdirSync(testDir);
    }
  });

  it('should create queue directory if it does not exist', () => {
    const request = {
      requestedAt: new Date().toISOString(),
      userId: 'user123',
      reason: 'manual'
    };

    enqueueSuggestionWorker(request, testDir);

    expect(fs.existsSync(testDir)).to.be.true;
    expect(fs.existsSync(path.join(testDir, 'request.json'))).to.be.true;

    const content = fs.readFileSync(path.join(testDir, 'request.json'), 'utf8');
    const parsed = JSON.parse(content);
    expect(parsed).to.deep.equal(request);
  });

  it('should write request atomically (tmp + rename)', () => {
    const request = {
      requestedAt: new Date().toISOString(),
      userId: null,
      reason: 'interval'
    };

    // Mock fs.rename to ensure it's called
    const renameSpy = sandbox.spy(fs, 'renameSync');
    const writeFileSpy = sandbox.spy(fs, 'writeFileSync');

    enqueueSuggestionWorker(request, testDir);

    expect(writeFileSpy.calledOnce).to.be.true;
    expect(renameSpy.calledOnce).to.be.true;

    // Check that writeFile was called with .tmp file
    const writeFileArg = writeFileSpy.firstCall.args[0];
    expect(writeFileArg).to.contain('.tmp');

    // Check that rename was called with tmp -> final
    const renameArgs = renameSpy.firstCall.args;
    expect(renameArgs[0]).to.contain('.tmp');
    expect(renameArgs[1]).to.equal(path.join(testDir, 'request.json'));
  });

  it('should clean up temp file on error', () => {
    const request = {
      requestedAt: new Date().toISOString(),
      userId: 'user456',
      reason: 'scan'
    };

    // Let writeFileSync succeed for real (so a temp file genuinely exists on disk),
    // then fail the rename — that's the scenario that actually leaves a stray
    // .tmp file needing cleanup (a writeFileSync failure leaves nothing to clean).
    sandbox.stub(fs, 'renameSync').throws(new Error('Rename failed'));
    const unlinkSpy = sandbox.spy(fs, 'unlinkSync');

    expect(() => enqueueSuggestionWorker(request, testDir)).to.throw();

    // Verify unlinkSync was called for cleanup
    expect(unlinkSpy.calledOnce).to.be.true;
    const unlinkArg = unlinkSpy.firstCall.args[0];
    expect(unlinkArg).to.contain('.tmp');
  });

  it('should log debug message on success', () => {
    const request = {
      requestedAt: new Date().toISOString(),
      userId: 'user789',
      reason: 'manual'
    };

    const debugSpy = sandbox.spy(Logger, 'debug');
    enqueueSuggestionWorker(request, testDir);

    expect(debugSpy.calledOnce).to.be.true;
    const debugMsg = debugSpy.firstCall.args[0];
    expect(debugMsg).to.contain('[SuggestionWorkerEnqueue] Enqueued suggestion worker request');
    expect(debugMsg).to.contain('user789');
    expect(debugMsg).to.contain('manual');
  });

  it('should log error on failure', () => {
    const request = {
      requestedAt: new Date().toISOString(),
      userId: null,
      reason: 'interval'
    };

    // Make mkdirSync throw
    sandbox.stub(fs, 'mkdirSync').throws(new Error('Mkdir failed'));
    const errorSpy = sandbox.spy(Logger, 'error');

    expect(() => enqueueSuggestionWorker(request, testDir)).to.throw();

    expect(errorSpy.calledOnce).to.be.true;
    const errorMsg = errorSpy.firstCall.args[0];
    expect(errorMsg).to.contain('[SuggestionWorkerEnqueue] Failed to create queue directory');
  });
});