import db from '../config/db.js';
import { recalcProbabilities } from '../services/recalcProbabilities.js';
import { lockMarkets } from '../services/recalcProbabilities.js';
import { publishProbabilityUpdate } from '../services/liveUpdates.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function getWallet(req, res, next) {
	try {
		const { rows } = await db.query(`
			SELECT balance, updated_at
			FROM vaporcredits_wallets
			WHERE user_id = $1
		`, [req.user.id]);

		return res.json({ wallet: rows[0] || { balance: 0, updated_at: null } });
	}
	catch (error) {
		return next(error);
	}
}

export async function getBets(req, res, next) {
	try {
		const { rows } = await db.query(`
			SELECT b.id, b.amount_wagered, b.combined_odds, b.potential_payout, b.status, b.placed_at, b.settled_at,
				COALESCE(json_agg(
					json_build_object(
						'marketOutcomeId', bl.market_outcome_id,
						'label', mo.label,
						'oddsAtPlacement', bl.odds_at_placement
					) ORDER BY bl.id
				) FILTER (WHERE bl.id IS NOT NULL), '[]'::json) AS legs
			FROM bets b
			LEFT JOIN bet_legs bl ON bl.bet_id = b.id
			LEFT JOIN market_outcomes mo ON mo.id = bl.market_outcome_id
			WHERE b.user_id = $1
			GROUP BY b.id
			ORDER BY b.placed_at DESC
		`, [req.user.id]);

		return res.json({ bets: rows });
	}
	catch (error) {
		return next(error);
	}
}

export async function getBet(req, res, next) {
	if (!UUID_PATTERN.test(req.params.id)) {
		return res.status(400).json({ error: 'Invalid bet ID' });
	}

	try {
		const { rows } = await db.query(`
			SELECT b.id, b.amount_wagered, b.combined_odds, b.potential_payout, b.status, b.placed_at, b.settled_at,
				COALESCE(json_agg(
					json_build_object(
						'id', bl.id,
						'marketOutcomeId', bl.market_outcome_id,
						'label', mo.label,
						'oddsAtPlacement', bl.odds_at_placement
					) ORDER BY bl.id
				) FILTER (WHERE bl.id IS NOT NULL), '[]'::json) AS legs
			FROM bets b
			LEFT JOIN bet_legs bl ON bl.bet_id = b.id
			LEFT JOIN market_outcomes mo ON mo.id = bl.market_outcome_id
			WHERE b.user_id = $1 AND b.id = $2
			GROUP BY b.id
		`, [req.user.id, req.params.id]);
		const bet = rows[0] || null;

		if (!bet) {
			return res.status(404).json({ error: 'Bet not found' });
		}

		return res.json({ bet });
	}
	catch (error) {
		return next(error);
	}
}

export async function placeBet(req, res, next) {
	const { legs, amountWagered } = req.body;

	if (!Array.isArray(legs) || legs.length === 0 || legs.length > 10) {
		return res.status(400).json({ error: '1 to 10 legs are required' })
	}

	if (!Number.isSafeInteger(amountWagered) || amountWagered <= 0) {
		return res.status(400).json({ error: 'A positive amountWagered is required' });
	}

	if (amountWagered < legs.length) {
		return res.status(400).json({ error: 'Wager must cover every leg' });
	}

	const outcomeIds = new Set();
	for (const leg of legs) {
		if (typeof leg.marketOutcomeId !== 'string' || !UUID_PATTERN.test(leg.marketOutcomeId)) {
			return res.status(400).json({ error: 'Leg must contain a valid marketOutcomeId' });
		}

		if (outcomeIds.has(leg.marketOutcomeId)) {
			return res.status(400).json({ error: 'Duplicate leg on the same marketOutcomeId' });
		}
		
		outcomeIds.add(leg.marketOutcomeId);
	}

	const client = await db.connect();
	try {
		await client.query('BEGIN');

		//convert from a set to an array to pass to postgres without errors
		const outcomeIdList = [...outcomeIds];

		//get the market IDs from the outcomes to lock those markets in the db
		const { rows: requestedOutcomes } = await client.query(`
			SELECT id, market_id 
			FROM market_outcomes 
			WHERE id = ANY($1::uuid[])
		`, [outcomeIdList]);

		if (requestedOutcomes.length !== outcomeIdList.length) {
			await client.query('ROLLBACK');
			return res.status(404).json({ error: 'One or more market outcomes were not found' });
		}

		const marketIds = [...new Set(requestedOutcomes.map(({ market_id }) => market_id))];
		await lockMarkets(client, marketIds);

		//get outcome information and lock the outcomes in the db
		const { rows: outcomes } = await client.query(`
			SELECT mo.id, mo.market_id, mo.odds, mo.result, m.status AS market_status, m.closes_at
			FROM market_outcomes mo
			JOIN markets m ON m.id = mo.market_id
			WHERE mo.id = ANY($1::uuid[])
			ORDER BY mo.market_id, mo.id
			FOR UPDATE of mo
		`, [outcomeIdList]);

		if (outcomes.some((outcome) => outcome.market_status !== 'OPEN' ||
			(outcome.closes_at && new Date(outcome.closes_at) <= new Date()) ||
			outcome.result !== 'PENDING')) {
			await client.query('ROLLBACK');
			return res.status(409).json({ error: 'One or more selected outcomes are not available for betting' });
		}

		if (new Set(outcomes.map((outcome) => outcome.market_id)).size !== outcomes.length) {
			await client.query('ROLLBACK');
			return res.status(400).json({ error: 'Only one outcome per market may be selected' });
		}

		//convert odds to number value if postgres returns a string
		const odds = outcomes.map((outcome) => Number(outcome.odds));
		if (odds.some((value) => !Number.isFinite(value) || value <= 0)) {
			await client.query('ROLLBACK');
			return res.status(409).json({ error: 'Current odds are unavailable' });
		}

		//combine all odds from each leg, round to 4 decimal places
		const combinedOdds = Math.round(odds.reduce((product, value) => product * value, 1) * 10000) / 10000;
		const potentialPayout = Math.floor(amountWagered * combinedOdds);
		if (!Number.isFinite(combinedOdds) || combinedOdds <= 0 || !Number.isFinite(potentialPayout) || potentialPayout < 0) {
			await client.query('ROLLBACK');
			return res.status(400).json({ error: 'Bet amount is too large' });
		}

		const { rows: walletRows } = await client.query(`
			SELECT balance
			FROM vaporcredits_wallets
			WHERE user_id = $1
			FOR UPDATE
		`, [req.user.id]);

		if (!walletRows[0]) {
			await client.query('ROLLBACK');
			return res.status(409).json({ error: 'Vaporcredits wallet not found' });
		}

		if (walletRows[0].balance < amountWagered) {
			await client.query('ROLLBACK');
			return res.status(409).json({ error: 'Insufficient Vaporcredits' });
		}

		await client.query(`
			UPDATE vaporcredits_wallets
			SET balance = balance - $1, updated_at = CURRENT_TIMESTAMP
			WHERE user_id = $2
		`, [amountWagered, req.user.id]);

		const { rows: betRows } = await client.query(`
			INSERT INTO bets (id, user_id, amount_wagered, combined_odds, potential_payout)
			VALUES (gen_random_uuid(), $1, $2, $3, $4)
			RETURNING id, amount_wagered, combined_odds, potential_payout, status, placed_at
		`, [req.user.id, amountWagered, combinedOdds, potentialPayout]);

		//each leg needs a fraction of the wager amount to recalcuate probabilities for each market
		const baseAllocation = Math.floor(amountWagered / legs.length);
		let remainder = amountWagered % legs.length;
		const bet = betRows[0];
		for (const outcome of outcomes) {
			let allocation = baseAllocation;
			if (remainder > 0) {
				allocation += 1;
				remainder -= 1;
			}

			await client.query(`
				INSERT INTO bet_legs (id, bet_id, market_outcome_id, wager_allocation, odds_at_placement)
				VALUES (gen_random_uuid(), $1, $2, $3, $4)
			`, [bet.id, outcome.id, allocation, Number(outcome.odds).toFixed(4)]);
		}

		const probabilityUpdates = [];
		for (const marketId of new Set(outcomes.map(({ market_id }) => market_id))) {
			probabilityUpdates.push(...await recalcProbabilities(client, marketId));
		}

		await client.query(`
			INSERT INTO ledger_entries (id, user_id, amount, reason, related_bet_id)
			VALUES (gen_random_uuid(), $1, $2, 'BET_PLACED', $3)
		`, [req.user.id, -amountWagered, bet.id]);

		//+1 point per 100 VC wagered
		const pointsEarned = Math.floor(amountWagered / 100);
		const { rows: userRows } = await client.query(`
			UPDATE users
			SET total_points = COALESCE(total_points, 0) + $1
			WHERE id = $2
			RETURNING total_points
		`, [pointsEarned, req.user.id]);

		await client.query('COMMIT');
		for (const update of probabilityUpdates) {
			publishProbabilityUpdate(update);
		}
		return res.status(201).json({
			bet: {
				...bet,
				combined_odds: combinedOdds,
				potential_payout: potentialPayout,
				legs: outcomes.map((outcome) => ({
					marketOutcomeId: outcome.id,
					oddsAtPlacement: Number(outcome.odds).toFixed(4),
				})),
			},
			wallet: { balance: walletRows[0].balance },
			points: {
				earned: pointsEarned,
				total: userRows[0]?.total_points ?? null,
			},
		});
	}
	catch (error) {
		await client.query('ROLLBACK');
		return next(error);
	}
	finally {
		client.release();
	}
}