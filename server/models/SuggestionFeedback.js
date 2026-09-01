const { DataTypes, Model } = require('sequelize')
const Logger = require('../Logger')

class SuggestionFeedback extends Model {
  constructor(values, options) {
    super(values, options)
    this.id
    this.userId
    this.action
    this.libraryItemId
    this.asin
    this.titleKey
  }

  static init(sequelize) {
    super.init(
      {
        id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
        userId: { type: DataTypes.UUID, allowNull: false },
        action: { 
          type: DataTypes.STRING, 
          allowNull: false, 
          validate: { 
            isIn: [['dismiss', 'not-interested', 'already-listened']] 
          } 
        },
        libraryItemId: { type: DataTypes.UUID, allowNull: true },
        asin: { type: DataTypes.STRING, allowNull: true },
        titleKey: { type: DataTypes.STRING, allowNull: true },
        createdAt: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW }
      },
      {
        sequelize,
        modelName: 'suggestionFeedback',
        indexes: [
          { fields: ['userId'] },
          { unique: true, fields: ['userId', 'libraryItemId'] },
          { unique: true, fields: ['userId', 'asin'] },
          { unique: true, fields: ['userId', 'titleKey'] }
        ]
      }
    )
  }

  static async recordFeedback(userId, { action, libraryItemId = null, asin = null, titleKey = null }) {
    if (libraryItemId === null && asin === null && titleKey === null) {
      throw new Error('recordFeedback requires libraryItemId, asin, or titleKey')
    }

    let where = { userId }
    if (libraryItemId !== null) {
      where.libraryItemId = libraryItemId
    } else if (asin !== null) {
      where.asin = asin
    } else {
      where.titleKey = titleKey
    }

    const [instance, created] = await this.findOrCreate({
      where,
      defaults: { userId, action, libraryItemId, asin, titleKey }
    })

    if (!created) {
      instance.action = action
      await instance.save()
    }

    return instance
  }

  static async getSuppressions(userId) {
    const rows = await this.findAll({ where: { userId } })
    return {
      libraryItemIds: new Set(rows.filter(r => r.libraryItemId).map(r => r.libraryItemId)),
      asins: new Set(rows.filter(r => r.asin).map(r => r.asin)),
      titleKeys: new Set(rows.filter(r => r.titleKey).map(r => r.titleKey))
    }
  }
}

module.exports = SuggestionFeedback