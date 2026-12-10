/**
 * 盤の殻（`lib/boardShell.ts`）の oracle（TanStack Oracles。実験・枝 try/oracles）。
 *
 * 盤を出す画面はどれも殻を通す。画面ごとの違いは方針だけで渡す: 検討盤（棋譜詳細・出題の解答後）は自由編集で
 * 手順を積み（`STUDY_POLICY`）、出題の解く前はルールどおりに指して判定に送る（`SOLVE_POLICY`）。どちらの方針でも
 * 成り立つ約束と、方針ごとの約束を分けて書く。
 *
 * どの方針でも成り立つ約束。
 * - 成 / 不成の選択待ちの間は、選ぶ・取り消す・「戻る」以外のどの操作もその手の取り消しになる（手送りも。prd/12 §3.2）。
 * - 読み筋の再生は確定前の見せ方で、盤・駒台・手番・成りを触ると、再生位置までの読み筋を手順に積んでから操作が乗る。
 *   何も起きない操作では積まない。「評価する」は積んでから評価する。「戻る」は積まずに捨てる。再生を始めたら選択を解く。
 * - 局面が変わったときだけ、評価を古い扱いにする依頼が出る。
 *
 * 方針ごとの約束。
 * - 検討盤: 手送りは検討中なら undo / redo、それ以外は持ち主の手送り。持ち主の局面が変わっても、検討中は捨てない
 *   （持ち主が捨てさせたときだけ捨てる）。判定は依頼しない。
 * - 出題の解く前: 手順を持たないので、手送りはいつも持ち主の手送り（手順の再生）。手を指し終えたら（成 / 不成を
 *   選んだら）、その手の判定を 1 回だけ依頼する。
 *
 * 範囲外。盤そのものの選択・手・undo / redo の中身は study.oracle、手送りの表は boardNav.oracle が見る。
 * ここではそれらを部品として使い、殻がどう組み合わせて呼ぶかを見る。出題の判定の後の流れ（不正解・答えを見る）は
 * drillFlow.oracle が見る。
 */
import fc from 'fast-check';
import { differs, oracleProperty, pass, type Observation, type Verdict } from '@tanstack/oracles';
import {
  applyMove,
  createInitialState,
  handCount,
  moveDestinations,
  parseSfen,
  pieceAt,
  positionSfen,
  type BoardState,
  type HandPieceKind,
  type Side,
  type SquareRef,
} from 'shared';
import type { NavAction } from '../keyboardNav';
import type { NavInput, NavVia } from '../boardNav';
import * as study from '../study';
import * as shell from '../boardShell';

// --- 起点 ---

const START_SFENS = [
  positionSfen(createInitialState()),
  positionSfen(['7g7f', '3c3d', '8h2b+', '3a2b', 'B*4e', 'B*6e'].reduce((s, m) => applyMove(s, m), createInitialState())),
  '4k4/P8/9/4S4/9/9/7p1/9/4K4 b NGp 1',
] as const;
const HAND_KINDS = ['P', 'L', 'N', 'S', 'G', 'B', 'R'] as const;
const NAV: NavAction[] = ['back', 'forward', 'first', 'last'];

const usiSq = ({ row, col }: SquareRef) => `${9 - col}${String.fromCharCode(97 + row)}`;
const sqOfIndex = (n: number): SquareRef => ({ row: Math.floor(n / 9) % 9, col: n % 9 });

/**
 * 評価の読み筋の代わり（テストの道具）。今の局面から、手番側の最初に動ける駒を最初の行き先へ動かす、を 3 手。
 * エンジンの読み筋と同じく、その局面から指せる手の並び
 */
const pvOf = (state: BoardState): string[] => {
  const pv: string[] = [];
  let s = state;
  for (let i = 0; i < 3; i++) {
    let found: string | null = null;
    for (let n = 0; n < 81 && found === null; n++) {
      const q = sqOfIndex(n);
      if (pieceAt(s, q)?.side !== s.sideToMove) continue;
      const dests = moveDestinations(s, q);
      if (dests.length > 0) found = `${usiSq(q)}${usiSq(dests[0])}`;
    }
    if (found === null) break;
    pv.push(found);
    s = applyMove(s, found);
  }
  return pv;
};

/** 持ち主の手送りで動けるか（テストの道具）。ボタンの ≫ だけ動けない、として、`via` が渡っていることを見分ける */
const baseCan = (action: NavAction, via: NavVia) => !(action === 'last' && via === 'button');

// --- 履歴 ---

type Op =
  | { k: 'tap'; n: number }
  | { k: 'hand'; who: 'mover' | 'other'; piece: number }
  | { k: 'tray'; who: 'mover' | 'other' }
  | { k: 'choose'; promote: boolean }
  | { k: 'cancel' }
  | { k: 'nav'; input: NavInput; via: NavVia }
  | { k: 'reset' | 'toggleTurn' | 'togglePromotion' | 'evaluate' }
  | { k: 'replay'; depth: number }
  | { k: 'base'; discard: boolean };

type PolicyName = 'study' | 'solve';

interface History {
  start: number;
  policy: PolicyName;
  ops: Op[];
}

const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 12, arbitrary: fc.record({ k: fc.constant('tap' as const), n: fc.nat(1000) }) },
  {
    weight: 2,
    arbitrary: fc.record({ k: fc.constant('hand' as const), who: fc.constantFrom<'mover' | 'other'>('mover', 'other'), piece: fc.nat(6) }),
  },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('tray' as const), who: fc.constantFrom<'mover' | 'other'>('mover', 'other') }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant('choose' as const), promote: fc.boolean() }) },
  {
    weight: 4,
    arbitrary: fc.record({
      k: fc.constant('nav' as const),
      input: fc.constantFrom<NavInput>('back', 'forward', 'first', 'last', 'escape'),
      via: fc.constantFrom<NavVia>('button', 'key'),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      k: fc.constantFrom('cancel' as const, 'reset' as const, 'toggleTurn' as const, 'togglePromotion' as const, 'evaluate' as const),
    }),
  },
  { weight: 2, arbitrary: fc.record({ k: fc.constant('replay' as const), depth: fc.nat(3) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('base' as const), discard: fc.boolean() }) },
);

const historyArb: fc.Arbitrary<History> = fc.record({
  start: fc.nat(START_SFENS.length - 1),
  policy: fc.constantFrom<PolicyName>('study', 'solve'),
  ops: fc.array(opArb, { maxLength: 25 }),
});

// --- 計画（画面が描くものだけを叩く） ---
//
// - 盤: 選択が無ければ駒のあるマス（解く前は手番側の駒）、選択があれば 3 回に 2 回は塗られた行き先、それ以外は任意のマス
// - 駒台: 持っている駒だけ（解く前は手番側だけ）。持っていなければ盤を叩く
// - 受け皿・「戻る」・手番・成りの切り替え・評価・再生は検討盤だけ（解く前には無い）。無い画面では ◀（キー）に読み替える
// - 再生は評価が済んでいるときだけ始められ、選択待ちの間は評価が済んでいない（`StudyBoard`）
//
// 計画は「どの操作か」だけを決め、マスの具体は実行の時点の局面で決める（モデルと driver が同じ `pick` を使う）

type Plan = History;
const resolve = (h: History): Plan => h;

const policyOf = (p: PolicyName) => (p === 'study' ? shell.STUDY_POLICY : shell.SOLVE_POLICY);

/** その時点の局面で、叩くマスを決める（テストの道具。モデルと driver が同じものを使う） */
const pickSquare = (shown: study.StudySession, n: number, policy: PolicyName): SquareRef => {
  // 900 以上はマスを名指しする（作った履歴が使う。n - 900 = row * 9 + col）
  if (n >= 900) return sqOfIndex(Math.min(80, n - 900));
  const state = study.currentState(shown);
  const sel = shown.selection;
  if (sel !== null) {
    const dests = study.selectionDestinations(shown) ?? [];
    if (dests.length > 0 && n % 3 !== 0) return dests[n % dests.length];
    return sqOfIndex(n);
  }
  const pieces: SquareRef[] = [];
  for (let i = 0; i < 81; i++) {
    const p = pieceAt(state, sqOfIndex(i));
    if (p && (policy === 'study' || p.side === state.sideToMove)) pieces.push(sqOfIndex(i));
  }
  return pieces.length > 0 ? pieces[n % pieces.length] : sqOfIndex(n);
};

type Event = shell.ShellEvent | { k: 'base'; discard: boolean } | { k: 'none' };

/** 操作を殻への入力にする（画面に無い操作は読み替える） */
const eventOf = (shown: study.StudySession, choosing: boolean, op: Op, policy: PolicyName): Event => {
  const state = study.currentState(shown);
  const studyOnly = op.k === 'tray' || op.k === 'reset' || op.k === 'toggleTurn' || op.k === 'togglePromotion' || op.k === 'evaluate' || op.k === 'replay';
  if (policy === 'solve' && studyOnly) return { k: 'nav', input: 'back', via: 'key' };
  switch (op.k) {
    case 'tap':
      return { k: 'square', square: pickSquare(shown, op.n, policy) };
    case 'hand': {
      const side: Side = op.who === 'mover' || policy === 'solve' ? state.sideToMove : state.sideToMove === 'sente' ? 'gote' : 'sente';
      const owned = HAND_KINDS.filter((k) => handCount(state, side, k) > 0);
      if (owned.length === 0) return { k: 'square', square: pickSquare(shown, op.piece, policy) };
      return { k: 'hand', side, kind: owned[op.piece % owned.length] as HandPieceKind };
    }
    case 'tray': {
      const side: Side = op.who === 'mover' ? state.sideToMove : state.sideToMove === 'sente' ? 'gote' : 'sente';
      return { k: 'tray', side };
    }
    case 'choose':
      return { k: 'choose', promote: op.promote };
    case 'cancel':
      return { k: 'cancelChoice' };
    case 'nav':
      return { k: 'nav', input: op.input, via: op.input === 'escape' ? 'key' : op.via };
    case 'replay':
      if (choosing) return { k: 'none' };
      return { k: 'replay', replay: op.depth === 0 ? null : { candidate: 0, depth: op.depth } };
    case 'base':
      return op;
    default:
      return { k: op.k };
  }
};

// --- model ---

interface M {
  session: study.StudySession;
  replay: { candidate: number; depth: number } | null;
  /** 持ち主の鍵（起点の位置と、捨てさせた回数） */
  baseNo: number;
  discardNo: number;
  /** 検討盤を作った時点の鍵 */
  seenBase: number;
  seenDiscard: number;
}

type Effect =
  | { k: 'base'; action: NavAction; via: NavVia }
  | { k: 'positionChanged' }
  | { k: 'evaluate'; sfen: string }
  | { k: 'submit'; move: string };

const sfenOf = (s: study.StudySession) => positionSfen(study.currentState(s));
const stepsOf = (s: study.StudySession) => s.steps.map((x) => positionSfen(x.state));
const sameSession = (a: study.StudySession, b: study.StudySession) =>
  JSON.stringify([stepsOf(a), a.steps.map((x) => x.move), a.cursor, a.selection, study.isChoosingPromotion(a)]) ===
  JSON.stringify([stepsOf(b), b.steps.map((x) => x.move), b.cursor, b.selection, study.isChoosingPromotion(b)]);

const mShown = (m: M) =>
  m.replay === null ? m.session : study.commitReplay(m.session, pvOf(study.currentState(m.session)), m.replay.depth);
const mStudying = (m: M, policy: PolicyName) => policy === 'study' && m.session.steps.length > 1;

interface View {
  sfens: string[];
  cursor: number;
  shown: string;
  sel: unknown;
  choosing: boolean;
  replay: { candidate: number; depth: number } | null;
  studying: boolean;
  canNav: Record<NavAction, boolean>;
  tray: boolean;
  effects: Effect[];
}

/**
 * 手送りの表（モデル側。boardNav.oracle の law と同じ表を、この方針の言葉で）:
 * 選択待ち → 取り消し / Escape → 何もしない / 再生中 → 何もしない / 検討中 → undo / redo / それ以外 → 持ち主
 */
const mNav = (m: M, input: NavInput, via: NavVia, policy: PolicyName): 'cancel' | 'undo' | 'redo' | 'undoAll' | 'redoAll' | 'base' | null => {
  if (study.isChoosingPromotion(m.session)) return 'cancel';
  if (input === 'escape') return null;
  if (m.replay !== null) return null;
  if (mStudying(m, policy)) {
    const last = m.session.steps.length - 1;
    if (input === 'back') return m.session.cursor > 0 ? 'undo' : null;
    if (input === 'first') return m.session.cursor > 0 ? 'undoAll' : null;
    if (input === 'forward') return m.session.cursor < last ? 'redo' : null;
    return m.session.cursor < last ? 'redoAll' : null;
  }
  return baseCan(input, via) ? 'base' : null;
};

const viewOf = (m: M, policy: PolicyName, effects: Effect[]): View => {
  const shown = mShown(m);
  return {
    sfens: stepsOf(m.session),
    cursor: m.session.cursor,
    shown: sfenOf(shown),
    sel: m.session.selection,
    choosing: study.isChoosingPromotion(m.session),
    replay: m.replay,
    studying: mStudying(m, policy),
    canNav: Object.fromEntries(NAV.map((a) => [a, mNav(m, a, 'button', policy) !== null])) as Record<NavAction, boolean>,
    tray: study.canPutSelectionOnHand(shown),
    effects,
  };
};

const startSession = (plan: Plan) =>
  study.createStudySession(parseSfen(START_SFENS[plan.start])!, plan.policy === 'study' ? 'free' : 'rules');

const stepModel = (m: M, ev: Event, policy: PolicyName, tags: Set<string>): { m: M; effects: Effect[] } => {
  const shown = mShown(m);
  const choosing = study.isChoosingPromotion(m.session);
  const none = { m, effects: [] as Effect[] };
  /** 盤を触った結果を手順にする。何も起きなければ再生も確定しない。局面が変わったら評価を古い扱いに */
  const commit = (next: study.StudySession, extra: Effect[] = []) => {
    if (sameSession(next, shown)) return none;
    if (m.replay !== null && next !== shown) tags.add('replay-committed');
    const effects: Effect[] = sfenOf(next) !== sfenOf(m.session) || next.cursor !== m.session.cursor ? [{ k: 'positionChanged' }] : [];
    return { m: { ...m, session: next, replay: null }, effects: [...effects, ...extra] };
  };
  const cancel = () => {
    tags.add('choice-redirected');
    return commit(study.cancelPromotion(m.session));
  };
  /** 指し終えたら判定を依頼する（解く前だけ） */
  const played = (next: study.StudySession, chosen: boolean) => {
    const done = (chosen || next.cursor > shown.cursor) && !study.isChoosingPromotion(next);
    if (policy === 'solve' && done && next.cursor >= 1) {
      tags.add('submitted');
      return commit(next, [{ k: 'submit', move: study.lastMove(next)! }]);
    }
    return commit(next);
  };

  if (ev.k === 'none') return none;
  if (ev.k === 'base') {
    const next = { ...m, baseNo: ev.discard ? m.baseNo : m.baseNo + 1, discardNo: ev.discard ? m.discardNo + 1 : m.discardNo };
    const studying = mStudying(m, policy);
    if (ev.discard || !studying) {
      if (studying) tags.add('discarded-while-studying');
      // 作り直す起点はいつも最初の局面（持ち主の局面の代わり）
      const fresh = study.createStudySession(m.session.steps[0].state, m.session.mode);
      return { m: { ...next, session: fresh, replay: null, seenBase: next.baseNo, seenDiscard: next.discardNo }, effects: [] };
    }
    tags.add('kept-across-base');
    return { m: next, effects: [] };
  }
  if (choosing && ev.k !== 'choose' && ev.k !== 'reset' && ev.k !== 'cancelChoice' && ev.k !== 'nav') return cancel();
  switch (ev.k) {
    case 'square':
      return played(study.resolvePromotion(shown, study.tapSquare(shown, ev.square)), false);
    case 'hand':
      return commit(study.tapHand(shown, ev.side, ev.kind));
    case 'tray':
      return study.canPutSelectionOnHand(shown) ? commit(study.tapHand(shown, ev.side)) : none;
    case 'choose':
      if (!choosing) return none;
      tags.add('choice-made');
      return played(study.choosePromotion(m.session, ev.promote), true);
    case 'cancelChoice':
      return choosing ? cancel() : none;
    case 'nav': {
      const r = mNav(m, ev.input, ev.via, policy);
      if (r === null) {
        if (m.replay !== null && ev.input !== 'escape') tags.add('nav-blocked-by-replay');
        return none;
      }
      if (r === 'cancel') return cancel();
      if (r === 'base') return { m, effects: [{ k: 'base', action: ev.input as NavAction, via: ev.via }] };
      tags.add('undo-redo');
      const op = { undo: study.undo, redo: study.redo, undoAll: study.undoAll, redoAll: study.redoAll }[r];
      return commit(op(m.session));
    }
    case 'reset':
      if (m.replay !== null) tags.add('reset-while-replaying');
      return commit(study.resetStudy(m.session));
    case 'toggleTurn':
      return commit(study.toggleTurn(shown));
    case 'togglePromotion':
      return commit(study.togglePromotion(shown));
    case 'replay':
      if (ev.replay !== null && m.session.selection !== null) tags.add('replay-cleared-selection');
      return {
        m: { ...m, session: ev.replay !== null ? study.clearSelection(m.session) : m.session, replay: ev.replay },
        effects: [],
      };
    case 'evaluate':
      if (m.replay !== null) tags.add('evaluate-while-replaying');
      return { m: { ...m, session: shown, replay: null }, effects: [{ k: 'evaluate', sfen: sfenOf(shown) }] };
  }
};

interface Expected {
  after: Array<{ view: View; tags: string[] }>;
}

const model = (plan: Plan): Expected => {
  let m: M = { session: startSession(plan), replay: null, baseNo: 0, discardNo: 0, seenBase: 0, seenDiscard: 0 };
  const after: Expected['after'] = [];
  for (const op of plan.ops) {
    const tags = new Set<string>();
    const ev = eventOf(mShown(m), study.isChoosingPromotion(m.session), op, plan.policy);
    const step = stepModel(m, ev, plan.policy, tags);
    m = step.m;
    after.push({ view: viewOf(m, plan.policy, step.effects), tags: [...tags] });
  }
  return { after };
};

// --- driver ---
//
// 画面（`StudyBoard`・出題の解く前）と同じ組み立て: 描画のたびに `shellAfterBase`、操作は `stepShell`、
// 盤に出すのは `shownOf`、ボタンの可否は `shellCanNav`、受け皿は `shellTrayShown`。

const effectOf = (e: shell.ShellEffect): Effect => {
  switch (e.k) {
    case 'base':
      return { k: 'base', action: e.action, via: e.via };
    case 'positionChanged':
      return { k: 'positionChanged' };
    case 'evaluate':
      return { k: 'evaluate', sfen: sfenOf(e.session) };
    case 'submit':
      return { k: 'submit', move: e.move };
  }
};

const driver = (plan: Plan, observe: (checkpoint: string, value: unknown) => void) => {
  try {
    const policy = policyOf(plan.policy);
    const start = startSession(plan);
    let baseNo = 0;
    let discardNo = 0;
    const keys = () => ({ baseKey: String(baseNo), discardKey: String(discardNo) });
    let s = shell.createShell(start, keys());
    const ctxOf = (x: shell.ShellState): shell.ShellContext => ({
      replayPv: x.replay !== null ? pvOf(study.currentState(x.session)) : [],
      baseCan,
    });
    plan.ops.forEach((op, i) => {
      const shown = shell.shownOf(s, ctxOf(s));
      const ev = eventOf(shown, study.isChoosingPromotion(s.session), op, plan.policy);
      let effects: Effect[] = [];
      if (ev.k === 'base') {
        if (ev.discard) discardNo += 1;
        else baseNo += 1;
      } else if (ev.k !== 'none') {
        const step = shell.stepShell(s, ev, ctxOf(s), policy);
        s = step.state;
        effects = step.effects.map(effectOf);
      }
      // 描画: 持ち主の局面が変わっていれば作り直す（起点はいつも同じ局面から）
      const origin = s.session.steps[0].state;
      const mode = s.session.mode;
      const rebuilt = shell.shellAfterBase(s, keys(), policy, () => study.createStudySession(origin, mode));
      if (rebuilt !== null) s = rebuilt;
      const ctx = ctxOf(s);
      observe(`op ${i}`, {
        sfens: stepsOf(s.session),
        cursor: s.session.cursor,
        shown: sfenOf(shell.shownOf(s, ctx)),
        sel: s.session.selection,
        choosing: study.isChoosingPromotion(s.session),
        replay: s.replay,
        studying: shell.shellStudying(s, policy),
        canNav: Object.fromEntries(NAV.map((a) => [a, shell.shellCanNav(s, policy, ctx, a)])) as Record<NavAction, boolean>,
        tray: shell.shellTrayShown(s, ctx),
        effects,
      } satisfies View);
    });
  } catch (e) {
    observe('error', String(e));
  }
};

// --- check ---

const LAW_CHOICE = 'a pending promotion turns every other input into cancelling it';
const LAW_REPLAY = 'a replayed line is a preview that a touch commits';
const LAW_EFFECTS = 'the shell asks the screen for exactly what changed';
const LAW_POLICY = 'each screen keeps its own history and submit rules';

const compare =
  (law: string, pickOf: (v: View, tags: string[]) => unknown, when: (plan: Plan) => boolean = () => true) =>
  (plan: Plan, observations: ReadonlyArray<Observation>, expected: Expected): Verdict => {
    const thrown = differs('error', law, observations.find((o) => o.checkpoint === 'error')?.value ?? null, null, 'production threw');
    if (thrown) return thrown;
    if (!when(plan)) return pass;
    for (const [i, e] of expected.after.entries()) {
      const o = observations.find((x) => x.checkpoint === `op ${i}`)?.value as View | undefined;
      const v = differs(`op ${i}`, law, o === undefined ? undefined : pickOf(o, e.tags), pickOf(e.view, e.tags), `after ${JSON.stringify(plan.ops[i])}`);
      if (v) return v;
    }
    return pass;
  };

const checkChoice = compare(LAW_CHOICE, (v, tags) =>
  tags.includes('choice-redirected') ? { sfens: v.sfens, cursor: v.cursor, choosing: v.choosing, effects: v.effects } : { choosing: v.choosing, canNav: v.canNav },
);
const checkReplay = compare(LAW_REPLAY, (v) => ({ sfens: v.sfens, cursor: v.cursor, shown: v.shown, replay: v.replay, sel: v.sel, tray: v.tray }));
const checkEffects = compare(LAW_EFFECTS, (v) => v.effects);
const checkPolicy = compare(LAW_POLICY, (v) => ({ studying: v.studying, canNav: v.canNav, sfens: v.sfens, submits: v.effects.filter((e) => e.k === 'submit') }));

// --- reach ---

const STATES = [
  'choice-redirected',
  'choice-made',
  'submitted',
  'replay-committed',
  'nav-blocked-by-replay',
  'reset-while-replaying',
  'evaluate-while-replaying',
  'replay-cleared-selection',
  'undo-redo',
  'kept-across-base',
  'discarded-while-studying',
];

const reached = (_plan: Plan, _trace: ReadonlyArray<Observation>, expected: Expected) =>
  new Set(expected.after.flatMap((a) => a.tags));

// --- 作った履歴 ---

/** `usi` のマスを名指しで叩く */
const tap = (usi: string): Op => ({ k: 'tap', n: 900 + (usi.charCodeAt(1) - 97) * 9 + (9 - Number(usi[0])) });
const navKey = (input: NavInput): Op => ({ k: 'nav', input, via: 'key' });
const navButton = (input: NavInput): Op => ({ k: 'nav', input, via: 'button' });

const constructed: Array<{ name: string; enters: string[]; build: (h: History) => History }> = [
  {
    name: 'solve: the silver promotes after a choice, and the answer is submitted',
    enters: ['choice-made', 'submitted'],
    build: () => ({ start: 2, policy: 'solve', ops: [tap('5d'), tap('5c'), { k: 'choose', promote: true }] }),
  },
  {
    name: 'study: a pending promotion is cancelled by a hand tap and by an arrow',
    enters: ['choice-redirected'],
    build: () => ({
      start: 2,
      policy: 'study',
      ops: [
        tap('5d'),
        tap('5c'),
        { k: 'hand', who: 'mover', piece: 0 },
        tap('5d'),
        tap('5c'),
        navButton('back'),
        tap('5d'),
        tap('5c'),
        { k: 'cancel' },
      ],
    }),
  },
  {
    name: 'study: a replayed line is blocked for arrows, committed by a touch, reset and evaluated',
    enters: ['replay-committed', 'nav-blocked-by-replay', 'reset-while-replaying', 'evaluate-while-replaying', 'replay-cleared-selection'],
    build: () => ({
      start: 0,
      policy: 'study',
      ops: [
        tap('7g'),
        { k: 'replay', depth: 2 },
        navKey('back'),
        { k: 'toggleTurn' },
        { k: 'replay', depth: 1 },
        { k: 'reset' },
        tap('2g'),
        { k: 'replay', depth: 3 },
        { k: 'evaluate' },
      ],
    }),
  },
  {
    name: 'study: undo and redo, then the owner moves and later discards',
    enters: ['undo-redo', 'kept-across-base', 'discarded-while-studying'],
    build: () => ({
      start: 0,
      policy: 'study',
      ops: [tap('7g'), tap('7f'), navButton('back'), navKey('forward'), { k: 'base', discard: false }, { k: 'base', discard: true }],
    }),
  },
];

const histories = {
  arbitrary: historyArb,
  states: STATES,
  runs: 100,
  fixedSeeds: [20261211],
  constructed,
};

const corruptOp =
  (i: number, change: (v: View) => View) => (trace: ReadonlyArray<Observation>) =>
    trace.map((o) => (o.checkpoint === `op ${i}` ? { ...o, value: change(o.value as View) } : o));


oracleProperty({
  id: 'shell-choice-redirect',
  owns: [
    'src/lib/boardShell.ts#createShell',
    'src/lib/boardShell.ts#shellAfterBase',
    'src/lib/boardShell.ts#shownOf',
    'src/lib/boardShell.ts#shellStudying',
    'src/lib/boardShell.ts#shellNavState',
    'src/lib/boardShell.ts#shellCanNav',
    'src/lib/boardShell.ts#shellTrayShown',
    'src/lib/boardShell.ts#stepShell',
  ],
  law: {
    statement:
      'どの方針・どの操作列でも、成 / 不成の選択待ちの間は、選ぶ・取り消す・「戻る」以外のどの操作も（盤・駒台・手送り・手番・成りの切り替え・評価）その手の取り消しになり、指す前の手順に戻る。選択待ちの間は ◀ ▶ ≪ ≫ がどれも押せる。',
    authority: 'prd/12 §3.2（成 / 不成の選択・2026-10-30）、prd/13 §7.1。Decision by Daiius (GitHub Daiius), 2026-12-10: 出題の選択待ちも同じ振り替え',
    limits: '取り消しの中身（手順がどう戻るか）は study.oracle が見る。',
  },
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checkChoice,
  calibrations: [
    {
      name: 'the arrow undoes instead of cancelling',
      law: LAW_CHOICE,
      history: { constructed: 'study: a pending promotion is cancelled by a hand tap and by an arrow' },
      corrupt: corruptOp(5, (v) => ({ ...v, choosing: true })),
    },
  ],
});

oracleProperty({
  id: 'shell-replay-preview',
  owns: [
    'src/lib/boardShell.ts#createShell',
    'src/lib/boardShell.ts#shellAfterBase',
    'src/lib/boardShell.ts#shownOf',
    'src/lib/boardShell.ts#shellStudying',
    'src/lib/boardShell.ts#shellNavState',
    'src/lib/boardShell.ts#shellCanNav',
    'src/lib/boardShell.ts#shellTrayShown',
    'src/lib/boardShell.ts#stepShell',
  ],
  law: {
    statement:
      '検討盤のどの操作列でも、読み筋の再生中は盤に再生位置までを積んだ局面を出し、盤・駒台・手番・成りを触ると再生位置までを手順に積んでから操作が乗る（何も起きない操作では積まない）。「評価する」は積んでから評価し、「戻る」は積まずに捨てる。再生を始めたら選択を解く。',
    authority: 'prd/12 §3.2（咎め筋の再生・決定 2026-09-01）、`StudyBoard` の `edit` / `changeReplay` の JSDoc',
    limits: '読み筋はテストの道具（手番側の最初に動ける駒を動かす 3 手）で代える。評価の要求の中身は見ない。',
  },
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checkReplay,
  calibrations: [
    {
      name: 'reset commits the replayed line',
      law: LAW_REPLAY,
      history: { constructed: 'study: a replayed line is blocked for arrows, committed by a touch, reset and evaluated' },
      corrupt: corruptOp(5, (v) => ({ ...v, sfens: [...v.sfens, v.shown] })),
    },
  ],
});

oracleProperty({
  id: 'shell-effects',
  owns: [
    'src/lib/boardShell.ts#createShell',
    'src/lib/boardShell.ts#shellAfterBase',
    'src/lib/boardShell.ts#shownOf',
    'src/lib/boardShell.ts#shellStudying',
    'src/lib/boardShell.ts#shellNavState',
    'src/lib/boardShell.ts#shellCanNav',
    'src/lib/boardShell.ts#shellTrayShown',
    'src/lib/boardShell.ts#stepShell',
  ],
  law: {
    statement:
      'どの方針・どの操作列でも、殻が画面に頼むことは、局面が変わったときの「評価を古い扱いに」、持ち主の手送り（どの手送りをボタンとキーのどちらで）、「評価する」の局面、解く前に指し終えた手の判定だけで、それ以外の操作では何も頼まない。',
    authority:
      'prd/12 §3.2（局面が変わったら評価を捨てる。レビュー指摘 OCL-AED22F46）、prd/13 §7.1（指したら確定のボタンを待たずに判定する）、`lib/boardShell.ts` の JSDoc',
    limits: '頼まれたことを画面がどう実行するか（通信・評価の要求）は見ない。',
  },
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checkEffects,
  calibrations: [
    {
      name: 'the evaluation is not asked',
      law: LAW_EFFECTS,
      history: { constructed: 'study: a replayed line is blocked for arrows, committed by a touch, reset and evaluated' },
      corrupt: corruptOp(8, (v) => ({ ...v, effects: [] })),
    },
  ],
});

oracleProperty({
  id: 'shell-policy',
  owns: [
    'src/lib/boardShell.ts#createShell',
    'src/lib/boardShell.ts#shellAfterBase',
    'src/lib/boardShell.ts#shownOf',
    'src/lib/boardShell.ts#shellStudying',
    'src/lib/boardShell.ts#shellNavState',
    'src/lib/boardShell.ts#shellCanNav',
    'src/lib/boardShell.ts#shellTrayShown',
    'src/lib/boardShell.ts#stepShell',
  ],
  law: {
    statement:
      '検討盤は手順を積み、検討中の手送りは undo / redo、持ち主の局面が変わっても検討中は捨てず（持ち主が捨てさせたときだけ捨てる）、判定は頼まない。出題の解く前は手順を持たず、手送りはいつも持ち主へ渡し、手を指し終えたら（成 / 不成を選んだら）その手の判定を 1 回だけ頼む。',
    authority:
      'prd/12 §3.1（検討中のコントローラー行・出口は棋譜に戻るだけ）、prd/13 §7.1・§7.9・§7.12。Decision by Daiius (GitHub Daiius), 2026-12-10: 解析の更新で検討を捨てない',
    limits: '解く前に判定を頼んだ後の流れ（判定待ち・不正解・答えを見る）は drillFlow が持つ。',
  },
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checkPolicy,
  calibrations: [
    {
      name: 'the solved move is not submitted',
      law: LAW_POLICY,
      history: { constructed: 'solve: the silver promotes after a choice, and the answer is submitted' },
      corrupt: corruptOp(2, (v) => ({ ...v, effects: v.effects.filter((e) => e.k !== 'submit') })),
    },
  ],
});
