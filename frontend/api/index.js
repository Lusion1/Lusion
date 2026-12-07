import express from 'express';
import pg from 'pg';
import cors from 'cors';
import jwt from 'jsonwebtoken';
import * as xlsx from 'xlsx';


const { Pool } = pg;
const app = express();
app.use(cors());
app.use(express.json());

// 로컬 DB(localhost/127.0.0.1) 면 SSL 끄고, 그 외(Supabase 등 원격) 는 SSL 사용
const _dbUrl = process.env.DATABASE_URL || '';
const _isLocalDb = /(@|\/\/)(localhost|127\.0\.0\.1)(:|\/)/.test(_dbUrl);
const pool = new Pool({
  connectionString: _dbUrl,
  ssl: _isLocalDb ? false : { rejectUnauthorized: false }
});

const JWT_SECRET = process.env.JWT_SECRET || 'mahjong_secret_key_123';

const checkAuth = (req, res, next) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).send('Unauthorized');
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    // 슬라이딩 만료: 발급 후 24시간 지난 토큰으로 요청이 오면 7일짜리 새 토큰 발급
    // → 사이트를 쓰는 한 만료 없음. 7일 이상 미접속 시에만 재로그인
    const ageSec = Math.floor(Date.now() / 1000) - (decoded.iat || 0);
    if (ageSec > 86400) {
      const fresh = jwt.sign({ id: decoded.id, role: decoded.role }, JWT_SECRET, { expiresIn: '7d' });
      res.set('x-refresh-token', fresh);
    }
    next();
  } catch (err) {
    res.status(401).send('Invalid Token');
  }
};

// 접속 확인용 (토큰 연장 트리거) — 로그인 상태로 사이트를 열기만 해도 7일 연장됨
app.get('/api/ping', checkAuth, (req, res) => {
  res.json({ ok: true, id: req.user?.id, role: req.user?.role });
});

const checkAdmin = (req, res, next) => {
  if (req.user?.role !== 'admin') {
    return res.status(403).send('Forbidden: 관리자만 접근 가능합니다.');
  }
  next();
};

app.get('/api/players', async (req, res) => {
  try {
    // last_played: 이름 목록 정렬용 (최근 4개월 무기록 멤버를 하단으로)
    const result = await pool.query(`
      SELECT p.*, TO_CHAR(MAX(mr.match_date), 'YYYY-MM-DD') AS last_played
        FROM players p
        LEFT JOIN match_results mr ON mr.player_name = p.name
       GROUP BY p.id
       ORDER BY p.name ASC
    `);
    res.json(result.rows);
  } catch (err) { res.status(500).send(err.toString()); }
});

app.post('/api/players', checkAuth, checkAdmin, async (req, res) => {
  try {
    const { name } = req.body;
    if (!name || name.trim() === '') return res.status(400).send("Name is required");
    await pool.query('INSERT INTO players (name) VALUES ($1) ON CONFLICT (name) DO NOTHING', [name.trim()]);
    res.json({ success: true });
  } catch (err) { res.status(500).send(err.toString()); }
});

app.post('/api/sync-players', checkAuth, checkAdmin, async (req, res) => {
  try {
    const result = await pool.query(`
      INSERT INTO players (name)
      SELECT DISTINCT player_name FROM match_results
      WHERE player_name IS NOT NULL AND player_name != ''
      ON CONFLICT (name) DO NOTHING
    `);
    res.json({ success: true, count: result.rowCount || 0 });
  } catch (err) { res.status(500).send(err.toString()); }
});

app.post('/api/login', (req, res) => {
  const { id, password } = req.body;
  if (id === 'q' && password === '1') {
    const token = jwt.sign({ id, role: 'admin' }, JWT_SECRET, { expiresIn: '7d' });
    return res.json({ success: true, token, role: 'admin' });
  }
  if (id === 'user' && password === '11') {
    const token = jwt.sign({ id, role: 'user' }, JWT_SECRET, { expiresIn: '7d' });
    return res.json({ success: true, token, role: 'user' });
  }
  res.status(401).json({ success: false, message: '아이디 또는 비밀번호가 잘못되었습니다.' });
});

app.get('/api/stats', async (req, res) => {
  try {
    const year = req.query.year;
    let whereClauseMR = '';
    let whereClauseHandMR = '';
    const params = [];
    if (year && year !== 'all') {
      whereClauseMR = 'WHERE EXTRACT(YEAR FROM mr.match_date) = $1';
      whereClauseHandMR = 'WHERE EXTRACT(YEAR FROM mr.match_date) = $1';
      params.push(parseInt(year));
    }
    // hand_results 가 아직 없을 수도 있으니 LEFT JOIN 으로 안전하게 집계
    const result = await pool.query(`
      WITH hand_agg AS (
        SELECT
          mr.player_name,
          COUNT(hr.id) AS hands_participated,
          COUNT(CASE WHEN hr.winner_name  = mr.player_name THEN 1 END) AS win_count,
          COUNT(CASE WHEN hr.winner_name  = mr.player_name AND hr.win_type = 'tsumo' THEN 1 END) AS tsumo_count,
          COUNT(CASE WHEN hr.winner_name  = mr.player_name AND hr.win_type = 'ron'   THEN 1 END) AS ron_count,
          COUNT(CASE WHEN hr.deal_in_name = mr.player_name THEN 1 END) AS deal_in_count,
          COUNT(CASE WHEN hr.winner_name = mr.player_name AND hr.is_furo IS TRUE THEN 1 END) AS furo_wins,
          COUNT(CASE WHEN hr.winner_name = mr.player_name AND hr.is_furo IS FALSE THEN 1 END) AS menzen_wins,
          COUNT(CASE WHEN hr.winner_name = mr.player_name AND hr.is_furo IS NOT NULL THEN 1 END) AS furo_known_wins
        FROM match_results mr
        LEFT JOIN hand_results hr ON hr.match_round = mr.round
        ${whereClauseHandMR}
        GROUP BY mr.player_name
      )
      SELECT
        mr.player_name,
        COUNT(*) as total_matches,
        AVG(rank)::numeric as avg_rank,
        AVG(uma)::numeric as avg_uma,
        SUM(uma) as total_uma,
        SUM(CASE WHEN rank = 1 THEN 1 ELSE 0 END)::decimal / COUNT(*) as rank1_rate,
        SUM(CASE WHEN rank = 2 THEN 1 ELSE 0 END)::decimal / COUNT(*) as rank2_rate,
        SUM(CASE WHEN rank = 3 THEN 1 ELSE 0 END)::decimal / COUNT(*) as rank3_rate,
        SUM(CASE WHEN rank = 4 THEN 1 ELSE 0 END)::decimal / COUNT(*) as rank4_rate,
        SUM(CASE WHEN rank IN (1, 2) THEN 1 ELSE 0 END)::decimal / COUNT(*) as rank12_rate,
        SUM(CASE WHEN final_score < 0 THEN 1 ELSE 0 END)::decimal / COUNT(*) as tobi_rate,
        MAX(final_score) as max_score,
        MIN(final_score) as min_score,
        AVG(final_score)::numeric as avg_score,
        SUM(mangan) as total_mangan,
        SUM(haneman) as total_haneman,
        SUM(baiman) as total_baiman,
        SUM(sanbaiman) as total_sanbaiman,
        SUM(yakuman) as total_yakuman,
        SUM(kazoeyakuman) as total_kazoeyakuman,
        SUM(doubleyakuman) as total_doubleyakuman,
        MAX(CASE WHEN rank = 2 THEN final_score ELSE NULL END) as max_score_rank2,
        SUM(CASE WHEN wind = '동' THEN 1 ELSE 0 END) as count_east,
        SUM(CASE WHEN wind = '남' THEN 1 ELSE 0 END) as count_south,
        SUM(CASE WHEN wind = '서' THEN 1 ELSE 0 END) as count_west,
        SUM(CASE WHEN wind = '북' THEN 1 ELSE 0 END) as count_north,
        AVG(CASE WHEN wind = '동' THEN rank ELSE NULL END)::numeric as avg_rank_east,
        AVG(CASE WHEN wind = '남' THEN rank ELSE NULL END)::numeric as avg_rank_south,
        AVG(CASE WHEN wind = '서' THEN rank ELSE NULL END)::numeric as avg_rank_west,
        AVG(CASE WHEN wind = '북' THEN rank ELSE NULL END)::numeric as avg_rank_north,
        COALESCE(ha.hands_participated, 0) as hands_participated,
        COALESCE(ha.win_count,     0) as win_count,
        COALESCE(ha.tsumo_count,   0) as tsumo_count,
        COALESCE(ha.ron_count,     0) as ron_count,
        COALESCE(ha.deal_in_count, 0) as deal_in_count,
        CASE WHEN COALESCE(ha.hands_participated,0) > 0 THEN ha.win_count::decimal     / ha.hands_participated ELSE NULL END as win_rate,
        CASE WHEN COALESCE(ha.hands_participated,0) > 0 THEN ha.tsumo_count::decimal   / ha.hands_participated ELSE NULL END as tsumo_rate,
        CASE WHEN COALESCE(ha.hands_participated,0) > 0 THEN ha.ron_count::decimal     / ha.hands_participated ELSE NULL END as ron_rate,
        CASE WHEN COALESCE(ha.hands_participated,0) > 0 THEN ha.deal_in_count::decimal / ha.hands_participated ELSE NULL END as deal_in_rate,
        COALESCE(ha.furo_wins, 0) as furo_wins,
        COALESCE(ha.menzen_wins, 0) as menzen_wins,
        COALESCE(ha.furo_known_wins, 0) as furo_known_wins,
        CASE WHEN COALESCE(ha.furo_known_wins, 0) > 0 THEN ha.furo_wins::decimal   / ha.furo_known_wins ELSE NULL END as furo_rate,
        CASE WHEN COALESCE(ha.furo_known_wins, 0) > 0 THEN ha.menzen_wins::decimal / ha.furo_known_wins ELSE NULL END as menzen_rate
      FROM match_results mr
      LEFT JOIN hand_agg ha ON ha.player_name = mr.player_name
      ${whereClauseMR}
      GROUP BY mr.player_name, ha.hands_participated, ha.win_count, ha.tsumo_count, ha.ron_count, ha.deal_in_count, ha.furo_wins, ha.menzen_wins, ha.furo_known_wins
      ORDER BY total_matches DESC
    `, params);
    res.json(result.rows);
  } catch (err) { res.status(500).send(err.toString()); }
});

app.get('/api/rival-comparison', async (req, res) => {
  try {
    const { p1, p2, year } = req.query;
    if (!p1 || !p2) return res.status(400).send("Provide p1 and p2");
    let yearFilter = '';
    const params = [p1, p2];
    if (year && year !== 'all') {
      yearFilter = 'AND EXTRACT(YEAR FROM match_date) = $3';
      params.push(parseInt(year));
    }
    const statsResult = await pool.query(`
      SELECT
        player_name, COUNT(*) as total_matches, AVG(final_score) as avg_score, AVG(rank) as avg_rank, SUM(uma) as total_uma
      FROM match_results
      WHERE player_name IN ($1, $2) ${yearFilter}
      GROUP BY player_name
    `, params);
    const p1Stats = statsResult.rows.find(r => r.player_name === p1);
    const p2Stats = statsResult.rows.find(r => r.player_name === p2);
    const matchResult = await pool.query(`
      WITH matches_p1 AS (SELECT * FROM match_results WHERE player_name = $1 ${yearFilter}),
           matches_p2 AS (SELECT * FROM match_results WHERE player_name = $2 ${yearFilter})
      SELECT
        m1.match_date, m1.round, m1.rank as rank1, m2.rank as rank2, m1.final_score as score1, m2.final_score as score2
      FROM matches_p1 m1
      JOIN matches_p2 m2 ON m1.round = m2.round
      ORDER BY m1.match_date DESC, m1.round DESC
    `, params);
    const matches = matchResult.rows;
    let p1Wins = 0, p2Wins = 0, draws = 0, combinedRankSum = 0;
    matches.forEach(m => {
      if (m.rank1 < m.rank2) p1Wins++;
      else if (m.rank2 < m.rank1) p2Wins++;
      else draws++;
      combinedRankSum += (m.rank1 + m.rank2);
    });
    const combinedAvgRank = matches.length > 0 ? (combinedRankSum / matches.length) / 2 : 0;

    // === 상호 방총 데이터 (저격수 판정용, hand 기록 있는 라운드 기준) ===
    let p1ShotP2 = 0, p2ShotP1 = 0; // p1ShotP2 = p1 이 p2 를 쏘아서(론) 잡은 횟수
    try {
      const yearFilterHand = (year && year !== 'all') ? 'AND EXTRACT(YEAR FROM match_date) = $3' : '';
      const shotResult = await pool.query(`
        SELECT
          COUNT(*) FILTER (WHERE winner_name = $1 AND deal_in_name = $2) AS p1_shot_p2,
          COUNT(*) FILTER (WHERE winner_name = $2 AND deal_in_name = $1) AS p2_shot_p1
        FROM hand_results
        WHERE win_type = 'ron' ${yearFilterHand}
      `, params);
      p1ShotP2 = parseInt(shotResult.rows[0]?.p1_shot_p2) || 0;
      p2ShotP1 = parseInt(shotResult.rows[0]?.p2_shot_p1) || 0;
    } catch {}

    // 최근 5판 흐름 (matches 는 최신순 정렬)
    const recent5 = matches.slice(0, 5);
    const r5p1 = recent5.filter(m => m.rank1 < m.rank2).length;
    const r5p2 = recent5.filter(m => m.rank2 < m.rank1).length;

    const n = matches.length;
    const p1Rate = n > 0 ? p1Wins / n : 0;
    const p2Rate = n > 0 ? p2Wins / n : 0;

    // === 타이틀 판정 (우선순위 순서대로 체크) ===
    let title = "", desc = "", criteria = "";
    if (n === 0) {
      title = "기록 없음"; desc = "함께 플레이한 기록이 없습니다."; criteria = "";
    } else if (n < 5) {
      title = "🌱 탐색전";
      desc = "아직 서로를 파악하는 중인 사이입니다.";
      criteria = `함께한 판수 5판 미만 (현재 ${n}판)`;
    } else if ((p1ShotP2 >= 5 || p2ShotP1 >= 5) && (p1ShotP2 >= p2ShotP1 * 2 || p2ShotP1 >= p1ShotP2 * 2)) {
      const sniper = p1ShotP2 > p2ShotP1 ? p1 : p2;
      const prey = p1ShotP2 > p2ShotP1 ? p2 : p1;
      const sCnt = Math.max(p1ShotP2, p2ShotP1), pCnt = Math.min(p1ShotP2, p2ShotP1);
      title = "🎯 저격수";
      desc = `${sniper} 가(이) ${prey} 를(을) 집중적으로 쏘아 잡는 관계입니다.`;
      criteria = `론 직격 ${sCnt}회 vs ${pCnt}회 — 5회 이상 + 상대의 2배 이상 (국별 기록 기준)`;
    } else if (p1Rate >= 0.65 || p2Rate >= 0.65) {
      const pred = p1Rate >= 0.65 ? p1 : p2;
      const prey = p1Rate >= 0.65 ? p2 : p1;
      const rate = Math.max(p1Rate, p2Rate);
      title = "🐍 천적 관계";
      desc = `${pred} 가(이) ${prey} 의 천적입니다. 만나면 대부분 ${pred} 가(이) 앞섭니다.`;
      criteria = `상대전적 승률 ${(rate * 100).toFixed(1)}% — 65% 이상이면 천적`;
    } else if ((p1Rate < p2Rate && r5p1 >= 4) || (p2Rate < p1Rate && r5p2 >= 4)) {
      const riser = r5p1 >= 4 ? p1 : p2;
      title = "📈 기세 역전";
      desc = `통산 전적은 밀리지만 최근 흐름은 ${riser} 가(이) 완전히 잡았습니다.`;
      criteria = `통산 열세인데 최근 5판 중 4승 이상 (${riser} 최근 ${Math.max(r5p1, r5p2)}승)`;
    } else if (n >= 30 && Math.abs(p1Rate - p2Rate) <= 0.10) {
      title = "⚔️ 숙명의 라이벌";
      desc = "오랜 기간 수없이 맞붙었지만 아직도 우열을 가리지 못한 사이입니다.";
      criteria = `30판 이상 (${n}판) + 승률 차 10%p 이내 (${(Math.abs(p1Rate - p2Rate) * 100).toFixed(1)}%p)`;
    } else if (combinedAvgRank <= 2.2) {
      title = "🔥 환상의 짝꿍";
      desc = "둘이 같이 치면 서로 승점을 쓸어담는 영혼의 파트너입니다.";
      criteria = `같이 친 판의 두 사람 평균 순위 ${combinedAvgRank.toFixed(2)}위 — 2.20위 이내`;
    } else if (combinedAvgRank >= 2.8) {
      title = "💣 억제기 듀오";
      desc = "서로가 서로의 발목을 잡는, 함께 치면 필패하는 끔찍한 조합입니다.";
      criteria = `같이 친 판의 두 사람 평균 순위 ${combinedAvgRank.toFixed(2)}위 — 2.80위 이상`;
    } else if (Math.abs(p1Wins - p2Wins) < n * 0.1) {
      title = "⚔️ 진정한 호적수";
      desc = "매판 승패를 주고받는 치열한 라이벌 관계입니다.";
      criteria = `승패 차가 전체 판수의 10% 미만 (${p1Wins}승 vs ${p2Wins}승 / ${n}판)`;
    } else {
      title = "🤝 무난한 동료";
      desc = "평범하게 게임을 이끌어가는 사이입니다.";
      criteria = "특별한 조건에 해당하지 않는 기본 관계";
    }
    res.json({ p1Stats, p2Stats, headToHead: { matchesCount: n, p1Wins, p2Wins, draws, combinedAvgRank, title, desc, criteria, p1ShotP2, p2ShotP1 }, matches });
  } catch (err) { res.status(500).send(err.toString()); }
});

// === 레이팅 (우마예측형, 재생 계산) ===
//   공식: 변동 = C_RATE × (실제우마 − (내레이팅 − 테이블평균) ÷ D_RATE), 캡 ±CAP_RATE
//   D=20 → 레이팅 100점 차 = 판당 우마 5점 차 실력
app.get('/api/ratings', async (req, res) => {
  try {
    const year = req.query.year;
    const D_RATE = 20, C_RATE = 0.3, CAP_RATE = 25, START = 1500;
    let where = '';
    const params = [];
    if (year && year !== 'all') {
      where = 'WHERE EXTRACT(YEAR FROM match_date) = $1';
      params.push(parseInt(year));
    }
    const result = await pool.query(`
      SELECT round, player_name, uma, rank, final_score, TO_CHAR(match_date, 'MM-DD') AS d
        FROM match_results ${where}
       ORDER BY match_date ASC, round ASC, rank ASC
    `, params);
    // 라운드별 그룹핑 (순서 유지)
    const rounds = [];
    const byRound = {};
    for (const r of result.rows) {
      if (!byRound[r.round]) { byRound[r.round] = []; rounds.push(r.round); }
      byRound[r.round].push(r);
    }
    const rating = {}, games = {}, history = {};
    for (const rd of rounds) {
      const rows = byRound[rd];
      if (rows.length !== 4) continue;
      for (const r of rows) {
        if (rating[r.player_name] == null) { rating[r.player_name] = START; games[r.player_name] = 0; history[r.player_name] = [{ r: START }]; }
      }
      const snap = rows.map(r => rating[r.player_name]);
      const sum = snap.reduce((a, b) => a + b, 0);
      rows.forEach((r, i) => {
        const avgOpp = (sum - snap[i]) / 3;
        const expected = (snap[i] - avgOpp) / D_RATE;
        let delta = C_RATE * (Number(r.uma) - expected);
        if (delta > CAP_RATE) delta = CAP_RATE;
        if (delta < -CAP_RATE) delta = -CAP_RATE;
        rating[r.player_name] += delta;
        games[r.player_name] += 1;
        // r=레이팅, rd=라운드, d=날짜(MM-DD), rk=순위, sc=최종점수, um=우마 — 추이 그래프 툴팁용
        history[r.player_name].push({
          r: Math.round(rating[r.player_name]),
          rd: rd,
          d: r.d,
          rk: r.rank,
          sc: r.final_score,
          um: Number(r.uma),
        });
      });
    }
    res.json(Object.keys(rating).map(name => ({
      player_name: name,
      rating: Math.round(rating[name]),
      rated_games: games[name],
      history: history[name], // [{r:1500}, {r,rd,d,rk,sc,um}, ...] — 멤버 상세 추이 그래프용
    })));
  } catch (err) { res.status(500).send(err.toString()); }
});

// === 한 명 vs 전체 상대전적 ===
app.get('/api/rival-all', async (req, res) => {
  try {
    const { player, year } = req.query;
    if (!player) return res.status(400).send("Provide player");
    let yearFilter = '';
    const params = [player];
    if (year && year !== 'all') {
      yearFilter = 'AND EXTRACT(YEAR FROM match_date) = $2';
      params.push(parseInt(year));
    }
    const result = await pool.query(`
      WITH my AS (
        SELECT round, rank FROM match_results
        WHERE player_name = $1 ${yearFilter}
      )
      SELECT
        m2.player_name AS opponent,
        COUNT(*)::int AS matches,
        COUNT(*) FILTER (WHERE my.rank < m2.rank)::int AS wins,
        COUNT(*) FILTER (WHERE my.rank > m2.rank)::int AS losses
      FROM my
      JOIN match_results m2 ON m2.round = my.round AND m2.player_name <> $1
      GROUP BY m2.player_name
      ORDER BY matches DESC, wins DESC
    `, params);
    res.json(result.rows);
  } catch (err) { res.status(500).send(err.toString()); }
});

app.get('/api/records', async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 10000;
    const offset = parseInt(req.query.offset) || 0;
    const year = req.query.year;
    let whereClause = '';
    const params = [limit, offset];
    if (year && year !== 'all') { whereClause = 'WHERE EXTRACT(YEAR FROM match_date) = $3'; params.push(parseInt(year)); }
    const result = await pool.query(`
      SELECT id, match_date, round, wind, player_name, final_score, rank, uma, mangan, haneman, baiman, sanbaiman, yakuman, kazoeyakuman, doubleyakuman
      FROM match_results ${whereClause} ORDER BY match_date DESC, round DESC, rank ASC LIMIT $1 OFFSET $2
    `, params);
    res.json(result.rows);
  } catch (err) { res.status(500).send(err.toString()); }
});

// ---------- hands 배열 정합성 검증 헬퍼 ----------
function validateHands(hands, players) {
  if (!Array.isArray(hands)) return 'hands 배열이 잘못되었습니다.';
  const validNames = new Set(players.map(p => p.name));
  const seen = new Set();
  for (const h of hands) {
    if (h.hand_number == null) return 'hand_number 누락';
    // 더블론/트리플론 허용: (hand_number, multi_index) 조합으로 중복 검증
    const dupKey = h.hand_number + ':' + (parseInt(h.multi_index) || 1);
    if (seen.has(dupKey)) return 'hand_number/multi_index 중복: ' + dupKey;
    seen.add(dupKey);
    if (!['동','남','서','북'].includes(h.hand_wind)) return 'hand_wind 오류';
    if (![1,2,3,4].includes(Number(h.hand_round_num))) return 'hand_round_num 오류';
    if (!['tsumo','ron','draw','abortion','chombo','late_penalty'].includes(h.win_type)) return 'win_type 오류';
    if (h.win_type === 'tsumo' || h.win_type === 'ron') {
      if (!h.winner_name || !validNames.has(h.winner_name))
        return '화료자 미등록: ' + h.winner_name;
    } else {
      // draw / abortion / chombo / late_penalty
      if (h.winner_name || h.deal_in_name) return h.win_type + ' 시 winner/deal_in 는 NULL 이어야 함';
    }
    if (h.win_type === 'ron') {
      if (!h.deal_in_name || !validNames.has(h.deal_in_name))
        return '방총자 미등록: ' + h.deal_in_name;
      if (h.winner_name === h.deal_in_name) return '화료자와 방총자가 같습니다';
    }
    if (h.win_type === 'tsumo' && h.deal_in_name) return 'tsumo 시 deal_in_name 은 NULL 이어야 함';
    if (h.win_type === 'late_penalty') {
      if (!h.late_player || !validNames.has(h.late_player))
        return '지각자 미등록: ' + h.late_player;
      const lp = parseInt(h.late_penalty);
      if (!lp || lp <= 0) return '지각 분배 점수(late_penalty)가 양수여야 합니다';
      if (lp % 100 !== 0) return '지각 분배 점수는 100 단위여야 합니다 (입력값: ' + lp + ')';
    }
  }
  return null;
}

async function insertHands(client, hands, matchRound, matchDate) {
  if (!hands || hands.length === 0) return;
  const q = `
    INSERT INTO hand_results
      (match_round, match_date, hand_number, hand_wind, hand_round_num,
       win_type, winner_name, deal_in_name, win_score,
       honba, han, fu, score_class, is_dealer_winner,
       is_riichi, is_ippatsu, dora_count, aka_dora_count, ura_dora_count,
       yaku_list, yaku_text,
       point_total, point_from_dealer, point_from_non_dealer,
       tenpai_e, tenpai_s, tenpai_w, tenpai_n,
       riichi_e, riichi_s, riichi_w, riichi_n,
       abortion_type, chombo_player,
       nagashi_e, nagashi_s, nagashi_w, nagashi_n,
       multi_index, is_furo,
       late_player, late_penalty, abortion_player, pao_player)
    VALUES ($1,  $2,  $3,  $4,  $5,
            $6,  $7,  $8,  $9,
            $10, $11, $12, $13, $14,
            $15, $16, $17, $18, $19,
            $20, $21,
            $22, $23, $24,
            $25, $26, $27, $28,
            $29, $30, $31, $32,
            $33, $34,
            $35, $36, $37, $38,
            $39, $40,
            $41, $42, $43, $44)
  `;
  const toIntOrNull = (v) => (v == null || v === '' ? null : parseInt(v));
  const toBool = (v) => v === true || v === 'true';
  const toBoolOrNull = (v) => (v == null ? null : toBool(v));
  for (const h of hands) {
    await client.query(q, [
      matchRound,
      matchDate,
      h.hand_number,
      h.hand_wind,
      h.hand_round_num,
      h.win_type,
      h.win_type === 'draw' ? null : h.winner_name,
      h.win_type === 'ron'  ? h.deal_in_name : null,
      toIntOrNull(h.win_score),
      parseInt(h.honba) || 0,
      toIntOrNull(h.han),
      toIntOrNull(h.fu),
      h.score_class || null,
      toBool(h.is_dealer_winner),
      toBool(h.is_riichi),
      toBool(h.is_ippatsu),
      parseInt(h.dora_count) || 0,
      parseInt(h.aka_dora_count) || 0,
      parseInt(h.ura_dora_count) || 0,
      Array.isArray(h.yaku_list) ? h.yaku_list : [],
      h.yaku_text || null,
      toIntOrNull(h.point_total),
      toIntOrNull(h.point_from_dealer),
      toIntOrNull(h.point_from_non_dealer),
      h.win_type === 'draw' ? toBoolOrNull(h.tenpai_e) : null,
      h.win_type === 'draw' ? toBoolOrNull(h.tenpai_s) : null,
      h.win_type === 'draw' ? toBoolOrNull(h.tenpai_w) : null,
      h.win_type === 'draw' ? toBoolOrNull(h.tenpai_n) : null,
      toBool(h.riichi_e),
      toBool(h.riichi_s),
      toBool(h.riichi_w),
      toBool(h.riichi_n),
      h.win_type === 'abortion' ? (h.abortion_type || null) : null,
      h.win_type === 'chombo'   ? (h.chombo_player || null) : null,
      toBool(h.nagashi_e),
      toBool(h.nagashi_s),
      toBool(h.nagashi_w),
      toBool(h.nagashi_n),
      parseInt(h.multi_index) || 1, // 더블론/트리플론 그룹 내 순번 (1, 2, 3...)
      h.is_furo == null ? null : !!h.is_furo, // 후로 여부 (null=정보 없음, true/false)
      h.win_type === 'late_penalty' ? (h.late_player || null) : null, // 지각자
      h.win_type === 'late_penalty' ? toIntOrNull(h.late_penalty) : null, // 1명당 분배 점수
      h.win_type === 'abortion' ? (h.abortion_player || null) : null, // 도중유국 선언자 (구종구패 등)
      (h.win_type === 'tsumo' || h.win_type === 'ron') ? (h.pao_player || null) : null, // 책임지불 대상자
    ]);
  }
}

app.post('/api/records', checkAuth, async (req, res) => {  // user 도 입력 가능
  const client = await pool.connect();
  try {
    const { date, players, hands } = req.body;
    if (!date || !players || players.length !== 4) return res.status(400).send("Invalid input data");
    // 점수 합계 검증 (리치봉 증발 등 계산 버그가 조용히 저장되는 것 방지)
    const scoreSum = players.reduce((s, p) => s + (parseInt(p.score) || 0), 0);
    if (scoreSum !== 100000) return res.status(400).send(`점수 합계가 100,000이 아닙니다 (현재 ${scoreSum.toLocaleString()}). 공탁금/점수 계산을 확인해주세요.`);
    if (hands && hands.length > 0) {
      const err = validateHands(hands, players);
      if (err) return res.status(400).send('hands 검증 실패: ' + err);
    }
    await client.query('BEGIN');
    const roundRes = await client.query('SELECT MAX(round) as max_round FROM match_results');
    const nextRound = (roundRes.rows[0].max_round || 0) + 1;
    const insertQuery = `INSERT INTO match_results (match_date, round, wind, player_name, final_score, rank, uma, mangan, haneman, baiman, sanbaiman, yakuman, kazoeyakuman, doubleyakuman) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`;
    for (const p of players) {
      await client.query(insertQuery, [date, nextRound, p.wind || '', p.name, p.score, p.rank, p.uma, p.mangan || 0, p.haneman || 0, p.baiman || 0, p.sanbaiman || 0, p.yakuman || 0, p.kazoeyakuman || 0, p.doubleyakuman || 0]);
    }
    await insertHands(client, hands, nextRound, date);
    await client.query('COMMIT');
    res.json({ success: true, round: nextRound });
  } catch (err) { await client.query('ROLLBACK'); res.status(500).send(err.toString()); } finally { client.release(); }
});

app.put('/api/records/:round', checkAuth, checkAdmin, async (req, res) => {
  const client = await pool.connect();
  try {
    const roundToEdit = parseInt(req.params.round);
    const { date, players, hands, preserveHands } = req.body;
    if (!roundToEdit || !date || !players || players.length !== 4) return res.status(400).send("Invalid input data");
    // 점수 합계 검증
    const scoreSumEdit = players.reduce((s, p) => s + (parseInt(p.score) || 0), 0);
    if (scoreSumEdit !== 100000) return res.status(400).send(`점수 합계가 100,000이 아닙니다 (현재 ${scoreSumEdit.toLocaleString()}).`);
    // preserveHands=true 일 때는 hand_results 를 건드리지 않고 match_results(점수)만 업데이트
    if (!preserveHands && hands && hands.length > 0) {
      const err = validateHands(hands, players);
      if (err) return res.status(400).send('hands 검증 실패: ' + err);
    }
    await client.query('BEGIN');
    if (!preserveHands) {
      await client.query('DELETE FROM hand_results  WHERE match_round = $1', [roundToEdit]);
    }
    await client.query('DELETE FROM match_results WHERE round       = $1', [roundToEdit]);
    const insertQuery = `INSERT INTO match_results (match_date, round, wind, player_name, final_score, rank, uma, mangan, haneman, baiman, sanbaiman, yakuman, kazoeyakuman, doubleyakuman) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`;
    for (const p of players) {
      await client.query(insertQuery, [date, roundToEdit, p.wind || '', p.name, p.score, p.rank, p.uma, p.mangan || 0, p.haneman || 0, p.baiman || 0, p.sanbaiman || 0, p.yakuman || 0, p.kazoeyakuman || 0, p.doubleyakuman || 0]);
    }
    if (!preserveHands) {
      await insertHands(client, hands, roundToEdit, date);
    }
    await client.query('COMMIT');
    res.json({ success: true, round: roundToEdit, preserveHands: !!preserveHands });
  } catch (err) { await client.query('ROLLBACK'); res.status(500).send(err.toString()); } finally { client.release(); }
});

app.delete('/api/records/:round', checkAuth, checkAdmin, async (req, res) => {
  const client = await pool.connect();
  try {
    const roundToDelete = parseInt(req.params.round);
    if (!roundToDelete) return res.status(400).send("Invalid round data");
    await client.query('BEGIN');
    await client.query('DELETE FROM hand_results  WHERE match_round = $1', [roundToDelete]);
    await client.query('DELETE FROM match_results WHERE round       = $1', [roundToDelete]);
    await client.query('COMMIT');
    res.json({ success: true, round: roundToDelete });
  } catch (err) { await client.query('ROLLBACK'); res.status(500).send(err.toString()); } finally { client.release(); }
});

// 특정 라운드의 hand 목록 조회 (수정 모드에서 불러올 때 사용)
app.get('/api/records/:round/hands', async (req, res) => {
  try {
    const round = parseInt(req.params.round);
    if (!round) return res.status(400).send("Invalid round");
    const result = await pool.query(
      `SELECT id, match_round, match_date, hand_number, hand_wind, hand_round_num,
              win_type, winner_name, deal_in_name, win_score,
              honba, han, fu, score_class, is_dealer_winner,
              is_riichi, is_ippatsu, dora_count, aka_dora_count, ura_dora_count,
              yaku_list, yaku_text,
              point_total, point_from_dealer, point_from_non_dealer,
              tenpai_e, tenpai_s, tenpai_w, tenpai_n,
              riichi_e, riichi_s, riichi_w, riichi_n,
              abortion_type, chombo_player,
              nagashi_e, nagashi_s, nagashi_w, nagashi_n,
              is_furo, late_player, late_penalty, abortion_player, pao_player
         FROM hand_results
        WHERE match_round = $1
        ORDER BY hand_number ASC, multi_index ASC`,
      [round]
    );
    res.json(result.rows);
  } catch (err) { res.status(500).send(err.toString()); }
});

// ===== Hand 기반 상세 통계 =====
app.get('/api/hand-stats', async (req, res) => {
  try {
    const year = req.query.year;
    let where = '';
    const params = [];
    if (year && year !== 'all') {
      where = 'WHERE EXTRACT(YEAR FROM mr.match_date) = $1';
      params.push(parseInt(year));
    }
    const result = await pool.query(`
      WITH hand_player AS (
        SELECT
          mr.player_name,
          mr.wind AS player_wind,
          hr.id          AS hand_id,
          hr.win_type,
          hr.winner_name,
          hr.deal_in_name,
          hr.point_total,
          hr.score_class,
          hr.is_ippatsu,
          hr.is_furo,
          hr.abortion_type,
          hr.abortion_player,
          CASE mr.wind WHEN '동' THEN hr.tenpai_e WHEN '남' THEN hr.tenpai_s
                       WHEN '서' THEN hr.tenpai_w WHEN '북' THEN hr.tenpai_n END AS my_tenpai,
          CASE mr.wind WHEN '동' THEN hr.riichi_e WHEN '남' THEN hr.riichi_s
                       WHEN '서' THEN hr.riichi_w WHEN '북' THEN hr.riichi_n END AS my_riichi,
          CASE mr.wind WHEN '동' THEN hr.nagashi_e WHEN '남' THEN hr.nagashi_s
                       WHEN '서' THEN hr.nagashi_w WHEN '북' THEN hr.nagashi_n END AS my_nagashi
        FROM match_results mr
        LEFT JOIN hand_results hr ON hr.match_round = mr.round
        ${where}
      )
      SELECT
        player_name,
        -- late_penalty 행은 실제 국이 아니므로 total_hands 분모에서 제외
        COUNT(*) FILTER (WHERE hand_id IS NOT NULL AND win_type <> 'late_penalty') AS total_hands,
        COUNT(*) FILTER (WHERE winner_name = player_name)                       AS win_count,
        AVG(point_total) FILTER (WHERE winner_name = player_name)::numeric      AS avg_win_score,
        COUNT(*) FILTER (WHERE deal_in_name = player_name)                      AS deal_in_count,
        AVG(point_total) FILTER (WHERE deal_in_name = player_name)::numeric     AS avg_deal_in_score,
        COUNT(*) FILTER (WHERE win_type = 'tsumo' AND winner_name <> player_name AND winner_name IS NOT NULL) AS opp_tsumo_count,
        COUNT(*) FILTER (WHERE win_type = 'draw')                               AS draw_count,
        COUNT(*) FILTER (WHERE win_type = 'draw' AND my_tenpai)                 AS draw_tenpai_count,
        COUNT(*) FILTER (WHERE winner_name = player_name AND score_class = 'mangan')       AS mangan_h_count,
        COUNT(*) FILTER (WHERE winner_name = player_name AND score_class = 'haneman')      AS haneman_h_count,
        COUNT(*) FILTER (WHERE winner_name = player_name AND score_class = 'baiman')       AS baiman_h_count,
        COUNT(*) FILTER (WHERE winner_name = player_name AND score_class = 'sanbaiman')    AS sanbaiman_h_count,
        COUNT(*) FILTER (WHERE winner_name = player_name AND score_class IN ('yakuman','kazoe_yakuman','double_yakuman','triple_yakuman')) AS yakuman_h_count,
        COUNT(*) FILTER (WHERE winner_name = player_name AND score_class = 'yakuman')        AS yakuman_only_h_count,
        COUNT(*) FILTER (WHERE winner_name = player_name AND score_class = 'kazoe_yakuman')  AS kazoe_h_count,
        COUNT(*) FILTER (WHERE winner_name = player_name AND score_class IN ('double_yakuman','triple_yakuman')) AS double_h_count,
        COUNT(*) FILTER (WHERE my_riichi)                                       AS riichi_count,
        COUNT(*) FILTER (WHERE my_riichi AND winner_name = player_name)         AS riichi_win_count,
        COUNT(*) FILTER (WHERE my_riichi AND winner_name = player_name AND is_ippatsu)        AS riichi_ippatsu_count,
        COUNT(*) FILTER (WHERE my_riichi AND winner_name = player_name AND win_type = 'tsumo') AS riichi_tsumo_count,
        COUNT(*) FILTER (WHERE winner_name = player_name AND is_furo IS NOT NULL) AS furo_known_wins,
        COUNT(*) FILTER (WHERE winner_name = player_name AND is_furo IS TRUE) AS furo_wins,
        COUNT(*) FILTER (WHERE winner_name = player_name AND is_furo IS FALSE) AS menzen_wins,
        COUNT(*) FILTER (WHERE my_nagashi)                                      AS nagashi_count,
        COUNT(*) FILTER (WHERE abortion_type = 'kyuushu' AND abortion_player = player_name) AS kyuushu_count,
        (SELECT MIN(match_round) FROM hand_results)                             AS first_hand_round,
        (SELECT TO_CHAR(MIN(match_date), 'YYYY-MM-DD') FROM hand_results)       AS first_hand_date
      FROM hand_player
      GROUP BY player_name
      ORDER BY total_hands DESC
    `, params);
    res.json(result.rows);
  } catch (err) { res.status(500).send(err.toString()); }
});

// ===== 役별 카운트 =====
app.get('/api/yaku-stats', async (req, res) => {
  try {
    const year = req.query.year;
    let where = '';
    const params = [];
    if (year && year !== 'all') {
      where = 'AND EXTRACT(YEAR FROM hr.match_date) = $1';
      params.push(parseInt(year));
    }
    const result = await pool.query(`
      SELECT
        hr.winner_name AS player_name,
        yaku,
        COUNT(*) AS cnt
      FROM hand_results hr
      CROSS JOIN LATERAL unnest(hr.yaku_list) AS yaku
      WHERE hr.winner_name IS NOT NULL ${where}
      GROUP BY hr.winner_name, yaku
      ORDER BY hr.winner_name, cnt DESC
    `, params);
    res.json(result.rows);
  } catch (err) { res.status(500).send(err.toString()); }
});

app.get('/api/export-excel', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM match_results ORDER BY match_date DESC, round DESC, rank ASC');

    const excelData = result.rows.map(r => ({
      '날짜': r.match_date ? new Date(r.match_date).toISOString().split('T')[0] : '',
      '라운드': r.round,
      '바람': r.wind,
      '이름': r.player_name,
      '최종점수': r.final_score,
      '순위': r.rank,
      '우마': r.uma,
      '만관': r.mangan,
      '하네만': r.haneman,
      '배만': r.baiman,
      '삼배만': r.sanbaiman,
      '역만': r.yakuman,
      '헤아림 역만': r.kazoeyakuman,
      '더블 역만': r.doubleyakuman
    }));

    const ws = xlsx.utils.json_to_sheet(excelData);
    const wb = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(wb, ws, '기록');

    const buf = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });

    res.setHeader('Content-Disposition', 'attachment; filename="mahjong_backup.xlsx"');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buf);
  } catch (err) {
    res.status(500).send(err.toString());
  }
});

app.get('/api/daily-stats', async (req, res) => {

  try {
    const result = await pool.query(`SELECT TO_CHAR(match_date, 'YYYY-MM-DD') as match_day, player_name, COUNT(*) as total_matches, SUM(uma) as total_uma, AVG(rank)::numeric as avg_rank, SUM(CASE WHEN rank = 1 THEN 1 ELSE 0 END) as rank1_count, SUM(CASE WHEN rank = 2 THEN 1 ELSE 0 END) as rank2_count, SUM(CASE WHEN rank = 3 THEN 1 ELSE 0 END) as rank3_count, SUM(CASE WHEN rank = 4 THEN 1 ELSE 0 END) as rank4_count, MAX(final_score) as max_score FROM match_results GROUP BY match_day, player_name ORDER BY match_day DESC, total_uma DESC`);
    res.json(result.rows);
  } catch (err) { res.status(500).send(err.toString()); }
});

// ===== 건의 게시판 (suggestions) =====
const VALID_SUGGESTION_STATUS = ['pending', 'received', 'done', 'rejected'];
const VALID_SUGGESTION_CATEGORY = ['inquiry', 'update'];

// 목록 조회 (누구나) — 상태 필터 + 페이지네이션
app.get('/api/suggestions', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 50, 200);
    const offset = parseInt(req.query.offset) || 0;
    const status = req.query.status;
    const category = req.query.category;
    const params = [limit, offset];
    const conds = [];
    if (status && VALID_SUGGESTION_STATUS.includes(status)) {
      conds.push('status = $' + (params.length + 1));
      params.push(status);
    }
    if (category && VALID_SUGGESTION_CATEGORY.includes(category)) {
      conds.push('category = $' + (params.length + 1));
      params.push(category);
    }
    const where = conds.length ? ('WHERE ' + conds.join(' AND ')) : '';
    const result = await pool.query(
      `SELECT s.id, s.nickname, s.title, s.content, s.status, s.category,
              s.created_at, s.updated_at,
              s.admin_reply, s.admin_reply_by, s.admin_reply_at, s.created_by,
              (SELECT COUNT(*) FROM suggestion_comments c WHERE c.suggestion_id = s.id)::int AS comment_count
         FROM suggestions s ${where}
        ORDER BY s.created_at DESC
        LIMIT $1 OFFSET $2`,
      params
    );
    res.json(result.rows);
  } catch (err) { res.status(500).send(err.toString()); }
});

// 상세 조회 (누구나)
app.get('/api/suggestions/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (!id) return res.status(400).send('Invalid id');
    const result = await pool.query(
      `SELECT id, nickname, title, content, status, category,
              created_at, updated_at,
              admin_reply, admin_reply_by, admin_reply_at, created_by
         FROM suggestions WHERE id = $1`,
      [id]
    );
    if (result.rows.length === 0) return res.status(404).send('Not found');
    res.json(result.rows[0]);
  } catch (err) { res.status(500).send(err.toString()); }
});

// 작성 (로그인 필요 — admin/user 모두 가능)
app.post('/api/suggestions', checkAuth, async (req, res) => {
  try {
    const { nickname, title, content, category } = req.body;
    if (!nickname || !nickname.trim()) return res.status(400).send('닉네임을 입력해주세요.');
    if (!title || !title.trim()) return res.status(400).send('제목을 입력해주세요.');
    if (!content || !content.trim()) return res.status(400).send('내용을 입력해주세요.');
    if (nickname.length > 50) return res.status(400).send('닉네임은 50자 이내');
    if (title.length > 200) return res.status(400).send('제목은 200자 이내');
    if (content.length > 5000) return res.status(400).send('내용은 5000자 이내');
    // 카테고리 결정: update 는 관리자만, 그 외는 inquiry
    let cat = 'inquiry';
    if (category === 'update') {
      if (req.user?.role !== 'admin') return res.status(403).send('업데이트는 관리자만 작성 가능합니다.');
      cat = 'update';
    }
    const result = await pool.query(
      `INSERT INTO suggestions (nickname, title, content, status, category, created_by)
       VALUES ($1, $2, $3, 'pending', $4, $5)
       RETURNING id, nickname, title, content, status, category, created_at, updated_at, created_by`,
      [nickname.trim(), title.trim(), content.trim(), cat, req.user?.id || null]
    );
    res.json(result.rows[0]);
  } catch (err) { res.status(500).send(err.toString()); }
});

// 관리자 답글 작성 + 상태 변경 (관리자만)
app.put('/api/suggestions/:id/reply', checkAuth, checkAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (!id) return res.status(400).send('Invalid id');
    const { admin_reply, status } = req.body;
    if (!admin_reply || !admin_reply.trim()) return res.status(400).send('답글 내용을 입력해주세요.');
    if (admin_reply.length > 5000) return res.status(400).send('답글은 5000자 이내');
    const newStatus = status && VALID_SUGGESTION_STATUS.includes(status) ? status : 'received';
    const result = await pool.query(
      `UPDATE suggestions
          SET admin_reply = $1,
              admin_reply_by = $2,
              admin_reply_at = CURRENT_TIMESTAMP,
              status = $3,
              updated_at = CURRENT_TIMESTAMP
        WHERE id = $4
       RETURNING id, nickname, title, content, status, created_at, updated_at, admin_reply, admin_reply_by, admin_reply_at, created_by`,
      [admin_reply.trim(), req.user?.id || 'admin', newStatus, id]
    );
    if (result.rows.length === 0) return res.status(404).send('Not found');
    res.json(result.rows[0]);
  } catch (err) { res.status(500).send(err.toString()); }
});

// 상태만 변경 (관리자만)
app.put('/api/suggestions/:id/status', checkAuth, checkAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (!id) return res.status(400).send('Invalid id');
    const { status } = req.body;
    if (!VALID_SUGGESTION_STATUS.includes(status)) return res.status(400).send('Invalid status');
    const result = await pool.query(
      `UPDATE suggestions
          SET status = $1, updated_at = CURRENT_TIMESTAMP
        WHERE id = $2
       RETURNING id, status, updated_at`,
      [status, id]
    );
    if (result.rows.length === 0) return res.status(404).send('Not found');
    res.json(result.rows[0]);
  } catch (err) { res.status(500).send(err.toString()); }
});

// 답글 삭제 (관리자만) — admin_reply 관련 컬럼만 NULL, status 는 유지
app.delete('/api/suggestions/:id/reply', checkAuth, checkAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (!id) return res.status(400).send('Invalid id');
    const result = await pool.query(
      `UPDATE suggestions
          SET admin_reply = NULL,
              admin_reply_by = NULL,
              admin_reply_at = NULL,
              updated_at = CURRENT_TIMESTAMP
        WHERE id = $1
       RETURNING id, nickname, title, content, status, category, created_at, updated_at, admin_reply, admin_reply_by, admin_reply_at, created_by`,
      [id]
    );
    if (result.rows.length === 0) return res.status(404).send('Not found');
    res.json(result.rows[0]);
  } catch (err) { res.status(500).send(err.toString()); }
});

// ===== 답글(댓글) 스레드 — 로그인한 누구나 작성 가능 =====
app.get('/api/suggestions/:id/comments', async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (!id) return res.status(400).send('Invalid id');
    const result = await pool.query(
      `SELECT id, suggestion_id, author_name, author_role, content, created_at
         FROM suggestion_comments
        WHERE suggestion_id = $1
        ORDER BY created_at ASC, id ASC`,
      [id]
    );
    res.json(result.rows);
  } catch (err) { res.status(500).send(err.toString()); }
});

app.post('/api/suggestions/:id/comments', checkAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (!id) return res.status(400).send('Invalid id');
    const { content, nickname } = req.body;
    if (!content || !content.trim()) return res.status(400).send('내용을 입력해주세요.');
    if (content.length > 5000) return res.status(400).send('내용이 너무 깁니다 (5000자 제한).');
    const exists = await pool.query('SELECT id FROM suggestions WHERE id = $1', [id]);
    if (exists.rows.length === 0) return res.status(404).send('Not found');
    const authorName = (nickname && nickname.trim()) || req.user?.id || 'guest';
    const authorRole = req.user?.role === 'admin' ? 'admin' : 'user';
    const result = await pool.query(
      `INSERT INTO suggestion_comments (suggestion_id, author_name, author_role, content)
       VALUES ($1, $2, $3, $4)
       RETURNING id, suggestion_id, author_name, author_role, content, created_at`,
      [id, authorName.slice(0, 50), authorRole, content.trim()]
    );
    res.json(result.rows[0]);
  } catch (err) { res.status(500).send(err.toString()); }
});

// 답글 삭제 (관리자만)
app.delete('/api/suggestions/:id/comments/:cid', checkAuth, checkAdmin, async (req, res) => {
  try {
    const cid = parseInt(req.params.cid);
    if (!cid) return res.status(400).send('Invalid comment id');
    const result = await pool.query('DELETE FROM suggestion_comments WHERE id = $1 RETURNING id', [cid]);
    if (result.rows.length === 0) return res.status(404).send('Not found');
    res.json({ success: true, id: cid });
  } catch (err) { res.status(500).send(err.toString()); }
});

// 삭제 (관리자만)
app.delete('/api/suggestions/:id', checkAuth, checkAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (!id) return res.status(400).send('Invalid id');
    const result = await pool.query('DELETE FROM suggestions WHERE id = $1 RETURNING id', [id]);
    if (result.rows.length === 0) return res.status(404).send('Not found');
    res.json({ success: true, id });
  } catch (err) { res.status(500).send(err.toString()); }
});

export default app;
