const chai = require('chai')
const expect = chai.expect

const { isBuiltinMetadataUpdaterDisabled } = require('../../../server/utils/metadataUpdaterConfig')

// The helper resolves the server setting via `require('../Database')`. We inject a
// fake Database into the require cache so these tests never touch the real DB and
// can exercise the setting-based branch deterministically.
const databaseModulePath = require.resolve('../../../server/Database')

function setMockDatabase(serverSettings) {
  require.cache[databaseModulePath] = {
    id: databaseModulePath,
    filename: databaseModulePath,
    loaded: true,
    exports: { serverSettings }
  }
}

function clearMockDatabase() {
  delete require.cache[databaseModulePath]
}

describe('metadataUpdaterConfig', () => {
  let originalEnv

  beforeEach(() => {
    originalEnv = process.env.DISABLE_BUILTIN_METADATA_UPDATER
    delete process.env.DISABLE_BUILTIN_METADATA_UPDATER
    clearMockDatabase()
  })

  afterEach(() => {
    if (originalEnv === undefined) delete process.env.DISABLE_BUILTIN_METADATA_UPDATER
    else process.env.DISABLE_BUILTIN_METADATA_UPDATER = originalEnv
    clearMockDatabase()
  })

  describe('isBuiltinMetadataUpdaterDisabled', () => {
    it('is enabled (returns false) when neither the env var nor the setting is set — Quick Match and manual paths keep working', () => {
      setMockDatabase({ disableBuiltinMetadataUpdater: false })
      expect(isBuiltinMetadataUpdaterDisabled()).to.equal(false)
    })

    it('is disabled (returns true) when DISABLE_BUILTIN_METADATA_UPDATER=true — Match All / automatic fetch is blocked', () => {
      process.env.DISABLE_BUILTIN_METADATA_UPDATER = 'true'
      setMockDatabase({ disableBuiltinMetadataUpdater: false })
      expect(isBuiltinMetadataUpdaterDisabled()).to.equal(true)
    })

    it('ignores env values other than the literal string "true"', () => {
      setMockDatabase({ disableBuiltinMetadataUpdater: false })
      process.env.DISABLE_BUILTIN_METADATA_UPDATER = '1'
      expect(isBuiltinMetadataUpdaterDisabled()).to.equal(false)
      process.env.DISABLE_BUILTIN_METADATA_UPDATER = 'false'
      expect(isBuiltinMetadataUpdaterDisabled()).to.equal(false)
      process.env.DISABLE_BUILTIN_METADATA_UPDATER = 'TRUE'
      expect(isBuiltinMetadataUpdaterDisabled()).to.equal(false)
    })

    it('is disabled (returns true) when the server setting is enabled and the env var is unset', () => {
      setMockDatabase({ disableBuiltinMetadataUpdater: true })
      expect(isBuiltinMetadataUpdaterDisabled()).to.equal(true)
    })

    it('lets the env var override a falsey server setting (env wins)', () => {
      process.env.DISABLE_BUILTIN_METADATA_UPDATER = 'true'
      setMockDatabase({ disableBuiltinMetadataUpdater: false })
      expect(isBuiltinMetadataUpdaterDisabled()).to.equal(true)
    })

    it('falls back to false when serverSettings is undefined', () => {
      setMockDatabase(undefined)
      expect(isBuiltinMetadataUpdaterDisabled()).to.equal(false)
    })

    it('is safe (no throw, defaults to false) when no Database mock is present', () => {
      // With no mock installed the helper falls back to the real require; whether
      // that resolves an uninitialized Database (serverSettings null) or throws,
      // the try/catch must yield false rather than blowing up the caller.
      clearMockDatabase()
      expect(() => isBuiltinMetadataUpdaterDisabled()).to.not.throw()
      expect(isBuiltinMetadataUpdaterDisabled()).to.equal(false)
    })
  })
})
