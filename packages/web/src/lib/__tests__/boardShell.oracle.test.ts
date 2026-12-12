/**
 * 盤の殻（`lib/boardShell.ts`）の oracle（TanStack Oracles。実験・枝 try/oracles）。
 *
 * 盤を出す画面はどれも殻を通す。画面ごとの違いは方針だけで渡す: 検討盤（棋譜詳細・出題の解答後）は手順を積み
 * （`STUDY_POLICY`）、出題の解く前は指したら判定に送る（`SOLVE_POLICY`）。殻は盤の規則を方針の `rules` 越しにだけ
 * 呼び、規則の中身（駒の動き・成り・手順）は知らない。殻が受け持つのは組み立て: いつどの規則を呼び、画面に何を頼むか。
 *
 * ```ts
 * stepShell(選択待ち, { k: 'nav', input: 'back' }, ctx, STUDY_POLICY)   // → 選択待ちの手の取り消し（undo ではない）
 * stepShell(再生中, { k: 'square', … }, ctx, STUDY_POLICY)              // → 再生位置までを手順に積んでから叩く
 * stepShell(再生中, { k: 'reset' }, ctx, STUDY_POLICY)                  // → 積まずに捨てる
 * stepShell(指し終えた, { k: 'square', … }, ctx, SOLVE_POLICY)         // → その手の判定を 1 回頼む（submit）
 * shellAfterBase(検討中, 持ち主の局面だけ変わった, STUDY_POLICY)         // → null（検討を捨てない）
 * ```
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
 * 盤の規則の代わりに、テスト用の単純な盤（下の `TOY`）を方針に渡す。局面は数で、叩いたマスの番号で「何も起きない・
 * 選ぶ・指す・選択待ちになる」が決まる。model も driver も同じ盤を使うが、これはテストのコードで本番ではない。
 * 🔒 **model は本番（`lib/study.ts`・`lib/boardShell.ts`）を import しない**（ORC-002）。
 *
 * 範囲外。本物の盤の規則は study.oracle、手送りの表は boardNav.oracle、出題の判定の後の流れは drillFlow.oracle が見る。
 * 殻と本物の規則をつないだ形は drillFlow.oracle（出題の解く前）が通しで見る。
 */
import fc from 'fast-check';
import { differs, oracleProperty, pass, type Observation, type Verdict } from '@tanstack/oracles';
import type { HandPieceKind, Side, SquareRef } from 'shared';
import type { NavAction } from '../keyboardNav';
import type { NavInput, NavVia } from '../boardNav';
import * as shell from '../boardShell';

// --- テスト用の盤 ---
//
// 局面は数。選択はマスの番号（0〜80）か持ち駒（100 + 駒の番号、後手は +10）。
// - 選択が無いとき: 3 の倍数のマスは何も起きない。それ以外は選ぶ。持ち駒は選ぶ
// - 選んでいるとき: 同じものは選択を解く。それ以外のマスは「指す」（局面を積む）。選んだ番号と叩いた番号の和が
//   4 の倍数なら選択待ち（不成の形で仮に積み、指す前の手順を覚える）
// - 受け皿: 盤の駒を選んでいて、その番号が 5 の倍数でないとき（5 の倍数は玉の代わり）だけ出る。叩くと局面を積む
// どの操作も、何も起きなければ同じ参照を返す（本物の規則の約束と同じ形）。

interface Toy {
  steps: number[];
  cursor: number;
  sel: number | null;
  choice: { steps: number[]; cursor: number } | null;
}

const HAND_KINDS: HandPieceKind[] = ['P', 'L', 'N', 'S', 'G', 'B', 'R'];
const mix = (...xs: number[]) => xs.reduce((a, x) => (a * 31 + x + 7) % 1000003, 17);
const sqIndex = (q: SquareRef) => q.row * 9 + q.col;
const toyPush = (s: Toy, p: number): Toy => ({ steps: [...s.steps.slice(0, s.cursor + 1), p], cursor: s.cursor + 1, sel: null, choice: null });
const toyAt = (s: Toy) => s.steps[s.cursor];
const toyMove = (s: Toy, to: number): Toy => {
  const sel = s.sel!;
  const next = toyPush(s, mix(toyAt(s), sel, to));
  return (sel + to) % 4 === 0 ? { ...next, choice: { steps: s.steps, cursor: s.cursor } } : next;
};
const toyNav = (s: Toy, cursor: number): Toy => (cursor === s.cursor && s.sel === null ? s : { ...s, cursor, sel: null });

const TOY: shell.BoardRules<Toy> = {
  tapSquare: (s, q) => {
    const n = sqIndex(q);
    if (s.sel === null) return n % 3 === 0 ? s : { ...s, sel: n };
    if (s.sel === n) return { ...s, sel: null };
    return toyMove(s, n);
  },
  tapHand: (s, side, kind) => {
    if (kind === undefined) return s.sel !== null && s.sel < 100 ? toyPush(s, mix(toyAt(s), s.sel, side === 'sente' ? 1 : 2)) : s;
    const h = 100 + HAND_KINDS.indexOf(kind) + (side === 'gote' ? 10 : 0);
    return { ...s, sel: s.sel === h ? null : h };
  },
  canPutOnHand: (s) => s.sel !== null && s.sel < 100 && s.sel % 5 !== 0,
  choosing: (s) => s.choice !== null,
  choosePromotion: (s, promote) => {
    if (s.choice === null) return s;
    const steps = promote ? [...s.steps.slice(0, -1), toyAt(s) + 1000003] : s.steps;
    return { ...s, steps, choice: null };
  },
  cancelPromotion: (s) => (s.choice === null ? s : { steps: s.choice.steps, cursor: s.choice.cursor, sel: null, choice: null }),
  clearSelection: (s) => (s.sel === null ? s : { ...s, sel: null }),
  commitReplay: (s, pv, depth) => {
    let t = s;
    for (const m of pv.slice(0, Math.max(0, depth))) t = toyPush(t, mix(toyAt(t), m.length, m.charCodeAt(0)));
    return t;
  },
  position: toyAt,
  cursor: (s) => s.cursor,
  lastMove: (s) => (s.cursor === 0 ? null : `m${toyAt(s)}`),
  studying: (s) => s.steps.length > 1,
  canUndo: (s) => s.cursor > 0,
  canRedo: (s) => s.cursor < s.steps.length - 1,
  undo: (s) => toyNav(s, Math.max(0, s.cursor - 1)),
  redo: (s) => toyNav(s, Math.min(s.steps.length - 1, s.cursor + 1)),
  undoAll: (s) => toyNav(s, 0),
  redoAll: (s) => toyNav(s, s.steps.length - 1),
  reset: (s) => (s.steps.length === 1 && s.sel === null ? s : { steps: [s.steps[0]], cursor: 0, sel: null, choice: null }),
  toggleTurn: (s) => toyPush(s, mix(toyAt(s), 99)),
  togglePromotion: (s) => (s.cursor === 0 ? s : { ...s, steps: [...s.steps.slice(0, -1), toyAt(s) + 1000003], sel: null }),
};

const toyStart = (start: number): Toy => ({ steps: [start], cursor: 0, sel: null, choice: null });

/** 評価の読み筋の代わり（テストの道具）。局面から決まる 3 手 */
const pvOf = (position: number): string[] => [`a${position % 7}`, `bb${position % 5}`, `ccc${position % 3}`];

/** 持ち主の手送りで動けるか（テストの道具）。ボタンの ≫ だけ動けない、として、`via` が渡っていることを見分ける */
const baseCan = (action: NavAction, via: NavVia) => !(action === 'last' && via === 'button');

// --- 履歴 ---

type Op =
  | { k: 'tap'; n: number }
  | { k: 'hand'; side: number; piece: number }
  | { k: 'tray'; side: number }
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
  { weight: 12, arbitrary: fc.record({ k: fc.constant('tap' as const), n: fc.nat(80) }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant('hand' as const), side: fc.nat(1), piece: fc.nat(6) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('tray' as const), side: fc.nat(1) }) },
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
  start: fc.nat(9),
  policy: fc.constantFrom<PolicyName>('study', 'solve'),
  ops: fc.array(opArb, { maxLength: 25 }),
});

// --- 計画（画面が描くものだけを叩く） ---
//
// - 受け皿・「戻る」・手番・成りの切り替え・評価・再生は検討盤だけ（解く前には無い）。無い画面では ◀（キー）に読み替える
// - 再生は評価が済んでいるときだけ始められ、選択待ちの間は評価が済んでいない（`StudyBoard`）

type Plan = History;
const resolve = (h: History): Plan => h;

const SIDES: Side[] = ['sente', 'gote'];
const sqOf = (n: number): SquareRef => ({ row: Math.floor(n / 9) % 9, col: n % 9 });

type Event = shell.ShellEvent | { k: 'base'; discard: boolean } | { k: 'none' };

/** 操作を殻への入力にする（画面に無い操作は読み替える）。model と driver が同じものを使う */
const eventOf = (choosing: boolean, op: Op, policy: PolicyName): Event => {
  const studyOnly = op.k === 'tray' || op.k === 'reset' || op.k === 'toggleTurn' || op.k === 'togglePromotion' || op.k === 'evaluate' || op.k === 'replay';
  if (policy === 'solve' && studyOnly) return { k: 'nav', input: 'back', via: 'key' };
  switch (op.k) {
    case 'tap':
      return { k: 'square', square: sqOf(op.n) };
    case 'hand':
      return { k: 'hand', side: SIDES[op.side], kind: HAND_KINDS[op.piece] };
    case 'tray':
      return { k: 'tray', side: SIDES[op.side] };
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
//
// 殻の組み立てを自分の言葉で持つ（盤の規則はテスト用の盤 `TOY` を直に呼ぶ）。手送りの表は boardNav の law を
// この方針の言葉で書き直したもの（`mNav`）。

interface M {
  session: Toy;
  replay: { candidate: number; depth: number } | null;
}

type Effect =
  | { k: 'base'; action: NavAction; via: NavVia }
  | { k: 'positionChanged' }
  | { k: 'evaluate'; position: number }
  | { k: 'submit'; move: string }
  | { k: 'unknown' };

const sameToy = (a: Toy, b: Toy) => JSON.stringify(a) === JSON.stringify(b);
const mShown = (m: M) => (m.replay === null ? m.session : TOY.commitReplay(m.session, pvOf(toyAt(m.session)), m.replay.depth));
const mStudying = (m: M, policy: PolicyName) => policy === 'study' && m.session.steps.length > 1;

interface View {
  session: Toy;
  shown: Toy;
  replay: { candidate: number; depth: number } | null;
  studying: boolean;
  canNav: Record<NavAction, boolean>;
  tray: boolean;
  effects: Effect[];
}

const NAV: NavAction[] = ['back', 'forward', 'first', 'last'];

/**
 * 手送りの表（boardNav.oracle の law と同じ表を、この方針の言葉で）:
 * 選択待ち → 取り消し / Escape → 何もしない / 再生中 → 何もしない / 検討中 → undo / redo / それ以外 → 持ち主
 */
const mNav = (m: M, input: NavInput, via: NavVia, policy: PolicyName): 'cancel' | 'undo' | 'redo' | 'undoAll' | 'redoAll' | 'base' | null => {
  if (m.session.choice !== null) return 'cancel';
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
    session: m.session,
    shown,
    replay: m.replay,
    studying: mStudying(m, policy),
    canNav: Object.fromEntries(NAV.map((a) => [a, mNav(m, a, 'button', policy) !== null])) as Record<NavAction, boolean>,
    tray: TOY.canPutOnHand(shown),
    effects,
  };
};

const stepModel = (m: M, ev: Event, policy: PolicyName, start: number, tags: Set<string>): { m: M; effects: Effect[] } => {
  const shown = mShown(m);
  const choosing = m.session.choice !== null;
  const none = { m, effects: [] as Effect[] };
  /** 盤を触った結果を手順にする。何も起きなければ再生も確定しない。局面が変わったら評価を古い扱いに */
  const commit = (next: Toy, extra: Effect[] = []) => {
    if (sameToy(next, shown)) return none;
    if (m.replay !== null && m.replay.depth > 0) tags.add('replay-committed');
    const effects: Effect[] = toyAt(next) !== toyAt(m.session) ? [{ k: 'positionChanged' }] : [];
    return { m: { session: next, replay: null }, effects: [...effects, ...extra] };
  };
  const cancel = () => {
    tags.add('choice-redirected');
    return commit(TOY.cancelPromotion(m.session));
  };
  /** 指し終えたら判定を依頼する（解く前だけ） */
  const played = (next: Toy, chosen: boolean) => {
    if (policy === 'solve' && (chosen || next.cursor > shown.cursor) && next.choice === null) {
      tags.add('submitted');
      return commit(next, [{ k: 'submit', move: `m${toyAt(next)}` }]);
    }
    return commit(next);
  };

  if (ev.k === 'none') return none;
  if (ev.k === 'base') {
    const studying = mStudying(m, policy);
    if (ev.discard || !studying) {
      if (studying) tags.add('discarded-while-studying');
      return { m: { session: toyStart(start), replay: null }, effects: [] };
    }
    tags.add('kept-across-base');
    return none;
  }
  if (choosing && ev.k !== 'choose' && ev.k !== 'reset' && ev.k !== 'cancelChoice' && ev.k !== 'nav') return cancel();
  switch (ev.k) {
    case 'square':
      return played(TOY.tapSquare(shown, ev.square), false);
    case 'hand':
      return commit(TOY.tapHand(shown, ev.side, ev.kind));
    case 'tray':
      return TOY.canPutOnHand(shown) ? commit(TOY.tapHand(shown, ev.side)) : none;
    case 'choose':
      if (!choosing) return none;
      tags.add('choice-made');
      return played(TOY.choosePromotion(m.session, ev.promote), true);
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
      return commit(TOY[r](m.session));
    }
    case 'reset':
      if (m.replay !== null) tags.add('reset-while-replaying');
      return commit(TOY.reset(m.session));
    case 'toggleTurn':
      return commit(TOY.toggleTurn(shown));
    case 'togglePromotion':
      return commit(TOY.togglePromotion(shown));
    case 'replay':
      if (ev.replay !== null && m.session.sel !== null) tags.add('replay-cleared-selection');
      return {
        m: { session: ev.replay !== null ? TOY.clearSelection(m.session) : m.session, replay: ev.replay },
        effects: [],
      };
    case 'evaluate':
      if (m.replay !== null) tags.add('evaluate-while-replaying');
      return { m: { session: shown, replay: null }, effects: [{ k: 'evaluate', position: toyAt(shown) }] };
  }
};

interface Expected {
  after: Array<{ view: View; tags: string[] }>;
}

const model = (plan: Plan): Expected => {
  let m: M = { session: toyStart(plan.start), replay: null };
  const after: Expected['after'] = [];
  for (const op of plan.ops) {
    const tags = new Set<string>();
    const ev = eventOf(m.session.choice !== null, op, plan.policy);
    const step = stepModel(m, ev, plan.policy, plan.start, tags);
    m = step.m;
    after.push({ view: viewOf(m, plan.policy, step.effects), tags: [...tags] });
  }
  return { after };
};

// --- driver ---
//
// 画面（`StudyBoard`・出題の解く前）と同じ組み立て: 描画のたびに `shellAfterBase`、操作は `stepShell`、
// 盤に出すのは `shownOf`、ボタンの可否は `shellCanNav`、受け皿は `shellTrayShown`。規則だけテスト用の盤に替える。

const STUDY: shell.ShellPolicy<Toy> = { onMove: 'study', rules: TOY };
const SOLVE: shell.ShellPolicy<Toy> = { onMove: 'submit', rules: TOY };

const effectOf = (e: shell.ShellEffect<Toy>): Effect => {
  switch (e.k) {
    case 'base':
      return { k: 'base', action: e.action, via: e.via };
    case 'positionChanged':
      return { k: 'positionChanged' };
    case 'evaluate':
      return { k: 'evaluate', position: toyAt(e.session) };
    case 'submit':
      return { k: 'submit', move: e.move };
    default:
      return { k: 'unknown' };
  }
};

const driver = (plan: Plan, observe: (checkpoint: string, value: unknown) => void) => {
  try {
    const policy = plan.policy === 'study' ? STUDY : SOLVE;
    let baseNo = 0;
    let discardNo = 0;
    const keys = () => ({ baseKey: String(baseNo), discardKey: String(discardNo) });
    let s = shell.createShell(toyStart(plan.start), keys());
    const ctxOf = (x: shell.ShellState<Toy>): shell.ShellContext => ({
      replayPv: x.replay !== null ? pvOf(toyAt(x.session)) : [],
      baseCan,
    });
    plan.ops.forEach((op, i) => {
      const ev = eventOf(s.session.choice !== null, op, plan.policy);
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
      const rebuilt = shell.shellAfterBase(s, keys(), policy, () => toyStart(plan.start));
      if (rebuilt !== null) s = rebuilt;
      const ctx = ctxOf(s);
      observe(`op ${i}`, {
        session: s.session,
        shown: shell.shownOf(s, policy, ctx),
        replay: s.replay,
        studying: shell.shellStudying(s, policy),
        canNav: Object.fromEntries(NAV.map((a) => [a, shell.shellCanNav(s, policy, ctx, a)])) as Record<NavAction, boolean>,
        tray: shell.shellTrayShown(s, policy, ctx),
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
  (law: string, pickOf: (v: View) => unknown) =>
  (plan: Plan, observations: ReadonlyArray<Observation>, expected: Expected): Verdict => {
    const thrown = differs('error', law, observations.find((o) => o.checkpoint === 'error')?.value ?? null, null, 'production threw');
    if (thrown) return thrown;
    for (const [i, e] of expected.after.entries()) {
      const o = observations.find((x) => x.checkpoint === `op ${i}`)?.value as View | undefined;
      const v = differs(`op ${i}`, law, o === undefined ? undefined : pickOf(o), pickOf(e.view), `after ${JSON.stringify(plan.ops[i])}`);
      if (v) return v;
    }
    return pass;
  };

const checkChoice = compare(LAW_CHOICE, (v) => ({ session: v.session, canNav: v.canNav }));
const checkReplay = compare(LAW_REPLAY, (v) => ({ session: v.session, shown: v.shown, replay: v.replay, tray: v.tray }));
const checkEffects = compare(LAW_EFFECTS, (v) => v.effects);
const checkPolicy = compare(LAW_POLICY, (v) => ({
  studying: v.studying,
  canNav: v.canNav,
  steps: v.session.steps,
  submits: v.effects.filter((e) => e.k === 'submit'),
}));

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
//
// テスト用の盤では、1 を選んで 3 を叩くと選択待ち（1 + 3 が 4 の倍数）、1 を選んで 2 を叩くと普通の手。

const tap = (n: number): Op => ({ k: 'tap', n });
const navKey = (input: NavInput): Op => ({ k: 'nav', input, via: 'key' });
const navButton = (input: NavInput): Op => ({ k: 'nav', input, via: 'button' });

const constructed: Array<{ name: string; enters: string[]; build: (h: History) => History }> = [
  {
    name: 'solve: a pending choice is made, and the answer is submitted',
    enters: ['choice-made', 'submitted'],
    build: () => ({ start: 2, policy: 'solve', ops: [tap(1), tap(3), { k: 'choose', promote: true }, tap(1), tap(2)] }),
  },
  {
    name: 'study: a pending promotion is cancelled by a hand tap and by an arrow',
    enters: ['choice-redirected'],
    build: () => ({
      start: 2,
      policy: 'study',
      ops: [tap(1), tap(3), { k: 'hand', side: 0, piece: 0 }, tap(1), tap(3), navButton('back'), tap(1), tap(3), { k: 'cancel' }],
    }),
  },
  {
    name: 'study: a replayed line is blocked for arrows, committed by a touch, reset and evaluated',
    enters: ['replay-committed', 'nav-blocked-by-replay', 'reset-while-replaying', 'evaluate-while-replaying', 'replay-cleared-selection'],
    build: () => ({
      start: 0,
      policy: 'study',
      ops: [
        tap(1),
        { k: 'replay', depth: 2 },
        navKey('back'),
        { k: 'toggleTurn' },
        { k: 'replay', depth: 1 },
        { k: 'reset' },
        tap(4),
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
      ops: [tap(1), tap(2), navButton('back'), navKey('forward'), { k: 'base', discard: false }, { k: 'base', discard: true }],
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
    limits: '盤の規則はテスト用の盤で代える（取り消しの中身は study.oracle が見る）。',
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
      corrupt: corruptOp(5, (v) => ({ ...v, session: { ...v.session, cursor: v.session.cursor - 1 } })),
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
    authority: 'prd/12 §3.2（咎め筋の再生・決定 2026-09-01）、`lib/boardShell.ts` の `edit` / `shownOf` の JSDoc',
    limits: '読み筋はテストの道具（局面から決まる 3 手）で代える。評価の要求の中身は見ない。',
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
      corrupt: corruptOp(5, (v) => ({ ...v, session: v.shown, shown: { ...v.shown, steps: [...v.shown.steps, 1] } })),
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
      history: { constructed: 'solve: a pending choice is made, and the answer is submitted' },
      corrupt: corruptOp(2, (v) => ({ ...v, effects: v.effects.filter((e) => e.k !== 'submit') })),
    },
  ],
});
