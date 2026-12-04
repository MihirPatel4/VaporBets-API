const baselineStrength = process.env.BASELINE_STRENGTH;

//todo: normalize probabilities so they sum to approx. 1

export async function recalcProbabilities(client, marketId) {
  const { rows } = await client.query(`
    WITH active_bets AS (
      SELECT bl.market_outcome_id, SUM(bl.wager_allocation) AS wagered
      FROM bet_legs bl
      JOIN bets b ON b.id = bl.bet_id
      WHERE b.status = 'PENDING'
      GROUP BY bl.market_outcome_id
    ),
    market_outcomes_with_bets AS (
      SELECT outcome.id, outcome.market_id,
        COALESCE(outcome.baseline_probability, 0) AS baseline_probability,
        COALESCE(active_bets.wagered, 0) AS wagered
      FROM market_outcomes outcome
      LEFT JOIN active_bets ON active_bets.market_outcome_id = outcome.id
      WHERE outcome.market_id = $2
    ),
    totals AS (
      SELECT COALESCE(SUM(wagered), 0) AS vaporbets_volume
      FROM market_outcomes_with_bets
    ),
    recalculated AS (
      UPDATE market_outcomes outcome
      SET
        probability = (
          $1 * market_outcomes_with_bets.baseline_probability
          + market_outcomes_with_bets.wagered
        ) / (
          $1 + totals.vaporbets_volume
        ),
        odds = 1 / NULLIF((
          $1 * market_outcomes_with_bets.baseline_probability
          + market_outcomes_with_bets.wagered
        ) / (
          $1 + totals.vaporbets_volume
        ), 0),
        price_updated_at = CURRENT_TIMESTAMP
      FROM market_outcomes_with_bets
      CROSS JOIN totals
      WHERE outcome.id = market_outcomes_with_bets.id
      RETURNING outcome.id, outcome.market_id, outcome.probability, outcome.odds
    )
    SELECT recalculated.id AS outcome_id, recalculated.market_id, markets.event_id, recalculated.probability, recalculated.odds
    FROM recalculated
    JOIN markets ON markets.id = recalculated.market_id
  `, [baselineStrength, marketId]);

  return rows;
}

//shared locking function to prevent deadlock between 
//updateQuote (clobWebSocket.js) and placeBet (controllers/betController.js)
export async function lockMarkets(client, marketIds) {
  //ensure same ordering of market IDs
  const sortedIds = [...new Set(marketIds)].sort();

  for (const marketId of sortedIds) {
    //FOR UPDATE locks each row
    const { rows } = await client.query('SELECT id FROM markets WHERE id = $1 FOR UPDATE', [marketId]); 
    
    if (!rows[0]) {
      throw new Error(`Market ${marketId} was not found`);
    }
  }
}