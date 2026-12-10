/**
 * 棋譜詳細の盤の手送りと、検討の寿命の oracle（TanStack Oracles。実験・枝 try/oracles）。
 *
 * 手送り。盤の ◀ ▶ ≪ ≫ のボタンと ← → Home End のキーは同じ振り分けを通る。成 / 不成の選択待ちなら、どの入力も
 * （Escape も）その手の取り消し。読み筋の再生中は何も起きない（検討中でも、検討を始める前でも）。検討中は undo / redo。
 * それ以外は棋譜の手送りで、盤のボタンは本筋を送り、分岐（候補手の読み筋）を辿っている間でも 1 回で分岐を抜ける。
 * ← → は分岐の中を 1 手ずつ動き、先頭で戻ると本筋へ戻る（Home End は本筋の端へ）。ボタンが押せるのは、押して
 * 何かが起きるときだけ。
 *
 * 検討の寿命。検討（駒を動かした後）は「棋譜に戻る」を押すまで残る。解析の更新で読み筋が短くなったり候補が
 * 消えたりして、棋譜側の「どこを見ているか」が変わっても捨てない。検討していなければ、検討盤は棋譜側が
 * 今見ている局面から作り直される（読み筋の再生も消える）。
 *
 * 範囲外。盤そのものの選択・手・undo / redo の中身は `study.oracle.test.ts` が見る（ここでは手順の長さと
 * 位置だけを抽象して持つ）。評価の要求・グラフのクリック・スライダーは見ない。出題の画面（`DrillRunner`）は
 * 同じ `routeNav` を使うが、その組み立ては見ない。
 */
import fc from 'fast-check';
import { differs, oracleProperty, pass, type Observation, type Verdict } from '@tanstack/oracles';
import type { NavAction } from '../keyboardNav';
import * as nav from '../boardNav';

const TOTAL = 6;
const RANKS = [1, 2, 3] as const;
const NAV: NavAction[] = ['back', 'forward', 'first', 'last'];

// --- 履歴 ---

type Op =
  | { k: 'press'; input: nav.NavInput; via: 'button' | 'key' }
  | { k: 'branchForward' | 'branchBack'; rank: number }
  | { k: 'analysis'; rank: number; len: number }
  | { k: 'move' | 'promoMove' | 'choose' | 'reset' | 'startReplay' | 'stopReplay' | 'discard' };

interface History {
  /** 候補手の読み筋の長さ（順位 1〜3。0 は候補が無い） */
  pv: number[];
  ops: Op[];
}

const opArb: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 8,
    arbitrary: fc.record({
      k: fc.constant('press' as const),
      input: fc.constantFrom<nav.NavInput>('back', 'forward', 'first', 'last', 'escape'),
      via: fc.constantFrom<'button' | 'key'>('button', 'key'),
    }),
  },
  { weight: 4, arbitrary: fc.record({ k: fc.constantFrom('branchForward' as const, 'branchBack' as const), rank: fc.constantFrom(...RANKS) }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant('analysis' as const), rank: fc.constantFrom(...RANKS), len: fc.nat(4) }) },
  {
    weight: 4,
    arbitrary: fc.record({
      k: fc.constantFrom(
        'move' as const,
        'promoMove' as const,
        'choose' as const,
        'reset' as const,
        'startReplay' as const,
        'stopReplay' as const,
        'discard' as const,
      ),
    }),
  },
);

const historyArb: fc.Arbitrary<History> = fc.record({
  pv: fc.array(fc.nat(4), { minLength: 3, maxLength: 3 }),
  ops: fc.array(opArb, { maxLength: 30 }),
});

// --- 計画 ---
//
// 画面に出ていない操作は ◀ に読み替える: Escape のボタンは無い（キーで押す）。候補手一覧は検討中は出ない。
// 読み筋の再生は評価が済んでいるときだけ始められ、成 / 不成の選択待ちの間は評価が済んでいない（`StudyBoard`）。
// 「棋譜に戻る」は検討中だけ出る。

type Plan = History;

const resolve = (h: History): Plan => h;

// --- model ---

interface M {
  mi: number;
  rank: number | null;
  depth: number;
  pv: number[];
  /** 検討の手順の長さ（1 = 検討していない）と位置 */
  steps: number;
  cursor: number;
  choosing: boolean;
  replaying: boolean;
  /** 検討盤を作ったときの棋譜側の位置 */
  origin: string;
  /** 読み筋の末尾でさらに進もうとした順位（到達の印にだけ使う） */
  endedAt: number | null;
}

const pvOf = (m: Pick<M, 'pv'>, rank: number | null) => (rank === null ? 0 : m.pv[rank - 1]);
const effDepth = (m: M) => Math.min(m.depth, pvOf(m, m.rank));
const keyOf = (m: M) => `${m.mi}:${m.rank ?? '-'}:${effDepth(m)}`;
const studying = (m: M) => m.steps > 1;

interface View {
  mi: number;
  rank: number | null;
  depth: number;
  studying: boolean;
  steps: number;
  cursor: number;
  choosing: boolean;
  replaying: boolean;
  origin: string;
  /** 盤の各ボタンが押せるか */
  enabled: Record<NavAction, boolean>;
}

/** 棋譜側が動いたら（検討していなければ）検討盤を作り直す */
const follow = (m: M, tags: Set<string>): M => {
  if (keyOf(m) === m.origin) return m;
  if (studying(m)) {
    tags.add('kept-across-update');
    return m;
  }
  return { ...m, steps: 1, cursor: 0, choosing: false, replaying: false, origin: keyOf(m) };
};

const cancel = (m: M): M => ({ ...m, choosing: false, steps: m.cursor, cursor: m.cursor - 1 });

/** 棋譜の手送り（表のとおり。決定・2026-12-10） */
const kifuNav = (m: M, a: NavAction, via: nav.NavVia, tags: Set<string>): M | null => {
  const d = effDepth(m);
  const active = m.rank !== null && d > 0;
  const main = (to: number): M | null => {
    if (to === m.mi && m.rank === null) return null;
    if (to === m.mi) tags.add('nominal-branch-cleared');
    return { ...m, mi: to, rank: null, depth: 0 };
  };
  // 盤のボタンは本筋を送る（決定・2026-12-11）
  if (via === 'button') {
    if (active) tags.add('branch-left-by-button');
    const to = a === 'back' ? Math.max(0, m.mi - 1) : a === 'forward' ? Math.min(TOTAL, m.mi + 1) : a === 'first' ? 0 : TOTAL;
    return main(to);
  }
  if (active && (a === 'back' || a === 'forward')) tags.add('branch-stepped');
  if (m.rank !== null && !active) tags.add('nominal-branch-key');
  switch (a) {
    case 'back':
      if (active) return d <= 1 ? { ...m, rank: null, depth: 0 } : { ...m, depth: d - 1 };
      return main(Math.max(0, m.mi - 1));
    case 'forward':
      if (active && d >= pvOf(m, m.rank)) tags.add('branch-end');
      if (active) return d < pvOf(m, m.rank) ? { ...m, depth: d + 1 } : null;
      return main(Math.min(TOTAL, m.mi + 1));
    case 'first':
      return main(0);
    case 'last':
      return main(TOTAL);
  }
};

/** 押したときの次の状態。何も起きなければ null */
const press = (m: M, input: nav.NavInput, via: nav.NavVia, tags: Set<string>): M | null => {
  if (m.choosing) {
    tags.add('choice-cancelled-by-nav');
    return cancel(m);
  }
  if (input === 'escape') return null;
  if (m.replaying) {
    tags.add('replay-blocked');
    return null;
  }
  if (studying(m)) {
    switch (input) {
      case 'back':
        return m.cursor > 0 ? { ...m, cursor: m.cursor - 1 } : null;
      case 'first':
        return m.cursor > 0 ? { ...m, cursor: 0 } : null;
      case 'forward':
      case 'last':
        if (m.cursor >= m.steps - 1) return null;
        tags.add('study-redone');
        return { ...m, cursor: input === 'forward' ? m.cursor + 1 : m.steps - 1 };
    }
  }
  const next = kifuNav(m, input, via, tags);
  return next === null ? null : follow(next, tags);
};

const viewOf = (m: M): View => {
  const enabled = Object.fromEntries(NAV.map((a) => [a, press(m, a, 'button', new Set()) !== null])) as Record<NavAction, boolean>;
  return {
    mi: m.mi,
    rank: m.rank,
    depth: effDepth(m),
    studying: studying(m),
    steps: m.steps,
    cursor: m.cursor,
    choosing: m.choosing,
    replaying: m.replaying,
    origin: m.origin,
    enabled,
  };
};

/** 盤を触る（再生中なら読み筋を 1 手確定してから）。手順は位置の先を捨てて伸びる */
const touch = (m: M, choosing: boolean): M => {
  if (m.choosing) return cancel(m);
  const base = m.replaying ? { ...m, steps: m.cursor + 2, cursor: m.cursor + 1, replaying: false } : m;
  return { ...base, steps: base.cursor + 2, cursor: base.cursor + 1, choosing };
};

const stepModel = (m: M, op: Op, tags: Set<string>): M => {
  switch (op.k) {
    case 'press': {
      const next = press(m, op.input, op.input === 'escape' ? 'key' : op.via, tags);
      return next ?? m;
    }
    case 'branchForward':
    case 'branchBack': {
      if (studying(m)) return m; // 一覧は出ていない
      const len = pvOf(m, op.rank);
      let next: M | null = null;
      if (op.k === 'branchForward') {
        if (len <= 0) next = null;
        else if (m.rank !== op.rank) next = { ...m, rank: op.rank, depth: 1 };
        else {
          const d = Math.min(m.depth, len);
          if (d >= len) tags.add('branch-end');
          next = d < len ? { ...m, depth: d + 1 } : null;
        }
      } else if (m.rank === op.rank) {
        const d = Math.min(m.depth, len);
        if (d > 1) tags.add('branch-back-inside');
        next = d <= 1 ? { ...m, rank: null, depth: 0 } : { ...m, depth: d - 1 };
      }
      return next === null ? m : follow(next, tags);
    }
    case 'analysis': {
      const pv = [...m.pv];
      pv[op.rank - 1] = op.len;
      if (m.endedAt === op.rank && op.len > m.pv[op.rank - 1]) tags.add('branch-end-then-longer');
      return follow({ ...m, pv }, tags);
    }
    case 'move':
      return touch(m, false);
    case 'promoMove':
      return touch(m, true);
    case 'choose':
      return m.choosing ? { ...m, choosing: false } : m;
    case 'reset': {
      // 「棋譜に戻る」は選択待ちでも振り替えない（仮の手ごと捨てる。prd/12 §3.2）
      if (!studying(m)) return m;
      if (keyOf(m) !== m.origin) tags.add('recreated-after-reset');
      return { ...m, steps: 1, cursor: 0, choosing: false, replaying: false, origin: keyOf(m) };
    }
    case 'startReplay':
      return m.choosing ? m : { ...m, replaying: true };
    case 'stopReplay':
      return { ...m, replaying: false };
    case 'discard':
      // 持ち主が検討を捨てさせた（出題の解答後に手順を叩いた。prd/13 §7.12）。検討中でも作り直す
      if (studying(m)) tags.add('discarded-while-studying');
      return { ...m, steps: 1, cursor: 0, choosing: false, replaying: false, origin: keyOf(m) };
  }
};

interface Expected {
  start: View;
  after: Array<{ view: View; tags: string[] }>;
}

const model = (plan: Plan): Expected => {
  const init: M = { mi: 0, rank: null, depth: 0, pv: [...plan.pv], steps: 1, cursor: 0, choosing: false, replaying: false, origin: '', endedAt: null };
  let m: M = { ...init, origin: keyOf(init) };
  m = { ...m, endedAt: null };
  const start = viewOf(m);
  const after: Expected['after'] = [];
  for (const op of plan.ops) {
    const tags = new Set<string>();
    m = stepModel(m, op, tags);
    if (tags.has('branch-end') && m.rank !== null) m = { ...m, endedAt: m.rank };
    tags.delete('branch-end');
    after.push({ view: viewOf(m), tags: [...tags] });
  }
  return { start, after };
};

// --- driver ---
//
// 画面（`ShogiBoard` + `StudyBoard`）がする組み立てをそのまま再現する: 描画ごとに `shouldRecreateStudy` を見て
// 検討盤を作り直し、ボタンとキーは `routeNav` で振り分け、棋譜の手送りはボタンが `kifuMainMove`・キーが `kifuNavMove`、候補手一覧の
// `kifuBranchForward` / `kifuBranchBack` で動かす。検討の手順は長さと位置だけを持つ（中身は study.oracle が見る）。

interface D {
  kifu: nav.KifuNavState;
  pv: number[];
  steps: number;
  cursor: number;
  choosing: boolean;
  replaying: boolean;
  seen: { baseKey: string; discardKey: string };
  /** 持ち主が検討を捨てさせた回数（`discardKey`） */
  epoch: number;
}

const dKey = (d: D) => {
  const len = d.kifu.branchRank === null ? 0 : d.pv[d.kifu.branchRank - 1];
  return `${d.kifu.moveIndex}:${d.kifu.branchRank ?? '-'}:${Math.min(d.kifu.branchDepth, len)}`;
};
const dCtx = (d: D) => ({
  totalMoves: TOTAL,
  branchPvLength: d.kifu.branchRank === null ? null : d.pv[d.kifu.branchRank - 1] > 0 ? d.pv[d.kifu.branchRank - 1] : null,
});
const dStudy = (d: D): nav.NavStudyState => ({
  studying: d.steps > 1,
  replaying: d.replaying,
  choosing: d.choosing,
  canUndo: d.steps > 1 && d.cursor > 0,
  canRedo: d.steps > 1 && d.cursor < d.steps - 1,
});

const render = (d: D): D => {
  const now = { baseKey: dKey(d), discardKey: String(d.epoch) };
  if (!nav.shouldRecreateStudy(d.seen, now, d.steps > 1)) return d;
  return { ...d, steps: 1, cursor: 0, choosing: false, replaying: false, seen: now };
};

const applyMove = (d: D, m: nav.KifuNavMove | null): D => {
  if (m === null) return d;
  // `ShogiBoard` の `applyNav` と同じく種類で分ける
  switch (m.kind) {
    case 'main':
      return { ...d, kifu: { moveIndex: m.moveIndex, branchRank: null, branchDepth: 0 } };
    case 'branch':
      return { ...d, kifu: { ...d.kifu, branchRank: m.rank, branchDepth: m.depth } };
  }
  return d;
};

/** `ShogiBoard` の `moveOf` と同じ: 盤のボタンは本筋、キーは分岐の中 */
const dMoveOf = (d: D, a: NavAction, via: nav.NavVia) =>
  via === 'button' ? nav.kifuMainMove(d.kifu, dCtx(d), a) : nav.kifuNavMove(d.kifu, dCtx(d), a);
const route = (d: D, input: nav.NavInput, via: nav.NavVia) =>
  nav.routeNav(dStudy(d), input, (a) => dMoveOf(d, a, via) !== null);

const dCancel = (d: D): D => ({ ...d, choosing: false, steps: d.cursor, cursor: d.cursor - 1 });

const dPress = (d: D, input: nav.NavInput, via: 'button' | 'key'): D => {
  // 押せないボタンは押せない（キーは押せるが、振り分けが null なら何もしない）
  const r = route(d, input, via);
  if (r === null) return d;
  switch (r.kind) {
    case 'cancelChoice':
      return dCancel(d);
    case 'study':
      switch (r.op) {
        case 'undo':
          return { ...d, cursor: d.cursor - 1 };
        case 'undoAll':
          return { ...d, cursor: 0 };
        case 'redo':
          return { ...d, cursor: d.cursor + 1 };
        case 'redoAll':
          return { ...d, cursor: d.steps - 1 };
      }
      return d;
    case 'base':
      return applyMove(d, dMoveOf(d, r.action, via));
  }
};

const dTouch = (d: D, choosing: boolean): D => {
  if (d.choosing) return dCancel(d);
  const base = d.replaying ? { ...d, steps: d.cursor + 2, cursor: d.cursor + 1, replaying: false } : d;
  return { ...base, steps: base.cursor + 2, cursor: base.cursor + 1, choosing };
};

const dStep = (d: D, op: Op): D => {
  switch (op.k) {
    case 'press':
      return dPress(d, op.input, op.input === 'escape' ? 'key' : op.via);
    case 'branchForward':
    case 'branchBack': {
      if (d.steps > 1) return d;
      const len = d.pv[op.rank - 1];
      return applyMove(
        d,
        op.k === 'branchForward' ? nav.kifuBranchForward(d.kifu, op.rank, len) : nav.kifuBranchBack(d.kifu, op.rank, len),
      );
    }
    case 'analysis': {
      const pv = [...d.pv];
      pv[op.rank - 1] = op.len;
      return { ...d, pv };
    }
    case 'move':
      return dTouch(d, false);
    case 'promoMove':
      return dTouch(d, true);
    case 'choose':
      return d.choosing ? { ...d, choosing: false } : d;
    case 'reset':
      return d.steps > 1 ? { ...d, steps: 1, cursor: 0, choosing: false, replaying: false } : d;
    case 'startReplay':
      return d.choosing ? d : { ...d, replaying: true };
    case 'stopReplay':
      return { ...d, replaying: false };
    case 'discard':
      return { ...d, epoch: d.epoch + 1 };
  }
};

const observeD = (d: D): View => ({
  mi: d.kifu.moveIndex,
  rank: d.kifu.branchRank,
  depth: Math.min(d.kifu.branchDepth, d.kifu.branchRank === null ? 0 : d.pv[d.kifu.branchRank - 1]),
  studying: d.steps > 1,
  steps: d.steps,
  cursor: d.cursor,
  choosing: d.choosing,
  replaying: d.replaying,
  origin: d.seen.baseKey,
  enabled: Object.fromEntries(NAV.map((a) => [a, route(d, a, 'button') !== null])) as Record<NavAction, boolean>,
});

const driver = (plan: Plan, observe: (checkpoint: string, value: unknown) => void) => {
  try {
    const init: D = {
      kifu: { moveIndex: 0, branchRank: null, branchDepth: 0 },
      pv: [...plan.pv],
      steps: 1,
      cursor: 0,
      choosing: false,
      replaying: false,
      seen: { baseKey: '', discardKey: '0' },
      epoch: 0,
    };
    let d: D = { ...init, seen: { baseKey: dKey(init), discardKey: '0' } };
    observe('start', observeD(d));
    plan.ops.forEach((op, i) => {
      d = render(dStep(d, op));
      observe(`op ${i}`, observeD(d));
    });
  } catch (e) {
    observe('error', String(e));
  }
};

// --- check ---

const LAW_NAV = 'the board buttons follow the main line and the keys follow the branch';
const LAW_KEEP = 'a study lives until it is reset';

const compare =
  (law: string, pickOf: (v: View) => unknown) =>
  (plan: Plan, observations: ReadonlyArray<Observation>, expected: Expected): Verdict => {
    const thrown = differs('error', law, observations.find((o) => o.checkpoint === 'error')?.value ?? null, null, 'production threw');
    if (thrown) return thrown;
    const s = differs('start', law, pickOf(observations.find((o) => o.checkpoint === 'start')?.value as View), pickOf(expected.start), 'start');
    if (s) return s;
    for (const [i, e] of expected.after.entries()) {
      const o = observations.find((x) => x.checkpoint === `op ${i}`)?.value as View | undefined;
      const v = differs(`op ${i}`, law, o === undefined ? undefined : pickOf(o), pickOf(e.view), `after ${JSON.stringify(plan.ops[i])}`);
      if (v) return v;
    }
    return pass;
  };

const checkNav = compare(LAW_NAV, (v) => ({
  mi: v.mi,
  rank: v.rank,
  depth: v.depth,
  cursor: v.cursor,
  choosing: v.choosing,
  enabled: v.enabled,
}));
const checkKeep = compare(LAW_KEEP, (v) => ({
  studying: v.studying,
  steps: v.steps,
  replaying: v.replaying,
  origin: v.origin,
}));

// --- reach ---

const STATES = [
  'branch-stepped',
  'branch-left-by-button',
  'nominal-branch-cleared',
  'nominal-branch-key',
  'replay-blocked',
  'choice-cancelled-by-nav',
  'kept-across-update',
  'recreated-after-reset',
  'discarded-while-studying',
  'branch-end-then-longer',
  'branch-back-inside',
  'study-redone',
];

const reached = (_plan: Plan, _trace: ReadonlyArray<Observation>, expected: Expected) =>
  new Set(expected.after.flatMap((a) => a.tags));

const key = (input: nav.NavInput): Op => ({ k: 'press', input, via: 'key' });
const button = (input: NavAction): Op => ({ k: 'press', input, via: 'button' });

const constructed: Array<{ name: string; enters: string[]; build: (h: History) => History }> = [
  {
    name: 'a study is undone and redone with the buttons and the keys',
    enters: ['study-redone'],
    build: () => ({
      pv: [0, 0, 0],
      ops: [{ k: 'move' }, { k: 'move' }, { k: 'move' }, button('first'), button('forward'), key('last'), key('back'), key('forward')],
    }),
  },
  {
    name: 'the owner discards a study in progress',
    enters: ['discarded-while-studying'],
    build: () => ({ pv: [1, 0, 0], ops: [{ k: 'move' }, { k: 'startReplay' }, { k: 'discard' }] }),
  },
  {
    name: 'the candidate line is stepped forward past its end, then the line grows',
    enters: ['branch-end-then-longer'],
    build: () => ({
      pv: [2, 0, 0],
      ops: [
        { k: 'branchForward', rank: 1 },
        { k: 'branchForward', rank: 1 },
        { k: 'branchForward', rank: 1 },
        { k: 'analysis', rank: 1, len: 4 },
      ],
    }),
  },
  {
    name: 'the key steps past the end of the line, then the line grows',
    enters: ['branch-end-then-longer'],
    build: () => ({
      pv: [2, 0, 0],
      ops: [{ k: 'branchForward', rank: 1 }, key('forward'), key('forward'), { k: 'analysis', rank: 1, len: 4 }, key('back')],
    }),
  },
  {
    name: 'the candidate line is stepped back inside',
    enters: ['branch-back-inside'],
    build: () => ({
      pv: [3, 0, 0],
      ops: [{ k: 'branchForward', rank: 1 }, { k: 'branchForward', rank: 1 }, { k: 'branchBack', rank: 1 }],
    }),
  },
  {
    name: 'a branch is stepped through with the keys, then left by the button',
    enters: ['branch-stepped', 'branch-left-by-button'],
    build: () => ({
      pv: [3, 2, 0],
      ops: [
        button('forward'),
        { k: 'branchForward', rank: 1 },
        { k: 'branchForward', rank: 1 },
        key('back'),
        key('forward'),
        key('back'),
        key('back'),
        { k: 'branchForward', rank: 2 },
        { k: 'branchForward', rank: 2 },
        button('back'),
      ],
    }),
  },
  {
    name: 'the branch candidate disappears, then back clears it',
    enters: ['nominal-branch-cleared'],
    build: () => ({
      pv: [2, 0, 0],
      ops: [{ k: 'branchForward', rank: 1 }, { k: 'analysis', rank: 1, len: 0 }, key('back')],
    }),
  },
  {
    name: 'the branch candidate disappears away from the start, then the key goes back a move',
    enters: ['nominal-branch-key'],
    build: () => ({
      pv: [2, 0, 0],
      ops: [button('forward'), { k: 'branchForward', rank: 1 }, { k: 'analysis', rank: 1, len: 0 }, key('back')],
    }),
  },
  {
    name: 'an evaluation line is replayed before studying, and the arrows do nothing',
    enters: ['replay-blocked'],
    build: () => ({ pv: [2, 2, 2], ops: [button('forward'), { k: 'startReplay' }, button('back'), key('forward'), key('last')] }),
  },
  {
    name: 'a promotion choice is cancelled by escape and by an arrow',
    enters: ['choice-cancelled-by-nav'],
    build: () => ({ pv: [2, 0, 0], ops: [{ k: 'promoMove' }, key('escape'), { k: 'promoMove' }, button('back')] }),
  },
  {
    name: 'a study from a branch survives a shorter line, and reset follows the kifu',
    enters: ['kept-across-update', 'recreated-after-reset'],
    build: () => ({
      pv: [3, 0, 0],
      ops: [
        { k: 'branchForward', rank: 1 },
        { k: 'branchForward', rank: 1 },
        { k: 'branchForward', rank: 1 },
        { k: 'move' },
        { k: 'analysis', rank: 1, len: 1 },
        { k: 'move' },
        { k: 'reset' },
      ],
    }),
  },
];

const histories = {
  arbitrary: historyArb,
  states: STATES,
  runs: 200,
  fixedSeeds: [20261211],
  constructed,
};

const corruptOp =
  (i: number, change: (v: View) => View) => (trace: ReadonlyArray<Observation>) =>
    trace.map((o) => (o.checkpoint === `op ${i}` ? { ...o, value: change(o.value as View) } : o));

oracleProperty({
  id: 'board-nav-buttons-and-keys',
  owns: [
    'src/lib/boardNav.ts#routeNav',
    'src/lib/boardNav.ts#kifuNavMove',
    'src/lib/boardNav.ts#kifuMainMove',
    'src/lib/boardNav.ts#kifuBranchForward',
    'src/lib/boardNav.ts#kifuBranchBack',
    'src/lib/boardNav.ts#shouldRecreateStudy',
  ],
  law: {
    statement:
      'どの操作列の後でも、盤の ◀ ▶ ≪ ≫ と ← → Home End は、選択待ちならどれも（Escape も）取り消し、読み筋の再生中は何も起きず、検討中は undo / redo。それ以外は棋譜の手送りで、盤のボタンは分岐中でも本筋を送り（1 回で分岐を抜ける）、← → は分岐の中を 1 手ずつ動いて先頭で本筋へ戻り、Home End は本筋の端へ。ボタンは押して何かが起きるときだけ押せる。',
    authority:
      'prd/12 §3.1（検討中のコントローラー行）・§3.2（選択待ちの振り替え・再生中の手送り）、prd/05 §2.1（キーボード操作）。Decision by Daiius (GitHub Daiius), 2026-12-10: 検討前の読み筋の再生中も手送りを無効にする・出題の選択待ちも同じ振り替え。Decision by Daiius (GitHub Daiius), 2026-12-11: 盤の ◀ ▶ は本筋、読み筋の ◀ ▶ と ← → は分岐の中（他の将棋アプリと同じ感覚）',
    limits: '検討の手順の中身・評価の要求・スライダー・グラフのクリックは見ない。出題の画面の組み立ては見ない。',
  },
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checkNav,
  calibrations: [
    {
      name: 'the back button steps inside the branch instead of leaving it',
      law: LAW_NAV,
      history: { constructed: 'a branch is stepped through with the keys, then left by the button' },
      corrupt: corruptOp(9, (v) => ({ ...v, mi: 1, rank: 2, depth: 1 })),
    },
  ],
});

oracleProperty({
  id: 'board-study-lives-until-reset',
  owns: [
    'src/lib/boardNav.ts#routeNav',
    'src/lib/boardNav.ts#kifuNavMove',
    'src/lib/boardNav.ts#kifuMainMove',
    'src/lib/boardNav.ts#kifuBranchForward',
    'src/lib/boardNav.ts#kifuBranchBack',
    'src/lib/boardNav.ts#shouldRecreateStudy',
  ],
  law: {
    statement:
      'どの操作列の後でも、検討は「棋譜に戻る」を押すか、持ち主が捨てさせる（出題の解答後に手順を叩く）まで残り、解析の更新で棋譜側の見ている位置が変わっても捨てられない。検討していなければ、検討盤は棋譜側が今見ている位置から作られ、読み筋の再生も消える。',
    authority:
      'prd/12 §3.1「検討を抜けるのは『棋譜に戻る』を押したときだけ」、prd/13 §7.12（手順を叩いたら検討を捨てる）。Decision by Daiius (GitHub Daiius), 2026-12-10: 解析の更新で読み筋が変わっても検討を残す',
    limits: '持ち主が検討を捨てさせる口（`discardKey`。出題の解答後に手順を叩いた）は、何の操作かを抽象して 1 つの操作として扱う。',
  },
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checkKeep,
  calibrations: [
    {
      name: 'the study is discarded when the line gets shorter',
      law: LAW_KEEP,
      history: { constructed: 'a study from a branch survives a shorter line, and reset follows the kifu' },
      corrupt: corruptOp(4, (v) => ({ ...v, studying: false, steps: 1 })),
    },
  ],
});
